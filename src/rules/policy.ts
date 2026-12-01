/**
 * Policy checks: migration-level requirements
 *
 * Scans all statements in a file for:
 * 1. SET lock_timeout present and ordered before dangerous DDL
 * 2. SET statement_timeout present
 * 3. SET application_name present (enables pg_stat_activity visibility)
 * 4. SET idle_in_transaction_session_timeout present (prevents orphaned locks)
 * 5. UPDATE inside migration (should be out-of-band)
 * 6. NOT VALID + VALIDATE CONSTRAINT in same transaction (defeats the purpose)
 * 7. Multiple statements after ACCESS EXCLUSIVE lock (compounding danger)
 * 8. Timeout value validation (lock_timeout > threshold = warning)
 *
 * Transaction tracking uses a state machine (from transaction-state.ts) that handles savepoints, lock accumulation, and wide-lock-window detection.
 */

import type { ParsedStatement } from '../parser.js';
import { makePreview } from '../parser.js';
import type { PgfenceConfig, PolicyViolation } from '../types.js';
import type { LockMode } from '../types.js';
import { createTransactionState, processTransactionStmt, recordLock } from '../transaction-state.js';
import { isAlwaysTrueWhereClause } from './destructive.js';
import { getLockStmtMode, getNonTransactionalOperation } from './session-and-server.js';
import { mergeJoinIsTautology, unconditionalMatchedCommand } from './merge-statements.js';
import type { MergeNode } from './merge-statements.js';
import { findActiveDirective } from '../ignores.js';
import type { IgnoreDirective } from '../ignores.js';

/** A violation that an inline ignore comment suppressed, reported through `onSuppressed`. */
export interface PolicySuppression {
  ruleId: string;
  /** Statement carrying the ignore comment. */
  stmt?: ParsedStatement;
  statementIndex?: number;
  /** True for a file-level policy (missing lock_timeout and the like), which has no statement of its own. */
  fileLevel: boolean;
  /** The directive that suppressed it, when it can be identified. */
  directive?: IgnoreDirective;
}

/**
 * Parse a Postgres timeout string to milliseconds.
 * Supports: '2s', '2000', '2000ms', '5min', '1h', '2 seconds', etc.
 * Returns null if the format is unrecognized.
 */
export function parseTimeoutString(value: string): number | null {
  const trimmed = value.trim().toLowerCase();
  if (trimmed === '0') return 0;

  // Pure numeric - Postgres interprets as milliseconds
  if (/^\d+$/.test(trimmed)) return parseInt(trimmed, 10);

  const match = trimmed.match(/^(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|sec|seconds?|min|minutes?|h|hours?)$/);
  if (!match) return null;

  const num = parseFloat(match[1]);
  const unit = match[2];

  if (unit.startsWith('ms') || unit.startsWith('millisecond')) return Math.round(num);
  if (unit.startsWith('s')) return Math.round(num * 1000);
  if (unit.startsWith('min')) return Math.round(num * 60 * 1000);
  if (unit.startsWith('h')) return Math.round(num * 3600 * 1000);

  return null;
}

function parsePostgresTimeoutMs(node: { kind?: string; args?: unknown[] }): { ms: number; raw: string } | null {
  // kind must be VAR_SET_VALUE (not RESET or DEFAULT)
  if (node.kind !== undefined && node.kind !== 'VAR_SET_VALUE') return null;
  if (!node.args || node.args.length === 0) return null;

  const arg = node.args[0] as Record<string, unknown>;

  if (arg.A_Const) {
    const aConst = arg.A_Const as { ival?: { ival: number }; sval?: { sval: string } };
    if (aConst.ival !== undefined) {
      // Protobuf encodes 0 as an empty object (default value), so ival.ival may be undefined
      const ms = aConst.ival.ival ?? 0;
      return { ms, raw: String(ms) };
    }
    if (aConst.sval?.sval) {
      const ms = parseTimeoutString(aConst.sval.sval);
      if (ms !== null) return { ms, raw: aConst.sval.sval };
    }
  }

  return null;
}

function isSetToValue(kind?: string): boolean {
  return kind === undefined || kind === 'VAR_SET_VALUE';
}

