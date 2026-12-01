/**
 * SQL parsing via libpg-query.
 *
 * Uses the actual PostgreSQL parser (via C bindings) for accurate AST generation.
 * This is the same parser Postgres itself uses, no regex guessing.
 */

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
      const terminated = findStatementTerminator(buf, prevEnd, loc);
      startByte = terminated === -1 ? loc : terminated;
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
  let prevEnd = 0;

  const byteRanges = normalizeStatementRanges(buf, stmts);

  for (let i = 0; i < stmts.length; i++) {
    const entry = stmts[i];
    const nodeType = Object.keys(entry.stmt)[0];
    const node = entry.stmt[nodeType] as Record<string, unknown>;

    const { startByte, endByte } = byteRanges[i];
    const start = buf.subarray(0, startByte).toString('utf8').length;
    const end = buf.subarray(0, endByte).toString('utf8').length;

    let rawSql = sql.slice(start, end).trim();
    // Strip trailing semicolon for cleaner display
    if (rawSql.endsWith(';')) {
      rawSql = rawSql.slice(0, -1).trimEnd();
    }

    // Extract inline ignore comments for this statement only.
    // Pass prevEnd so the lookback is bounded to the region after the previous statement.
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
    const directiveSql = sql.slice(directiveStart, end).trim();
    const ignoredRules = extractIgnoredRules(directiveSql, sql, directiveStart, Math.max(prevEnd, directiveStart));
    prevEnd = end;

    results.push({ sql: rawSql, nodeType, node, startOffset: start, endOffset: end, ...(ignoredRules.length > 0 ? { ignoredRules } : {}) });
  }

  return results;
}

/**
 * Extract rule IDs from inline ignore comments.
 *
 * Supported syntax:
 *   -- pgfence-ignore                          suppress ALL checks for this statement
 *   -- pgfence-ignore: <ruleId>[, <ruleId>]   suppress specific rule(s)
 *   -- pgfence: ignore <ruleId>[, <ruleId>]   legacy syntax (still supported)
 *
 * Checks both the statement's own text and the region immediately before it
 * (libpg-query may or may not include preceding comments in stmt_location).
 */
function extractIgnoredRules(rawSql: string, fullSql: string, stmtStart: number, prevEnd = 0): string[] {
  const rules: string[] = [];

  // New syntax: -- pgfence-ignore (bare) or -- pgfence-ignore: <ruleId>[, ...]
  const newPattern = /--\s*pgfence-ignore(?:\s*:\s*([^\n]+))?/gi;
  // Legacy syntax: -- pgfence: ignore <ruleId>[, ...]
  const legacyPattern = /--\s*pgfence:\s*ignore\s+([^\n]+)/gi;

  function applyPattern(text: string, pattern: RegExp, isNew: boolean) {
    pattern.lastIndex = 0;
    let m = pattern.exec(text);
    while (m !== null) {
      if (isNew && m[1] === undefined) {
        // Bare -- pgfence-ignore: suppress all
        rules.push('*');
      } else {
        const ruleList = (m[1] ?? '').trim();
        for (const rule of ruleList.split(',')) {
          const trimmed = rule.trim();
          if (trimmed) rules.push(trimmed);
        }
      }
      m = pattern.exec(text);
    }
  }

  // Check the statement's own text first
  applyPattern(rawSql, newPattern, true);
  applyPattern(rawSql, legacyPattern, false);

  // If nothing found, also check the region between the previous statement and this one.
  // prevEnd bounds the lookback so we don't bleed a comment into the next statement.
  if (rules.length === 0) {
    const region = fullSql.slice(prevEnd, stmtStart);
    applyPattern(region, newPattern, true);
    applyPattern(region, legacyPattern, false);
  }

  return rules;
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
