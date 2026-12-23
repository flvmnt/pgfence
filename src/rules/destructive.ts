/**
 * Rule: Destructive operation checks
 *
 * Detects:
 * - DROP TABLE (ACCESS EXCLUSIVE, CRITICAL)
 * - DROP COLUMN (ACCESS EXCLUSIVE, HIGH)
 * - DROP DATABASE (CRITICAL)
 * - DROP SCHEMA [CASCADE] (ACCESS EXCLUSIVE, CRITICAL)
 * - TRUNCATE [CASCADE] (ACCESS EXCLUSIVE, CRITICAL)
 * - DELETE without WHERE (ROW EXCLUSIVE, HIGH)
 * - VACUUM FULL (ACCESS EXCLUSIVE, HIGH)
 * - SET LOGGED/UNLOGGED (ACCESS EXCLUSIVE, HIGH) - full table rewrite
 * - SET TABLESPACE (ACCESS EXCLUSIVE, HIGH) - copies the relation's data files
 * - SET ACCESS METHOD (ACCESS EXCLUSIVE, HIGH) - full table rewrite
 * - DROP CONSTRAINT (ACCESS EXCLUSIVE, MEDIUM; LOW when the analysis context shows it is a CHECK added earlier)
 *
 * DROP CONSTRAINT lock: AlterTableGetLockLevel (tablecmds.c, REL_17_STABLE) lists AT_DropConstraint
 * with AccessExclusiveLock ("as DROP INDEX"). For a CHECK, ATExecDropConstraint only deletes the
 * pg_constraint row: no table scan and no rewrite, so the lock is held briefly. pgfence can tell a
 * constraint is a CHECK only from an earlier statement in the same run (the null-proving CHECKs
 * tracked in the analysis context, which includes the helper CHECK of the recommended SET NOT NULL
 * recipe); a bare name could be a foreign key, unique or primary key constraint, so everything else
 * stays MEDIUM.
 */

import type { ParsedStatement } from '../parser.js';
import type { CheckResult } from '../types.js';
import { LockMode, RiskLevel, getBlockedOperations } from '../types.js';
import { makePreview } from '../parser.js';
import { sqlIdentifier, sqlRelation } from '../sql-names.js';
import type { RelationNode } from '../sql-names.js';
import { hasTrueOption } from '../def-elem.js';
import type { DefElemNode } from '../def-elem.js';
import type { AnalysisContext } from '../analysis-context.js';
import { relationContextKey } from '../analysis-context.js';

