/**
 * Rule: Session and server level statements
 *
 * Detects:
 * - LOCK TABLE (lock mode from the statement, ACCESS EXCLUSIVE when no mode is given)
 * - ALTER SYSTEM (HIGH, cluster-wide configuration change)
 * - ALTER DATABASE / ROLE / USER ... SET | RESET (MEDIUM, changes the session defaults of every new session)
 * - ALTER TABLE | INDEX | MATERIALIZED VIEW ALL IN TABLESPACE ... SET TABLESPACE (CRITICAL, bulk rewrite)
 * - DROP TABLESPACE (MEDIUM)
 *
 * Also exports getNonTransactionalOperation(), the single source of truth for statements that
 * PostgreSQL refuses to run inside a transaction block (used by the non-transactional-in-transaction
 * policy check).
 *
 * Citations (REL_17_STABLE and REL_18_STABLE are identical for every case below):
 * - LOCK TABLE: https://www.postgresql.org/docs/current/sql-lock.html ("If no lock mode is specified,
 *   then ACCESS EXCLUSIVE, the most restrictive mode, is used"; an error outside a transaction block,
 *   utility.c T_LockStmt calls RequireTransactionBlock). Lock conflicts: explicit-locking.html.
 * - ALTER SYSTEM: sql-altersystem.html ("not allowed inside a transaction block or function"),
 *   utility.c T_AlterSystemStmt calls PreventInTransactionBlock.
 * - ALTER DATABASE / ROLE SET: sql-alterdatabase.html, sql-alterrole.html (new sessions get the value).
 * - ALL IN TABLESPACE: sql-altertable.html ("will lock all tables to be moved first and then move
 *   each one"); tablecmds.c AlterTableMoveAll() takes AccessExclusiveLock on every matching relation
 *   before moving any of them, then runs AT_SetTableSpace on each.
 * - DROP TABLESPACE: sql-droptablespace.html; tablespace.c DropTableSpace() takes
 *   AccessExclusiveLock on the tablespace object (LockSharedObject), not on tables.
 * - Non-transactional statements: PreventInTransactionBlock() callers in utility.c (CREATE/DROP
 *   TABLESPACE, CREATE/DROP DATABASE, ALTER SYSTEM), vacuum.c ExecVacuum (VACUUM, not ANALYZE),
 *   cluster.c cluster() (multi-table CLUSTER), dbcommands.c AlterDatabase (SET TABLESPACE) and
 *   indexcmds.c ExecReindex (REINDEX SCHEMA, DATABASE, SYSTEM).
 */

import type { ParsedStatement } from '../parser.js';
import type { CheckResult } from '../types.js';
import type { BlockedOperations } from '../types.js';
import { LockMode, RiskLevel, getBlockedOperations } from '../types.js';
import { makePreview } from '../parser.js';
import { sqlRelation } from '../sql-names.js';
import type { RelationNode } from '../sql-names.js';
import { hasTrueOption } from '../def-elem.js';
import type { DefElemNode } from '../def-elem.js';

/**
 * For findings that take no table lock (server settings, naming, security, durability).
 * getBlockedOperations(ACCESS_SHARE) would still report otherDdl, because ACCESS SHARE conflicts
 * with ACCESS EXCLUSIVE; these findings must not claim that anything is blocked.
 */
export const NO_BLOCKED_OPERATIONS: BlockedOperations = { reads: false, writes: false, otherDdl: false };

/** LockStmt.mode carries the LOCKMODE integer from lockdefs.h. */
const LOCK_MODE_BY_CODE: Record<number, LockMode> = {
  1: LockMode.ACCESS_SHARE,
  2: LockMode.ROW_SHARE,
  3: LockMode.ROW_EXCLUSIVE,
  4: LockMode.SHARE_UPDATE_EXCLUSIVE,
  5: LockMode.SHARE,
  6: LockMode.SHARE_ROW_EXCLUSIVE,
  7: LockMode.EXCLUSIVE,
  8: LockMode.ACCESS_EXCLUSIVE,
};

type SetStmtNode = {
  kind?: string;
  name?: string;
};

type RoleSpecNode = {
  roletype?: string;
  rolename?: string;
};

