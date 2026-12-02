/**
 * Helpers that identify non-table objects (views, sequences, types, functions, ...)
 * by a stable key, so a DROP of an object that the SAME migration file created can be
 * recognised as migration-local, and so a table created without a key can be matched
 * with a primary key added later in the same file.
 *
 * Keys are deliberately conservative: they only match when the kind, the written
 * schema qualification and the name all agree (functions also match on argument
 * count). A mismatch means "not known to be new", which keeps the finding.
 */

import type { ParsedStatement } from './parser.js';

interface StringNode {
  String?: { sval?: string };
}

interface RangeVarNode {
  schemaname?: string;
  relname?: string;
}

function namesOf(items: StringNode[] | undefined): string | null {
  const names = (items ?? [])
    .map((item) => item.String?.sval)
    .filter((name): name is string => typeof name === 'string' && name.length > 0);
  return names.length > 0 ? names.join('.') : null;
}

function rangeVarName(rv: RangeVarNode | undefined): string | null {
  if (!rv?.relname) return null;
  return rv.schemaname ? `${rv.schemaname}.${rv.relname}` : rv.relname;
}

interface FunctionParameterNode {
  FunctionParameter?: { mode?: string };
}

/** Number of arguments that identify a function in DROP FUNCTION name(args). */
function identifyingArgCount(params: FunctionParameterNode[] | undefined): number {
  return (params ?? []).filter((param) => {
    const mode = param.FunctionParameter?.mode;
    return mode !== 'FUNC_PARAM_OUT' && mode !== 'FUNC_PARAM_TABLE';
  }).length;
}

/**
 * Keys of the non-table objects a statement newly creates. Statements that may
 * replace an existing object (OR REPLACE) or may be a no-op (IF NOT EXISTS) create
 * nothing that is known to be new, so they return no key.
 */
export function createdObjectKeys(stmt: ParsedStatement): string[] {
  const node = stmt.node as Record<string, unknown>;
  switch (stmt.nodeType) {
    case 'ViewStmt': {
      if (node.replace === true) return [];
      const name = rangeVarName(node.view as RangeVarNode | undefined);
      return name ? [`view:${name}`] : [];
    }
    case 'CreateSeqStmt': {
      if (node.if_not_exists === true) return [];
      const name = rangeVarName(node.sequence as RangeVarNode | undefined);
      return name ? [`sequence:${name}`] : [];
    }
    case 'CreateTableAsStmt': {
      if (node.objtype !== 'OBJECT_MATVIEW' || node.if_not_exists === true) return [];
      const into = node.into as { rel?: RangeVarNode } | undefined;
      const name = rangeVarName(into?.rel);
      return name ? [`matview:${name}`] : [];
    }
    case 'CreateEnumStmt':
    case 'CreateRangeStmt': {
      const name = namesOf(node.typeName as StringNode[] | undefined);
      return name ? [`type:${name}`] : [];
    }
    case 'CompositeTypeStmt': {
      const name = rangeVarName(node.typevar as RangeVarNode | undefined);
      return name ? [`type:${name}`] : [];
    }
    case 'CreateDomainStmt': {
      const name = namesOf(node.domainname as StringNode[] | undefined);
      return name ? [`domain:${name}`] : [];
    }
    case 'CreateExtensionStmt': {
      if (node.if_not_exists === true || typeof node.extname !== 'string') return [];
      return [`extension:${node.extname}`];
    }
    case 'CreateFunctionStmt':
    case 'CreateProcedureStmt': {
      if (node.replace === true) return [];
      const name = namesOf(node.funcname as StringNode[] | undefined);
      if (!name) return [];
      const kind = node.is_procedure === true || stmt.nodeType === 'CreateProcedureStmt' ? 'procedure' : 'function';
      const arity = identifyingArgCount(node.parameters as FunctionParameterNode[] | undefined);
      return [`${kind}:${name}/${arity}`];
    }
    default:
      return [];
  }
}

const DROP_KIND_BY_REMOVE_TYPE: Record<string, string> = {
  OBJECT_VIEW: 'view',
  OBJECT_MATVIEW: 'matview',
  OBJECT_SEQUENCE: 'sequence',
  OBJECT_TYPE: 'type',
  OBJECT_DOMAIN: 'domain',
  OBJECT_EXTENSION: 'extension',
  OBJECT_FUNCTION: 'function',
  OBJECT_PROCEDURE: 'procedure',
};

