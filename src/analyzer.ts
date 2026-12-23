/**
 * Core analyzer: maps parsed SQL statements to lock modes and risk levels.
 *
 * Pipeline per file:
 * 1. Select extractor by config.format (or auto-detect)
 * 2. Extract SQL string (with warnings)
 * 3. Parse via parser.ts
 * 4. Apply statement-level rules
 * 5. Apply policy checks
 * 6. If DB URL provided, fetch table stats and adjust risk levels
 * 7. Compute maxRisk
 */

import { parseSQL } from './parser.js';
import type { ParsedStatement } from './parser.js';
import { checkAddColumn } from './rules/add-column.js';
import { checkCreateIndex } from './rules/create-index.js';
import { checkAlterColumn } from './rules/alter-column.js';
import { checkAlterConstraint } from './rules/alter-constraint.js';
import { checkAddConstraint, checkCreateTableConstraints, checkDomainConstraint } from './rules/add-constraint.js';
import { checkDestructive } from './rules/destructive.js';
import { checkRenameColumn } from './rules/rename-column.js';
import { checkBestPractices } from './rules/best-practices.js';
import { checkPreferRobustStmts } from './rules/prefer-robust-stmts.js';
import { checkAlterEnum } from './rules/alter-enum.js';
import { checkReindex } from './rules/reindex.js';
import { checkRefreshMatView } from './rules/refresh-matview.js';
import { checkTrigger } from './rules/trigger.js';
import { checkPartition } from './rules/partition.js';
import { checkProdFootguns } from './rules/prod-footguns.js';
import { checkDropObject } from './rules/drop-object.js';
import { checkRenameObject } from './rules/rename-object.js';
import { createdObjectKeys, keyAddedLater, lastKeyAddedAt } from './object-ref.js';
import { checkPolicies } from './rules/policy.js';
import { checkSessionAndServer } from './rules/session-and-server.js';
import { checkTableStorage } from './rules/table-storage.js';
import { checkFunctionSecurity } from './rules/function-security.js';
import { checkIdentifierLength } from './rules/identifier-length.js';
import { checkBriefAccessExclusive } from './rules/brief-access-exclusive.js';
import { checkNewTableReferences } from './rules/new-table-references.js';
import { nestedDataStatements, runsHiddenCode } from './nested-statements.js';
import { checkMerge } from './rules/merge-statements.js';
import { checkMergeAlterTable } from './rules/merge-alter-table.js';
import { checkLockHeldAcrossLongOperation } from './rules/lock-held-across-long-operation.js';
import { resolveImplicitTransaction } from './prisma-version.js';
import { resolveRunnerBehavior } from './runner-transaction.js';
import type { PrismaVersion } from './prisma-version.js';
import { fetchTableStats } from './db-stats.js';
import { getAnalysisHooks } from './analysis-hooks.js';
import { getCheckVisibilityKey, getStatementTableKey, getVisibilityTableKeys } from './table-ref.js';
import { loadSnapshot, loadSnapshotFile } from './schema-snapshot.js';
import { createAnalysisContext, recordStatement, startFileContext } from './analysis-context.js';
import type { AnalysisContext } from './analysis-context.js';
import { collectCreatedTypes } from './created-types.js';
import { loadPlugins, runPluginRules, runPluginPolicies } from './plugins.js';
import type { LoadedPlugins } from './plugins.js';
import {
  applyCheckSeverityOverrides,
  applyPolicySeverityOverrides,
  validateSeverityOverrides,
} from './severity.js';
import type { SchemaLookup } from './schema-snapshot.js';
import { readTextMigrationFile } from './extractors/file-guards.js';
import { createLineIndex, locateStatements, toSourceLocation } from './source-location.js';
import { scanFileIgnores } from './ignores.js';
import { FileSuppressions } from './suppressions.js';
import type {
  AnalysisResult,
  CheckResult,
  ExtractionResult,
  PgfenceConfig,
  PolicyViolation,
  RiskLevel as RiskLevelType,
  RulesConfig,
  TableStats,
} from './types.js';
import { RiskLevel } from './types.js';