export function checkPolicies(
  stmts: ParsedStatement[],
  config: PgfenceConfig,
  options?: {
    autoCommit?: boolean;
    accessExclusiveStatements?: Set<string>;
    /** Called for each violation an ignore comment suppresses, so it is counted, not dropped. */
    onSuppressed?: (suppression: PolicySuppression) => void;
  },
): PolicyViolation[] {
  const violations: PolicyViolation[] = [];
  const migrationWrappedInTransaction = options?.autoCommit === false;

  const stmtIgnored = (stmt: ParsedStatement, ruleId: string, statementIndex: number): boolean => {
    if (!isIgnored(stmt, ruleId)) return false;
    options?.onSuppressed?.({
      ruleId,
      stmt,
      statementIndex,
      fileLevel: false,
      directive: findActiveDirective(stmt.ignoreDirectives, ruleId),
    });
    return true;
  };

  // Index-based tracking for ordering validation (Gap 2)
  const lockTimeoutState = { active: false, index: -1 };
  const statementTimeoutState = { active: false, index: -1 };
  let hasApplicationName = false;
  let hasIdleTimeout = false;

  // Gap 12: Transaction state machine (replaces txDepth counter)
  const txState = createTransactionState();

  // Track whether an explicit BEGIN was seen (for unclosed-transaction detection)
  let hadExplicitBegin = false;

  // Track first dangerous statement position for ordering validation
  let firstDangerousIndex = -1;
  let firstDangerousSql = '';

  // Track ACCESS EXCLUSIVE for compounding danger detection (Eugene's E4)
  let hasAccessExclusive = false;
  let accessExclusiveStmt: string | null = null;

  // Track NOT VALID constraints in current transaction for same-tx validate detection
  const notValidConstraintsInTx: Set<string> = new Set();

  for (let i = 0; i < stmts.length; i++) {
    const stmt = stmts[i];

    // Track VariableSetStmt
    if (stmt.nodeType === 'VariableSetStmt') {
      const node = stmt.node as { name: string; kind?: string; args?: unknown[] };
      const isValueSet = isSetToValue(node.kind);
      switch (node.name) {
        case 'lock_timeout': {
          lockTimeoutState.active = isValueSet;
          lockTimeoutState.index = isValueSet ? i : -1;
          // Gap 5: timeout value validation
          const parsed = parsePostgresTimeoutMs(node);
          const threshold = config.maxLockTimeoutMs ?? 5000;
          // lock_timeout=0 means "wait indefinitely", effectively disabling the timeout
          if (parsed !== null && parsed.ms === 0) {
            violations.push({
              ruleId: 'lock-timeout-zero',
              message: 'lock_timeout is set to 0 (disabled): this is equivalent to having no lock_timeout at all, allowing indefinite waits',
              suggestion: "Set lock_timeout to a positive value, e.g. SET lock_timeout = '2s';",
              severity: 'warning',
              statementIndex: i,
            });
          }
          if (parsed !== null && parsed.ms > threshold) {
            violations.push({
              ruleId: 'lock-timeout-too-long',
              message: `lock_timeout is set to ${parsed.ms}ms ('${parsed.raw}'), exceeds recommended maximum of ${threshold}ms. A long lock_timeout means ACCESS EXCLUSIVE locks will block all reads and writes for up to ${parsed.ms}ms`,
              suggestion: `Reduce lock_timeout to ${threshold}ms or less. If the DDL needs more time, split it into smaller operations`,
              severity: 'warning',
              statementIndex: i,
            });
          }
          break;
        }
        case 'statement_timeout': {
          statementTimeoutState.active = isValueSet;
          statementTimeoutState.index = isValueSet ? i : -1;
          const parsed = parsePostgresTimeoutMs(node);
          const threshold = config.maxStatementTimeoutMs ?? 600000;
          if (parsed !== null && parsed.ms > threshold) {
            violations.push({
              ruleId: 'statement-timeout-too-long',
              message: `statement_timeout is set to ${parsed.ms}ms ('${parsed.raw}'), exceeds recommended maximum of ${threshold}ms`,
              suggestion: `Reduce statement_timeout to ${threshold}ms or less`,
              severity: 'warning',
              statementIndex: i,
            });
          }
          break;
        }
        case 'application_name':
          hasApplicationName = isValueSet;
          break;
        case 'idle_in_transaction_session_timeout':
          hasIdleTimeout = isValueSet;
          break;
      }
    }

    // Gap 12: Transaction state machine (replaces simple txDepth counter)
    if (stmt.nodeType === 'TransactionStmt') {
      const node = stmt.node as { kind: string; chain?: boolean; savepoint_name?: string; options?: Array<{ DefElem?: { defname: string; arg?: { String?: { sval: string } } } }> };
      const savepointName = node.savepoint_name ??
        node.options?.find((o) => o.DefElem?.defname === 'savepoint_name')?.DefElem?.arg?.String?.sval;

      if (node.kind === 'TRANS_STMT_BEGIN' || node.kind === 'TRANS_STMT_START') {
        hadExplicitBegin = true;
      }

      const wasActive = txState.active;
      processTransactionStmt(txState, node.kind, savepointName, node.chain === true);

      // Reset per-transaction state on commit/rollback (including AND CHAIN,
      // which ends the transaction before opening a fresh one)
      const endedTransaction = node.kind === 'TRANS_STMT_COMMIT' || node.kind === 'TRANS_STMT_ROLLBACK' ||
        node.kind === 'TRANS_STMT_PREPARE';
      if (wasActive && (!txState.active || endedTransaction)) {
        hasAccessExclusive = false;
        accessExclusiveStmt = null;
        notValidConstraintsInTx.clear();
      }
    }

    const statementRunsInTransaction = txState.active || migrationWrappedInTransaction;

    // Track ACCESS EXCLUSIVE statements for compounding danger (Eugene E4)
    // Also track the first dangerous statement for ordering validation (Gap 2)
    const statementTakesAccessExclusive = isAccessExclusiveStatement(stmt);
    const statementNeedsTimeoutOrdering = statementTakesAccessExclusive || options?.accessExclusiveStatements?.has(stmt.sql) === true;
    if (statementNeedsTimeoutOrdering) {
      // Track first dangerous statement position
      if (firstDangerousIndex === -1) {
        firstDangerousIndex = i;
        firstDangerousSql = makePreview(stmt.sql, 60);
      }
    }

    if (statementTakesAccessExclusive) {
      // Compounding danger detection
      // Skip when autoCommit is true (e.g. TypeORM transaction = false) since
      // each statement auto-commits and locks don't compound across statements.
      if (!options?.autoCommit) {
        if (hasAccessExclusive) {
          if (!stmtIgnored(stmt, 'statement-after-access-exclusive', i)) {
            violations.push({
              ruleId: 'statement-after-access-exclusive',
              message: `Multiple statements holding ACCESS EXCLUSIVE lock in same transaction: "${makePreview(stmt.sql, 60)}" runs while ACCESS EXCLUSIVE is already held from "${accessExclusiveStmt}". This compounds the lock duration, blocking all reads and writes for the entire transaction.`,
              suggestion: 'Split into separate transactions so each ACCESS EXCLUSIVE lock is held for the minimum time',
              severity: 'warning',
              statementIndex: i,
            });
          }
        } else {
          hasAccessExclusive = true;
          accessExclusiveStmt = makePreview(stmt.sql, 60);
        }
      }
    }

    // Gap 12: Record locks in transaction state and detect wide lock windows
    if (statementRunsInTransaction && !options?.autoCommit) {
      const tableName = getStatementTable(stmt);
      const lockMode = getStatementLockMode(stmt);
      if (tableName && lockMode) {
        const result = recordLock(txState, tableName, lockMode);
        if (result.wideLockWindow) {
          if (!stmtIgnored(stmt, 'wide-lock-window', i)) {
            violations.push({
              ruleId: 'wide-lock-window',
              message: `Wide lock window: ACCESS EXCLUSIVE locks held on multiple tables ("${result.previousTable}" and "${tableName}") in the same transaction. This multiplies the blast radius of lock contention.`,
              suggestion: 'Split operations on different tables into separate transactions to minimize lock overlap',
              severity: 'warning',
              statementIndex: i,
            });
          }
        }
      }
    }

    // Track NOT VALID constraints and detect same-tx VALIDATE.
    if (stmt.nodeType === 'AlterTableStmt' && statementRunsInTransaction) {
      const alterNode = stmt.node as {
        relation: { relname: string };
        cmds: Array<{
          AlterTableCmd: {
            subtype: string;
            name?: string;
            def?: { Constraint?: { skip_validation?: boolean; conname?: string } };
          };
        }>;
      };
      const tbl = alterNode.relation?.relname ?? '';
      for (const cmd of alterNode.cmds ?? []) {
        const c = cmd.AlterTableCmd;
        // Track ADD CONSTRAINT ... NOT VALID
        if (c.subtype === 'AT_AddConstraint' && c.def?.Constraint?.skip_validation === true) {
          const key = `${tbl}.${c.def.Constraint.conname ?? c.name ?? ''}`;
          notValidConstraintsInTx.add(key);
        }
        // Detect VALIDATE CONSTRAINT on a NOT VALID constraint in same tx
        if (c.subtype === 'AT_ValidateConstraint' && c.name) {
          const key = `${tbl}.${c.name}`;
          if (notValidConstraintsInTx.has(key)) {
            if (!stmtIgnored(stmt, 'not-valid-validate-same-tx', i)) {
              violations.push({
                ruleId: 'not-valid-validate-same-tx',
                message: `NOT VALID + VALIDATE CONSTRAINT "${c.name}" in same transaction: this defeats the purpose of NOT VALID because the table scan runs while the ADD CONSTRAINT lock is still held`,
                suggestion: `Split into separate migrations: add the constraint with NOT VALID in one migration, then VALIDATE CONSTRAINT in a follow-up migration`,
                severity: 'error',
                statementIndex: i,
              });
            }
          }
        }
      }
    }

    // Operations that require autocommit must not run inside explicit transactions.
    if (statementRunsInTransaction) {
      const autocommitOnlyOp = getAutocommitOnlyOperation(stmt, config.minPostgresVersion);
      if (autocommitOnlyOp && !stmtIgnored(stmt, 'concurrent-in-transaction', i)) {
        violations.push({
          ruleId: 'concurrent-in-transaction',
          message: `${autocommitOnlyOp} inside a transaction: this will fail at runtime`,
          suggestion: 'Run CONCURRENTLY operations outside of BEGIN/COMMIT blocks',
          severity: 'error',
          statementIndex: i,
        });
      }
    }

    // Statements PostgreSQL refuses to run inside a transaction block (VACUUM, ALTER SYSTEM,
    // CREATE/DROP DATABASE and TABLESPACE, multi-table CLUSTER, REINDEX SCHEMA/DATABASE/SYSTEM, ...).
    // The CONCURRENTLY forms are reported by concurrent-in-transaction above.
    if (statementRunsInTransaction) {
      const nonTransactionalOp = getNonTransactionalOperation(stmt);
      if (nonTransactionalOp && !isIgnored(stmt, 'non-transactional-in-transaction')) {
        violations.push({
          ruleId: 'non-transactional-in-transaction',
          message: `${nonTransactionalOp} inside a transaction: PostgreSQL refuses to run it in a transaction block, so this migration will fail at runtime`,
          suggestion: 'Move the statement to its own migration that runs outside BEGIN/COMMIT, or mark that migration as non-transactional in your migration runner',
          severity: 'error',
          statementIndex: i,
        });
      }
    }

    // MERGE with an always-true ON condition and an unconditional WHEN MATCHED THEN UPDATE touches
    // every matched row, like UPDATE without WHERE.
    if (stmt.nodeType === 'MergeStmt') {
      const mergeNode = stmt.node as MergeNode;
      if (unconditionalMatchedCommand(mergeNode) === 'CMD_UPDATE' && mergeJoinIsTautology(mergeNode)) {
        if (!isIgnored(stmt, 'update-in-migration')) {
          violations.push({
            ruleId: 'update-in-migration',
            message: 'MERGE with an always-true ON condition and an unconditional WHEN MATCHED THEN UPDATE in migration: this still updates every matched row and should run out-of-band in batches',
            suggestion: 'Move data backfill to an out-of-band job using batched UPDATE with FOR UPDATE SKIP LOCKED',
            severity: 'warning',
            statementIndex: i,
          });
        }
      }
    }

    // UPDATE inside migration → warning (flag bulk updates without an effective WHERE clause)
    if (stmt.nodeType === 'UpdateStmt') {
      const updateNode = stmt.node as { whereClause?: unknown };
      const hasWhere = updateNode.whereClause && typeof updateNode.whereClause === 'object' && Object.keys(updateNode.whereClause as Record<string, unknown>).length > 0;
      const hasTautologicalWhere = updateNode.whereClause
        ? isAlwaysTrueWhereClause(updateNode.whereClause)
        : false;
      if (!hasWhere || hasTautologicalWhere) {
        if (!stmtIgnored(stmt, 'update-in-migration', i)) {
          violations.push({
            ruleId: 'update-in-migration',
            message: hasTautologicalWhere
              ? 'UPDATE with a tautological WHERE clause in migration: this still updates every row and should run out-of-band in batches'
              : 'UPDATE without WHERE in migration: bulk backfills should run out-of-band in batches',
            suggestion: 'Move data backfill to an out-of-band job using batched UPDATE with FOR UPDATE SKIP LOCKED',
            severity: 'warning',
            statementIndex: i,
          });
        }
      }
    }
  }

  // Collect file-level ignored rules from the first statement's preceding comments
  const fileIgnoredRules = new Set<string>();
  if (stmts.length > 0 && stmts[0].ignoredRules) {
    for (const rule of stmts[0].ignoredRules) {
      fileIgnoredRules.add(rule);
    }
  }
  // Only called once the violation would otherwise be emitted, so a suppression is
  // reported exactly when it hid something.
  const fileIgnored = (ruleId: string): boolean => {
    if (!fileIgnoredRules.has(ruleId) && !fileIgnoredRules.has('*')) return false;
    options?.onSuppressed?.({
      ruleId,
      stmt: stmts[0],
      statementIndex: 0,
      fileLevel: true,
      directive: findActiveDirective(stmts[0]?.ignoreDirectives, ruleId),
    });
    return true;
  };

  // Unclosed transaction: BEGIN without matching COMMIT or ROLLBACK
  if (hadExplicitBegin && txState.active && !options?.autoCommit &&
    !fileIgnored('unclosed-transaction')) {
    violations.push({
      ruleId: 'unclosed-transaction',
      message: 'BEGIN without matching COMMIT or ROLLBACK: the transaction is left open at the end of the migration file',
      suggestion: 'Add COMMIT; at the end of the migration, or ROLLBACK; if the transaction should be aborted',
      severity: 'warning',
    });
  }

  // Gap 2: lock_timeout ordering validation
  if (lockTimeoutState.active && lockTimeoutState.index >= 0 && firstDangerousIndex >= 0 && firstDangerousIndex < lockTimeoutState.index
    && !fileIgnored('lock-timeout-after-dangerous-statement')) {
    violations.push({
      ruleId: 'lock-timeout-after-dangerous-statement',
      message: `SET lock_timeout appears AFTER the first ACCESS EXCLUSIVE statement ("${firstDangerousSql}"): the dangerous DDL runs without timeout protection`,
      suggestion: "Move SET lock_timeout = '2s'; to the very start of the migration, before any DDL statements",
      severity: 'error',
    });
  }

  // Check required policies
  if (config.requireLockTimeout && !lockTimeoutState.active && !fileIgnored('missing-lock-timeout')) {
    violations.push({
      ruleId: 'missing-lock-timeout',
      message: 'Missing SET lock_timeout: without this, an ACCESS EXCLUSIVE lock will queue behind running queries and every new query queues behind it, causing a lock queue death spiral',
      suggestion: "Add SET lock_timeout = '2s'; at the start of the migration",
      severity: 'error',
    });
  }

  if (config.requireStatementTimeout && !statementTimeoutState.active && !fileIgnored('missing-statement-timeout')) {
    violations.push({
      ruleId: 'missing-statement-timeout',
      message: 'Missing SET statement_timeout: long-running operations can block other queries indefinitely',
      suggestion: "Add SET statement_timeout = '5min'; at the start of the migration",
      severity: 'warning',
    });
  }

  if (!hasApplicationName && !fileIgnored('missing-application-name')) {
    violations.push({
      ruleId: 'missing-application-name',
      message: 'Missing SET application_name: makes it harder to identify migration locks in pg_stat_activity',
      suggestion: "Add SET application_name = 'migrate:<migration_name>';",
      severity: 'warning',
    });
  }

  if (!hasIdleTimeout && !fileIgnored('missing-idle-timeout')) {
    violations.push({
      ruleId: 'missing-idle-timeout',
      message: 'Missing SET idle_in_transaction_session_timeout: orphaned connections with open transactions can hold locks indefinitely',
      suggestion: "Add SET idle_in_transaction_session_timeout = '30s';",
      severity: 'warning',
    });
  }

  return violations;
}

