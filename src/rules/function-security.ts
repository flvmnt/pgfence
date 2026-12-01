/**
 * Rule: SECURITY DEFINER functions without a pinned search_path
 *
 * Detects:
 * - CREATE [OR REPLACE] FUNCTION | PROCEDURE ... SECURITY DEFINER without SET search_path (MEDIUM)
 * - SECURITY DEFINER with a search_path that does not end in pg_temp (LOW advisory)
 *
 * This is a SECURITY finding, not a lock finding: creating a function takes no table lock, so the
 * reported lock mode is the least restrictive one and nothing is blocked.
 *
 * Citation: https://www.postgresql.org/docs/current/sql-createfunction.html, "Writing SECURITY
 * DEFINER Functions Safely": "search_path should be set to exclude any schemas writable by
 * untrusted users ... Particularly important in this regard is the temporary-table schema, which
 * is searched first by default, and is normally writable by anyone. A secure arrangement can be
 * obtained by forcing the temporary schema to be searched last. To do this, write pg_temp as the
 * last entry in search_path." The same page recommends revoking the default PUBLIC EXECUTE
 * privilege. The runtime-config page for search_path adds: "If [pg_temp] is not listed in the path
 * then it is searched first (even before pg_catalog). However, the temporary schema is only
 * searched for relation ... and data type names." namespace.c recomputes the path with the
 * temporary schema first unless pg_temp is listed explicitly, which is why an explicit
 * search_path that omits pg_temp is still advisory, and that includes an EMPTY search_path: it
 * does not list pg_temp, so an unqualified table or type name in the body can still be shadowed by
 * a temporary object. The advisory fix is to list pg_temp (SET search_path = pg_temp).
 *
 * Deliberately not flagged: SET search_path FROM CURRENT (pinned to the session value, which a
 * static check cannot see). ALTER FUNCTION ... SECURITY DEFINER is not checked because an
 * existing function may already carry its own search_path setting.
 */

import type { ParsedStatement } from '../parser.js';
import type { CheckResult } from '../types.js';
import { LockMode, RiskLevel } from '../types.js';
import { makePreview } from '../parser.js';
import { NO_BLOCKED_OPERATIONS } from './session-and-server.js';

interface OptionNode {
  DefElem?: {
    defname?: string;
    arg?: {
      Boolean?: { boolval?: boolean };
      VariableSetStmt?: {
        kind?: string;
        name?: string;
        args?: Array<{ A_Const?: { sval?: { sval?: string } } }>;
      };
    };
  };
}

export function checkFunctionSecurity(stmt: ParsedStatement): CheckResult[] {
  if (stmt.nodeType !== 'CreateFunctionStmt') return [];

  const node = stmt.node as {
    funcname?: Array<{ String?: { sval?: string } }>;
    options?: OptionNode[];
    is_procedure?: boolean;
  };
  const options = node.options ?? [];

  const isSecurityDefiner = options.some(
    (opt) => opt.DefElem?.defname === 'security' && opt.DefElem.arg?.Boolean?.boolval === true,
  );
  if (!isSecurityDefiner) return [];

  const name = (node.funcname ?? [])
    .map((part) => part.String?.sval)
    .filter((part): part is string => Boolean(part))
    .join('.') || '<unknown>';
  const kind = node.is_procedure === true ? 'PROCEDURE' : 'FUNCTION';

  const searchPathSet = options
    .map((opt) => opt.DefElem)
    .filter((def) => def?.defname === 'set' && def.arg?.VariableSetStmt?.name?.toLowerCase() === 'search_path')
    .map((def) => def?.arg?.VariableSetStmt)
    .pop();

  const base = {
    statement: stmt.sql,
    statementPreview: makePreview(stmt.sql),
    tableName: null,
    lockMode: LockMode.ACCESS_SHARE,
    blocks: NO_BLOCKED_OPERATIONS,
    ruleId: 'security-definer-search-path',
    appliesToNewTables: true,
  };

  const pinned = searchPathSet !== undefined && (searchPathSet.kind === 'VAR_SET_VALUE' || searchPathSet.kind === 'VAR_SET_CURRENT');
  if (!pinned) {
    return [{
      ...base,
      risk: RiskLevel.MEDIUM,
      message: `CREATE ${kind} "${name}" is SECURITY DEFINER without SET search_path: it runs with its owner's privileges, so an object created earlier on the caller's search_path (the temporary schema is searched first by default) can shadow the objects it uses and escalate privileges. This is a security issue, not a lock issue`,
      safeRewrite: {
        description: 'Pin search_path on the function, schema-qualify the objects it uses, and revoke the default PUBLIC EXECUTE privilege',
        steps: [
          `CREATE OR REPLACE ${kind} ${name}(...) ... SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $$ ... $$;`,
          `-- Schema-qualify every table and function the body uses.`,
          `REVOKE ALL ON ${kind} ${name}(...) FROM PUBLIC;`,
          `GRANT EXECUTE ON ${kind} ${name}(...) TO <role>;`,
        ],
      },
    }];
  }

  if (searchPathSet.kind === 'VAR_SET_VALUE') {
    const entries = searchPathEntries(searchPathSet.args ?? []);
    // An empty path does not list pg_temp either, so the temporary schema is still searched
    // first (for relations and types): treat it like any path that does not end in pg_temp.
    if (entries[entries.length - 1] !== 'pg_temp') {
      const isEmpty = entries.length === 0;
      return [{
        ...base,
        risk: RiskLevel.LOW,
        message: isEmpty
          ? `CREATE ${kind} "${name}" is SECURITY DEFINER with an empty search_path: an empty path does not list pg_temp, so the temporary schema is still searched first for relation and type names and an unqualified table or type in the body can be shadowed by a temporary object. List pg_temp explicitly. Advisory, not a lock issue`
          : `CREATE ${kind} "${name}" is SECURITY DEFINER with search_path (${entries.join(', ')}) that does not end in pg_temp: the temporary schema is then searched first, which the PostgreSQL documentation advises against for SECURITY DEFINER functions. Advisory, not a lock issue`,
        safeRewrite: {
          description: 'List pg_temp as the last entry of the function search_path',
          steps: [
            `CREATE OR REPLACE ${kind} ${name}(...) ... SECURITY DEFINER SET search_path = ${[...entries, 'pg_temp'].join(', ')} AS $$ ... $$;`,
          ],
        },
      }];
    }
  }

  return [];
}

/**
 * Entries of a search_path value. SET search_path TO a, b yields one constant per schema, while
 * SET search_path TO 'a, b' yields a single comma-separated string that the server splits itself.
 * Entries are lowercased with surrounding double quotes removed.
 */
function searchPathEntries(args: Array<{ A_Const?: { sval?: { sval?: string } } }>): string[] {
  const entries: string[] = [];
  for (const arg of args) {
    const text = arg.A_Const?.sval?.sval;
    if (text === undefined) continue;
    for (const part of text.split(',')) {
      const trimmed = part.trim().replace(/^"(.*)"$/, '$1').toLowerCase();
      if (trimmed.length > 0) entries.push(trimmed);
    }
  }
  return entries;
}
