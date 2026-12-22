/**
 * Volatility classification of a column DEFAULT expression, used to decide
 * whether `ALTER TABLE ... ADD COLUMN ... DEFAULT <expr>` takes the PG11+ fast
 * default path (metadata-only) or rewrites the table.
 *
 * Source of truth (PostgreSQL REL_17_STABLE):
 * - src/backend/commands/tablecmds.c, ATExecAddColumn(): the table is rewritten
 *   only when `contain_volatile_functions(defval)` is true. Any non-volatile
 *   default expression is evaluated once and stored as the column's
 *   attmissingval (src/backend/catalog/heap.c, StoreAttrDefault()).
 * - Docs, ALTER TABLE, "Notes": "When a column is added with ADD COLUMN and a
 *   non-volatile DEFAULT is specified, the default is evaluated at the time of
 *   the statement and the result stored in the table's metadata ... a volatile
 *   DEFAULT will require a table rewrite".
 *
 * So the question is "is every function the expression calls non-volatile",
 * NOT "is the expression a literal". Immutable and stable functions are both
 * fine; `now()` is stable.
 *
 * The allowlist below is deliberately conservative. Each name was checked
 * against `provolatile` in src/include/catalog/pg_proc.dat (REL_17_STABLE) for
 * every overload: a name is listed only when no overload is volatile ('v').
 * Anything not listed (user functions, nextval, random, gen_random_uuid,
 * clock_timestamp, timeofday, uuid_generate_*, ...) is treated as volatile.
 */

export type DefaultVolatility = 'constant' | 'stable' | 'volatile';

type AstNode = Record<string, unknown>;

/**
 * Functions whose every overload is IMMUTABLE ('i') in pg_proc.dat, with a
 * few overload sets that mix immutable and stable (length, date_trunc,
 * date_part, timezone, to_timestamp, age, ...) kept in the stable set below.
 */
const IMMUTABLE_FUNCTIONS = new Set([
  // bytea / text encoding
  'decode', 'encode', 'md5', 'sha256',
  // text
  'lower', 'upper', 'initcap', 'btrim', 'ltrim', 'rtrim', 'lpad', 'rpad', 'left', 'right', 'repeat', 'reverse',
  'replace', 'substr', 'substring', 'split_part', 'translate', 'regexp_replace', 'strpos', 'position',
  'char_length', 'bit_length', 'octet_length', 'ascii', 'chr', 'quote_ident', 'string_to_array',
  // numeric
  'abs', 'round', 'floor', 'ceil', 'ceiling', 'trunc', 'sign', 'mod', 'power', 'sqrt',
  // arrays
  'array_append', 'array_prepend', 'array_cat', 'array_fill', 'array_length', 'cardinality',
  'array_remove', 'array_replace', 'array_ndims', 'array_dims', 'array_upper', 'array_lower',
  'array_position', 'array_positions',
  // json
  'jsonb_set', 'jsonb_strip_nulls',
  // ranges and intervals
  'int4range', 'int8range', 'numrange', 'tsrange', 'tstzrange', 'daterange',
  'justify_days', 'justify_hours', 'justify_interval', 'isfinite',
]);

/**
 * Functions with no volatile overload where at least one overload is STABLE
 * ('s'). Evaluated once at ALTER TABLE time, so still the fast path.
 */
const STABLE_FUNCTIONS = new Set([
  'now', 'transaction_timestamp', 'statement_timestamp',
  'to_timestamp', 'to_char', 'to_date', 'to_number', 'date_trunc', 'date_part', 'timezone', 'age', 'length',
  'array_to_string', 'format',
  'jsonb_build_object', 'jsonb_build_array', 'json_build_object', 'json_build_array', 'to_jsonb', 'to_json',
  'convert_from', 'convert_to', 'current_setting', 'concat', 'concat_ws',
]);

/** Operators resolving to immutable (or stable) built-in functions. */
const SAFE_OPERATORS = new Set([
  '+', '-', '*', '/', '%', '^', '||',
  '=', '<>', '!=', '<', '>', '<=', '>=',
]);

/** SQLValueFunction ops (CURRENT_DATE, CURRENT_USER, ...) are all STABLE. */
const STABLE_SQL_VALUE_FUNCTIONS = new Set([
  'SVFOP_CURRENT_DATE',
  'SVFOP_CURRENT_TIME',
  'SVFOP_CURRENT_TIME_N',
  'SVFOP_CURRENT_TIMESTAMP',
  'SVFOP_CURRENT_TIMESTAMP_N',
  'SVFOP_LOCALTIME',
  'SVFOP_LOCALTIME_N',
  'SVFOP_LOCALTIMESTAMP',
  'SVFOP_LOCALTIMESTAMP_N',
  'SVFOP_CURRENT_ROLE',
  'SVFOP_CURRENT_USER',
  'SVFOP_USER',
  'SVFOP_SESSION_USER',
  'SVFOP_CURRENT_CATALOG',
  'SVFOP_CURRENT_SCHEMA',
]);

