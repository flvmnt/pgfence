/**
 * Rule: Locks on tables that already exist (taken by creating a new one)
 *
 * Detects:
 * - create-table-foreign-key (LOW): CREATE TABLE with REFERENCES, or ALTER TABLE ... ADD FOREIGN KEY on
 *   a table created earlier in the same file. The new table is empty, so nothing is scanned, but
 *   ATAddForeignKeyConstraint() (tablecmds.c, REL_14 to REL_19) opens the referenced table with
 *   ShareRowExclusiveLock: writes to it wait until the migration's transaction ends.
 * - create-table-partition-of (MEDIUM): CREATE TABLE ... PARTITION OF. DefineRelation() (tablecmds.c)
 *   locks the parent with AccessExclusiveLock, and when a default partition exists it locks and
 *   scans that one too.
 *
 * Findings about the new table itself are filtered out because nobody uses it yet. These are
 * findings about the other table, so they are computed separately and never filtered that way.
 */

import type { ParsedStatement } from '../parser.js';
import { makePreview } from '../parser.js';
import type { CheckResult } from '../types.js';
import { LockMode, RiskLevel, getBlockedOperations } from '../types.js';
import { sqlRelation } from '../sql-names.js';
import { terminateStatement } from '../sql-pieces.js';
import type { RelationNode } from '../sql-names.js';

interface ConstraintNode {
  Constraint?: { contype?: string; pktable?: RelationNode };
}

interface ColumnNode {
  ColumnDef?: { constraints?: ConstraintNode[] };
}

function relationName(relation?: RelationNode): string | null {
  if (!relation?.relname) return null;
  return relation.schemaname ? `${relation.schemaname}.${relation.relname}` : relation.relname;
}

function foreignKeyTargets(constraints: ConstraintNode[] | undefined): RelationNode[] {
  return (constraints ?? [])
    .filter((item) => item.Constraint?.contype === 'CONSTR_FOREIGN')
    .map((item) => item.Constraint?.pktable)
    .filter((table): table is RelationNode => table?.relname !== undefined);
}

function elementTargets(elements: Array<ColumnNode & ConstraintNode> | undefined): RelationNode[] {
  return (elements ?? []).flatMap((element) => [
    ...foreignKeyTargets(element.ColumnDef?.constraints),
    ...foreignKeyTargets([element]),
  ]);
}