/**
 * Determines whether a statement takes an ACCESS EXCLUSIVE lock.
 * Used for compounding danger detection (Eugene's E4 pattern).
 */
function addConstraintAccessExclusive(cmd: {
  subtype?: string;
  def?: {
    Constraint?: {
      contype?: string;
      skip_validation?: boolean;
      indexname?: string;
    };
  };
}): boolean {
  if (cmd.subtype === 'AT_AddIndexConstraint') return true;
  if (cmd.subtype !== 'AT_AddConstraint') return false;
  const constraint = cmd.def?.Constraint;
  if (!constraint) return true;
  return constraint.contype !== 'CONSTR_FOREIGN';
}

function isAccessExclusiveStatement(stmt: ParsedStatement): boolean {
  switch (stmt.nodeType) {
    case 'AlterTableStmt': {
      // Only flag ALTER TABLE commands that hold ACCESS EXCLUSIVE for a significant duration.
      // Nullable ADD COLUMN and NOT VALID constraints are instant - skip them.
      const node = stmt.node as {
        cmds: Array<{
          AlterTableCmd: {
            subtype: string;
            def?: {
              ColumnDef?: {
                constraints?: Array<{
                  Constraint?: {
                    contype?: string;
                    raw_expr?: Record<string, unknown>;
                  };
                }>;
              };
              Constraint?: { contype?: string; skip_validation?: boolean; indexname?: string };
              PartitionCmd?: { concurrent?: boolean };
            };
          };
        }>;
      };
      for (const cmd of node.cmds ?? []) {
        const sub = cmd.AlterTableCmd?.subtype;
        // VALIDATE CONSTRAINT takes SHARE UPDATE EXCLUSIVE - skip
        if (sub === 'AT_ValidateConstraint') continue;
        if (sub === 'AT_AddColumn') {
          if (isAddColumnRewriteRisk(cmd.AlterTableCmd)) return true;
          continue;
        }
        // DROP NOT NULL is instant (metadata-only on Postgres 9+) - skip
        if (sub === 'AT_DropNotNull') continue;
        if (addConstraintAccessExclusive(cmd.AlterTableCmd)) return true;
        if (sub === 'AT_AddConstraint') continue;
        // ENABLE/DISABLE TRIGGER takes SHARE ROW EXCLUSIVE - skip
        if (sub === 'AT_EnableTrig' || sub === 'AT_DisableTrig' ||
          sub === 'AT_EnableTrigAll' || sub === 'AT_DisableTrigAll' ||
          sub === 'AT_EnableTrigUser' || sub === 'AT_DisableTrigUser' ||
          sub === 'AT_EnableReplicaTrig' || sub === 'AT_EnableAlwaysTrig') continue;
        // DETACH PARTITION CONCURRENTLY takes SHARE UPDATE EXCLUSIVE - skip
        if (sub === 'AT_DetachPartition' && cmd.AlterTableCmd.def?.PartitionCmd?.concurrent === true) continue;
        // These subtypes hold ACCESS EXCLUSIVE for significant duration
        if (sub === 'AT_DropColumn' ||
          sub === 'AT_AlterColumnType' || sub === 'AT_SetNotNull' ||
          sub === 'AT_DropConstraint' ||
          sub === 'AT_AttachPartition' || sub === 'AT_DetachPartition' ||
          sub === 'AT_SetLogged' || sub === 'AT_SetUnLogged' ||
          sub === 'AT_SetTableSpace' || sub === 'AT_SetAccessMethod' ||
          sub === 'AT_EnableRowSecurity' || sub === 'AT_DisableRowSecurity' ||
          sub === 'AT_ForceRowSecurity' || sub === 'AT_NoForceRowSecurity') {
          return true;
        }
      }
      return false;
    }
    case 'DropStmt': {
      const node = stmt.node as { removeType: string; concurrent?: boolean };
      if (node.removeType === 'OBJECT_INDEX' && node.concurrent === true) return false;
      return node.removeType === 'OBJECT_TABLE' || node.removeType === 'OBJECT_INDEX' || node.removeType === 'OBJECT_TRIGGER';
    }
    case 'TruncateStmt':
      return true;
    case 'RenameStmt':
      return true;
    case 'LockStmt':
      // Explicit LOCK TABLE (the default mode is ACCESS EXCLUSIVE) holds the lock until commit.
      return getLockStmtMode(stmt) === 'ACCESS EXCLUSIVE';
    case 'AlterTableMoveAllStmt':
      // ALTER ... ALL IN TABLESPACE ... SET TABLESPACE locks every matching relation ACCESS EXCLUSIVE.
      return true;
    case 'CreateTrigStmt':
      // CREATE TRIGGER takes SHARE ROW EXCLUSIVE, not ACCESS EXCLUSIVE
      return false;
    case 'ReindexStmt': {
      const node = stmt.node as { kind?: string; params?: Array<{ DefElem: { defname: string } }> };
      if ((node.params ?? []).some((p) => p.DefElem?.defname === 'concurrently')) return false;
      // REINDEX TABLE takes SHARE lock, not ACCESS EXCLUSIVE (only each index is ACCESS EXCLUSIVE)
      if (node.kind === 'REINDEX_OBJECT_TABLE') return false;
      return true;
    }
    case 'RefreshMatViewStmt': {
      const node = stmt.node as { concurrent?: boolean };
      return node.concurrent !== true;
    }
    default:
      return false;
  }
}