export function checkDestructive(stmt: ParsedStatement, context?: AnalysisContext): CheckResult[] {
  const results: CheckResult[] = [];

  switch (stmt.nodeType) {
    case 'AlterTableStmt': {
      const alterNode = stmt.node as {
        relation: RelationNode & { relname: string };
        cmds: Array<{ AlterTableCmd: { subtype: string; name?: string } }>;
        objtype?: string;
      };
      const tableName = alterNode.relation?.relname ?? null;
      const tableSql = sqlRelation(alterNode.relation);
      for (const cmd of alterNode.cmds ?? []) {
        const subtype = cmd.AlterTableCmd?.subtype;
        if (subtype === 'AT_SetLogged' || subtype === 'AT_SetUnLogged') {
          const action = subtype === 'AT_SetLogged' ? 'SET LOGGED' : 'SET UNLOGGED';
          results.push({
            statement: stmt.sql,
            statementPreview: makePreview(stmt.sql),
            tableName,
            lockMode: LockMode.ACCESS_EXCLUSIVE,
            blocks: getBlockedOperations(LockMode.ACCESS_EXCLUSIVE),
            risk: RiskLevel.HIGH,
            message: `${action} on "${tableName}": rewrites entire table, acquires ACCESS EXCLUSIVE lock for full duration`,
            ruleId: 'set-logged-unlogged',
            safeRewrite: {
              description: `${action} requires a full table rewrite. Consider the impact on large tables.`,
              steps: [
                `-- SET LOGGED/UNLOGGED rewrites the entire table under ACCESS EXCLUSIVE.`,
                `-- There is no non-blocking alternative. Minimize impact:`,
                `SET lock_timeout = '2s';`,
                `ALTER TABLE ${tableSql} ${action};`,
                `-- Retry in a loop if lock_timeout expires.`,
              ],
            },
          });
        }
        if (subtype === 'AT_SetTableSpace' || subtype === 'AT_SetAccessMethod') {
          const isTablespace = subtype === 'AT_SetTableSpace';
          const target = cmd.AlterTableCmd.name ?? 'DEFAULT';
          const action = isTablespace ? `SET TABLESPACE ${target}` : `SET ACCESS METHOD ${target}`;
          const objectKeyword = alterNode.objtype === 'OBJECT_INDEX'
            ? 'INDEX'
            : alterNode.objtype === 'OBJECT_MATVIEW' ? 'MATERIALIZED VIEW' : 'TABLE';
          results.push({
            statement: stmt.sql,
            statementPreview: makePreview(stmt.sql),
            tableName,
            lockMode: LockMode.ACCESS_EXCLUSIVE,
            blocks: getBlockedOperations(LockMode.ACCESS_EXCLUSIVE),
            risk: RiskLevel.HIGH,
            message: isTablespace
              ? `${action} on "${tableName}": copies every data file of the relation to the new tablespace while holding ACCESS EXCLUSIVE lock`
              : `${action} on "${tableName}": rewrites the entire table while holding ACCESS EXCLUSIVE lock`,
            ruleId: isTablespace ? 'set-tablespace' : 'set-access-method',
            safeRewrite: {
              description: `${isTablespace ? 'SET TABLESPACE' : 'SET ACCESS METHOD'} holds ACCESS EXCLUSIVE for the whole copy. Use an online tool or schedule a maintenance window.`,
              steps: [
                `-- There is no non-blocking form. For large relations use pg_repack (--tablespace for moves)`,
                `-- or run in a maintenance window with a short lock_timeout and retry:`,
                `SET lock_timeout = '2s';`,
                `ALTER ${objectKeyword} ${tableSql} ${action};`,
              ],
            },
          });
        }
        if (subtype === 'AT_DropColumn') {
          const colName = cmd.AlterTableCmd.name ?? '<unknown>';
          results.push({
            statement: stmt.sql,
            statementPreview: makePreview(stmt.sql),
            tableName,
            lockMode: LockMode.ACCESS_EXCLUSIVE,
            blocks: getBlockedOperations(LockMode.ACCESS_EXCLUSIVE),
            risk: RiskLevel.HIGH,
            message: `DROP COLUMN "${colName}" on "${tableName}": acquires ACCESS EXCLUSIVE lock, may break existing clients`,
            ruleId: 'drop-column',
            safeRewrite: {
              description: 'Remove all application references first, then drop in a follow-up migration',
              steps: [
                `-- 1. Stop reading "${colName}" in application code`,
                `-- 2. Deploy the code change and verify in production`,
                `-- 3. Drop the column in a separate migration:`,
                `ALTER TABLE ${tableSql} DROP COLUMN IF EXISTS ${sqlIdentifier(colName)};`,
              ],
            },
          });
        }
        if (subtype === 'AT_DropConstraint') {
          const constraintName = cmd.AlterTableCmd.name ?? '<unknown>';
          const relationKey = relationContextKey(alterNode.relation);
          const knownCheck = relationKey !== null
            && context?.notNullChecks.get(relationKey)?.has(constraintName.toLowerCase()) === true;
          results.push({
            statement: stmt.sql,
            statementPreview: makePreview(stmt.sql),
            tableName,
            lockMode: LockMode.ACCESS_EXCLUSIVE,
            blocks: getBlockedOperations(LockMode.ACCESS_EXCLUSIVE),
            risk: knownCheck ? RiskLevel.LOW : RiskLevel.MEDIUM,
            message: knownCheck
              ? `DROP CONSTRAINT "${constraintName}" on "${tableSql}": drops a CHECK constraint added earlier in this run, a catalog-only change with no table scan or rewrite, but ACCESS EXCLUSIVE queues behind every running transaction. If it is the helper CHECK of a SET NOT NULL recipe whose SET NOT NULL already ran, the column stays protected by NOT NULL`
              : `DROP CONSTRAINT "${constraintName}" on "${tableSql}": acquires ACCESS EXCLUSIVE lock. If it is a foreign key, the referenced table is locked the same way`,
            ruleId: 'drop-constraint',
          });
        }
      }
      break;
    }

    case 'DropStmt': {
      const node = stmt.node as {
        objects: Array<{ List: { items: Array<{ String: { sval: string } }> } }>;
        removeType: string;
        behavior?: string;
      };
      if (node.removeType === 'OBJECT_SCHEMA') {
        const schemaName = extractDropTableName(node.objects);
        const isCascade = node.behavior === 'DROP_CASCADE';
        results.push({
          statement: stmt.sql,
          statementPreview: makePreview(stmt.sql),
          tableName: null,
          lockMode: LockMode.ACCESS_EXCLUSIVE,
          blocks: getBlockedOperations(LockMode.ACCESS_EXCLUSIVE),
          risk: RiskLevel.CRITICAL,
          message: isCascade
            ? `DROP SCHEMA "${schemaName}" CASCADE: drops the schema and ALL objects within it, irreversible data loss`
            : `DROP SCHEMA "${schemaName}": drops the schema, acquires ACCESS EXCLUSIVE lock`,
          ruleId: isCascade ? 'drop-schema-cascade' : 'drop-schema',
        });
        break;
      }
      if (node.removeType !== 'OBJECT_TABLE') break;

      for (const [index, tableName] of extractDropTableNames(node.objects).entries()) {
        const parts = node.objects?.[index]?.List?.items?.map((item) => item.String?.sval).filter(Boolean) ?? [];
        results.push({
          statement: stmt.sql,
          statementPreview: makePreview(stmt.sql),
          tableName,
          lockMode: LockMode.ACCESS_EXCLUSIVE,
          blocks: getBlockedOperations(LockMode.ACCESS_EXCLUSIVE),
          risk: RiskLevel.CRITICAL,
          message: `DROP TABLE "${tableName}": irreversible data loss, acquires ACCESS EXCLUSIVE lock on it and on every table linked to it by a foreign key (or, for a partition, on its parent and the default partition)`,
          ruleId: 'drop-table',
          safeRewrite: {
            description: 'Drop table in a separate release after confirming no references remain',
            steps: [
              `-- 1. Remove all application references to "${tableName}"`,
              `-- 2. Deploy and verify in production`,
              `-- 3. Drop in a follow-up migration after confirmation period`,
              `DROP TABLE IF EXISTS ${parts.length > 0 ? parts.map(sqlIdentifier).join('.') : '<table>'};`,
            ],
          },
        });
      }
      break;
    }

    case 'TruncateStmt': {
      const node = stmt.node as {
        relations: Array<{ RangeVar: RelationNode }>;
        behavior?: string;
      };
      const isCascade = node.behavior === 'DROP_CASCADE';
      const tableNames = node.relations?.map((rel) => rel.RangeVar?.relname ?? null) ?? [null];

      for (const [index, tableName] of tableNames.entries()) {
        const tableSql = sqlRelation(node.relations?.[index]?.RangeVar);
        if (isCascade) {
          results.push({
            statement: stmt.sql,
            statementPreview: makePreview(stmt.sql),
            tableName,
            lockMode: LockMode.ACCESS_EXCLUSIVE,
            blocks: getBlockedOperations(LockMode.ACCESS_EXCLUSIVE),
            risk: RiskLevel.CRITICAL,
            message: `TRUNCATE "${tableName}" CASCADE: deletes all rows in this table AND all referencing tables via foreign keys, acquires ACCESS EXCLUSIVE on all affected tables`,
            ruleId: 'truncate-cascade',
            safeRewrite: {
              description: 'Remove CASCADE and explicitly truncate each table, or use batched DELETE',
              steps: [
                `-- Delete in batches out-of-band, table by table:`,
                `-- DELETE FROM ${tableSql} WHERE ctid IN (SELECT ctid FROM ${tableSql} LIMIT 1000);`,
              ],
            },
          });
        } else {
          results.push({
            statement: stmt.sql,
            statementPreview: makePreview(stmt.sql),
            tableName,
            lockMode: LockMode.ACCESS_EXCLUSIVE,
            blocks: getBlockedOperations(LockMode.ACCESS_EXCLUSIVE),
            risk: RiskLevel.CRITICAL,
            message: `TRUNCATE "${tableName}": deletes all rows, acquires ACCESS EXCLUSIVE lock`,
            ruleId: 'truncate',
            safeRewrite: {
              description: 'Use batched DELETE instead of TRUNCATE for safer data removal',
              steps: [
                `-- Delete in batches out-of-band:`,
                `-- DELETE FROM ${tableSql} WHERE ctid IN (SELECT ctid FROM ${tableSql} LIMIT 1000);`,
              ],
            },
          });
        }
      }
      break;
    }

    case 'DeleteStmt': {
      const node = stmt.node as {
        relation: RelationNode;
        whereClause?: unknown;
      };
      const hasTautologicalWhere = node.whereClause
        ? isAlwaysTrueWhereClause(node.whereClause)
        : false;
      // Flag DELETE when the predicate is absent or provably tautological.
      // Unknown predicates are left alone rather than over-approximated.
      if (node.whereClause && !hasTautologicalWhere) break;

      const tableName = node.relation?.relname ?? null;
      const tableSql = sqlRelation(node.relation);
      results.push({
        statement: stmt.sql,
        statementPreview: makePreview(stmt.sql),
        tableName,
        lockMode: LockMode.ROW_EXCLUSIVE,
        blocks: getBlockedOperations(LockMode.ROW_EXCLUSIVE),
        risk: RiskLevel.HIGH,
        message: hasTautologicalWhere
          ? `DELETE FROM "${tableName}" with a tautological WHERE clause: deletes all rows`
          : `DELETE FROM "${tableName}" without WHERE: deletes all rows`,
        ruleId: 'delete-without-where',
        safeRewrite: {
          description: 'Add a WHERE clause or use batched deletion',
          steps: [
            `-- Delete in batches out-of-band:`,
            `-- DELETE FROM ${tableSql} WHERE ctid IN (SELECT ctid FROM ${tableSql} LIMIT 1000);`,
          ],
        },
      });
      break;
    }

    case 'DropdbStmt': {
      const node = stmt.node as { dbname?: string };
      results.push({
        statement: stmt.sql,
        statementPreview: makePreview(stmt.sql),
        tableName: null,
        lockMode: LockMode.ACCESS_EXCLUSIVE,
        blocks: getBlockedOperations(LockMode.ACCESS_EXCLUSIVE),
        risk: RiskLevel.CRITICAL,
        message: `DROP DATABASE "${node.dbname}": irreversible, destroys the entire database and all its data`,
        ruleId: 'drop-database',
      });
      break;
    }

    case 'VacuumStmt': {
      const node = stmt.node as {
        options?: DefElemNode[];
        rels?: Array<{ VacuumRelation: { relation: { relname: string } } }>;
      };
      const isFull = hasTrueOption(node.options, 'full');
      if (!isFull) break;

      const tableNames = node.rels?.map((rel) => rel.VacuumRelation?.relation?.relname ?? null) ?? [null];
      for (const tableName of tableNames) {
        results.push({
          statement: stmt.sql,
          statementPreview: makePreview(stmt.sql),
          tableName,
          lockMode: LockMode.ACCESS_EXCLUSIVE,
          blocks: getBlockedOperations(LockMode.ACCESS_EXCLUSIVE),
          risk: RiskLevel.HIGH,
          message: `VACUUM FULL "${tableName}": rewrites table, acquires ACCESS EXCLUSIVE lock for entire duration`,
          ruleId: 'vacuum-full',
          safeRewrite: {
            description: 'Use pg_repack instead of VACUUM FULL',
            steps: [
              `-- Use pg_repack (non-blocking alternative):`,
              `-- pg_repack --table ${tableName} --no-superuser-check`,
            ],
          },
        });
      }
      break;
    }
  }

  return results;
}

