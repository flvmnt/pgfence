/**
 * Rule: Lock held across long operation
 *
 * Detects:
 * - ACCESS EXCLUSIVE or SHARE ROW EXCLUSIVE lock taken by a statement (even a
 *   metadata-only one such as a fast-default ADD COLUMN) followed, in the same
 *   transaction, by a long-running statement: UPDATE/DELETE backfill,
 *   INSERT ... SELECT, CREATE INDEX, VALIDATE CONSTRAINT, REINDEX, REFRESH
 *   MATERIALIZED VIEW, CREATE TABLE AS, MERGE, COPY FROM, or a DO block that
 *   modifies data.
 *
 * Why: table locks are held until the end of the transaction, not the end of
 * the statement (PostgreSQL docs, explicit-locking.html: "Once acquired, a lock
 * is normally held until the end of the transaction"). A brief ACCESS EXCLUSIVE
 * ADD COLUMN is therefore held for the whole backfill that follows it, blocking
 * every read and write on the table for that time.
 *
 * Lock modes follow AlterTableGetLockLevel() in src/backend/commands/tablecmds.c
 * (REL_17_STABLE): most ALTER TABLE subcommands, including ADD COLUMN, SET/DROP
 * NOT NULL, SET DEFAULT, DROP COLUMN, ALTER COLUMN TYPE and ADD CONSTRAINT
 * (other than FOREIGN KEY) take ACCESS EXCLUSIVE; ADD FOREIGN KEY and
 * ENABLE/DISABLE TRIGGER take SHARE ROW EXCLUSIVE. Weaker locks (VALIDATE
 * CONSTRAINT, SET STATISTICS, ATTACH PARTITION: SHARE UPDATE EXCLUSIVE) are not
 * tracked.
 *
 * "Same transaction" means an explicit BEGIN ... COMMIT, or a migration runner
 * that wraps the whole file in one transaction (autoCommit === false, Drizzle,
 * Kysely, or Prisma before 7.4; see prisma-version.ts). A table
 * created earlier in the same file has no readers or writers yet, so a lock on
 * it is not reported, and UPDATE/DELETE/CREATE INDEX on such a table is not
 * counted as a long operation (it works on an empty table).
 */

import type { ParsedStatement } from '../parser.js';
import { makePreview } from '../parser.js';
import type { CheckResult } from '../types.js';
import { LockMode, RiskLevel, getBlockedOperations } from '../types.js';
import { createTransactionState, processTransactionStmt } from '../transaction-state.js';
import { getStatementTableKey } from '../table-ref.js';
import type { ImplicitTransaction } from '../prisma-version.js';

export const LOCK_HELD_RULE_ID = 'lock-held-across-long-operation';

export interface LockHeldOptions {
  /** true: the migration runs outside a transaction. false: wrapped in one. undefined: unknown. */
  autoCommit?: boolean;
  /**
   * The runner wraps the whole file in one transaction although the file has no
   * BEGIN: 'prisma-legacy' (Prisma before 7.4) or 'runner' (Drizzle, Kysely).
   * Resolved by resolveImplicitTransaction() in prisma-version.ts, the single
   * source for this decision.
   */
  implicitTransaction?: ImplicitTransaction;
}

export interface LockHeldFinding {
  check: CheckResult;
  /** Index (in the statement list) of the long operation the finding attaches to. */
  statementIndex: number;
}

interface HeldLock {
  tableName: string;
  tableKey: string | null;
  lockMode: LockMode;
  stmt: ParsedStatement;
  action: string;
}