// Risk levels ordered for comparison, exported for CLI exit code logic
export const RISK_ORDER: RiskLevelType[] = [
  RiskLevel.SAFE,
  RiskLevel.LOW,
  RiskLevel.MEDIUM,
  RiskLevel.HIGH,
  RiskLevel.CRITICAL,
];

function riskIndex(risk: RiskLevelType): number {
  return RISK_ORDER.indexOf(risk);
}

function maxRiskLevel(a: RiskLevelType, b: RiskLevelType): RiskLevelType {
  return riskIndex(a) >= riskIndex(b) ? a : b;
}

/**
 * Adjust risk based on table row count.
 * Exported for testing.
 */
export function adjustRisk(baseRisk: RiskLevelType, rowCount: number): RiskLevelType {
  // Defensive: a non-finite or negative row count carries no size signal, so do
  // not escalate (and never silently misbehave on NaN, where every comparison
  // below is false). The stats-file loader rejects such rows up front.
  if (!Number.isFinite(rowCount) || rowCount < 0) return baseRisk;
  if (rowCount >= 10_000_000) return RiskLevel.CRITICAL;

  let bump = 0;
  if (rowCount >= 1_000_000) bump = 2;
  else if (rowCount >= 10_000) bump = 1;

  if (bump === 0) return baseRisk;

  const idx = riskIndex(baseRisk);
  const newIdx = Math.min(idx + bump, RISK_ORDER.length - 1);
  return RISK_ORDER[newIdx];
}

export async function parseExtractedStatements(
  extraction: ExtractionResult,
  filePath: string,
): Promise<ParsedStatement[]> {
  const stmts: ParsedStatement[] = [];
  if (!extraction.sql.trim()) return stmts;

  try {
    return await parseSQL(extraction.sql);
  } catch (err) {
    if (extraction.statements && extraction.statements.length > 1) {
      for (const [index, piece] of extraction.statements.entries()) {
        if (!piece.trim()) continue;
        try {
          const parsedPiece = await parseSQL(piece);
          for (const parsed of parsedPiece) parsed.sourcePieceIndex = index;
          stmts.push(...parsedPiece);
        } catch (pieceErr) {
          const message = pieceErr instanceof Error ? pieceErr.message : String(pieceErr);
          const location = sourceLocationForExtractedStatement(extraction, index);
          extraction.warnings.push({
            message: `SQL parse error: ${message}, this statement could not be analyzed`,
            filePath,
            line: location.line,
            column: location.column,
            unanalyzable: true,
          });
        }
      }
      return stmts;
    }

    const message = err instanceof Error ? err.message : String(err);
    extraction.warnings.push({
      message: `SQL parse error: ${message}, this file could not be analyzed`,
      filePath,
      line: 1,
      column: 1,
      unanalyzable: true,
    });
    return stmts;
  }
}

/**
 * Analyze migration files and return results.
 */