function isIgnored(stmt: ParsedStatement, ruleId: string): boolean {
  return stmt.ignoredRules?.includes('*') === true || stmt.ignoredRules?.includes(ruleId) === true;
}

export function isAddColumnRewriteRisk(cmd: {
  subtype: string;
  def?: {
    ColumnDef?: {
      constraints?: Array<{
        Constraint?: {
          contype?: string;
          raw_expr?: Record<string, unknown>;
          generated_kind?: string;
        };
      }>;
    };
  };
}): boolean {
  if (cmd.subtype !== 'AT_AddColumn') return false;
  const constraints = cmd.def?.ColumnDef?.constraints ?? [];
  // STORED generated columns rewrite the table; PG18 VIRTUAL ones do not
  // (generated_kind 'v'). An absent kind (older parse trees) can only be STORED.
  if (constraints.some((con) => con.Constraint?.contype === 'CONSTR_GENERATED' && con.Constraint.generated_kind !== 'v')) return true;
  if (constraints.some((con) => con.Constraint?.contype === 'CONSTR_IDENTITY')) return true;
  const hasNotNull = constraints.some((con) => con.Constraint?.contype === 'CONSTR_NOTNULL');
  const defaultConstraint = constraints.find((con) => con.Constraint?.contype === 'CONSTR_DEFAULT');
  const defaultExpr = defaultConstraint?.Constraint?.raw_expr;
  if (defaultExpr && !isFastDefault(defaultExpr)) return true;
  return hasNotNull && !defaultExpr;
}

