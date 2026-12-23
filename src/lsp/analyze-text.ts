/**
 * In-memory analysis API for the LSP server.
 *
 * Analyzes SQL content from a string (no file I/O) using the same
 * rule engine as the CLI. Returns results with byte offset source ranges
 * for diagnostic positioning.
 */

import { runsHiddenCode } from '../nested-statements.js';
import { checkNewTableReferences } from '../rules/new-table-references.js';
import { parseSQL } from '../parser.js';
import type { ParsedStatement } from '../parser.js';
import { applyRules, filterByRulesConfig, adjustRisk, detectFormat, RISK_ORDER } from '../analyzer.js';
import { checkPolicies } from '../rules/policy.js';
import { checkMergeAlterTable } from '../rules/merge-alter-table.js';
import { applyCheckSeverityOverrides, applyPolicySeverityOverrides } from '../severity.js';
import { checkLockHeldAcrossLongOperation } from '../rules/lock-held-across-long-operation.js';
import { resolveImplicitTransaction } from '../prisma-version.js';
import { resolveRunnerBehavior } from '../runner-transaction.js';
import { collectCreatedTypes } from '../created-types.js';
import { findActiveDirective, scanFileIgnores } from '../ignores.js';
import { getCheckVisibilityKey, getStatementTableKey, getVisibilityTableKeys } from '../table-ref.js';
import { createdObjectKeys, keyAddedLater, lastKeyAddedAt } from '../object-ref.js';
import { loadSnapshot, loadSnapshotFile } from '../schema-snapshot.js';
import { createAnalysisContext, recordStatement } from '../analysis-context.js';
import { loadPlugins, runPluginPolicies, runPluginRules } from '../plugins.js';
import { RiskLevel } from '../types.js';
import type {
  CheckResult,
  ExtractionResult,
  ExtractionWarning,
  PgfenceConfig,
  PolicyViolation,
  RiskLevel as RiskLevelType,
  TableStats,
} from '../types.js';
import type { SchemaLookup } from '../schema-snapshot.js';
import { createLineIndex, locateStatements, toSourceLocation } from '../source-location.js';
import type { SourceRange } from '../source-location.js';

export interface AnalyzeTextOptions {
  /** In-memory file content */
  content: string;
  /** File path (for format detection, not reading) */
  filePath: string;
  /** pgfence config */
  config: PgfenceConfig;
  /** Optional pre-loaded table stats */
  tableStats?: TableStats[];
}

export type { SourceRange };

export interface AnalyzeTextResult {
  checks: CheckResult[];
  policyViolations: PolicyViolation[];
  extractionWarnings: ExtractionWarning[];
  maxRisk: RiskLevelType;
  statementCount: number;
  /** Set when the SQL could not be parsed */
  parseError?: string;
  /** Byte offset ranges in the original content for each check */
  sourceRanges: SourceRange[];
  /** Byte offset ranges for each policy violation (null for file-level) */
  policySourceRanges: Array<SourceRange | null>;
}

function riskIndex(risk: RiskLevelType): number {
  return RISK_ORDER.indexOf(risk);
}

function maxRiskLevel(a: RiskLevelType, b: RiskLevelType): RiskLevelType {
  return riskIndex(a) >= riskIndex(b) ? a : b;
}

/**
 * Extract SQL from in-memory content based on format.
 * For raw SQL, returns content as-is. For ORM formats, uses extractors.
 */
async function extractSQLFromContent(
  content: string,
  filePath: string,
  format: PgfenceConfig['format'],
): Promise<ExtractionResult> {
  if (format === 'sql' || format === 'prisma' || format === 'drizzle') {
    // Strip UTF-8 BOM
    let sql = content;
    if (sql.charCodeAt(0) === 0xfeff) {
      sql = sql.slice(1);
    }
    const { extractRawSQLFromText } = await import('../extractors/raw-sql.js');
    return extractRawSQLFromText(sql);
  }

  switch (format) {
    case 'typeorm': {
      const { extractTypeORMSQLFromSource } = await import('../extractors/typeorm.js');
      return extractTypeORMSQLFromSource(content, filePath);
    }
    case 'knex': {
      const { extractKnexSQLFromSource } = await import('../extractors/knex.js');
      return extractKnexSQLFromSource(content, filePath);
    }
    case 'sequelize': {
      const { extractSequelizeSQLFromSource } = await import('../extractors/sequelize.js');
      return extractSequelizeSQLFromSource(content, filePath);
    }
    case 'kysely': {
      const { extractKyselySQLFromSource } = await import('../extractors/kysely.js');
      return extractKyselySQLFromSource(content, filePath);
    }
    default:
      return { sql: content, warnings: [] };
  }
}