// ALTER TABLE subcommands that take ACCESS EXCLUSIVE (AlterTableGetLockLevel).
const ACCESS_EXCLUSIVE_SUBTYPES = new Set([
  'AT_AddColumn', 'AT_DropColumn', 'AT_AlterColumnType', 'AT_SetNotNull', 'AT_DropNotNull',
  'AT_ColumnDefault', 'AT_CookedColumnDefault', 'AT_DropConstraint', 'AT_AlterConstraint',
  'AT_AddIndexConstraint', 'AT_ReplicaIdentity', 'AT_SetStorage', 'AT_SetCompression',
  'AT_SetAccessMethod', 'AT_SetTableSpace', 'AT_SetLogged', 'AT_SetUnLogged', 'AT_ChangeOwner',
  'AT_EnableRowSecurity', 'AT_DisableRowSecurity', 'AT_ForceRowSecurity', 'AT_NoForceRowSecurity',
  'AT_AddIdentity', 'AT_DropIdentity', 'AT_SetIdentity', 'AT_SetExpression', 'AT_DropExpression',
  'AT_AddInherit', 'AT_DropInherit', 'AT_AddOf', 'AT_DropOf',
  'AT_EnableRule', 'AT_DisableRule', 'AT_EnableAlwaysRule', 'AT_EnableReplicaRule',
]);

const SHARE_ROW_EXCLUSIVE_SUBTYPES = new Set([
  'AT_EnableTrig', 'AT_EnableAlwaysTrig', 'AT_EnableReplicaTrig', 'AT_EnableTrigAll', 'AT_EnableTrigUser',
  'AT_DisableTrig', 'AT_DisableTrigAll', 'AT_DisableTrigUser',
]);

const LOCK_RANK: Record<string, number> = {
  [LockMode.SHARE_ROW_EXCLUSIVE]: 1,
  [LockMode.ACCESS_EXCLUSIVE]: 2,
};

interface AlterCmdNode {
  AlterTableCmd?: {
    subtype?: string;
    def?: {
      Constraint?: { contype?: string };
      PartitionCmd?: { concurrent?: boolean };
    };
  };
}

function relationName(relation?: { relname?: string }): string | null {
  return relation?.relname ?? null;
}

function describeAlterSubtype(subtype: string): string {
  switch (subtype) {
    case 'AT_AddColumn': return 'ADD COLUMN';
    case 'AT_DropColumn': return 'DROP COLUMN';
    case 'AT_AlterColumnType': return 'ALTER COLUMN TYPE';
    case 'AT_SetNotNull': return 'SET NOT NULL';
    case 'AT_DropNotNull': return 'DROP NOT NULL';
    case 'AT_ColumnDefault': return 'SET/DROP DEFAULT';
    case 'AT_DropConstraint': return 'DROP CONSTRAINT';
    case 'AT_AddConstraint': return 'ADD CONSTRAINT';
    case 'AT_AddIndexConstraint': return 'ADD CONSTRAINT USING INDEX';
    default: return subtype.replace(/^AT_/, '').replace(/([a-z])([A-Z])/g, '$1 $2').toUpperCase();
  }
}