function isFastDefault(expr: Record<string, unknown>): boolean {
  if ('A_Const' in expr) return true;
  if ('TypeCast' in expr) {
    const cast = expr.TypeCast as { arg?: Record<string, unknown> };
    if (cast.arg != null && 'A_Const' in cast.arg) return true;
  }
  if ('FuncCall' in expr) {
    const call = expr.FuncCall as { funcname?: Array<{ String?: { sval?: string } }> };
    const functionName = call.funcname?.map((part) => part.String?.sval).filter(Boolean).join('.').toLowerCase();
    return functionName != null && STABLE_DEFAULT_FUNCTIONS.has(functionName);
  }
  if ('SQLValueFunction' in expr) {
    const sqlValue = expr.SQLValueFunction as { op?: string };
    return sqlValue.op != null && STABLE_SQL_VALUE_FUNCTIONS.has(sqlValue.op);
  }
  return false;
}

const STABLE_DEFAULT_FUNCTIONS = new Set([
  'now',
  'transaction_timestamp',
  'statement_timestamp',
]);

const STABLE_SQL_VALUE_FUNCTIONS = new Set([
  'SVFOP_CURRENT_DATE',
  'SVFOP_CURRENT_TIME',
  'SVFOP_CURRENT_TIME_N',
  'SVFOP_CURRENT_TIMESTAMP',
  'SVFOP_CURRENT_TIMESTAMP_N',
]);

