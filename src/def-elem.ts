/**
 * Boolean options in parentheses: VACUUM (FULL), REINDEX (CONCURRENTLY off), EXPLAIN (ANALYZE true).
 */

export interface DefElemNode {
  DefElem?: {
    defname?: string;
    arg?: { String?: { sval?: string }; Integer?: { ival?: number }; Boolean?: { boolval?: boolean } };
  };
}

/**
 * Same reading as defGetBoolean() in src/backend/commands/define.c: a missing value is true,
 * 0/false/off is false, 1/true/on is true. Any other value is an error in PostgreSQL and is read
 * as true here, so that nothing is hidden.
 */
export function hasTrueOption(options: DefElemNode[] | undefined, name: string): boolean {
  // PostgreSQL uses the last occurrence of a repeated option.
  const option = (options ?? []).filter((item) => item.DefElem?.defname === name).pop()?.DefElem;
  if (!option) return false;
  const arg = option.arg;
  if (!arg) return true;
  if (arg.Integer) return (arg.Integer.ival ?? 0) !== 0;
  if (arg.Boolean) return arg.Boolean.boolval === true;
  const text = arg.String?.sval?.toLowerCase();
  return text !== 'false' && text !== 'off' && text !== '0';
}