export async function analyze(
  filePaths: string[],
  config: PgfenceConfig,
): Promise<AnalysisResult[]> {
  const hooks = await getAnalysisHooks();
  if (hooks.onAnalysisStart) {
    await hooks.onAnalysisStart(filePaths, config);
  }

  // Gap 14: Load plugins once
  let plugins: LoadedPlugins = { rules: [], policies: [] };
  if (config.plugins && config.plugins.length > 0) {
    plugins = await loadPlugins(config.plugins);
  }
  validateSeverityOverrides(config.severityOverrides, plugins);

  // Fetch DB stats once if needed (--db-url takes precedence, then --stats-file)
  let tableStatsMap: Map<string, TableStats> | null = null;
  let ambiguousTableStats = new Set<string>();
  let allTableStats: TableStats[] | undefined;
  const rawStats = config.dbUrl
    ? await fetchTableStats(config.dbUrl)
    : config.tableStats ?? null;
  if (rawStats) {
    allTableStats = rawStats;
    tableStatsMap = new Map();
    const unqualifiedCounts = new Map<string, number>();
    for (const s of rawStats) {
      const lower = s.tableName.toLowerCase();
      unqualifiedCounts.set(lower, (unqualifiedCounts.get(lower) ?? 0) + 1);
    }
    ambiguousTableStats = new Set(
      [...unqualifiedCounts.entries()]
        .filter(([, count]) => count > 1)
        .map(([table]) => table),
    );
    for (const s of rawStats) {
      const lower = s.tableName.toLowerCase();
      tableStatsMap.set(`${s.schemaName.toLowerCase()}.${lower}`, s);
      if (!ambiguousTableStats.has(lower)) {
        tableStatsMap.set(lower, s);
      }
    }
  }

  const schemaLookupPromise: Promise<SchemaLookup | undefined> = config.snapshotFile
    ? loadSnapshotFile(config.snapshotFile).then((snapshot) => loadSnapshot(snapshot))
    : Promise.resolve(undefined);
  const schemaLookup = await schemaLookupPromise;
  const snapshotDomainInfo = schemaLookup ? collectSnapshotDomainInfo(schemaLookup) : null;

  const results: AnalysisResult[] = [];

  // Facts established by earlier statements (partitioned tables, validated
  // null-proving CHECKs, dropped indexes). These are facts about the database, not
  // "this table is new" suppression, so they may persist across files in the batch.
  const analysisContext = createAnalysisContext();
  // Custom types / constrained domains created by earlier files of the same batch. Like the
  // analysis context these are facts (the type exists once that migration ran), not suppression.
  const crossFileKnownTypes = new Set<string>();
  const crossFileConstrainedDomains = new Set<string>();
  // package.json lookups for Prisma version detection, shared by the files of this run.
  const prismaVersionCache = new Map<string, PrismaVersion | null>();

  for (const filePath of filePaths) {
    startFileContext(analysisContext);
    // A file that cannot be READ is a hard error (the caller passed a bad path)
    // and intentionally rejects. A SOURCE parse error inside an ORM extractor is
    // handled per-file (surfaced as an unanalyzable warning) by the extractor
    // itself, so one malformed .ts/.js migration cannot abort the whole batch.
    const extraction = await extractSQL(filePath, config);
    const stmts = await parseExtractedStatements(extraction, filePath);
    // Position of every statement in the ORIGINAL file (not the extracted SQL), pointing
    // at its first real token rather than at the whitespace or comments before it.
    const lineIndex = createLineIndex(extraction.sourceText ?? extraction.sql);
    const locations = locateStatements(extraction, stmts).map((source) =>
      toSourceLocation(lineIndex, source.start, source.end),
    );
    // Types and domains created by this migration (or an earlier file of the same
    // batch) are resolvable: an enum/composite/range is never a constrained domain.
    const fileTypes = collectCreatedTypes(stmts, {
      knownTypes: new Set<string>([...crossFileKnownTypes, ...(snapshotDomainInfo?.knownCustomTypes ?? [])]),
      constrainedDomains: new Set<string>([
        ...crossFileConstrainedDomains,
        ...(snapshotDomainInfo?.constrainedDomains ?? []),
      ]),
    });
    for (const domain of fileTypes.constrainedDomains) crossFileConstrainedDomains.add(domain);
    for (const type of fileTypes.knownTypes) crossFileKnownTypes.add(type);
    const constrainedDomains = new Set<string>(crossFileConstrainedDomains);
    for (const domain of snapshotDomainInfo?.constrainedDomains ?? []) {
      constrainedDomains.add(domain);
    }
    const knownCustomTypes = (snapshotDomainInfo || crossFileKnownTypes.size > 0)
      ? new Set<string>([...(snapshotDomainInfo?.knownCustomTypes ?? []), ...crossFileKnownTypes])
      : undefined;
    const ruleConfig: PgfenceConfig = (constrainedDomains.size > 0 || knownCustomTypes)
      ? { ...config, constrainedDomains, knownCustomTypes }
      : config;
    let unanalyzableParsedStatementCount = 0;

    // Ignore comments and baseline suppression are recorded, never silent: every suppressed
    // finding ends up on this file's result, and so does every ignore that is not working.
    const suppressions = new FileSuppressions(filePath, extraction.sourceRanges === undefined, config);
    const fileIgnores = scanFileIgnores(extraction.sourceText ?? extraction.sql);

    // Track tables created in this migration for visibility logic (Eugene's pattern).
    // Operations on newly-created tables don't need safety warnings since
    // the table has no existing data or concurrent readers.
    // Deliberately per-file: in CI each migration file is applied at a different time to
    // a database where earlier migrations have already run and the table holds data, so a
    // table created in an EARLIER file of the batch is NOT new when a later file touches it.
    const createdTables = new Set<string>();
    const writtenTables = new Set<string>();

    // Cross-statement rules (a finding is attached to one statement of the run)
    const fileLevelChecks = checkMergeAlterTable(stmts);

    // Apply statement-level rules (respecting inline ignore directives + visibility logic)
    let checks: CheckResult[] = [];
    // Non-table objects (views, sequences, types, functions, ...) created earlier in THIS file,
    // so dropping them again is recognised as migration-local.
    const createdObjects = new Set<string>();
    const keyAddedAt = lastKeyAddedAt(stmts);
    for (const [stmtIndex, stmt] of stmts.entries()) {
      const stmtTableKey = getStatementTableKey(stmt);
      for (const key of createdObjectKeys(stmt)) createdObjects.add(key);
      const visibilityKeys = getVisibilityTableKeys(stmt);
      // CREATE TABLE IF NOT EXISTS is a no-op when the table already exists, so it does
      // not prove the table is new: later statements on it keep their findings.
      if (stmt.nodeType === 'CreateStmt' && (stmt.node as { if_not_exists?: boolean }).if_not_exists !== true) {
        for (const key of visibilityKeys) {
          createdTables.add(key);
        }
      }
      if (isDataModifyingStatement(stmt)) {
        for (const key of visibilityKeys) {
          writtenTables.add(key);
        }
      }

      // Flag DO blocks, functions, and procedures as unanalyzable for coverage stats
      // (the body is opaque). A CREATE FUNCTION statement itself is still checked below
      // for properties visible in its header, such as SECURITY DEFINER.
      if (runsHiddenCode(stmt) || stmt.nodeType === 'CreateFunctionStmt' || stmt.nodeType === 'CreateProcedureStmt') {
        // Line of the statement's first real token in the original file. Extraction
        // warnings carry 0-based columns (as the AST extractors report them).
        const location = locations[stmtIndex];
        extraction.warnings.push({
          message: `Unanalyzable dynamic SQL block detected, manual review required`,
          filePath,
          line: location.startLine,
          column: location.startColumn - 1,
          unanalyzable: true,
        });
        unanalyzableParsedStatementCount++;
        if (runsHiddenCode(stmt)) continue;
      }

      const builtInChecks = applyRules(stmt, ruleConfig, schemaLookup, createdObjects, analysisContext);
      builtInChecks.push(...(fileLevelChecks.get(stmt) ?? []));
      builtInChecks.push(...checkNewTableReferences(
      stmt,
      (key) => createdTables.has(key),
      (key) => createdTables.has(key) && !writtenTables.has(key),
    ));
      recordStatement(analysisContext, stmt);
      // Gap 14: Run plugin rules alongside built-in rules
      if (plugins.rules.length > 0 && stmt.nodeType !== 'CreateFunctionStmt') {
        builtInChecks.push(...runPluginRules(plugins.rules, stmt, config, extraction.warnings, filePath));
      }
      const rawChecks = applyCheckSeverityOverrides(
        filterByRulesConfig(builtInChecks, config.rules),
        config.severityOverrides,
      );
      for (const check of rawChecks) {
        // A keyless CREATE TABLE is fine when the same file adds a primary key (or replica identity) afterwards.
        if (check.ruleId === 'create-table-no-primary-key' && keyAddedLater(keyAddedAt, check.tableName, stmtIndex)) continue;
        // Filter: visibility logic - skip warnings for tables created in this migration
        // (but best-practice checks with appliesToNewTables still fire). Done before the
        // ignore check so an ignore only counts as "used" when it hid a finding that
        // would otherwise have been reported.
        const visibilityKey = getCheckVisibilityKey(stmt, check.tableName);
        if (visibilityKey && createdTables.has(visibilityKey) && !writtenTables.has(visibilityKey) && !check.appliesToNewTables) continue;
        // Filter: inline ignore directives
        // '*' = suppress all (bare -- pgfence-ignore), or match specific ruleId
        if (suppressions.suppressCheckInline(stmt, check)) continue;
        if (stmtTableKey && check.tableName) {
          const checkTable = check.tableName.toLowerCase();
          if (stmtTableKey === checkTable || stmtTableKey.endsWith(`.${checkTable}`)) {
            check.tableKey = stmtTableKey;
          }
        }
        check.location ??= locations[stmtIndex];
        checks.push(check);
      }
    }

    // Apply policy checks
    let policyViolations: PolicyViolation[] = [];
    if (stmts.length > 0) {
      const accessExclusiveStatements = new Set(
        checks
          .filter((check) => check.lockMode === 'ACCESS EXCLUSIVE')
          .map((check) => check.statement),
      );
      const builtInPolicies = checkPolicies(stmts, config, {
        // `assume-in-transaction`: the migration runner wraps each file in a transaction.
        // A file that says otherwise itself (TypeORM `transaction = false`) wins.
        autoCommit: extraction.autoCommit ?? (config.assumeInTransaction ? false : undefined),
        accessExclusiveStatements,
        runner: await resolveRunnerBehavior(extraction.format, stmts, filePath, config.prismaVersion, prismaVersionCache),
        onSuppressed: suppressions.policySuppressed,
      });
      // Gap 14: Run plugin policies alongside built-in policies
      if (plugins.policies.length > 0) {
        builtInPolicies.push(...runPluginPolicies(plugins.policies, stmts, config, extraction.warnings, filePath));
      }
      policyViolations = applyPolicySeverityOverrides(
        filterByRulesConfig(builtInPolicies, config.rules),
        config.severityOverrides,
      );
      // Carry the triggering statement's text and location so fingerprints and baselines
      // identify the violation by what it is about, not by its position in the file.
      for (const violation of policyViolations) {
        const stmtIndex = violation.statementIndex;
        if (stmtIndex == null || stmtIndex < 0 || stmtIndex >= stmts.length) continue;
        violation.statement ??= stmts[stmtIndex].sql;
        violation.location ??= locations[stmtIndex];
      }

      // Computed after the policy pass on purpose: this finding is attached to the long
      // statement, which must not be mistaken for an ACCESS EXCLUSIVE statement by the
      // lock_timeout ordering policy above. It gets the same severity overrides, inline
      // ignores and source location as every other check.
      const lockHeldFindings = checkLockHeldAcrossLongOperation(stmts, {
        // Same transaction assumption as the policy pass above, including assume-in-transaction.
        autoCommit: extraction.autoCommit ?? (config.assumeInTransaction ? false : undefined),
        implicitTransaction: await resolveImplicitTransaction(extraction.format, filePath, config.prismaVersion, prismaVersionCache),
      });
      for (const finding of lockHeldFindings) {
        const [check] = applyCheckSeverityOverrides(filterByRulesConfig([finding.check], config.rules), config.severityOverrides);
        if (!check) continue;
        const longStmt = stmts[finding.statementIndex];
        if (longStmt && suppressions.suppressCheckInline(longStmt, check)) continue;
        check.location ??= locations[finding.statementIndex];
        checks.push(check);
      }
    }

    // File-level ignore comments, then the baseline. Both only ever remove checks and
    // policy violations; extraction warnings (UNKNOWN statements) are never suppressed.
    checks = suppressions.applyFileIgnores(checks, 'check', fileIgnores);
    policyViolations = suppressions.applyFileIgnores(policyViolations, 'policy', fileIgnores);
    if (config.baseline) {
      const baselined = suppressions.applyBaseline(checks, policyViolations, config.baseline);
      checks = baselined.checks;
      policyViolations = baselined.violations;
    }
    const ignoreDiagnostics = suppressions.diagnostics([
      ...stmts.flatMap((stmt) => stmt.ignoreDirectives ?? []),
      ...fileIgnores,
    ]);

    // Adjust risk if DB stats available
    if (tableStatsMap) {
      for (const check of checks) {
        const statsKeys = new Set<string>();
        const primaryStatsKey = check.tableKey ?? check.tableName?.toLowerCase();
        if (primaryStatsKey) statsKeys.add(primaryStatsKey);
        for (const tableName of check.affectedTableNames ?? []) {
          statsKeys.add(tableName.toLowerCase());
        }
        let adjustedRisk: RiskLevelType | undefined;
        for (const statsKey of statsKeys) {
          const stats = tableStatsMap.get(statsKey);
          if (stats) {
            adjustedRisk = maxRiskLevel(adjustedRisk ?? check.risk, adjustRisk(check.risk, stats.rowCount));
          }
        }
        if (adjustedRisk) check.adjustedRisk = adjustedRisk;
      }
    }

    // Compute max risk (use adjustedRisk when available, include policy violations)
    let maxRisk: RiskLevelType = RiskLevel.SAFE;
    for (const check of checks) {
      const effective = check.adjustedRisk ?? check.risk;
      maxRisk = maxRiskLevel(maxRisk, effective);
    }
    for (const v of policyViolations) {
      if (v.severity === 'error') maxRisk = maxRiskLevel(maxRisk, RiskLevel.HIGH);
      else if (v.severity === 'warning') maxRisk = maxRiskLevel(maxRisk, RiskLevel.MEDIUM);
    }

    results.push({
      filePath,
      checks,
      policyViolations,
      maxRisk,
      statementCount: Math.max(0, stmts.length - unanalyzableParsedStatementCount),
      extractionWarnings: extraction.warnings.length > 0 ? extraction.warnings : undefined,
      tableStats: allTableStats,
      detectedFormat: extraction.format === 'auto' ? undefined : extraction.format,
      ...(suppressions.suppressed.length > 0 ? { suppressed: suppressions.suppressed } : {}),
      ...(ignoreDiagnostics.length > 0 ? { ignoreDiagnostics } : {}),
    });
  }

  if (hooks.onAnalysisComplete) {
    await hooks.onAnalysisComplete(results, config);
  }

  return results;
}

