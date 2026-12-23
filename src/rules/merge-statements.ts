/**
 * Rule: MERGE statements
 *
 * Detects:
 * - MERGE ... WHEN MATCHED THEN DELETE with an unconditional clause and an always-true ON condition
 *   (HIGH, ROW EXCLUSIVE): the MERGE equivalent of DELETE without WHERE, reported under the
 *   existing delete-without-where rule id so disabling or ignoring that rule covers it too.
 *
 * The matching UPDATE case (an unconditional WHEN MATCHED THEN UPDATE with an always-true ON
 * condition) is reported by the update-in-migration policy, like UPDATE without WHERE.
 *
 * A MERGE whose ON condition joins real columns (ON t.id = s.id) is deliberately not flagged, for
 * the same reason DELETE ... USING and UPDATE ... FROM with a join predicate are not: the join is
 * the predicate. WHEN NOT MATCHED BY SOURCE ... THEN DELETE (PG17+) is not flagged either, because
 * the rows it deletes depend on the source data.
 *
 * Citations: https://www.postgresql.org/docs/current/sql-merge.html (the first WHEN clause that
 * evaluates to true is executed, and an unconditional clause is the last reachable clause of its
 * kind), explicit-locking.html (MERGE takes ROW EXCLUSIVE on the target like INSERT/UPDATE/DELETE).
 */

import type { ParsedStatement } from '../parser.js';
import type { CheckResult } from '../types.js';
import { LockMode, RiskLevel, getBlockedOperations } from '../types.js';
import { makePreview } from '../parser.js';
import { sqlRelation } from '../sql-names.js';
import { isAlwaysTrueWhereClause } from './destructive.js';

export interface MergeWhenClauseNode {
  MergeWhenClause?: {
    matchKind?: string;
    commandType?: string;
    condition?: unknown;
  };
}

export interface MergeNode {
  relation?: { relname?: string };
  joinCondition?: unknown;
  mergeWhenClauses?: MergeWhenClauseNode[];
}

/**
 * The command of the FIRST WHEN MATCHED clause when that clause has no AND condition, else null.
 * Because the first true clause wins, a conditional MATCHED clause ahead of it narrows what the
 * unconditional one can touch, so only the leading clause counts as "applies to every match".
 */
export function unconditionalMatchedCommand(node: MergeNode): string | null {
  const first = (node.mergeWhenClauses ?? [])
    .map((entry) => entry.MergeWhenClause)
    .find((clause) => clause?.matchKind === 'MERGE_WHEN_MATCHED');
  if (!first || first.condition !== undefined) return null;
  return first.commandType ?? null;
}

export function mergeJoinIsTautology(node: MergeNode): boolean {
  return node.joinCondition !== undefined && isAlwaysTrueWhereClause(node.joinCondition);
}

export function checkMerge(stmt: ParsedStatement): CheckResult[] {
  if (stmt.nodeType !== 'MergeStmt') return [];
  const node = stmt.node as MergeNode;

  if (unconditionalMatchedCommand(node) !== 'CMD_DELETE' || !mergeJoinIsTautology(node)) return [];

  const tableName = node.relation?.relname ?? null;
  return [{
    statement: stmt.sql,
    statementPreview: makePreview(stmt.sql),
    tableName,
    lockMode: LockMode.ROW_EXCLUSIVE,
    blocks: getBlockedOperations(LockMode.ROW_EXCLUSIVE),
    risk: RiskLevel.HIGH,
    message: `MERGE INTO "${tableName}" with an always-true ON condition and an unconditional WHEN MATCHED THEN DELETE: deletes every row of the table that has a source row, the same as DELETE without WHERE`,
    ruleId: 'delete-without-where',
    safeRewrite: {
      description: 'Join on real key columns, add an AND condition to the WHEN MATCHED clause, or use batched deletion',
      steps: [
        `-- Match on the key columns instead of a constant ON condition:`,
        `-- MERGE INTO ${sqlRelation(node.relation)} t USING <source> s ON t.id = s.id WHEN MATCHED THEN DELETE;`,
        `-- Or delete in batches out-of-band:`,
        `-- DELETE FROM ${sqlRelation(node.relation)} WHERE ctid IN (SELECT ctid FROM ${sqlRelation(node.relation)} LIMIT 1000);`,
      ],
    },
  }];
}
