/**
 * Rule: Table durability and storage settings
 *
 * Detects:
 * - CREATE UNLOGGED TABLE (MEDIUM): data is truncated after a crash and not replicated
 * - autovacuum_enabled = false via ALTER TABLE SET (...) or CREATE TABLE WITH (...) (MEDIUM)
 *
 * ALTER TABLE ... SET UNLOGGED / SET LOGGED is already reported by the set-logged-unlogged rule
 * (it rewrites the table under ACCESS EXCLUSIVE, tablecmds.c AT_SetLogged / AT_SetUnLogged).
 *
 * Citations:
 * - UNLOGGED: https://www.postgresql.org/docs/current/sql-createtable.html ("an unlogged table is
 *   automatically truncated after a crash or unclean shutdown. The contents of an unlogged table
 *   are also not replicated to standby servers").
 * - autovacuum_enabled: sql-createtable.html storage parameters ("If false, this table will not be
 *   autovacuumed, except to prevent transaction ID wraparound"); the lock is SHARE UPDATE
 *   EXCLUSIVE ("SHARE UPDATE EXCLUSIVE lock will be taken for fillfactor, TOAST and autovacuum
 *   storage parameters", sql-altertable.html; reloptions.c declares autovacuum_enabled with
 *   ShareUpdateExclusiveLock and tablecmds.c AT_SetRelOptions uses
 *   AlterTableGetRelOptionsLockLevel).
 * - Boolean values are parsed like parse_bool() in src/backend/utils/adt/bool.c.
 */

import type { ParsedStatement } from '../parser.js';
import type { CheckResult } from '../types.js';
import { LockMode, RiskLevel, getBlockedOperations } from '../types.js';
import { makePreview } from '../parser.js';
import { sqlIdentifier } from '../sql-names.js';
import { NO_BLOCKED_OPERATIONS } from './session-and-server.js';

interface DefElemNode {
  defnamespace?: string;
  defname?: string;
  arg?: Record<string, unknown>;
}

interface RelationNode {
  relname?: string;
  relpersistence?: string;
}

export function checkTableStorage(stmt: ParsedStatement): CheckResult[] {
  const results: CheckResult[] = [];

  switch (stmt.nodeType) {
    case 'CreateStmt': {
      const node = stmt.node as { relation?: RelationNode; options?: Array<{ DefElem?: DefElemNode }> };
      if (node.relation?.relpersistence === 'u') {
        results.push(unloggedResult(stmt, 'TABLE', node.relation.relname ?? null));
      }
      for (const option of node.options ?? []) {
        if (isAutovacuumDisabled(option.DefElem)) {
          results.push(autovacuumResult(stmt, 'CREATE', node.relation?.relname ?? null, option.DefElem));
        }
      }
      break;
    }

    case 'CreateTableAsStmt': {
      const node = stmt.node as {
        into?: { rel?: RelationNode; options?: Array<{ DefElem?: DefElemNode }> };
        objtype?: string;
      };
      const rel = node.into?.rel;
      if (rel?.relpersistence === 'u') {
        results.push(unloggedResult(stmt, node.objtype === 'OBJECT_MATVIEW' ? 'MATERIALIZED VIEW' : 'TABLE', rel.relname ?? null));
      }
      for (const option of node.into?.options ?? []) {
        if (isAutovacuumDisabled(option.DefElem)) {
          results.push(autovacuumResult(stmt, 'CREATE', rel?.relname ?? null, option.DefElem));
        }
      }
      break;
    }

    case 'SelectStmt': {
      // SELECT ... INTO UNLOGGED t FROM ...
      const node = stmt.node as { intoClause?: { rel?: RelationNode } };
      const rel = node.intoClause?.rel;
      if (rel?.relpersistence === 'u') {
        results.push(unloggedResult(stmt, 'TABLE', rel.relname ?? null));
      }
      break;
    }

    case 'AlterTableStmt': {
      const node = stmt.node as {
        relation?: RelationNode;
        objtype?: string;
        cmds?: Array<{ AlterTableCmd?: { subtype?: string; def?: { List?: { items?: Array<{ DefElem?: DefElemNode }> } } } }>;
      };
      // autovacuum_enabled is a heap storage parameter: tables and materialized views only.
      if (node.objtype !== 'OBJECT_TABLE' && node.objtype !== 'OBJECT_MATVIEW') break;
      for (const cmd of node.cmds ?? []) {
        // RESET (...) returns the parameter to its default (enabled), so only SET can disable it.
        if (cmd.AlterTableCmd?.subtype !== 'AT_SetRelOptions') continue;
        for (const item of cmd.AlterTableCmd.def?.List?.items ?? []) {
          if (isAutovacuumDisabled(item.DefElem)) {
            results.push(autovacuumResult(stmt, 'ALTER', node.relation?.relname ?? null, item.DefElem));
          }
        }
      }
      break;
    }
  }

  return results;
}

