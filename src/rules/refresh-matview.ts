/**
 * Rule: REFRESH MATERIALIZED VIEW
 *
 * Detects:
 * - REFRESH MATERIALIZED VIEW (non-concurrent): HIGH risk, ACCESS EXCLUSIVE
 * - REFRESH MATERIALIZED VIEW CONCURRENTLY: LOW risk, EXCLUSIVE (allows reads, blocks writes and DDL)
 */

import type { ParsedStatement } from '../parser.js';
import type { CheckResult } from '../types.js';
import { LockMode, RiskLevel, getBlockedOperations } from '../types.js';
import { makePreview } from '../parser.js';
import { sqlRelation } from '../sql-names.js';

export function checkRefreshMatView(stmt: ParsedStatement): CheckResult[] {
  if (stmt.nodeType !== 'RefreshMatViewStmt') return [];

  const node = stmt.node as {
    relation: { schemaname?: string; relname: string };
    concurrent?: boolean;
    skipData?: boolean;
  };

  const viewName = node.relation?.relname ?? '<unknown>';
  const viewSql = sqlRelation(node.relation);

  if (node.concurrent === true) {
    return [{
      statement: stmt.sql,
      statementPreview: makePreview(stmt.sql),
      tableName: viewName,
      lockMode: LockMode.EXCLUSIVE,
      blocks: getBlockedOperations(LockMode.EXCLUSIVE),
      risk: RiskLevel.LOW,
      message: `REFRESH MATERIALIZED VIEW CONCURRENTLY "${viewName}" -- acquires EXCLUSIVE lock (allows reads, blocks writes and DDL)`,
      ruleId: 'refresh-matview-concurrent',
    }];
  }

  return [{
    statement: stmt.sql,
    statementPreview: makePreview(stmt.sql),
    tableName: viewName,
    lockMode: LockMode.ACCESS_EXCLUSIVE,
    blocks: getBlockedOperations(LockMode.ACCESS_EXCLUSIVE),
    risk: node.skipData ? RiskLevel.MEDIUM : RiskLevel.HIGH,
    message: node.skipData
      ? `REFRESH MATERIALIZED VIEW "${viewName}" WITH NO DATA: acquires ACCESS EXCLUSIVE lock (brief, truncates without repopulating)`
      : `REFRESH MATERIALIZED VIEW "${viewName}": acquires ACCESS EXCLUSIVE lock, blocking all reads and writes for the entire refresh duration`,
    ruleId: 'refresh-matview-blocking',
    safeRewrite: node.skipData ? undefined : {
      description: 'Use CONCURRENTLY to allow reads during refresh (requires a unique index on the materialized view)',
      steps: [
        `-- 1. Ensure a unique index exists on the materialized view:`,
        `-- CREATE UNIQUE INDEX ON ${viewSql} (...);`,
        `-- 2. Refresh concurrently:`,
        `REFRESH MATERIALIZED VIEW CONCURRENTLY ${viewSql};`,
        `-- Note: CONCURRENTLY takes an EXCLUSIVE lock (blocks writes, allows reads)`,
      ],
    },
  }];
}