export function isAlwaysTrueWhereClause(whereClause: unknown): boolean {
  const value = evaluateBooleanExpression(whereClause);
  return value === true;
}

function evaluateBooleanExpression(expr: unknown): boolean | null {
  if (!expr || typeof expr !== 'object') return null;

  const node = expr as Record<string, unknown>;
  if (node.A_Const) {
    return readBooleanConst(node.A_Const) ?? null;
  }

  if (node.NullTest) {
    const nullTest = node.NullTest as {
      nulltesttype?: string;
      arg?: unknown;
    };
    const isNull = readNullConst(nullTest.arg);
    if (isNull === null) return null;
    if (nullTest.nulltesttype === 'IS_NULL') return isNull;
    if (nullTest.nulltesttype === 'IS_NOT_NULL') return !isNull;
    return null;
  }

  if (node.BooleanTest) {
    const booleanTest = node.BooleanTest as {
      booltesttype?: string;
      arg?: unknown;
    };
    const isNull = readNullConst(booleanTest.arg);
    if (isNull === true) {
      switch (booleanTest.booltesttype) {
        case 'IS_TRUE':
        case 'IS_FALSE':
          return false;
        case 'IS_NOT_TRUE':
        case 'IS_NOT_FALSE':
          return true;
        default:
          return null;
      }
    }
    const value = evaluateBooleanExpression(booleanTest.arg);
    if (value === null) return null;
    switch (booleanTest.booltesttype) {
      case 'IS_TRUE':
        return value === true;
      case 'IS_NOT_TRUE':
        return value === false;
      case 'IS_FALSE':
        return value === false;
      case 'IS_NOT_FALSE':
        return value === true;
      default:
        return null;
    }
  }

  if (node.BoolExpr) {
    const boolExpr = node.BoolExpr as { boolop?: string; args?: unknown[] };
    const args = boolExpr.args ?? [];
    if (boolExpr.boolop === 'NOT_EXPR' && args.length === 1) {
      const value = evaluateBooleanExpression(args[0]);
      return value === null ? null : !value;
    }
    if (boolExpr.boolop === 'AND_EXPR') {
      let sawUnknown = false;
      for (const arg of args) {
        const value = evaluateBooleanExpression(arg);
        if (value === false) return false;
        if (value === null) sawUnknown = true;
      }
      return sawUnknown ? null : true;
    }
    if (boolExpr.boolop === 'OR_EXPR') {
      let sawUnknown = false;
      for (const arg of args) {
        const value = evaluateBooleanExpression(arg);
        if (value === true) return true;
        if (value === null) sawUnknown = true;
      }
      return sawUnknown ? null : false;
    }
    return null;
  }

  if (node.A_Expr) {
    const exprNode = node.A_Expr as {
      kind?: string;
      name?: Array<{ String?: { sval?: string } }>;
      lexpr?: unknown;
      rexpr?: unknown;
    };
    const op = exprNode.name?.[0]?.String?.sval;
    if (exprNode.kind === 'AEXPR_OP' && (op === '=' || op === '<>' || op === '!=')) {
      const left = readLiteralValue(exprNode.lexpr);
      const right = readLiteralValue(exprNode.rexpr);
      if (left === null || right === null) return null;
      const equal = left === right;
      return op === '=' ? equal : !equal;
    }
  }

  return null;
}

