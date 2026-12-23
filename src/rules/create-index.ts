/**
 * Rule: CREATE INDEX / DROP INDEX checks
 *
 * Detects:
 * - CREATE INDEX without CONCURRENTLY (SHARE lock, blocks writes)
 * - DROP INDEX without CONCURRENTLY (ACCESS EXCLUSIVE)
 * - CREATE INDEX CONCURRENTLY IF NOT EXISTS (silently skips an INVALID leftover)
 * - CREATE INDEX on a known partitioned parent (SHARE on the parent and every
 *   partition; CONCURRENTLY is rejected outright)
 *
 * Citations (PostgreSQL REL_17_STABLE / REL_18_STABLE):
 * - src/backend/catalog/index.c index_create(): when the index name already exists
 *   and INDEX_CREATE_IF_NOT_EXISTS is set, it emits NOTICE "relation ... already
 *   exists, skipping" and returns InvalidOid. It checks only that the NAME exists
 *   (get_relname_relid), never indisvalid. sql-createindex documents that a failed
 *   CREATE INDEX CONCURRENTLY leaves an INVALID index behind.
 * - src/backend/commands/indexcmds.c DefineIndex(): on a partitioned table
 *   `if (stmt->concurrent) ereport(ERROR, "cannot create index on partitioned table
 *   ... concurrently")`, with or without ONLY. Without ONLY it recurses into every
 *   partition opening each with lockmode = ShareLock (ShareUpdateExclusiveLock only
 *   when concurrent). With ONLY (`!stmt->relation->inh`) it recurses into nothing
 *   and, when partitions exist, marks the parent index INVALID until the partition
 *   indexes are attached (INDEX_CREATE_INVALID).
 *
 * Protobuf3 omits false booleans, so we check `=== true`, not `!== false`.
 */

import type { ParsedStatement } from '../parser.js';
import type { CheckResult } from '../types.js';
import type { SchemaLookup } from '../schema-snapshot.js';
import { LockMode, RiskLevel, getBlockedOperations } from '../types.js';
import { makePreview } from '../parser.js';
import { sqlIdentifier } from '../sql-names.js';
import type { AnalysisContext } from '../analysis-context.js';
import { getTableKind, wasIndexDropped } from '../analysis-context.js';
import { findStatementExtent, splitLeadingTrivia } from '../sql-scan.js';

/**
 * Rewrite a statement's SQL after its leading comments, keeping those comments.
 * The rewrites below anchor on the leading keyword, which a `-- CreateIndex` style
 * comment (Prisma writes one before every statement) would otherwise hide.
 */
function rewriteBody(sql: string, rewrite: (body: string) => string): string {
  const { prefix, body } = splitLeadingTrivia(sql.trim());
  // Drop a comment that sits before the semicolon, or the added ';' would become part of it.
  const extent = findStatementExtent(body, 0, body.length);
  return prefix + rewrite(body.slice(0, extent?.end ?? body.length).replace(/;?\s*$/, '')) + ';';
}

/**
 * Retry note shared by every recipe that recommends CREATE INDEX CONCURRENTLY.
 * A failed concurrent build leaves an INVALID index under the same name, and
 * `CREATE INDEX CONCURRENTLY IF NOT EXISTS` would skip over it silently, so the
 * recipes never recommend that form: they drop the leftover explicitly instead.
 */
export function concurrentIndexRetryNote(indexName: string): string {
  return `-- If a previous CONCURRENTLY build failed it left an INVALID index named ${indexName}: run DROP INDEX CONCURRENTLY IF EXISTS ${indexName}; before retrying (do not use IF NOT EXISTS, it would silently skip the invalid index). With Prisma, put that DROP in a migration of its own.`;
}

/** Note appended to CONCURRENTLY index recipes: Postgres rejects it on a partitioned parent. */
export const PARTITIONED_INDEX_NOTE =
  '-- If the table is partitioned, CONCURRENTLY is not supported on the parent: use CREATE INDEX ON ONLY parent (cols), then CREATE INDEX CONCURRENTLY on each partition and ALTER INDEX parent_idx ATTACH PARTITION partition_idx.';