/**
 * Extract the primary table name from a statement (for lock tracking).
 */
function getStatementTable(stmt: ParsedStatement): string | null {
  switch (stmt.nodeType) {
    case 'AlterTableStmt': {
      const n = stmt.node as { relation?: { relname?: string } };
      return n.relation?.relname?.toLowerCase() ?? null;
    }
    case 'IndexStmt': {
      const n = stmt.node as { relation?: { relname?: string } };
      return n.relation?.relname?.toLowerCase() ?? null;
    }
    case 'DropStmt': {
      const n = stmt.node as { objects?: unknown[]; removeType?: string };
      if (Array.isArray(n.objects) && n.objects.length > 0) {
        const obj = n.objects[0] as { List?: { items?: Array<{ String?: { sval: string } }> } };
        const items = obj.List?.items;
        if (n.removeType === 'OBJECT_TABLE' && items && items.length > 0) {
          return items[items.length - 1].String?.sval?.toLowerCase() ?? null;
        }
        // DROP TRIGGER items = [tableName, triggerName]
        if (n.removeType === 'OBJECT_TRIGGER' && items && items.length >= 2) {
          return items[0]?.String?.sval?.toLowerCase() ?? null;
        }
      }
      return null;
    }
    case 'TruncateStmt': {
      const n = stmt.node as { relations?: Array<{ RangeVar?: { relname?: string } }> };
      if (n.relations && n.relations.length > 0) {
        return n.relations[0].RangeVar?.relname?.toLowerCase() ?? null;
      }
      return null;
    }
    case 'CreateTrigStmt': {
      const n = stmt.node as { relation?: { relname?: string } };
      return n.relation?.relname?.toLowerCase() ?? null;
    }
    case 'RenameStmt': {
      const n = stmt.node as { relation?: { relname?: string } };
      return n.relation?.relname?.toLowerCase() ?? null;
    }
    case 'RefreshMatViewStmt': {
      const n = stmt.node as { relation?: { relname?: string } };
      return n.relation?.relname?.toLowerCase() ?? null;
    }
    case 'LockStmt': {
      const n = stmt.node as { relations?: Array<{ RangeVar?: { relname?: string } }> };
      return n.relations?.[0]?.RangeVar?.relname?.toLowerCase() ?? null;
    }
    default:
      return null;
  }
}