function collectSnapshotDomainInfo(schemaLookup: SchemaLookup): {
  constrainedDomains: Set<string>;
  knownCustomTypes: Set<string>;
} {
  const constrainedDomains = new Set<string>();
  const knownCustomTypes = new Set<string>();

  for (const domain of schemaLookup.getDomains()) {
    const exact = `${domain.schemaName}.${domain.domainName}`.toLowerCase();
    const bare = domain.domainName.toLowerCase();
    knownCustomTypes.add(exact);
    knownCustomTypes.add(bare);
    if (domain.hasConstraint) {
      constrainedDomains.add(exact);
      constrainedDomains.add(bare);
    }
  }

  return { constrainedDomains, knownCustomTypes };
}

/**
 * Filter checks/violations by per-rule enable/disable config.
 * `enable` acts as whitelist (only listed rules run).
 * `disable` acts as blacklist (listed rules suppressed).
 */
export function filterByRulesConfig<T extends { ruleId: string }>(items: T[], rules?: RulesConfig): T[] {
  if (!rules) return items;
  let filtered = items;

  if (rules.enable && rules.enable.length > 0) {
    const enableSet = new Set(rules.enable);
    filtered = filtered.filter((item) => enableSet.has(item.ruleId));
  }

  if (rules.disable && rules.disable.length > 0) {
    const disableSet = new Set(rules.disable);
    filtered = filtered.filter((item) => !disableSet.has(item.ruleId));
  }

  return filtered;
}