/** The strong table lock a statement takes, if it is one this rule tracks. */
function strongLockOf(stmt: ParsedStatement): { tableName: string; lockMode: LockMode; action: string } | null {
  switch (stmt.nodeType) {
    case 'AlterTableStmt': {
      const node = stmt.node as { relation?: { relname?: string }; cmds?: AlterCmdNode[]; objtype?: string };
      if (node.objtype !== undefined && node.objtype !== 'OBJECT_TABLE') return null;
      const tableName = relationName(node.relation);
      if (!tableName) return null;
      let best: { lockMode: LockMode; action: string } | null = null;
      for (const cmd of node.cmds ?? []) {
        const c = cmd.AlterTableCmd;
        if (!c?.subtype) continue;
        let lockMode: LockMode | null = null;
        if (c.subtype === 'AT_AddConstraint') {
          lockMode = c.def?.Constraint?.contype === 'CONSTR_FOREIGN'
            ? LockMode.SHARE_ROW_EXCLUSIVE
            : LockMode.ACCESS_EXCLUSIVE;
        } else if (c.subtype === 'AT_DetachPartition') {
          lockMode = c.def?.PartitionCmd?.concurrent === true ? null : LockMode.ACCESS_EXCLUSIVE;
        } else if (ACCESS_EXCLUSIVE_SUBTYPES.has(c.subtype)) {
          lockMode = LockMode.ACCESS_EXCLUSIVE;
        } else if (SHARE_ROW_EXCLUSIVE_SUBTYPES.has(c.subtype)) {
          lockMode = LockMode.SHARE_ROW_EXCLUSIVE;
        }
        if (lockMode && (!best || LOCK_RANK[lockMode] > LOCK_RANK[best.lockMode])) {
          best = { lockMode, action: describeAlterSubtype(c.subtype) };
        }
      }
      return best ? { tableName, ...best } : null;
    }
    case 'DropStmt': {
      const node = stmt.node as { removeType?: string; objects?: unknown[] };
      if (node.removeType !== 'OBJECT_TABLE') return null;
      const first = node.objects?.[0] as { List?: { items?: Array<{ String?: { sval?: string } }> } } | undefined;
      const items = first?.List?.items;
      const tableName = items && items.length > 0 ? items[items.length - 1].String?.sval ?? null : null;
      return tableName ? { tableName, lockMode: LockMode.ACCESS_EXCLUSIVE, action: 'DROP TABLE' } : null;
    }
    case 'TruncateStmt': {
      const node = stmt.node as { relations?: Array<{ RangeVar?: { relname?: string } }> };
      const tableName = relationName(node.relations?.[0]?.RangeVar);
      return tableName ? { tableName, lockMode: LockMode.ACCESS_EXCLUSIVE, action: 'TRUNCATE' } : null;
    }
    case 'RenameStmt': {
      const node = stmt.node as { renameType?: string; relation?: { relname?: string } };
      if (node.renameType !== 'OBJECT_TABLE' && node.renameType !== 'OBJECT_COLUMN') return null;
      const tableName = relationName(node.relation);
      return tableName
        ? { tableName, lockMode: LockMode.ACCESS_EXCLUSIVE, action: node.renameType === 'OBJECT_TABLE' ? 'RENAME TABLE' : 'RENAME COLUMN' }
        : null;
    }
    case 'CreateTrigStmt': {
      const node = stmt.node as { relation?: { relname?: string } };
      const tableName = relationName(node.relation);
      return tableName ? { tableName, lockMode: LockMode.SHARE_ROW_EXCLUSIVE, action: 'CREATE TRIGGER' } : null;
    }
    default:
      return null;
  }
}