function unloggedResult(stmt: ParsedStatement, kind: string, tableName: string | null): CheckResult {
  return {
    statement: stmt.sql,
    statementPreview: makePreview(stmt.sql),
    tableName,
    // Creating a new relation takes no lock anyone else can contend on. The hazard is durability.
    lockMode: LockMode.ACCESS_SHARE,
    blocks: NO_BLOCKED_OPERATIONS,
    risk: RiskLevel.MEDIUM,
    message: `CREATE UNLOGGED ${kind} "${tableName}": data is not written to the WAL, so the contents are automatically truncated after a crash or unclean shutdown and are not replicated to standby servers. Durable data stored here is lost on failover. This is a durability issue, not a lock issue`,
    ruleId: 'create-unlogged-table',
    appliesToNewTables: true,
    safeRewrite: {
      description: 'Use a normal (logged) table unless the contents are disposable (cache, staging); if they are, suppress this finding with an inline ignore that records why',
      steps: [
        `-- Durable data: drop UNLOGGED so the table is crash-safe and replicated.`,
        `CREATE TABLE ${tableName} (...);`,
        `-- Disposable data only: keep UNLOGGED and record the reason next to the ignore directive.`,
      ],
    },
  };
}

function autovacuumResult(
  stmt: ParsedStatement,
  verb: 'CREATE' | 'ALTER',
  tableName: string | null,
  def: DefElemNode | undefined,
): CheckResult {
  const param = def?.defnamespace ? `${def.defnamespace}.${def.defname}` : (def?.defname ?? 'autovacuum_enabled');
  // ALTER takes SHARE UPDATE EXCLUSIVE (it blocks only DDL, VACUUM and other lockers of that mode).
  // CREATE makes a brand new relation, so there is nothing to contend on.
  const lockMode = verb === 'ALTER' ? LockMode.SHARE_UPDATE_EXCLUSIVE : LockMode.ACCESS_SHARE;
  return {
    statement: stmt.sql,
    statementPreview: makePreview(stmt.sql),
    tableName,
    lockMode,
    blocks: verb === 'ALTER' ? getBlockedOperations(lockMode) : NO_BLOCKED_OPERATIONS,
    risk: RiskLevel.MEDIUM,
    message: `${param} = false on "${tableName}": autovacuum will no longer clean or analyze this table (except to prevent transaction ID wraparound), so dead tuples, bloat and stale planner statistics accumulate. The lock itself is light; the hazard is operational`,
    ruleId: 'autovacuum-disabled',
    appliesToNewTables: true,
    safeRewrite: {
      description: 'Tune autovacuum thresholds for the table instead of disabling it; if a bulk load needs it off, re-enable it in the same release',
      steps: [
        `-- Make autovacuum more or less aggressive instead of turning it off:`,
        `ALTER TABLE ${tableName === null ? '<table>' : sqlIdentifier(tableName)} SET (autovacuum_vacuum_scale_factor = 0.01, autovacuum_vacuum_threshold = 1000);`,
        `-- If it was disabled for a bulk load, turn it back on afterwards:`,
        `ALTER TABLE ${tableName === null ? '<table>' : sqlIdentifier(tableName)} RESET (autovacuum_enabled);`,
      ],
    },
  };
}

function isAutovacuumDisabled(def: DefElemNode | undefined): boolean {
  if (!def || def.defname?.toLowerCase() !== 'autovacuum_enabled') return false;
  // Only the heap ("") and TOAST namespaces carry this parameter.
  if (def.defnamespace !== undefined && def.defnamespace.toLowerCase() !== 'toast') return false;
  return readBooleanOption(def.arg) === false;
}

/**
 * Value of a boolean storage parameter, following parse_bool(): any unique prefix of
 * true/false/yes/no, on/off (at least two characters), and 1/0. A bare option name means true.
 * Returns null when the value is not a recognizable boolean (PostgreSQL would reject it).
 */
function readBooleanOption(arg: Record<string, unknown> | undefined): boolean | null {
  if (arg === undefined) return true;

  const text = readOptionText(arg);
  if (text === null) return null;
  const value = text.trim().toLowerCase();
  if (value.length === 0) return null;
  if (value === '1') return true;
  if (value === '0') return false;
  if (value[0] === 'o') {
    if (value === 'on') return true;
    if (value === 'of' || value === 'off') return false;
    return null;
  }
  if ('true'.startsWith(value) || 'yes'.startsWith(value)) return true;
  if ('false'.startsWith(value) || 'no'.startsWith(value)) return false;
  return null;
}

function readOptionText(arg: Record<string, unknown>): string | null {
  const str = arg.String as { sval?: string } | undefined;
  if (str) return str.sval ?? '';
  const integer = arg.Integer as { ival?: number } | undefined;
  if (integer) return String(integer.ival ?? 0);
  const bool = arg.Boolean as { boolval?: boolean } | undefined;
  if (bool) return bool.boolval === true ? 'true' : 'false';
  const typeName = arg.TypeName as { names?: Array<{ String?: { sval?: string } }> } | undefined;
  if (typeName) {
    const last = typeName.names?.[typeName.names.length - 1]?.String?.sval;
    return last ?? null;
  }
  return null;
}