/** `isNew` answers whether a relation (as written, schema-qualified or not) was created earlier in this file. */
export function checkNewTableReferences(
  stmt: ParsedStatement,
  isNew: (relationKey: string) => boolean,
  isEmpty: (relationKey: string) => boolean = isNew,
): CheckResult[] {
  if (stmt.nodeType !== 'CreateStmt' && stmt.nodeType !== 'AlterTableStmt') return [];
  const node = stmt.node as {
    relation?: RelationNode & { relpersistence?: string };
    tableElts?: Array<ColumnNode & ConstraintNode>;
    partbound?: { is_default?: boolean };
    partspec?: unknown;
    options?: unknown[];
    inhRelations?: Array<{ RangeVar?: RelationNode }>;
    cmds?: Array<{ AlterTableCmd?: { subtype?: string; def?: ColumnNode & ConstraintNode & { PartitionCmd?: { name?: RelationNode } } } }>;
  };
  const tableKey = relationName(node.relation);
  if (!tableKey) return [];

  // Attaching a table this file created scans nothing in it, so the attach-partition finding about the
  // partition is filtered out. The parent and its default partition are still in use.
  const attached = relationName(node.cmds?.find((cmd) => cmd.AlterTableCmd?.subtype === 'AT_AttachPartition')?.AlterTableCmd?.def?.PartitionCmd?.name);
  if (attached && isEmpty(attached) && !isNew(tableKey)) {
    return [{
      statement: stmt.sql,
      statementPreview: makePreview(stmt.sql),
      tableName: tableKey,
      affectedTableNames: [tableKey],
      lockMode: LockMode.SHARE_UPDATE_EXCLUSIVE,
      blocks: getBlockedOperations(LockMode.SHARE_UPDATE_EXCLUSIVE),
      risk: RiskLevel.LOW,
      message: `ATTACH PARTITION "${attached}" to "${tableKey}": the partition is new and empty, and "${tableKey}" keeps serving reads and writes (SHARE UPDATE EXCLUSIVE, PG12+). A default partition, if there is one, is locked with ACCESS EXCLUSIVE and scanned`,
      ruleId: 'attach-partition',
      appliesToNewTables: true,
    }];
  }

  let targets: RelationNode[];
  if (stmt.nodeType === 'CreateStmt') {
    targets = elementTargets(node.tableElts);
  } else {
    if (!isNew(tableKey)) return [];
    targets = elementTargets(
      (node.cmds ?? [])
        .map((cmd) => cmd.AlterTableCmd)
        .filter((cmd) => cmd?.subtype === 'AT_AddConstraint' || cmd?.subtype === 'AT_AddColumn')
        .map((cmd) => cmd?.def ?? {}),
    );
  }

  const results: CheckResult[] = [];
  const seen = new Set<string>();
  for (const target of targets) {
    const key = relationName(target);
    if (!key || key === tableKey || seen.has(key) || isNew(key)) continue;
    seen.add(key);
    results.push({
      statement: stmt.sql,
      statementPreview: makePreview(stmt.sql),
      tableName: key,
      affectedTableNames: [key],
      lockMode: LockMode.SHARE_ROW_EXCLUSIVE,
      blocks: getBlockedOperations(LockMode.SHARE_ROW_EXCLUSIVE),
      risk: RiskLevel.LOW,
      message: `Foreign key from new table "${tableKey}" to "${key}": takes SHARE ROW EXCLUSIVE on "${key}". The new table is empty, so there is nothing to scan, but writes to "${key}" wait until this transaction ends`,
      ruleId: 'create-table-foreign-key',
      appliesToNewTables: true,
      safeRewrite: {
        description: 'Safe when the transaction is short: set lock_timeout and keep backfills and index builds out of it',
        steps: [
          `SET lock_timeout = '2s';`,
          terminateStatement(stmt.sql),
          `-- Commit right after creating the table; load data into it in a later transaction.`,
        ],
      },
    });
  }

  const parent = node.partbound !== undefined ? node.inhRelations?.[0]?.RangeVar : undefined;
  const parentKey = relationName(parent);
  if (parentKey && !isNew(parentKey)) {
    const partition = sqlRelation(node.relation);
    results.push({
      statement: stmt.sql,
      statementPreview: makePreview(stmt.sql),
      tableName: parentKey,
      affectedTableNames: [parentKey],
      lockMode: LockMode.ACCESS_EXCLUSIVE,
      blocks: getBlockedOperations(LockMode.ACCESS_EXCLUSIVE),
      risk: RiskLevel.MEDIUM,
      message: `CREATE TABLE "${tableKey}" PARTITION OF "${parentKey}": takes ACCESS EXCLUSIVE on "${parentKey}", blocking reads and writes on the whole partitioned table. If it has a default partition, that one is locked and scanned too`,
      ruleId: 'create-table-partition-of',
      appliesToNewTables: true,
      safeRewrite: {
        description: 'Create the table on its own, then attach it: ATTACH PARTITION takes only SHARE UPDATE EXCLUSIVE on the parent (PG12+)',
        steps: [
          `CREATE TABLE ${partition} (LIKE ${sqlRelation(parent)} INCLUDING DEFAULTS INCLUDING CONSTRAINTS);`,
          `ALTER TABLE ${sqlRelation(parent)} ATTACH PARTITION ${partition} ${node.partbound?.is_default === true ? 'DEFAULT' : 'FOR VALUES <bounds>'};`,
          ...(node.partspec || node.options?.length || node.tableElts?.length
            ? ['-- Give the new table <the column options, storage options and PARTITION BY of the original statement>.']
            : []),
          `-- With a default partition, first give it a validated CHECK that excludes the new bounds, or ATTACH scans it under ACCESS EXCLUSIVE.`,
        ],
      },
    });
  }
  return results;
}
