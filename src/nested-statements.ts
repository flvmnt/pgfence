/**
 * Statements whose effect is not visible at the top level of the parse tree.
 */

import type { ParsedStatement } from './parser.js';
import { hasTrueOption } from './def-elem.js';
import type { DefElemNode } from './def-elem.js';

/** Runs code pgfence cannot see: a DO body, a procedure, a prepared statement. */
export function runsHiddenCode(stmt: ParsedStatement): boolean {
  return stmt.nodeType === 'DoStmt' || stmt.nodeType === 'CallStmt' || stmt.nodeType === 'ExecuteStmt';
}

const DATA_NODE_TYPES = ['UpdateStmt', 'DeleteStmt', 'MergeStmt', 'InsertStmt'] as const;

type NodeMap = Record<string, unknown>;

function dataStatementsIn(query: NodeMap | undefined, outer: ParsedStatement, includeSelf: boolean): ParsedStatement[] {
  if (!query) return [];
  const [nodeType] = Object.keys(query);
  const node = query[nodeType] as (NodeMap & { withClause?: { ctes?: Array<{ CommonTableExpr?: { ctequery?: NodeMap } }> } }) | undefined;
  if (!node) return [];
  const found: ParsedStatement[] = [];
  if (includeSelf && DATA_NODE_TYPES.some((type) => type === nodeType)) found.push({ ...outer, nodeType, node });
  for (const cte of node.withClause?.ctes ?? []) {
    found.push(...dataStatementsIn(cte.CommonTableExpr?.ctequery, outer, true));
  }
  // COPY (DELETE ... RETURNING *) TO, CREATE TABLE AS WITH d AS (DELETE ...), INSERT ... WITH d AS (DELETE ...)
  for (const inner of [node.query, node.selectStmt]) {
    if (inner && typeof inner === 'object') found.push(...dataStatementsIn(inner as NodeMap, outer, true));
  }
  return found;
}

/**
 * UPDATE, DELETE, INSERT and MERGE that a statement carries inside it: WITH d AS (DELETE ...),
 * COPY (DELETE ...) TO, PREPARE p AS ..., EXPLAIN (ANALYZE) ... . Each keeps the text, offsets and ignore comments of the
 * statement it sits in. The top-level statement itself is not included.
 */
export function nestedDataStatements(stmt: ParsedStatement): ParsedStatement[] {
  if (stmt.nodeType === 'PrepareStmt') {
    return dataStatementsIn((stmt.node as { query?: NodeMap }).query, stmt, true);
  }
  if (stmt.nodeType === 'ExplainStmt') {
    // Plain EXPLAIN only plans. EXPLAIN ANALYZE executes the statement.
    const node = stmt.node as { query?: NodeMap; options?: DefElemNode[] };
    return hasTrueOption(node.options, 'analyze') ? dataStatementsIn(node.query, stmt, true) : [];
  }
  return dataStatementsIn({ [stmt.nodeType]: stmt.node }, stmt, false);
}
