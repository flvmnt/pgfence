/**
 * Cross-statement analysis context.
 *
 * Most rules are pure functions of one statement, but a few verdicts depend on
 * what an EARLIER statement in the same analysis run established:
 *
 * - Whether a table is partitioned (a `CREATE TABLE ... PARTITION BY` earlier in
 *   the run, or a schema snapshot flag). Partitioned parents change how
 *   CREATE INDEX behaves (indexcmds.c DefineIndex): CONCURRENTLY is rejected and
 *   ON ONLY only creates a catalog entry.
 * - Which CHECK constraints on a table are validated and prove a column is not
 *   null. tablecmds.c NotNullImpliedByRelConstraints lets SET NOT NULL skip the
 *   table scan (PG12+) when a VALID CHECK proves it.
 * - Which index names an earlier statement in the same file dropped. A failed
 *   CREATE INDEX CONCURRENTLY leaves an INVALID index behind, and
 *   CREATE INDEX CONCURRENTLY IF NOT EXISTS silently skips over it (index.c
 *   index_create); an earlier DROP INDEX of that name removes the leftover.
 *
 * One context lives for a whole `analyze()` run (tables and constraints persist
 * across migration files, exactly like the created-tables tracking); the
 * dropped-index set is per file because a retry re-runs only the failed file.
 *
 * Every lookup fails closed: an unknown or ambiguous answer makes the calling
 * rule keep its conservative behavior.
 */

import type { ParsedStatement } from './parser.js';
import type { SchemaLookup } from './schema-snapshot.js';

interface RelationRef {
  schemaname?: string;
  relname?: string;
  /** False for `ONLY t`, true (or omitted by older callers) for a normal reference. */
  inh?: boolean;
}

type TableKind = 'partitioned' | 'plain' | 'ambiguous';

interface CheckEntry {
  /** Columns the CHECK proves non-null (lowercase). */
  columns: Set<string>;
  /** False while the constraint is NOT VALID (never validated). */
  valid: boolean;
}

export interface AnalysisContext {
  /** relation key -> what the run has established about the table */
  tableKinds: Map<string, TableKind>;
  /** relation key -> constraint name (lowercase) -> CHECK entry. Only NAMED, null-proving CHECKs are tracked. */
  notNullChecks: Map<string, Map<string, CheckEntry>>;
  /** `schema.index` keys dropped earlier in the current file. */
  droppedIndexes: Set<string>;
}

export function createAnalysisContext(): AnalysisContext {
  return {
    tableKinds: new Map(),
    notNullChecks: new Map(),
    droppedIndexes: new Set(),
  };
}

/** Call at the start of every file: the dropped-index set is file-scoped. */
export function startFileContext(ctx: AnalysisContext): void {
  ctx.droppedIndexes = new Set();
}

/**
 * Normalized relation key. Unqualified names are treated as `public`, which is
 * the default search_path schema; a mismatch can only make a lookup miss, and
 * every miss falls back to the conservative behavior.
 *
 * Identifiers are NOT case-folded here (nor anywhere in this module): the
 * parser has already folded unquoted names, so `"T"` and `t` are different
 * relations, exactly as in Postgres. Folding again would let a proof on one
 * leak onto the other.
 */
export function relationContextKey(relation?: RelationRef | null): string | null {
  if (!relation?.relname) return null;
  return `${relation.schemaname ?? 'public'}.${relation.relname}`;
}

export type KnownTableKind = 'partitioned' | 'plain' | 'unknown';

/**
 * What is known about a table's partitioning: the run's own CREATE TABLE
 * statements win, then the schema snapshot, otherwise 'unknown'.
 */
export function getTableKind(
  relation: RelationRef | null | undefined,
  ctx?: AnalysisContext,
  schemaLookup?: SchemaLookup,
): KnownTableKind {
  const key = relationContextKey(relation);
  if (!key || !relation?.relname) return 'unknown';
  const inRun = ctx?.tableKinds.get(key);
  if (inRun === 'ambiguous') return 'unknown';
  if (inRun) return inRun;
  const snapshotTable = schemaLookup?.getTable(
    relation.schemaname ? `${relation.schemaname}.${relation.relname}` : relation.relname,
  );
  if (snapshotTable?.isPartitioned === true) return 'partitioned';
  if (snapshotTable?.isPartitioned === false) return 'plain';
  return 'unknown';
}