/**
 * Analyze SQL content in-memory and return results with source ranges.
 */
export async function analyzeText(options: AnalyzeTextOptions): Promise<AnalyzeTextResult> {
  const { content, filePath, config, tableStats } = options;

  const result: AnalyzeTextResult = {
    checks: [],
    policyViolations: [],
    extractionWarnings: [],
    maxRisk: RiskLevel.SAFE,
    statementCount: 0,
    sourceRanges: [],
    policySourceRanges: [],
  };

  // Detect format
  let format = config.format;
  if (format === 'auto') {
    try {
      format = detectFormat(filePath, content);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      result.extractionWarnings.push({
        filePath,
        message: `Format auto-detection failed: ${message}. Treating as raw SQL.`,
        line: 1,
        column: 1,
      });
      format = 'sql';
    }
  }

  // Extract SQL
  let sql: string;
  let autoCommit: boolean | undefined;
  let extractedSourceRanges: SourceRange[] | undefined;
  let extraction: ExtractionResult;
  try {
    extraction = await extractSQLFromContent(content, filePath, format);
    sql = extraction.sql;
    autoCommit = extraction.autoCommit ?? (config.assumeInTransaction ? false : undefined);
    extractedSourceRanges = extraction.sourceRanges;
    result.extractionWarnings.push(...extraction.warnings);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    result.extractionWarnings.push({
      message: `SQL extraction error: ${message}`,
      filePath,
      line: 1,
      column: 1,
      unanalyzable: true,
    });
    return result;
  }

  if (!sql.trim()) return result;

  // Parse SQL
  const stmts: ParsedStatement[] = [];
  try {
    stmts.push(...(await parseSQL(sql)));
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
          const sourceRange = extractedSourceRanges?.[index];
          result.extractionWarnings.push({
            message: `SQL parse error: ${message}, this statement could not be analyzed`,
            filePath,
            line: sourceRange ? lineFromOffset(content, sourceRange.startOffset) : 1,
            column: 1,
            unanalyzable: true,
          });
        }
      }
      if (stmts.length === 0) {
        const message = err instanceof Error ? err.message : String(err);
        result.parseError = message;
      }
    } else {
      const message = err instanceof Error ? err.message : String(err);
      result.parseError = message;
      result.extractionWarnings.push({
        message: `SQL parse error: ${message}, this file could not be analyzed`,
        filePath,
        line: 1,
        column: 1,
        unanalyzable: true,
      });
      return result;
    }
  }

  result.statementCount = stmts.length;

  // Same mapping the CLI uses for line/column, so editor and CLI never disagree.
  const statementSources = locateStatements(extraction, stmts);
  const statementSourceRanges: SourceRange[] = statementSources.map((source) => source.range);
  const lineIndex = createLineIndex(extraction.sourceText ?? extraction.sql);
  const statementLocations = statementSources.map((source) =>
    toSourceLocation(lineIndex, source.start, source.end),
  );

  const schemaLookup: SchemaLookup | undefined = config.snapshotFile
    ? loadSnapshot(await loadSnapshotFile(config.snapshotFile))
    : undefined;
  const plugins = config.plugins && config.plugins.length > 0
    ? await loadPlugins(config.plugins)
    : { rules: [], policies: [] };

  const analysisContext = createAnalysisContext();

  // Track tables created in this migration
  const createdTables = new Set<string>();
  const writtenTables = new Set<string>();
  const createdObjects = new Set<string>();
  const keyAddedAt = lastKeyAddedAt(stmts);
  const snapshotConstrained = new Set<string>();
  const snapshotKnown = new Set<string>();
  for (const domain of schemaLookup?.getDomains() ?? []) {
    const exact = `${domain.schemaName}.${domain.domainName}`.toLowerCase();
    const bare = domain.domainName.toLowerCase();
    snapshotKnown.add(exact);
    snapshotKnown.add(bare);
    if (domain.hasConstraint) {
      snapshotConstrained.add(exact);
      snapshotConstrained.add(bare);
    }
  }
  const createdTypes = collectCreatedTypes(stmts, {
    knownTypes: snapshotKnown,
    constrainedDomains: snapshotConstrained,
  });
  const constrainedDomains = new Set<string>([...createdTypes.constrainedDomains, ...snapshotConstrained]);
  const knownCustomTypes = new Set<string>([...createdTypes.knownTypes, ...snapshotKnown]);
  const ruleConfig: PgfenceConfig = (constrainedDomains.size > 0 || knownCustomTypes.size > 0)
    ? { ...config, constrainedDomains, knownCustomTypes }
    : config;
  let unanalyzableParsedStatementCount = 0;

  // Cross-statement rules (a finding is attached to one statement of the run)
  const fileLevelChecks = checkMergeAlterTable(stmts);

  // Apply statement-level rules
  for (const [stmtIndex, stmt] of stmts.entries()) {
    const stmtTableKey = getStatementTableKey(stmt);
    const visibilityKeys = getVisibilityTableKeys(stmt);
    for (const key of createdObjectKeys(stmt)) createdObjects.add(key);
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

    // Flag DO blocks/functions as unanalyzable
    if (runsHiddenCode(stmt) || stmt.nodeType === 'CreateFunctionStmt' || stmt.nodeType === 'CreateProcedureStmt') {
      // Line of the statement's first real token, not the whitespace and comments before it
      const warnLocation = statementLocations[stmtIndex];
      result.extractionWarnings.push({
        message: 'Unanalyzable dynamic SQL block detected, manual review required',
        filePath,
        line: warnLocation.startLine,
        column: 0,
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
    // A rewrite covers the action it was written for. Replacing the statement with it would lose the others.
    const isMultiAction = ((stmt.node as { cmds?: unknown[] }).cmds?.length ?? 0) > 1;
    if (isMultiAction) for (const check of builtInChecks) check.rewriteIsPartial = true;
    recordStatement(analysisContext, stmt);
    if (plugins.rules.length > 0 && stmt.nodeType !== 'CreateFunctionStmt') {
      builtInChecks.push(...runPluginRules(plugins.rules, stmt, ruleConfig, result.extractionWarnings, filePath));
    }
    const rawChecks = applyCheckSeverityOverrides(
      filterByRulesConfig(builtInChecks, config.rules),
      config.severityOverrides,
    );
    for (const check of rawChecks) {
      // Inline ignore directives
      if (stmt.ignoredRules?.includes('*') || stmt.ignoredRules?.includes(check.ruleId)) continue;
      // A keyless CREATE TABLE is fine when the same file adds a primary key (or replica identity) afterwards.
      if (check.ruleId === 'create-table-no-primary-key' && keyAddedLater(keyAddedAt, check.tableName, stmtIndex)) continue;
      // Visibility: skip for newly-created tables
      const visibilityKey = getCheckVisibilityKey(stmt, check.tableName);
      if (visibilityKey && createdTables.has(visibilityKey) && !writtenTables.has(visibilityKey) && !check.appliesToNewTables) continue;
      if (stmtTableKey && check.tableName) {
        const checkTable = check.tableName.toLowerCase();
        if (stmtTableKey === checkTable || stmtTableKey.endsWith(`.${checkTable}`)) {
          check.tableKey = stmtTableKey;
        }
      }

      check.location ??= statementLocations[stmtIndex];
      result.checks.push(check);
      result.sourceRanges.push(statementSourceRanges[stmtIndex]);
    }
  }
  result.statementCount = Math.max(0, result.statementCount - unanalyzableParsedStatementCount);

  // Apply policy checks
  const accessExclusiveStatements = new Set(
    result.checks
      .filter((check) => check.lockMode === 'ACCESS EXCLUSIVE')
      .map((check) => check.statement),
  );
  const builtInPolicies = checkPolicies(stmts, config, {
    autoCommit,
    accessExclusiveStatements,
    runner: await resolveRunnerBehavior(format, stmts, filePath, config.prismaVersion),
  });
  if (plugins.policies.length > 0) {
    builtInPolicies.push(...runPluginPolicies(plugins.policies, stmts, config, result.extractionWarnings, filePath));
  }
  const policies = applyPolicySeverityOverrides(
    filterByRulesConfig(builtInPolicies, config.rules),
    config.severityOverrides,
  );
  result.policyViolations = policies;

  // After the policy pass on purpose: the finding is attached to the long statement,
  // which must not be treated as an ACCESS EXCLUSIVE statement by lock_timeout ordering.
  for (const finding of checkLockHeldAcrossLongOperation(stmts, {
    autoCommit,
    implicitTransaction: await resolveImplicitTransaction(format, filePath, config.prismaVersion),
  })) {
    // Same severity overrides and inline ignores as every other check (matches the CLI).
    const [check] = applyCheckSeverityOverrides(filterByRulesConfig([finding.check], config.rules), config.severityOverrides);
    if (!check) continue;
    const longStmt = stmts[finding.statementIndex];
    if (longStmt?.ignoredRules?.includes('*') || longStmt?.ignoredRules?.includes(check.ruleId)) continue;
    check.location ??= statementLocations[finding.statementIndex];
    result.checks.push(check);
    result.sourceRanges.push(statementSourceRanges[finding.statementIndex]);
  }
  // Map statement-level policies to their actual statement byte offsets;
  // file-level policies (no statementIndex) get null.
  result.policySourceRanges = policies.map((v) => {
    if (v.statementIndex != null && v.statementIndex >= 0 && v.statementIndex < stmts.length) {
      const s = stmts[v.statementIndex];
      const index = stmts.indexOf(s);
      return statementSourceRanges[index] ?? { startOffset: s.startOffset, endOffset: s.endOffset };
    }
    return null;
  });

  // File-level `pgfence-ignore-file` comments, the same handling as the CLI. Only
  // checks and policy violations are dropped (extraction warnings, i.e. UNKNOWN
  // statements, are never suppressed), and the parallel source-range arrays stay
  // aligned. Baselines are deliberately NOT applied here: a baseline is a CLI/CI
  // concept (it needs a file on disk and a base directory), not an editor one.
  const fileIgnores = scanFileIgnores(extraction.sourceText ?? extraction.sql);
  if (fileIgnores.length > 0) {
    const keptChecks: number[] = [];
    result.checks.forEach((check, index) => {
      if (!findActiveDirective(fileIgnores, check.ruleId)) keptChecks.push(index);
    });
    result.sourceRanges = keptChecks.map((index) => result.sourceRanges[index]);
    result.checks = keptChecks.map((index) => result.checks[index]);
    const keptPolicies: number[] = [];
    result.policyViolations.forEach((violation, index) => {
      if (!findActiveDirective(fileIgnores, violation.ruleId)) keptPolicies.push(index);
    });
    result.policySourceRanges = keptPolicies.map((index) => result.policySourceRanges[index]);
    result.policyViolations = keptPolicies.map((index) => result.policyViolations[index]);
  }

  // Adjust risk with table stats
  const effectiveTableStats = tableStats ?? config.tableStats;
  if (effectiveTableStats && effectiveTableStats.length > 0) {
    const statsMap = new Map<string, TableStats>();
    const counts = new Map<string, number>();
    for (const s of effectiveTableStats) {
      const lower = s.tableName.toLowerCase();
      counts.set(lower, (counts.get(lower) ?? 0) + 1);
    }
    const ambiguous = new Set(
      [...counts.entries()]
        .filter(([, count]) => count > 1)
        .map(([table]) => table),
    );
    for (const s of effectiveTableStats) {
      const lower = s.tableName.toLowerCase();
      statsMap.set(`${s.schemaName.toLowerCase()}.${lower}`, s);
      if (!ambiguous.has(lower)) statsMap.set(lower, s);
    }
    for (const check of result.checks) {
      const statsKeys = new Set<string>();
      const primaryStatsKey = check.tableKey ?? check.tableName?.toLowerCase();
      if (primaryStatsKey) statsKeys.add(primaryStatsKey);
      for (const tableName of check.affectedTableNames ?? []) {
        statsKeys.add(tableName.toLowerCase());
      }
      let adjustedRisk: RiskLevelType | undefined;
      for (const statsKey of statsKeys) {
        const stats = statsMap.get(statsKey);
        if (stats) {
          adjustedRisk = maxRiskLevel(adjustedRisk ?? check.risk, adjustRisk(check.risk, stats.rowCount));
        }
      }
      if (adjustedRisk) check.adjustedRisk = adjustedRisk;
    }
  }

  // Compute max risk
  let maxRisk: RiskLevelType = RiskLevel.SAFE;
  for (const check of result.checks) {
    const effective = check.adjustedRisk ?? check.risk;
    maxRisk = maxRiskLevel(maxRisk, effective);
  }
  for (const v of result.policyViolations) {
    if (v.severity === 'error') maxRisk = maxRiskLevel(maxRisk, RiskLevel.HIGH);
    else if (v.severity === 'warning') maxRisk = maxRiskLevel(maxRisk, RiskLevel.MEDIUM);
  }
  result.maxRisk = maxRisk;

  return result;
}

function lineFromOffset(content: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < content.length; i++) {
    if (content.charCodeAt(i) === 10) line++;
  }
  return line;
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