export function checkSessionAndServer(stmt: ParsedStatement): CheckResult[] {
  switch (stmt.nodeType) {
    case 'LockStmt':
      return checkLockTable(stmt);
    case 'AlterSystemStmt':
      return checkAlterSystem(stmt);
    case 'AlterDatabaseSetStmt':
    case 'AlterRoleSetStmt':
      return checkDatabaseRoleSet(stmt);
    case 'AlterTableMoveAllStmt':
      return checkMoveAllTablespace(stmt);
    case 'DropTableSpaceStmt':
      return checkDropTablespace(stmt);
    default:
      return [];
  }
}

/** Lock mode a LockStmt requests. Exported for the policy state machine. */
export function getLockStmtMode(stmt: ParsedStatement): LockMode | null {
  if (stmt.nodeType !== 'LockStmt') return null;
  const node = stmt.node as { mode?: number };
  // Protobuf omits default values, and "no mode given" is ACCESS EXCLUSIVE (8) in the grammar anyway.
  return LOCK_MODE_BY_CODE[node.mode ?? 8] ?? LockMode.ACCESS_EXCLUSIVE;
}

function lockTableRisk(mode: LockMode, nowait: boolean): RiskLevel {
  switch (mode) {
    case LockMode.ACCESS_EXCLUSIVE:
    case LockMode.EXCLUSIVE:
    case LockMode.SHARE_ROW_EXCLUSIVE:
      // NOWAIT fails fast instead of queueing behind running queries (and blocking everyone behind
      // it), but a lock that is granted is still held until the transaction ends.
      return nowait ? RiskLevel.MEDIUM : RiskLevel.HIGH;
    case LockMode.SHARE:
      return RiskLevel.MEDIUM;
    default:
      return RiskLevel.LOW;
  }
}

function checkLockTable(stmt: ParsedStatement): CheckResult[] {
  const node = stmt.node as {
    relations?: Array<{ RangeVar?: RelationNode }>;
    nowait?: boolean;
  };
  const mode = getLockStmtMode(stmt) ?? LockMode.ACCESS_EXCLUSIVE;
  const nowait = node.nowait === true;
  const risk = lockTableRisk(mode, nowait);
  const blocks = getBlockedOperations(mode);
  const relations = node.relations ?? [];
  const tableNames = relations.length > 0 ? relations.map((rel) => rel.RangeVar?.relname ?? null) : [null];

  return tableNames.map((tableName, index) => ({
    statement: stmt.sql,
    statementPreview: makePreview(stmt.sql),
    tableName,
    lockMode: mode,
    blocks,
    risk,
    message: `LOCK TABLE "${tableName}" IN ${mode} MODE${nowait ? ' NOWAIT' : ''}: holds this lock until the transaction ends, so it also extends the lock window of every later statement. DDL already takes the lock it needs. LOCK TABLE is an error outside a transaction block`,
    ruleId: 'lock-table',
    safeRewrite: {
      description: 'Remove the explicit LOCK TABLE (DDL takes the lock it needs), or use the weakest mode that serializes the intended access, bounded by lock_timeout',
      steps: [
        `-- Prefer deleting LOCK TABLE: the statements that follow already acquire the lock they need.`,
        `-- If you must serialize writers, use the weakest self-conflicting mode and fail fast:`,
        `SET lock_timeout = '2s';`,
        `LOCK TABLE ${sqlRelation(relations[index]?.RangeVar)} IN SHARE UPDATE EXCLUSIVE MODE NOWAIT;`,
        `-- Retry the migration if NOWAIT or lock_timeout fires.`,
      ],
    },
  }));
}

function describeSetStmt(setstmt: SetStmtNode | undefined): string {
  if (!setstmt) return 'a setting';
  switch (setstmt.kind) {
    case 'VAR_RESET_ALL':
      return 'RESET ALL';
    case 'VAR_RESET':
      return `RESET ${setstmt.name}`;
    case 'VAR_SET_DEFAULT':
      return `SET ${setstmt.name} TO DEFAULT`;
    default:
      return `SET ${setstmt.name}`;
  }
}