/**
 * Names of validated, named CHECK constraints on `relation` that prove
 * `column` is not null. Empty when nothing is proven.
 */
export function getProvingChecks(
  ctx: AnalysisContext | undefined,
  relation: RelationRef | null | undefined,
  column: string,
): string[] {
  const key = relationContextKey(relation);
  if (!ctx || !key) return [];
  const checks = ctx.notNullChecks.get(key);
  if (!checks) return [];
  const names: string[] = [];
  for (const [name, entry] of checks) {
    if (entry.valid && entry.columns.has(column)) names.push(name);
  }
  return names;
}

export function wasIndexDropped(
  ctx: AnalysisContext | undefined,
  relation: RelationRef | null | undefined,
  indexName: string | undefined,
): boolean {
  if (!ctx || !indexName) return false;
  const schema = relation?.schemaname ?? 'public';
  return ctx.droppedIndexes.has(`${schema}.${indexName}`);
}

interface ColumnRefNode {
  ColumnRef?: { fields?: Array<{ String?: { sval?: string } }> };
}

interface CheckExprNode {
  NullTest?: { arg?: ColumnRefNode; nulltesttype?: string };
  BoolExpr?: { boolop?: string; args?: CheckExprNode[] };
}

/**
 * Columns a CHECK expression proves non-null. Deliberately narrow: only
 * `col IS NOT NULL`, or an AND of expressions that contain it. Anything else
 * (including expressions Postgres could still prove, like `col > 0`) is
 * ignored, so pgfence never claims a proof the server might not make.
 */
function nonNullColumns(expr: CheckExprNode | undefined, out: Set<string>): void {
  if (!expr) return;
  if (expr.NullTest) {
    if (expr.NullTest.nulltesttype !== 'IS_NOT_NULL') return;
    const fields = expr.NullTest.arg?.ColumnRef?.fields ?? [];
    if (fields.length < 1 || fields.length > 2) return;
    const name = fields[fields.length - 1]?.String?.sval;
    if (name) out.add(name);
    return;
  }
  if (expr.BoolExpr?.boolop === 'AND_EXPR') {
    for (const arg of expr.BoolExpr.args ?? []) nonNullColumns(arg, out);
  }
}

interface ConstraintNode {
  contype?: string;
  conname?: string;
  is_no_inherit?: boolean;
  skip_validation?: boolean;
  raw_expr?: CheckExprNode;
}

function trackCheck(
  ctx: AnalysisContext,
  tableKey: string,
  constraint: ConstraintNode | undefined,
  validAtCreation: boolean,
  /** False for `ALTER TABLE ONLY`, which does not recurse to inheritance children. */
  recurses = true,
): void {
  if (!constraint || constraint.contype !== 'CONSTR_CHECK' || !constraint.conname) return;
  // SET NOT NULL recurses to inheritance children (tablecmds.c ATPrepSetNotNull),
  // and a child only skips its scan if it carries the CHECK too. A NO INHERIT or
  // ONLY check is absent from the children, so it cannot be trusted as a proof.
  if (constraint.is_no_inherit === true || !recurses) return;
  const columns = new Set<string>();
  nonNullColumns(constraint.raw_expr, columns);
  if (columns.size === 0) return;
  let checks = ctx.notNullChecks.get(tableKey);
  if (!checks) {
    checks = new Map();
    ctx.notNullChecks.set(tableKey, checks);
  }
  checks.set(constraint.conname, {
    columns,
    valid: validAtCreation && constraint.skip_validation !== true,
  });
}

function setKind(ctx: AnalysisContext, key: string, kind: 'partitioned' | 'plain'): void {
  const existing = ctx.tableKinds.get(key);
  // A second CREATE TABLE of the same relation (e.g. IF NOT EXISTS, or a
  // drop-and-recreate with the opposite shape) cannot be resolved statically.
  ctx.tableKinds.set(key, existing && existing !== kind ? 'ambiguous' : kind);
}

function forgetColumnProofs(ctx: AnalysisContext, tableKey: string, column: string): void {
  const checks = ctx.notNullChecks.get(tableKey);
  if (!checks) return;
  for (const [name, entry] of checks) {
    if (entry.columns.has(column)) checks.delete(name);
  }
}

function forgetTable(ctx: AnalysisContext, key: string): void {
  ctx.tableKinds.delete(key);
  ctx.notNullChecks.delete(key);
}