const RANK: Record<DefaultVolatility, number> = { constant: 0, stable: 1, volatile: 2 };

function worst(a: DefaultVolatility, b: DefaultVolatility): DefaultVolatility {
  return RANK[a] >= RANK[b] ? a : b;
}

function classifyAll(nodes: unknown): DefaultVolatility {
  if (!Array.isArray(nodes)) return 'constant';
  let result: DefaultVolatility = 'constant';
  for (const node of nodes) {
    if (node === null || typeof node !== 'object') return 'volatile';
    result = worst(result, classifyDefaultExpression(node as AstNode));
    if (result === 'volatile') return result;
  }
  return result;
}

function functionName(funcname: unknown): string | null {
  if (!Array.isArray(funcname)) return null;
  const parts = (funcname as Array<{ String?: { sval?: string } }>)
    .map((part) => part.String?.sval?.toLowerCase())
    .filter((part): part is string => Boolean(part));
  if (parts.length === 0) return null;
  // `pg_catalog.lower(...)` is the built-in; any other schema may be a user
  // function that merely shares the name, so it stays unknown (volatile).
  if (parts.length === 2 && parts[0] === 'pg_catalog') return parts[1];
  if (parts.length === 1) return parts[0];
  return null;
}

/** True for NULL and NULL::type: a default that supplies no value. */
export function isNullConstant(expr: AstNode): boolean {
  if ('A_Const' in expr) return (expr.A_Const as { isnull?: boolean }).isnull === true;
  if ('TypeCast' in expr) {
    const arg = (expr.TypeCast as { arg?: AstNode }).arg;
    return arg !== undefined && isNullConstant(arg);
  }
  return false;
}

/**
 * Classify a default expression.
 * - 'constant': a literal, or an immutable expression over literals (folded).
 * - 'stable': non-volatile but depends on the statement/session (now(), ...).
 * - 'volatile': may differ per row, or cannot be proven non-volatile.
 */
export function classifyDefaultExpression(expr: AstNode): DefaultVolatility {
  if ('A_Const' in expr) return 'constant';

  if ('TypeCast' in expr) {
    const cast = expr.TypeCast as { arg?: AstNode };
    return cast.arg ? classifyDefaultExpression(cast.arg) : 'volatile';
  }

  if ('A_ArrayExpr' in expr) {
    const array = expr.A_ArrayExpr as { elements?: unknown };
    // `ARRAY[]` has no elements.
    return classifyAll(array.elements);
  }

  if ('A_Expr' in expr) {
    const op = expr.A_Expr as { kind?: string; name?: unknown; lexpr?: AstNode; rexpr?: AstNode };
    if (op.kind !== 'AEXPR_OP') return 'volatile';
    const names = Array.isArray(op.name)
      ? (op.name as Array<{ String?: { sval?: string } }>).map((part) => part.String?.sval)
      : [];
    if (names.length !== 1 || !names[0] || !SAFE_OPERATORS.has(names[0])) return 'volatile';
    let result: DefaultVolatility = 'constant';
    for (const side of [op.lexpr, op.rexpr]) {
      if (side) result = worst(result, classifyDefaultExpression(side));
    }
    return result;
  }

  if ('CoalesceExpr' in expr) {
    return classifyAll((expr.CoalesceExpr as { args?: unknown }).args);
  }

  if ('MinMaxExpr' in expr) {
    return classifyAll((expr.MinMaxExpr as { args?: unknown }).args);
  }

  if ('FuncCall' in expr) {
    const call = expr.FuncCall as {
      funcname?: unknown;
      args?: unknown;
      agg_star?: boolean;
      agg_distinct?: boolean;
      agg_filter?: unknown;
      agg_order?: unknown;
      over?: unknown;
      func_variadic?: boolean;
    };
    if (call.agg_star || call.agg_distinct || call.agg_filter || call.agg_order || call.over) return 'volatile';
    const name = functionName(call.funcname);
    if (!name) return 'volatile';
    let own: DefaultVolatility;
    if (STABLE_FUNCTIONS.has(name)) own = 'stable';
    else if (IMMUTABLE_FUNCTIONS.has(name)) own = 'constant';
    else return 'volatile';
    return worst(own, classifyAll(call.args));
  }

  if ('SQLValueFunction' in expr) {
    const sqlValue = expr.SQLValueFunction as { op?: string };
    return sqlValue.op && STABLE_SQL_VALUE_FUNCTIONS.has(sqlValue.op) ? 'stable' : 'volatile';
  }

  return 'volatile';
}
