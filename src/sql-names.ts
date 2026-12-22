/**
 * Render identifiers, relations and types from the AST back to SQL, for the
 * statements pgfence suggests. A suggested statement is meant to be pasted, so
 * it has to keep the schema, the case of quoted names, length and precision,
 * and array brackets of the original.
 */

export interface RelationNode {
  schemaname?: string;
  relname?: string;
}

export interface TypeNameNode {
  names?: Array<{ String?: { sval?: string } }>;
  typmods?: unknown[];
  arrayBounds?: unknown[];
  setof?: boolean;
}

/**
 * Key words PostgreSQL does not accept as a bare table or column name: the
 * "reserved" and "reserved (can be function or type)" rows of the PostgreSQL 18
 * key word appendix (sql-keywords-appendix.html).
 */
const RESERVED_WORDS: ReadonlySet<string> = new Set([
  'all', 'analyse', 'analyze', 'and', 'any', 'array', 'as', 'asc', 'asymmetric', 'authorization', 'binary', 'both',
  'case', 'cast', 'check', 'collate', 'collation', 'column', 'concurrently', 'constraint', 'create', 'cross',
  'current_catalog', 'current_date', 'current_role', 'current_schema', 'current_time', 'current_timestamp',
  'current_user', 'default', 'deferrable', 'desc', 'distinct', 'do', 'else', 'end', 'except', 'false', 'fetch',
  'for', 'foreign', 'freeze', 'from', 'full', 'grant', 'group', 'having', 'ilike', 'in', 'initially', 'inner',
  'intersect', 'into', 'is', 'isnull', 'join', 'lateral', 'leading', 'left', 'like', 'limit', 'localtime',
  'localtimestamp', 'natural', 'not', 'notnull', 'null', 'offset', 'on', 'only', 'or', 'order', 'outer', 'overlaps',
  'placing', 'primary', 'references', 'returning', 'right', 'select', 'session_user', 'similar', 'some', 'symmetric',
  'system_user', 'table', 'tablesample', 'then', 'to', 'trailing', 'true', 'union', 'unique', 'user', 'using',
  'variadic', 'verbose', 'when', 'where', 'window', 'with',
]);

export function quoteIdentifier(identifier: string): string {
  return `"${identifier.replace(/"/g, '""')}"`;
}

/** The identifier as it must be written: bare when that is unambiguous, quoted otherwise. */
export function sqlIdentifier(identifier: string): string {
  return /^[a-z_][a-z0-9_$]*$/.test(identifier) && !RESERVED_WORDS.has(identifier)
    ? identifier
    : quoteIdentifier(identifier);
}

/** Schema-qualified relation name, or `<table>` when the statement has none. */
export function sqlRelation(relation?: RelationNode | null): string {
  if (!relation?.relname) return '<table>';
  return relation.schemaname
    ? `${sqlIdentifier(relation.schemaname)}.${sqlIdentifier(relation.relname)}`
    : sqlIdentifier(relation.relname);
}

const SERIAL_BASE_TYPES: Readonly<Record<string, string>> = {
  smallserial: 'smallint', serial2: 'smallint',
  serial: 'integer', serial4: 'integer',
  bigserial: 'bigint', serial8: 'bigint',
};

/** The integer type behind a serial pseudo-type, or null for any other type. */
export function serialBaseType(typeName?: TypeNameNode | null): string | null {
  const names = typeName?.names ?? [];
  if (names.length !== 1 || (typeName?.arrayBounds?.length ?? 0) > 0) return null;
  const name = names[0].String?.sval ?? '';
  return Object.prototype.hasOwnProperty.call(SERIAL_BASE_TYPES, name) ? SERIAL_BASE_TYPES[name] : null;
}

function renderTypmod(node: unknown): string | null {
  const mod = node as {
    A_Const?: { ival?: { ival?: number }; sval?: { sval?: string } };
    ColumnRef?: { fields?: Array<{ String?: { sval?: string } }> };
  } | null;
  if (mod?.A_Const?.ival) return String(mod.A_Const.ival.ival ?? 0);
  if (mod?.A_Const?.sval) return `'${(mod.A_Const.sval.sval ?? '').replace(/'/g, "''")}'`;
  const field = mod?.ColumnRef?.fields?.[0]?.String?.sval;
  return field ? sqlIdentifier(field) : null;
}

/** INTERVAL with every field; the grammar stores it as the first type modifier of interval(p). */
const INTERVAL_FULL_RANGE = 0x7fff;

/**
 * SQL text of a type, for example `varchar(20)`, `timestamptz(3)`, `text[]` or
 * `billing.status`. Returns `<type>` for a form it cannot render exactly.
 */
export function sqlType(typeName?: TypeNameNode | null): string {
  const parts = (typeName?.names ?? [])
    .map((part) => part.String?.sval)
    .filter((part): part is string => Boolean(part));
  if (!typeName || parts.length === 0 || typeName.setof) return '<type>';

  const isCatalog = parts.length === 2 && parts[0] === 'pg_catalog';
  // The bare name "char" is the one-byte internal type; unquoted char would mean char(1).
  const base = isCatalog ? parts[1]
    : parts.length === 1 && parts[0] === 'char' ? '"char"'
      : parts.map(sqlIdentifier).join('.');

  let typmods = typeName.typmods ?? [];
  if (isCatalog && parts[1] === 'interval' && typmods.length > 0) {
    if (renderTypmod(typmods[0]) !== String(INTERVAL_FULL_RANGE)) return '<type>';
    typmods = typmods.slice(1);
  }
  const rendered = typmods.map(renderTypmod);
  if (rendered.some((mod) => mod === null)) return '<type>';
  const suffix = rendered.length > 0 ? `(${rendered.join(',')})` : '';
  return `${base}${suffix}${'[]'.repeat(typeName.arrayBounds?.length ?? 0)}`;
}