interface AlterCmdNode {
  AlterTableCmd?: {
    subtype?: string;
    name?: string;
    def?: { Constraint?: ConstraintNode };
  };
}

/**
 * Update the context with what `stmt` establishes. Call it AFTER the rules ran
 * on `stmt`, so a statement is judged only on what came before it.
 */
export function recordStatement(ctx: AnalysisContext, stmt: ParsedStatement): void {
  switch (stmt.nodeType) {
    case 'CreateStmt': {
      const node = stmt.node as {
        relation?: RelationRef;
        if_not_exists?: boolean;
        partspec?: unknown;
        tableElts?: Array<{
          ColumnDef?: { constraints?: Array<{ Constraint?: ConstraintNode }> };
          Constraint?: ConstraintNode;
        }>;
      };
      const key = relationContextKey(node.relation);
      if (!key) return;
      // CREATE TABLE IF NOT EXISTS is a no-op when the table already exists, so it
      // proves nothing about the table's shape or constraints (the same rule the
      // created-table visibility logic follows). Only a contradiction is recorded:
      // an existing, different kind makes the table ambiguous.
      if (node.if_not_exists === true) {
        const declared = node.partspec ? 'partitioned' : 'plain';
        const existing = ctx.tableKinds.get(key);
        if (existing && existing !== declared) ctx.tableKinds.set(key, 'ambiguous');
        return;
      }
      // A fresh table starts with no constraints from an earlier life.
      ctx.notNullChecks.delete(key);
      setKind(ctx, key, node.partspec ? 'partitioned' : 'plain');
      for (const elt of node.tableElts ?? []) {
        trackCheck(ctx, key, elt.Constraint, true);
        for (const c of elt.ColumnDef?.constraints ?? []) trackCheck(ctx, key, c.Constraint, true);
      }
      return;
    }
    case 'AlterTableStmt': {
      const node = stmt.node as { relation?: RelationRef; cmds?: AlterCmdNode[] };
      const key = relationContextKey(node.relation);
      if (!key) return;
      for (const cmd of node.cmds ?? []) {
        const c = cmd.AlterTableCmd;
        if (!c) continue;
        if (c.subtype === 'AT_AddConstraint') {
          trackCheck(ctx, key, c.def?.Constraint, true, node.relation?.inh === true);
        } else if (c.subtype === 'AT_ValidateConstraint' && c.name) {
          const entry = ctx.notNullChecks.get(key)?.get(c.name);
          if (entry) entry.valid = true;
        } else if (c.subtype === 'AT_DropConstraint' && c.name) {
          ctx.notNullChecks.get(key)?.delete(c.name);
        } else if ((c.subtype === 'AT_DropColumn' || c.subtype === 'AT_AlterColumnType') && c.name) {
          // A dropped column's proofs are gone; a retyped column is rewritten and
          // its constraints re-evaluated, so a proof established before the
          // change is not trusted afterwards.
          forgetColumnProofs(ctx, key, c.name);
        }
      }
      return;
    }
    case 'RenameStmt': {
      const node = stmt.node as { renameType?: string; relation?: RelationRef; subname?: string };
      const key = relationContextKey(node.relation);
      if (!key) return;
      if (node.renameType === 'OBJECT_TABLE') {
        forgetTable(ctx, key);
      } else if (node.renameType === 'OBJECT_COLUMN' && node.subname) {
        // The old name may later be reused by a different column, so a proof
        // keyed on it must not survive the rename.
        forgetColumnProofs(ctx, key, node.subname);
      } else if (node.renameType === 'OBJECT_TABCONSTRAINT' && node.subname) {
        ctx.notNullChecks.get(key)?.delete(node.subname);
      }
      return;
    }
    case 'DropStmt': {
      const node = stmt.node as {
        removeType?: string;
        objects?: Array<{ List?: { items?: Array<{ String?: { sval?: string } }> } }>;
      };
      for (const object of node.objects ?? []) {
        const items = (object.List?.items ?? [])
          .map((item) => item.String?.sval)
          .filter((part): part is string => Boolean(part));
        if (items.length === 0) continue;
        const name = items[items.length - 1];
        const schema = items.length >= 2 ? items[items.length - 2] : 'public';
        if (node.removeType === 'OBJECT_TABLE') forgetTable(ctx, `${schema}.${name}`);
        else if (node.removeType === 'OBJECT_INDEX') ctx.droppedIndexes.add(`${schema}.${name}`);
      }
      return;
    }
    default:
      return;
  }
}