// A DO block that modifies data or builds indexes (as opposed to idempotent
// CREATE TYPE / IF NOT EXISTS guards).
const DO_BLOCK_LONG_WORK =
  /\b(?:UPDATE\s+(?:ONLY\s+)?[\w".]+(?:\s+(?:AS\s+)?\w+)?\s+SET\b|DELETE\s+FROM\b|INSERT\s+INTO\b|LOOP\b|CREATE\s+(?:UNIQUE\s+)?INDEX\b|VALIDATE\s+CONSTRAINT\b)/i;

/** A short description of the statement if it is a long-running operation. */
function longOperationOf(stmt: ParsedStatement): string | null {
  switch (stmt.nodeType) {
    case 'UpdateStmt': {
      const node = stmt.node as { relation?: { relname?: string } };
      return `UPDATE on "${node.relation?.relname ?? '<table>'}"`;
    }
    case 'DeleteStmt': {
      const node = stmt.node as { relation?: { relname?: string } };
      return `DELETE on "${node.relation?.relname ?? '<table>'}"`;
    }
    case 'MergeStmt': {
      const node = stmt.node as { relation?: { relname?: string } };
      return `MERGE on "${node.relation?.relname ?? '<table>'}"`;
    }
    case 'InsertStmt': {
      const node = stmt.node as {
        relation?: { relname?: string };
        selectStmt?: { SelectStmt?: { valuesLists?: unknown[]; fromClause?: unknown[] } };
      };
      const select = node.selectStmt?.SelectStmt;
      // INSERT ... VALUES and constant SELECTs are short; INSERT ... SELECT ... FROM reads a table.
      if (!select || select.valuesLists || !select.fromClause || select.fromClause.length === 0) return null;
      return `INSERT ... SELECT into "${node.relation?.relname ?? '<table>'}"`;
    }
    case 'CopyStmt': {
      const node = stmt.node as { is_from?: boolean; relation?: { relname?: string } };
      return node.is_from === true ? `COPY FROM into "${node.relation?.relname ?? '<table>'}"` : null;
    }
    case 'IndexStmt': {
      const node = stmt.node as { relation?: { relname?: string }; idxname?: string };
      return `CREATE INDEX${node.idxname ? ` "${node.idxname}"` : ''} on "${node.relation?.relname ?? '<table>'}"`;
    }
    case 'ReindexStmt':
      return 'REINDEX';
    case 'RefreshMatViewStmt': {
      const node = stmt.node as { relation?: { relname?: string } };
      return `REFRESH MATERIALIZED VIEW "${node.relation?.relname ?? '<view>'}"`;
    }
    case 'CreateTableAsStmt':
      return 'CREATE TABLE AS / SELECT INTO';
    case 'DoStmt':
      return DO_BLOCK_LONG_WORK.test(stmt.sql) ? 'a DO block that modifies data' : null;
    case 'AlterTableStmt': {
      const node = stmt.node as { relation?: { relname?: string }; cmds?: AlterCmdNode[] };
      const validates = (node.cmds ?? []).some((cmd) => cmd.AlterTableCmd?.subtype === 'AT_ValidateConstraint');
      return validates ? `VALIDATE CONSTRAINT on "${node.relation?.relname ?? '<table>'}"` : null;
    }
    default:
      return null;
  }
}

function isIgnored(stmt: ParsedStatement): boolean {
  return stmt.ignoredRules?.includes('*') === true || stmt.ignoredRules?.includes(LOCK_HELD_RULE_ID) === true;
}

function isCreatedHere(key: string | null, tableName: string, createdKeys: Set<string>): boolean {
  if (key && createdKeys.has(key)) return true;
  // app.users and audit.users are different tables: only an unqualified reference may match by name.
  if (key?.includes('.')) return false;
  const bare = tableName.toLowerCase();
  for (const created of createdKeys) {
    if (created === bare || created.endsWith(`.${bare}`)) return true;
  }
  return false;
}

function sameTable(a: HeldLock, createdKeys: Set<string>): boolean {
  return isCreatedHere(a.tableKey, a.tableName, createdKeys);
}

// Statements that are only as long as the table they read or write is large.
const SIZE_BOUND_NODE_TYPES = new Set(['UpdateStmt', 'DeleteStmt', 'MergeStmt', 'CopyStmt', 'IndexStmt']);

/** UPDATE/DELETE/CREATE INDEX/... on a table this file created is working on an empty table. */
function targetsCreatedTable(stmt: ParsedStatement, createdKeys: Set<string>): boolean {
  if (!SIZE_BOUND_NODE_TYPES.has(stmt.nodeType)) return false;
  const relation = (stmt.node as { relation?: { relname?: string } }).relation;
  if (!relation?.relname) return false;
  return isCreatedHere(getStatementTableKey(stmt), relation.relname, createdKeys);
}

function buildCheck(
  held: HeldLock[],
  longStmt: ParsedStatement,
  longDescription: string,
  transaction: 'explicit' | ImplicitTransaction,
): CheckResult {
  const first = held[0];
  const tables = [...new Set(held.map((h) => `"${h.tableName}"`))];
  const lockList = held
    .map((h) => `${h.action} on "${h.tableName}" (${h.lockMode})`)
    .join('; ');
  const where = transaction === 'explicit'
    ? 'the same transaction'
    : transaction === 'prisma-legacy'
      ? 'the same transaction (Prisma versions before 7.4 run each migration file in one transaction)'
      : 'the same transaction (the migration runs in a single transaction)';
  const strongest = held.some((h) => h.lockMode === LockMode.ACCESS_EXCLUSIVE)
    ? LockMode.ACCESS_EXCLUSIVE
    : LockMode.SHARE_ROW_EXCLUSIVE;
  const blocked = strongest === LockMode.ACCESS_EXCLUSIVE ? 'all reads and writes' : 'writes';

  const lockSteps = held.map((h) => `${makePreview(h.stmt.sql, Number.POSITIVE_INFINITY)};`);
  return {
    statement: longStmt.sql,
    statementPreview: makePreview(longStmt.sql),
    tableName: first.tableName,
    affectedTableNames: held.slice(1).map((h) => h.tableName),
    lockMode: strongest,
    blocks: getBlockedOperations(strongest),
    risk: RiskLevel.HIGH,
    message:
      `${lockList} is followed in ${where} by ${longDescription}: the lock is held until the transaction commits, ` +
      `so ${blocked} on ${tables.join(', ')} stay blocked for the whole duration of the long operation`,
    ruleId: LOCK_HELD_RULE_ID,
    // The held lock is the problem even on a table that was never written to in this file.
    appliesToNewTables: true,
    safeRewrite: {
      description: 'Commit the lock-taking statement before the long operation: split them into separate migrations',
      steps: [
        `-- Migration 1 (short, run with SET lock_timeout = '2s'): the lock-taking statement(s) only`,
        ...lockSteps,
        `-- Migration 2 (separate transaction, or an out-of-band job): ${longDescription}`,
        ...(transaction === 'prisma-legacy'
          ? [`-- Or upgrade to Prisma 7.4+, which runs each statement of migration.sql separately (no shared transaction)`]
          : []),
        `-- Backfills: batch with LIMIT 1000 ... FOR UPDATE SKIP LOCKED instead of one UPDATE over the whole table`,
        `-- Indexes: CREATE INDEX CONCURRENTLY outside a transaction. Constraints: VALIDATE CONSTRAINT in its own migration`,
      ],
    },
  };
}

/**
 * Find strong table locks that stay held across a later long-running statement
 * in the same transaction. At most one finding per transaction, attached to the
 * first long operation after the lock(s).
 */
export function checkLockHeldAcrossLongOperation(
  stmts: ParsedStatement[],
  options: LockHeldOptions = {},
): LockHeldFinding[] {
  const findings: LockHeldFinding[] = [];
  const wrapped = options.autoCommit === false || (options.autoCommit === undefined && options.implicitTransaction !== undefined);
  const txState = createTransactionState();
  const createdKeys = new Set<string>();
  let held: HeldLock[] = [];
  let reported = false;

  for (const [index, stmt] of stmts.entries()) {
    if (stmt.nodeType === 'TransactionStmt') {
      const node = stmt.node as { kind: string; chain?: boolean };
      processTransactionStmt(txState, node.kind, undefined, node.chain === true);
      if (node.kind === 'TRANS_STMT_COMMIT' || node.kind === 'TRANS_STMT_ROLLBACK' || node.kind === 'TRANS_STMT_PREPARE') {
        held = [];
        reported = false;
      }
      continue;
    }

    const inTransaction = txState.active || wrapped;

    // CREATE TABLE IF NOT EXISTS does nothing when the table is already there, so it proves nothing.
    if (stmt.nodeType === 'CreateStmt' && (stmt.node as { if_not_exists?: boolean }).if_not_exists !== true) {
      const key = getStatementTableKey(stmt);
      if (key) createdKeys.add(key);
    }

    if (inTransaction && !reported && held.length > 0) {
      const longDescription = targetsCreatedTable(stmt, createdKeys) ? null : longOperationOf(stmt);
      if (longDescription) {
        const active = held.filter((h) => !isIgnored(h.stmt) && !sameTable(h, createdKeys));
        if (active.length > 0 && !isIgnored(stmt)) {
          reported = true;
          findings.push({ check: buildCheck(active, stmt, longDescription, txState.active ? 'explicit' : (options.autoCommit === false ? 'runner' : options.implicitTransaction ?? 'runner')), statementIndex: index });
        }
      }
    }

    if (inTransaction) {
      const lock = strongLockOf(stmt);
      if (lock) {
        held.push({
          tableName: lock.tableName,
          tableKey: getStatementTableKey(stmt),
          lockMode: lock.lockMode,
          stmt,
          action: lock.action,
        });
      }
    }
  }

  return findings;
}