interface ObjectWithArgsNode {
  ObjectWithArgs?: {
    objname?: StringNode[];
    objargs?: unknown[];
    args_unspecified?: boolean;
  };
}

/**
 * Display name and creation key of one object of a DROP statement. `key` is null when
 * the object cannot be matched against a CREATE (unknown kind, or a function dropped
 * without an argument list).
 */
export function describeDroppedObject(
  removeType: string,
  object: unknown,
): { name: string; key: string | null } {
  const node = object as Record<string, unknown> | null;
  const kind = DROP_KIND_BY_REMOVE_TYPE[removeType] ?? null;

  const list = node?.List as { items?: StringNode[] } | undefined;
  if (list) {
    const name = namesOf(list.items);
    return { name: name ?? '<unknown>', key: name && kind ? `${kind}:${name}` : null };
  }

  const typeName = node?.TypeName as { names?: StringNode[] } | undefined;
  if (typeName) {
    const name = namesOf(typeName.names);
    return { name: name ?? '<unknown>', key: name && kind ? `${kind}:${name}` : null };
  }

  const extension = node?.String as { sval?: string } | undefined;
  if (extension?.sval) {
    return { name: extension.sval, key: kind ? `${kind}:${extension.sval}` : null };
  }

  const withArgs = (node as ObjectWithArgsNode | null)?.ObjectWithArgs;
  if (withArgs) {
    const name = namesOf(withArgs.objname);
    if (!name) return { name: '<unknown>', key: null };
    if (withArgs.args_unspecified === true || !kind) return { name, key: null };
    return { name, key: `${kind}:${name}/${withArgs.objargs?.length ?? 0}` };
  }

  return { name: '<unknown>', key: null };
}

/** Strip an explicit `public.` so `t` and `public.t` compare equal. */
function normalizeTableKey(key: string): string {
  return key.startsWith('public.') ? key.slice('public.'.length) : key;
}

interface ConstraintNode {
  Constraint?: { contype?: string };
}

function hasPrimaryKeyConstraint(constraints: ConstraintNode[] | undefined): boolean {
  return (constraints ?? []).some((c) => c.Constraint?.contype === 'CONSTR_PRIMARY');
}

/**
 * For every table that statement i gives a key to after creation (ADD PRIMARY KEY,
 * ADD COLUMN ... PRIMARY KEY, or an explicit REPLICA IDENTITY other than NOTHING),
 * the index of the LAST such statement. A CREATE TABLE without a key is not worth
 * reporting when the same file adds one afterwards.
 */
export function lastKeyAddedAt(stmts: ParsedStatement[]): Map<string, number> {
  const result = new Map<string, number>();
  stmts.forEach((stmt, index) => {
    if (stmt.nodeType !== 'AlterTableStmt') return;
    const node = stmt.node as {
      relation?: RangeVarNode;
      cmds?: Array<{ AlterTableCmd?: { subtype?: string; def?: unknown } }>;
    };
    const table = rangeVarName(node.relation);
    if (!table) return;
    for (const cmd of node.cmds ?? []) {
      const sub = cmd.AlterTableCmd?.subtype;
      const def = cmd.AlterTableCmd?.def as Record<string, unknown> | undefined;
      let addsKey = false;
      if (sub === 'AT_AddConstraint') {
        addsKey = (def as ConstraintNode | undefined)?.Constraint?.contype === 'CONSTR_PRIMARY';
      } else if (sub === 'AT_AddColumn') {
        const colDef = def as { ColumnDef?: { constraints?: ConstraintNode[] } } | undefined;
        addsKey = hasPrimaryKeyConstraint(colDef?.ColumnDef?.constraints);
      } else if (sub === 'AT_ReplicaIdentity') {
        const identity = (def as { ReplicaIdentityStmt?: { identity_type?: string } } | undefined)
          ?.ReplicaIdentityStmt?.identity_type;
        addsKey = identity !== undefined && identity !== 'n';
      }
      if (addsKey) result.set(normalizeTableKey(table), index);
    }
  });
  return result;
}

export function keyAddedLater(
  keyAddedAt: Map<string, number>,
  tableName: string | null,
  statementIndex: number,
): boolean {
  if (!tableName) return false;
  const addedAt = keyAddedAt.get(normalizeTableKey(tableName));
  return addedAt !== undefined && addedAt > statementIndex;
}