export function applyRules(
  stmt: ParsedStatement,
  config: PgfenceConfig,
  schemaLookup?: SchemaLookup,
  createdObjects?: ReadonlySet<string>,
  context?: AnalysisContext,
): CheckResult[] {
  const results: CheckResult[] = [];
  results.push(...checkAddColumn(stmt, config));
  results.push(...checkCreateIndex(stmt, schemaLookup, context));
  results.push(...checkAlterColumn(stmt, config, schemaLookup, context));
  results.push(...checkAddConstraint(stmt));
  results.push(...checkAlterConstraint(stmt));
  results.push(...checkCreateTableConstraints(stmt));
  results.push(...checkDestructive(stmt, context));
  results.push(...checkRenameColumn(stmt, config));
  results.push(...checkBestPractices(stmt));
  results.push(...checkPreferRobustStmts(stmt, context, schemaLookup));
  results.push(...checkAlterEnum(stmt, config));
  results.push(...checkReindex(stmt, config.minPostgresVersion));
  results.push(...checkRefreshMatView(stmt));
  results.push(...checkTrigger(stmt));
  results.push(...checkPartition(stmt, config));
  results.push(...checkProdFootguns(stmt));
  results.push(...checkDropObject(stmt, createdObjects));
  results.push(...checkRenameObject(stmt, config));
  results.push(...checkDomainConstraint(stmt));
  results.push(...checkSessionAndServer(stmt));
  results.push(...checkTableStorage(stmt));
  results.push(...checkFunctionSecurity(stmt));
  results.push(...checkIdentifierLength(stmt));
  results.push(...checkMerge(stmt));
  results.push(...checkBriefAccessExclusive(stmt));
  for (const nested of nestedDataStatements(stmt)) {
    results.push(...checkDestructive(nested), ...checkMerge(nested));
  }
  return results;
}