function checkAlterSystem(stmt: ParsedStatement): CheckResult[] {
  const node = stmt.node as { setstmt?: SetStmtNode };
  const action = describeSetStmt(node.setstmt);
  return [{
    statement: stmt.sql,
    statementPreview: makePreview(stmt.sql),
    tableName: null,
    // ALTER SYSTEM takes no table lock. The lock mode is the least restrictive one so that
    // this finding does not claim a table is blocked; the risk is the cluster-wide scope.
    lockMode: LockMode.ACCESS_SHARE,
    blocks: NO_BLOCKED_OPERATIONS,
    risk: RiskLevel.HIGH,
    message: `ALTER SYSTEM ${action}: writes postgresql.auto.conf and changes the server configuration for every database after the next reload or restart. This is not a table lock issue. It cannot run inside a transaction block, is typically not permitted on managed Postgres services, and does not belong in a schema migration`,
    ruleId: 'alter-system',
    safeRewrite: {
      description: 'Set server parameters in infrastructure configuration, or per session with SET LOCAL; keep cluster-wide changes out of schema migrations',
      steps: [
        `-- Move the server setting to your infrastructure configuration (parameter group, postgresql.conf, operator).`,
        `-- For a single migration, scope the setting to the transaction instead:`,
        `SET LOCAL statement_timeout = '30s';`,
      ],
    },
  }];
}

function roleSpecLabel(role: RoleSpecNode | undefined): string {
  if (!role) return 'ALL roles';
  switch (role.roletype) {
    case 'ROLESPEC_CURRENT_USER':
    case 'ROLESPEC_CURRENT_ROLE':
      return 'the current role';
    case 'ROLESPEC_SESSION_USER':
      return 'the session user';
    default:
      return `role "${role.rolename}"`;
  }
}

function checkDatabaseRoleSet(stmt: ParsedStatement): CheckResult[] {
  let scope: string;
  if (stmt.nodeType === 'AlterDatabaseSetStmt') {
    const node = stmt.node as { dbname?: string };
    scope = `database "${node.dbname}"`;
  } else {
    const node = stmt.node as { role?: RoleSpecNode; database?: string };
    scope = `${roleSpecLabel(node.role)}${node.database ? ` in database "${node.database}"` : ''}`;
  }
  const node = stmt.node as { setstmt?: SetStmtNode };
  const action = describeSetStmt(node.setstmt);
  const verb = stmt.nodeType === 'AlterDatabaseSetStmt' ? 'ALTER DATABASE' : 'ALTER ROLE';
  return [{
    statement: stmt.sql,
    statementPreview: makePreview(stmt.sql),
    tableName: null,
    // No table lock: this only rewrites a pg_db_role_setting row. See the ALTER SYSTEM comment.
    lockMode: LockMode.ACCESS_SHARE,
    blocks: NO_BLOCKED_OPERATIONS,
    risk: RiskLevel.MEDIUM,
    message: `${verb} ${action} for ${scope}: changes the session default of every NEW session (existing sessions keep their value), for example search_path, lock_timeout or statement_timeout. This is not a table lock issue; it is a global behavior change that is easy to forget and hard to trace`,
    ruleId: 'alter-database-role-set',
    safeRewrite: {
      description: 'Set defaults in infrastructure configuration or per session; keep global setting changes out of schema migrations',
      steps: [
        `-- Prefer a per-session or per-transaction setting inside the migration:`,
        `SET LOCAL search_path = app, public;`,
        `-- Or manage role and database defaults in your provisioning tooling, not in a migration.`,
      ],
    },
  }];
}

function moveAllObjectLabel(objtype: string | undefined): string {
  if (objtype === 'OBJECT_INDEX') return 'INDEX';
  if (objtype === 'OBJECT_MATVIEW') return 'MATERIALIZED VIEW';
  return 'TABLE';
}

function checkMoveAllTablespace(stmt: ParsedStatement): CheckResult[] {
  const node = stmt.node as {
    orig_tablespacename?: string;
    new_tablespacename?: string;
    objtype?: string;
    nowait?: boolean;
    roles?: unknown[];
  };
  const label = moveAllObjectLabel(node.objtype);
  const from = node.orig_tablespacename ?? '<unknown>';
  const to = node.new_tablespacename ?? '<unknown>';
  const owned = (node.roles?.length ?? 0) > 0 ? ' (restricted by OWNED BY)' : '';
  return [{
    statement: stmt.sql,
    statementPreview: makePreview(stmt.sql),
    tableName: null,
    lockMode: LockMode.ACCESS_EXCLUSIVE,
    blocks: getBlockedOperations(LockMode.ACCESS_EXCLUSIVE),
    risk: RiskLevel.CRITICAL,
    message: `ALTER ${label} ALL IN TABLESPACE "${from}" SET TABLESPACE "${to}"${owned}: locks EVERY matching relation in the database with ACCESS EXCLUSIVE before moving any of them, then copies each one's data files. The set of relations is open-ended, so the lock window grows with the whole tablespace`,
    ruleId: 'set-tablespace-all',
    safeRewrite: {
      description: 'Move relations one at a time in maintenance windows, or use an online tool; never move a whole tablespace in one statement',
      steps: [
        `-- Move one relation per migration, each with a short lock_timeout and a retry:`,
        `SET lock_timeout = '2s';`,
        `ALTER ${label} <relation> SET TABLESPACE ${to};`,
        `-- Or use pg_repack --tablespace (requires a PRIMARY KEY or a UNIQUE index on NOT NULL columns).`,
      ],
    },
  }];
}