interface IndexStmtNode {
  idxname?: string;
  relation?: { schemaname?: string; relname?: string; inh?: boolean };
  concurrent?: boolean;
  unique?: boolean;
  if_not_exists?: boolean;
}

/** Verbatim index name token (quoting preserved) of a CREATE INDEX statement, or null. */
function extractIndexNameToken(sql: string): string | null {
  const match = sql.trim().match(
    /^CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:CONCURRENTLY\s+)?(?:IF\s+NOT\s+EXISTS\s+)?("(?:[^"]|"")+"|[^\s("]+)/i,
  );
  return match ? match[1] : null;
}

function quoteIfNeeded(identifier: string): string {
  return /^[a-z_][a-z0-9_$]*$/.test(identifier) ? identifier : `"${identifier.replace(/"/g, '""')}"`;
}

function partitionedParentRewrite(table: string): CheckResult['safeRewrite'] {
  return {
    description: 'Create the parent index with ONLY (catalog-only), build each partition index CONCURRENTLY, then attach them.',
    steps: [
      // Placeholders keep the editor quick fix from replacing the user's statement with this guidance.
      `CREATE INDEX <index_name> ON ONLY ${table} (<columns>);`,
      `-- ON ONLY creates an INVALID parent index without touching the partitions; it becomes valid when every partition index is attached.`,
      `CREATE INDEX CONCURRENTLY <partition_index_name> ON <partition> (<columns>);  -- repeat for each partition, outside a transaction block`,
      `ALTER INDEX <index_name> ATTACH PARTITION <partition_index_name>;  -- repeat for each partition`,
      `-- Postgres does not support CREATE INDEX CONCURRENTLY on the partitioned parent itself.`,
    ],
  };
}