function isDataModifyingStatement(stmt: ParsedStatement): boolean {
  switch (stmt.nodeType) {
    case 'CopyStmt':
    case 'DeleteStmt':
    case 'InsertStmt':
    case 'MergeStmt':
    case 'UpdateStmt':
      return true;
    default:
      return false;
  }
}

/**
 * Auto-detect migration format from file path and content.
 */
export function detectFormat(filePath: string, content: string): PgfenceConfig['format'] {
  if (filePath.endsWith('.sql')) {
    // Check if it's inside a prisma/migrations directory
    if (filePath.includes('prisma/migrations') || filePath.includes('prisma\\migrations')) {
      return 'prisma';
    }
    // Check if it's inside a drizzle directory
    if (filePath.includes('drizzle/') || filePath.includes('drizzle\\')) {
      return 'drizzle';
    }
    return 'sql';
  }

  if (filePath.endsWith('.ts') || filePath.endsWith('.js')) {
    // An import settles it, whatever else the file mentions.
    if (/(?:from|require\()\s*['"]typeorm['"]/.test(content)) return 'typeorm';
    // Check for Sequelize markers before generic `.query()` patterns.
    if (content.includes('queryInterface')) {
      return 'sequelize';
    }
    // Check for strong TypeORM markers
    const typeormUpQuery = /\b(?:public\s+)?(?:async\s+)?up\s*\(\s*([A-Za-z_$][\w$]*)[^)]*\)[\s\S]*?\b\1\.query\s*\(/.test(content);
    if (content.includes('MigrationInterface') || content.includes('queryRunner.query') || typeormUpQuery) {
      return 'typeorm';
    }
    // Check for Kysely markers: an import/require of the 'kysely' package
    // (needed for both the `sql` tagged template and the `Kysely<any>` type).
    const hasKyselyImport = /from\s+['"]kysely['"]/.test(content) || /require\(\s*['"]kysely['"]\s*\)/.test(content);
    if (hasKyselyImport) {
      return 'kysely';
    }
    // Check for strong Knex markers - require knex/trx reference alongside exports.up
    const hasKnexRef = content.includes('knex.raw') || content.includes('trx.raw') || content.includes('knex.schema');
    const hasKnexExport = (
      /\bexports\.up\b/.test(content) ||
      /\bmodule\.exports\.up\b/.test(content) ||
      /\bmodule\.exports\s*=/.test(content)
    ) && /\bup\s*\(\s*(knex|trx)\b/.test(content);
    if (hasKnexRef || hasKnexExport) {
      return 'knex';
    }
    throw new Error(
      `Cannot auto-detect migration format for ${filePath}. ` +
      `No TypeORM (MigrationInterface, queryRunner), Knex (knex.raw), Kysely (import from 'kysely'), or Sequelize (queryInterface) markers found. ` +
      `Use --format to specify explicitly.`,
    );
  }

  throw new Error(
    `Unsupported file extension for ${filePath}. Expected .sql, .ts, or .js`,
  );
}

export async function extractSQL(
  filePath: string,
  config: PgfenceConfig,
): Promise<ExtractionResult> {
  let format = config.format;

  if (format === 'auto') {
    // Need to read file for content-based detection
    const content = await readTextMigrationFile(filePath);
    format = detectFormat(filePath, content);
  }

  // Attach the format that was actually used. It is computed here either way, and
  // callers (the analyzer's own result, and telemetry through it) otherwise have no way
  // to know what `auto` resolved to for a given file.
  const result = await extractForFormat(filePath, format);
  return { ...result, format };
}

async function extractForFormat(
  filePath: string,
  format: PgfenceConfig['format'],
): Promise<ExtractionResult> {
  switch (format) {
    case 'sql': {
      const { extractRawSQL } = await import('./extractors/raw-sql.js');
      return extractRawSQL(filePath);
    }
    case 'prisma': {
      const { extractPrismaSQL } = await import('./extractors/prisma.js');
      return extractPrismaSQL(filePath);
    }
    case 'typeorm': {
      const { extractTypeORMSQL } = await import('./extractors/typeorm.js');
      return extractTypeORMSQL(filePath);
    }
    case 'knex': {
      const { extractKnexSQL } = await import('./extractors/knex.js');
      return extractKnexSQL(filePath);
    }
    case 'drizzle': {
      const { extractDrizzleSQL } = await import('./extractors/drizzle.js');
      return extractDrizzleSQL(filePath);
    }
    case 'sequelize': {
      const { extractSequelizeSQL } = await import('./extractors/sequelize.js');
      return extractSequelizeSQL(filePath);
    }
    case 'kysely': {
      const { extractKyselySQL } = await import('./extractors/kysely.js');
      return extractKyselySQL(filePath);
    }
    default:
      throw new Error(`Unknown format: ${String(format)}. Use one of: auto, sql, prisma, typeorm, knex, drizzle, sequelize, kysely`);
  }
}

function sourceLocationForExtractedStatement(
  extraction: ExtractionResult,
  index: number,
): { line: number; column: number } {
  const sourceRange = extraction.sourceRanges?.[index];
  const sourceText = extraction.sourceText;
  if (!sourceRange || !sourceText) return { line: 1, column: 1 };

  let line = 1;
  let lineStart = 0;
  const end = Math.min(sourceRange.startOffset, sourceText.length);
  for (let i = 0; i < end; i++) {
    if (sourceText.charCodeAt(i) === 10) {
      line++;
      lineStart = i + 1;
    }
  }

  return {
    line,
    column: end - lineStart + 1,
  };
}