function checkDropTablespace(stmt: ParsedStatement): CheckResult[] {
  const node = stmt.node as { tablespacename?: string };
  return [{
    statement: stmt.sql,
    statementPreview: makePreview(stmt.sql),
    tableName: null,
    // DROP TABLESPACE takes ACCESS EXCLUSIVE on the tablespace object itself, not on any table,
    // so the table lock mode reported here is the least restrictive one.
    lockMode: LockMode.ACCESS_SHARE,
    blocks: NO_BLOCKED_OPERATIONS,
    risk: RiskLevel.MEDIUM,
    message: `DROP TABLESPACE "${node.tablespacename}": fails unless the tablespace is empty in every database, cannot run inside a transaction block, and is a server-level operation that does not belong in a schema migration`,
    ruleId: 'drop-tablespace',
    safeRewrite: {
      description: 'Handle tablespace removal as a separate operations procedure after confirming nothing references it',
      steps: [
        `-- 1. Move or drop every relation that uses the tablespace (in every database), one at a time.`,
        `-- 2. Run DROP TABLESPACE from an ops runbook, outside a transaction block.`,
      ],
    },
  }];
}

/**
 * Name of the statement when PostgreSQL refuses to run it inside a transaction block, else null.
 *
 * Deliberately NOT covered here (handled elsewhere or not statically decidable):
 * - CREATE INDEX / DROP INDEX / REINDEX ... CONCURRENTLY and DETACH PARTITION CONCURRENTLY:
 *   already reported by the concurrent-in-transaction policy.
 * - ANALYZE (allowed in a transaction block), single-table CLUSTER on a non-partitioned table
 *   (allowed), REINDEX TABLE / INDEX (only refused for partitioned relations, which a statement
 *   alone cannot tell).
 */
export function getNonTransactionalOperation(stmt: ParsedStatement): string | null {
  switch (stmt.nodeType) {
    case 'VacuumStmt': {
      const node = stmt.node as { is_vacuumcmd?: boolean };
      // Protobuf omits false: ANALYZE has no is_vacuumcmd, VACUUM (with or without ANALYZE) has it.
      return node.is_vacuumcmd === true ? 'VACUUM' : null;
    }
    case 'ClusterStmt': {
      const node = stmt.node as { relation?: unknown };
      // The single-relation form runs in the caller's transaction for ordinary tables. Only the
      // form without a table name processes every table in its own transaction.
      return node.relation === undefined ? 'CLUSTER (without a table name)' : null;
    }
    case 'ReindexStmt': {
      const node = stmt.node as { kind?: string; params?: DefElemNode[] };
      if (hasTrueOption(node.params, 'concurrently')) return null;
      if (node.kind === 'REINDEX_OBJECT_SCHEMA') return 'REINDEX SCHEMA';
      if (node.kind === 'REINDEX_OBJECT_DATABASE') return 'REINDEX DATABASE';
      if (node.kind === 'REINDEX_OBJECT_SYSTEM') return 'REINDEX SYSTEM';
      return null;
    }
    case 'AlterSystemStmt':
      return 'ALTER SYSTEM';
    case 'CreatedbStmt':
      return 'CREATE DATABASE';
    case 'DropdbStmt':
      return 'DROP DATABASE';
    case 'CreateTableSpaceStmt':
      return 'CREATE TABLESPACE';
    case 'DropTableSpaceStmt':
      return 'DROP TABLESPACE';
    case 'AlterDatabaseStmt': {
      const node = stmt.node as { options?: Array<{ DefElem?: { defname?: string } }> };
      return (node.options ?? []).some((o) => o.DefElem?.defname === 'tablespace')
        ? 'ALTER DATABASE SET TABLESPACE'
        : null;
    }
    default:
      return null;
  }
}