export function checkCreateIndex(
  stmt: ParsedStatement,
  schemaLookup?: SchemaLookup,
  ctx?: AnalysisContext,
): CheckResult[] {
  const results: CheckResult[] = [];

  if (stmt.nodeType === 'IndexStmt') {
    const node = stmt.node as IndexStmtNode;
    const tableName = node.relation?.relname ?? null;
    const indexName = node.idxname ?? '<unnamed>';
    // ON ONLY (no inheritance recursion) parses with `inh` absent; a plain
    // CREATE INDEX parses with inh: true.
    const isOnly = node.relation?.inh !== true;
    const kind = getTableKind(node.relation, ctx, schemaLookup);

    if (node.concurrent === true) {
      // Postgres rejects CONCURRENTLY on a partitioned parent, ONLY or not.
      if (kind === 'partitioned') {
        results.push({
          statement: stmt.sql,
          statementPreview: makePreview(stmt.sql),
          tableName,
          lockMode: LockMode.SHARE_UPDATE_EXCLUSIVE,
          blocks: getBlockedOperations(LockMode.SHARE_UPDATE_EXCLUSIVE),
          risk: RiskLevel.HIGH,
          message: `CREATE INDEX CONCURRENTLY "${indexName}" on partitioned table "${tableName}": Postgres does not support concurrent index builds on a partitioned table and will reject this statement`,
          ruleId: 'create-index-partitioned-parent',
          // The statement errors even on a table created in the same migration,
          // so the new-table visibility suppression must not hide it.
          appliesToNewTables: true,
          safeRewrite: partitionedParentRewrite(tableName ?? 'parent'),
        });
        return results;
      }

      // CREATE INDEX CONCURRENTLY IF NOT EXISTS: index_create() skips on a name
      // match without checking indisvalid, so an INVALID index left by a failed
      // earlier attempt is silently kept. An earlier DROP INDEX of the same name
      // in this file removes the leftover first, which makes the form safe.
      if (node.if_not_exists === true && !wasIndexDropped(ctx, node.relation, node.idxname)) {
        const nameToken = extractIndexNameToken(stmt.sql) ?? indexName;
        const safeSql = rewriteBody(stmt.sql, (body) =>
          body.replace(/^(CREATE\s+(?:UNIQUE\s+)?INDEX\s+CONCURRENTLY)\s+IF\s+NOT\s+EXISTS\s+/i, '$1 '));
        const dropTarget = node.relation?.schemaname
          ? `${quoteIfNeeded(node.relation.schemaname)}.${nameToken}`
          : nameToken;
        results.push({
          statement: stmt.sql,
          statementPreview: makePreview(stmt.sql),
          tableName,
          lockMode: LockMode.SHARE_UPDATE_EXCLUSIVE,
          blocks: getBlockedOperations(LockMode.SHARE_UPDATE_EXCLUSIVE),
          risk: RiskLevel.MEDIUM,
          message: `CREATE INDEX CONCURRENTLY IF NOT EXISTS "${indexName}": if an earlier failed concurrent build left an INVALID index with this name, Postgres skips the statement with only a NOTICE (it checks the name, not indisvalid), so the migration succeeds with no usable index`,
          ruleId: 'create-index-concurrent-if-not-exists',
          safeRewrite: {
            description: 'Drop any INVALID leftover first, then create the index without IF NOT EXISTS.',
            steps: [
              `DROP INDEX CONCURRENTLY IF EXISTS ${dropTarget};`,
              safeSql,
              `-- Both statements must run outside a transaction block.`,
              `-- The DROP also removes a VALID index of the same name, which is rebuilt by the CREATE. To keep a valid index instead, check first: SELECT indexrelid::regclass, indisvalid FROM pg_index WHERE NOT indisvalid;`,
            ],
          },
        });
      }
      return results;
    }

    // --- non-concurrent from here ---

    if (kind === 'partitioned') {
      // ON ONLY on a partitioned parent is the documented first step of the safe
      // workflow: catalog-only, no partition is locked or built.
      if (isOnly) return [];
      results.push({
        statement: stmt.sql,
        statementPreview: makePreview(stmt.sql),
        tableName,
        lockMode: LockMode.SHARE,
        blocks: getBlockedOperations(LockMode.SHARE),
        risk: RiskLevel.HIGH,
        message: `CREATE INDEX "${indexName}" on partitioned table "${tableName}": builds the index on every partition under SHARE lock (blocking writes on all of them), and CREATE INDEX CONCURRENTLY is not supported on a partitioned table`,
        ruleId: 'create-index-partitioned-parent',
        safeRewrite: partitionedParentRewrite(tableName ?? 'parent'),
      });
      return results;
    }

    // ON ONLY with an UNKNOWN partitioning state: ONLY only changes behavior on a
    // partitioned table (indexcmds.c DefineIndex honors relation->inh only for a
    // partitioned parent). On an ordinary table it is ignored and this is a full
    // blocking SHARE build, so staying silent would be a false negative. Fail
    // closed: report it, and say it is catalog-only only for a partitioned parent.
    const onlyUnknown = isOnly && kind === 'unknown';

    // Derive safe SQL from original: insert CONCURRENTLY. IF NOT EXISTS is
    // never carried into the rewrite: with CONCURRENTLY it would silently skip an
    // INVALID index left by a failed build (see create-index-concurrent-if-not-exists).
    const safeSql = rewriteBody(stmt.sql, (body) =>
      body.replace(
        /^CREATE\s+(UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?/i,
        (_, unique: string | undefined) => `CREATE ${unique ? 'UNIQUE ' : ''}INDEX CONCURRENTLY `,
      ));

    results.push({
      statement: stmt.sql,
      statementPreview: makePreview(stmt.sql),
      tableName,
      lockMode: LockMode.SHARE,
      blocks: getBlockedOperations(LockMode.SHARE),
      risk: RiskLevel.MEDIUM,
      message: onlyUnknown
        ? `CREATE INDEX "${indexName}" ON ONLY "${tableName}" without CONCURRENTLY: this is catalog-only (safe) only if "${tableName}" is a partitioned parent; pgfence cannot tell from this run, and on an ordinary table ONLY is ignored and the build takes a SHARE lock, blocking all writes on "${tableName}"`
        : `CREATE INDEX "${indexName}" without CONCURRENTLY: acquires SHARE lock, blocking all writes on "${tableName}"`,
      ruleId: 'create-index-not-concurrent',
      safeRewrite: {
        description: 'Use CREATE INDEX CONCURRENTLY to allow reads and writes during index build.',
        steps: [
          safeSql,
          `-- Note: CONCURRENTLY must run outside a transaction block (disable ORM transaction wrappers)`,
          ...(node.idxname != null ? [concurrentIndexRetryNote(extractIndexNameToken(stmt.sql) ?? indexName)] : []),
          ...(kind === 'plain' ? [] : [PARTITIONED_INDEX_NOTE]),
        ],
      },
    });
  }

  if (stmt.nodeType === 'DropStmt') {
    const node = stmt.node as {
      objects: Array<{ List: { items: Array<{ String: { sval: string } }> } }>;
      removeType: string;
      concurrent?: boolean;
      behavior?: string;
    };

    if (node.removeType !== 'OBJECT_INDEX') return [];
    if (node.concurrent === true) return [];

    const indexName = extractDropName(node.objects);

    // DROP INDEX names only the index. Resolve it back to its parent table via
    // the schema snapshot (when available) so size-aware scoring can escalate a
    // drop on an index that belongs to a large table.
    const parentTable = indexName !== '<unknown>'
      ? schemaLookup?.getTableByIndex(indexName) ?? null
      : null;

    // Derive safe SQL from the original statement TEXT, not from the parsed
    // AST's `sval` fields: libpg-query's sval strips quoting and keeps only
    // the last path segment of a schema-qualified name, so reconstructing
    // `DROP INDEX ... ${indexName}` from it would silently drop the schema
    // qualifier and fold a quoted mixed-case/special-character name to a
    // different identifier (see create-index-not-concurrent above for the
    // same reasoning). Instead, insert CONCURRENTLY and IF EXISTS ahead of
    // whatever the author actually wrote for the target, preserving it byte
    // for byte.
    const safeSql = rewriteBody(stmt.sql, (body) =>
      body.replace(/^DROP\s+INDEX\s+(?:IF\s+EXISTS\s+)?/i, 'DROP INDEX CONCURRENTLY IF EXISTS '));

    // PostgreSQL rejects CONCURRENTLY with several indexes or with CASCADE (tablecmds.c RemoveRelations).
    const isCascade = node.behavior === 'DROP_CASCADE';
    const steps = isCascade
      ? [`-- DROP INDEX CONCURRENTLY does not support CASCADE: drop what depends on the index first, then the index.`]
      : node.objects.length > 1
        ? node.objects.map((object) =>
            `DROP INDEX CONCURRENTLY IF EXISTS ${object.List.items.map((item) => sqlIdentifier(item.String.sval)).join('.')};`)
        : [safeSql];

    results.push({
      statement: stmt.sql,
      statementPreview: makePreview(stmt.sql),
      tableName: parentTable?.tableName ?? null,
      lockMode: LockMode.ACCESS_EXCLUSIVE,
      blocks: getBlockedOperations(LockMode.ACCESS_EXCLUSIVE),
      risk: RiskLevel.MEDIUM,
      message: `DROP INDEX "${indexName}" without CONCURRENTLY: acquires ACCESS EXCLUSIVE lock on the index and its table`,
      ruleId: 'drop-index-not-concurrent',
      safeRewrite: {
        description: 'Use DROP INDEX CONCURRENTLY to avoid ACCESS EXCLUSIVE lock',
        steps,
      },
    });
  }

  return results;
}

function extractDropName(
  objects: Array<{ List: { items: Array<{ String: { sval: string } }> } }>,
): string {
  if (!objects || objects.length === 0) return '<unknown>';
  const items = objects[0]?.List?.items;
  if (!items || items.length === 0) return '<unknown>';
  // Last item is the unqualified name
  return items[items.length - 1]?.String?.sval ?? '<unknown>';
}