function readBooleanConst(node: unknown): boolean | null {
  if (!node || typeof node !== 'object') return null;
  const constNode = node as { boolval?: { boolval?: boolean } };
  if (constNode.boolval === undefined) return null;
  return constNode.boolval.boolval === true;
}

function readNullConst(node: unknown): boolean | null {
  if (!node || typeof node !== 'object') return null;
  const constNode = node as {
    A_Const?: {
      boolval?: { boolval?: boolean };
      ival?: { ival?: number };
      sval?: { sval?: string };
      isnull?: boolean;
    };
  };
  if (!constNode.A_Const) return null;
  const value = constNode.A_Const;
  if (value.isnull === true) return true;
  if (value.boolval !== undefined || value.ival !== undefined || value.sval !== undefined) return false;
  return null;
}

function readLiteralValue(node: unknown): string | number | boolean | null {
  if (!node || typeof node !== 'object') return null;
  const constNode = node as {
    A_Const?: {
      boolval?: { boolval?: boolean };
      ival?: { ival?: number };
      sval?: { sval?: string };
    };
  };
  if (!constNode.A_Const) return null;
  const value = constNode.A_Const;
  if (value.boolval !== undefined) return value.boolval.boolval === true;
  if (value.ival?.ival !== undefined) return value.ival.ival;
  if (value.sval?.sval !== undefined) return value.sval.sval;
  return null;
}

function extractDropTableName(
  objects: Array<{ List: { items: Array<{ String: { sval: string } }> } }>,
): string | null {
  return extractDropTableNames(objects)[0] ?? null;
}

function extractDropTableNames(
  objects: Array<{ List: { items: Array<{ String: { sval: string } }> } }>,
): Array<string | null> {
  if (!objects || objects.length === 0) return [null];
  const names = objects.map((object) => {
    const items = object?.List?.items;
    if (!items || items.length === 0) return null;
    return items[items.length - 1]?.String?.sval ?? null;
  });
  return names.length > 0 ? names : [null];
}
