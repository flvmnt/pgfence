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
  /**
   * Set only when this statement was parsed from one extracted query in isolation
   * (the per-piece fallback after the joined batch failed to parse). The offsets above
   * are then relative to that piece, and this is the piece's index in
   * ExtractionResult.statements.
   */
  sourcePieceIndex?: number;
}

interface LibPgStmt {
  stmt: Record<string, unknown>;
  stmt_location?: number;
  stmt_len?: number;
}

const SEMICOLON = 0x3b;
const DASH = 0x2d;
const SLASH = 0x2f;
const STAR = 0x2a;
const NEWLINE = 0x0a;

/**
 * Find the end (exclusive) of the first top-level semicolon in `buf[from, to)`.
 * The region between two parsed statements only contains whitespace, comments
 * and semicolons, so a small comment-aware scan is enough. Returns -1 when no
 * semicolon is present.
 */
function findStatementTerminator(buf: Buffer, from: number, to: number): number {
  let i = from;
  while (i < to) {
    const b = buf[i];
    if (b === SEMICOLON) return i + 1;
    if (b === DASH && buf[i + 1] === DASH) {
      while (i < to && buf[i] !== NEWLINE) i++;
      continue;
    }
    if (b === SLASH && buf[i + 1] === STAR) {
      let depth = 1;
      i += 2;
      while (i < to && depth > 0) {
        if (buf[i] === SLASH && buf[i + 1] === STAR) {
          depth++;
          i += 2;
        } else if (buf[i] === STAR && buf[i + 1] === SLASH) {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }
      continue;
    }
    i++;
  }
  return -1;
}

/**
 * Convert libpg-query's statement locations into the ranges pgfence works with.
 *
 * libpg-query 17 started each statement right after the previous statement's
 * semicolon, so leading whitespace and comments (including `-- pgfence-ignore`
 * directives) belonged to the statement that follows them. libpg-query 18
 * (PostgreSQL 18's raw parser) starts a statement at its first token instead.
 * Rebuild the 17-style start from the gap between statements so ignore
 * directives, fix offsets, and editor ranges keep their meaning. The end is
 * unchanged: both versions stop before the statement's own semicolon, and an
 * absent stmt_len on the last statement means "rest of the input".
 */
function normalizeStatementRanges(
  buf: Buffer,
  stmts: LibPgStmt[],
): Array<{ startByte: number; endByte: number }> {
  const ranges: Array<{ startByte: number; endByte: number }> = [];
  let prevEnd = 0;
  for (let i = 0; i < stmts.length; i++) {
    const loc = stmts[i].stmt_location ?? 0;
    const len = stmts[i].stmt_len ?? 0;
    const endByte = len > 0 ? loc + len : buf.length;
    let startByte = 0;
    if (i > 0) {
      // Empty statements (`;;`) are not reported by the parser: start after the last semicolon.
      startByte = -1;
      for (let from = findStatementTerminator(buf, prevEnd, loc); from !== -1; from = findStatementTerminator(buf, from, loc)) {
        startByte = from;
      }
      if (startByte === -1) startByte = loc;
    }
    ranges.push({ startByte, endByte });
    prevEnd = endByte;
  }
  return ranges;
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

  const byteRanges = normalizeStatementRanges(buf, stmts);

  // The ranges only move forward, so decode each stretch of the file once instead of from the start.
  let decodedBytes = 0;
  let decodedChars = 0;
  const toCharOffset = (byteOffset: number): number => {
    if (byteOffset < decodedBytes) return buf.subarray(0, byteOffset).toString('utf8').length;
    decodedChars += buf.subarray(decodedBytes, byteOffset).toString('utf8').length;
    decodedBytes = byteOffset;
    return decodedChars;
  };

  for (let i = 0; i < stmts.length; i++) {
    const entry = stmts[i];
    const nodeType = Object.keys(entry.stmt)[0];
    const node = entry.stmt[nodeType] as Record<string, unknown>;

    const { startByte, endByte } = byteRanges[i];
    const start = toCharOffset(startByte);
    const end = toCharOffset(endByte);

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