/**
 * Determine the lock mode a statement acquires (simplified for tracking).
 */
function getStatementLockMode(stmt: ParsedStatement): LockMode | null {
  if (isAccessExclusiveStatement(stmt)) return 'ACCESS EXCLUSIVE' as LockMode;

  switch (stmt.nodeType) {
    case 'IndexStmt': {
      const n = stmt.node as { concurrent?: boolean };
      return n.concurrent ? ('SHARE UPDATE EXCLUSIVE' as LockMode) : ('SHARE' as LockMode);
    }
    case 'UpdateStmt':
      return 'ROW EXCLUSIVE' as LockMode;
    case 'DropStmt': {
      const n = stmt.node as { removeType?: string; concurrent?: boolean };
      if (n.removeType === 'OBJECT_INDEX' && n.concurrent === true) {
        return 'SHARE UPDATE EXCLUSIVE' as LockMode;
      }
      if (n.removeType === 'OBJECT_TABLE' || n.removeType === 'OBJECT_INDEX' || n.removeType === 'OBJECT_TRIGGER') {
        return 'ACCESS EXCLUSIVE' as LockMode;
      }
      return null;
    }
    case 'TruncateStmt':
      return 'ACCESS EXCLUSIVE' as LockMode;
    case 'RenameStmt':
      return 'ACCESS EXCLUSIVE' as LockMode;
    case 'CreateTrigStmt':
      return 'SHARE ROW EXCLUSIVE' as LockMode;
    case 'LockStmt':
      return getLockStmtMode(stmt);
    default:
      return null;
  }
}

