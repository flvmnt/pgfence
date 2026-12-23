/**
 * Rule: REINDEX (non-concurrent)
 *
 * Detects:
 * - REINDEX TABLE without CONCURRENTLY: HIGH risk, SHARE lock on table (ACCESS EXCLUSIVE on each index internally)
 * - REINDEX INDEX without CONCURRENTLY: HIGH risk, ACCESS EXCLUSIVE
 * - REINDEX SCHEMA/DATABASE without CONCURRENTLY: CRITICAL risk, ACCESS EXCLUSIVE
 * - REINDEX CONCURRENTLY: safe (no check emitted)
 */

import type { ParsedStatement } from '../parser.js';
import type { CheckResult } from '../types.js';
import { LockMode, RiskLevel, getBlockedOperations } from '../types.js';
import { makePreview } from '../parser.js';
import { sqlIdentifier, sqlRelation } from '../sql-names.js';
import { hasTrueOption } from '../def-elem.js';
import type { DefElemNode } from '../def-elem.js';

export function checkReindex(stmt: ParsedStatement, minPostgresVersion = 14): CheckResult[] {
  if (stmt.nodeType !== 'ReindexStmt') return [];

  const node = stmt.node as {
    kind: string;
    relation?: { schemaname?: string; relname: string };
    name?: string;
    params?: DefElemNode[];
  };

  if (hasTrueOption(node.params, 'concurrently')) return [];

  const kindMap: Record<string, string> = {
    REINDEX_OBJECT_TABLE: 'TABLE',
    REINDEX_OBJECT_INDEX: 'INDEX',
    REINDEX_OBJECT_SCHEMA: 'SCHEMA',
    REINDEX_OBJECT_DATABASE: 'DATABASE',
    REINDEX_OBJECT_SYSTEM: 'SYSTEM',
  };
  const kindLabel = kindMap[node.kind] ?? node.kind;
  const targetName = node.relation?.relname ?? node.name ?? '<unknown>';
  const tableName = node.relation?.relname ?? null;
  const targetSql = node.relation ? sqlRelation(node.relation) : node.name ? sqlIdentifier(node.name) : '<name>';
  // REINDEX SYSTEM CONCURRENTLY is always rejected (indexcmds.c: "cannot reindex system catalogs concurrently").
  const isSystem = node.kind === 'REINDEX_OBJECT_SYSTEM';
  const supportsConcurrentReindex = minPostgresVersion >= 12;

  const isWide = node.kind === 'REINDEX_OBJECT_SCHEMA' || node.kind === 'REINDEX_OBJECT_DATABASE' || node.kind === 'REINDEX_OBJECT_SYSTEM';

  // REINDEX TABLE takes ShareLock on the table (blocks writes, not reads)
  // but ACCESS EXCLUSIVE on each index. REINDEX INDEX takes ACCESS EXCLUSIVE on the index itself.
  // Planning any query on the table opens every one of its indexes, so in practice reads wait too
  // (sql-reindex.html, Notes: "blocks virtually any queries except for certain prepared queries").
  const isTable = node.kind === 'REINDEX_OBJECT_TABLE';
  const lockMode = isTable ? LockMode.SHARE : LockMode.ACCESS_EXCLUSIVE;

  return [{
    statement: stmt.sql,
    statementPreview: makePreview(stmt.sql),
    tableName,
    lockMode,
    blocks: { ...getBlockedOperations(lockMode), reads: true },
    risk: isWide ? RiskLevel.CRITICAL : RiskLevel.HIGH,
    message: isWide
      ? `REINDEX ${kindLabel} "${targetName}": acquires ACCESS EXCLUSIVE lock on every index in the ${kindLabel.toLowerCase()}, blocking all reads and writes`
      : isTable
        ? `REINDEX ${kindLabel} "${targetName}": acquires SHARE lock on the table and ACCESS EXCLUSIVE on each index. Writes wait, and so does nearly every read, because planning a query locks all indexes of the table`
        : `REINDEX ${kindLabel} "${targetName}": acquires ACCESS EXCLUSIVE lock on the index and SHARE on its table. Writes wait, and so does nearly every read of the table, not only those that use this index`,
    ruleId: 'reindex-non-concurrent',
    safeRewrite: isSystem
      ? {
          description: 'System catalogs cannot be reindexed concurrently. Do this in a maintenance window, not in a migration',
          steps: [`-- Rebuild your own tables with REINDEX TABLE CONCURRENTLY (PG12+), one at a time.`],
        }
      : supportsConcurrentReindex
        ? {
            description: 'Use REINDEX CONCURRENTLY (PG12+) to keep reads and writes running',
            steps: [
              `REINDEX ${kindLabel} CONCURRENTLY ${targetSql};`,
              '-- Note: REINDEX CONCURRENTLY must run outside a transaction block',
            ],
          }
        : {
            description: 'Upgrade to PG12+ before using REINDEX CONCURRENTLY to avoid ACCESS EXCLUSIVE lock',
            steps: [
              '-- REINDEX CONCURRENTLY requires Postgres 12+.',
              `-- After upgrading to PG12+, run REINDEX ${kindLabel} CONCURRENTLY ${targetSql} outside a transaction block.`,
            ],
          },
  }];
}
