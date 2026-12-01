/**
 * SQL parsing via libpg-query.
 *
 * Uses the actual PostgreSQL parser (via C bindings) for accurate AST generation.
 * This is the same parser Postgres itself uses, no regex guessing.
 */

import { activeRules, scanStatementIgnores } from './ignores.js';
import type { IgnoreDirective } from './ignores.js';

export interface ParsedStatement {
  /** Raw SQL text */
  sql: string;
  /** AST node type (e.g., 'AlterTableStmt', 'CreateStmt', 'IndexStmt') */
  nodeType: string;
  /** Parsed AST node from libpg-query */
  node: Record<string, unknown>;
  /** Rule IDs to ignore for this statement (from inline ignore comments).
   *  '*' means suppress all checks (bare -- pgfence-ignore).
   */
  ignoredRules?: string[];
  /**
   * Every ignore comment attached to this statement, including expired ones and ones with
   * an unusable expiry. `ignoredRules` holds only the rules from directives still in force.
   */
  ignoreDirectives?: IgnoreDirective[];
  /** Character offset of this statement's start in the original SQL string */
  startOffset: number;
  /** Character offset of this statement's end in the original SQL string */
  endOffset: number;
}

interface LibPgStmt {
  stmt: Record<string, unknown>;
  stmt_location?: number;
  stmt_len?: number;
}

/**
 * Parse SQL text into individual statements with AST nodes.
 */
export async function parseSQL(sql: string): Promise<ParsedStatement[]> {
  const mod = await import('libpg-query');
  const parseFn = mod.parse ?? (mod.default as Record<string, unknown>)?.parse;
  if (typeof parseFn !== 'function') {
    throw new Error('Cannot find parse function in libpg-query');
  }
  const result = (await parseFn(sql)) as { stmts: LibPgStmt[] };
  const stmts = result.stmts ?? [];
  const results: ParsedStatement[] = [];

  // libpg-query returns byte offsets into the UTF-8 representation.
  // Pre-compute the buffer once for byte-to-char conversion.
  const buf = Buffer.from(sql, 'utf8');

  for (let i = 0; i < stmts.length; i++) {
    const entry = stmts[i];
    const nodeType = Object.keys(entry.stmt)[0];
    const node = entry.stmt[nodeType] as Record<string, unknown>;

    const startByte = entry.stmt_location ?? 0;
    let endByte: number;
    if (entry.stmt_len && entry.stmt_len > 0) {
      endByte = startByte + entry.stmt_len;
    } else {
      // Last statement: take rest of input
      endByte = buf.length;
    }
    const start = buf.subarray(0, startByte).toString('utf8').length;
    const end = buf.subarray(0, endByte).toString('utf8').length;

    let rawSql = sql.slice(start, end).trim();
    // Strip trailing semicolon for cleaner display
    if (rawSql.endsWith(';')) {
      rawSql = rawSql.slice(0, -1).trimEnd();
    }

    // Extract inline ignore comments for this statement only.
    // A line comment that trails the previous statement on its own line
    // (`CREATE INDEX ...; -- pgfence-ignore`) belongs to that statement, not to
    // this one. libpg-query starts this statement right after the previous
    // semicolon, so drop that first line before scanning for directives;
    // otherwise the comment would silently suppress the NEXT statement.
    let directiveStart = start;
    if (i > 0) {
      const nl = sql.indexOf('\n', start);
      if (nl !== -1 && nl < end && sql.slice(start, nl).trim().startsWith('--')) {
        directiveStart = nl + 1;
      }
    }
    const ignoreDirectives = scanStatementIgnores(sql.slice(directiveStart, end), directiveStart, sql);
    const ignoredRules = activeRules(ignoreDirectives);

    results.push({
      sql: rawSql,
      nodeType,
      node,
      startOffset: start,
      endOffset: end,
      ...(ignoredRules.length > 0 ? { ignoredRules } : {}),
      ...(ignoreDirectives.length > 0 ? { ignoreDirectives } : {}),
    });
  }

  return results;
}

/**
 * Create a truncated preview of a SQL statement for display.
 * Collapses whitespace and truncates at maxLen.
 */
export function makePreview(sql: string, maxLen = 200): string {
  // Strip SQL comments (block /* */ and line --)
  const noComments = sql.replace(/\/\*[\s\S]*?\*\/|--[^\n]*/g, '');
  const collapsed = noComments.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxLen) return collapsed;
  return collapsed.slice(0, maxLen - 3) + '...';
}