function getAutocommitOnlyOperation(stmt: ParsedStatement, minPostgresVersion: number): string | null {
  if (stmt.nodeType === 'IndexStmt') {
    const node = stmt.node as { concurrent?: boolean };
    return node.concurrent === true ? 'CREATE INDEX CONCURRENTLY' : null;
  }

  if (stmt.nodeType === 'DropStmt') {
    const node = stmt.node as { removeType?: string; concurrent?: boolean };
    if (node.removeType === 'OBJECT_INDEX' && node.concurrent === true) {
      return 'DROP INDEX CONCURRENTLY';
    }
    return null;
  }

  if (stmt.nodeType === 'ReindexStmt') {
    const node = stmt.node as { params?: Array<{ DefElem?: { defname?: string } }> };
    const isConcurrent = (node.params ?? []).some(
      (p) => p.DefElem?.defname === 'concurrently',
    );
    return isConcurrent ? 'REINDEX CONCURRENTLY' : null;
  }

  if (stmt.nodeType === 'AlterTableStmt') {
    const node = stmt.node as {
      cmds?: Array<{
        AlterTableCmd?: {
          subtype?: string;
          def?: {
            PartitionCmd?: { concurrent?: boolean };
          };
        };
      }>;
    };
    for (const cmd of node.cmds ?? []) {
      const alterCmd = cmd.AlterTableCmd;
      if (
        alterCmd?.subtype === 'AT_DetachPartition' &&
        alterCmd.def?.PartitionCmd?.concurrent === true
      ) {
        return 'DETACH PARTITION CONCURRENTLY';
      }
    }
  }

  if (stmt.nodeType === 'AlterEnumStmt' && minPostgresVersion < 12) {
    return 'ALTER TYPE ... ADD VALUE';
  }

  return null;
}
