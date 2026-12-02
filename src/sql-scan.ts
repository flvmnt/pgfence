/**
 * Minimal SQL lexical scanner.
 *
 * pgfence parses with libpg-query, which reports each statement as the slice that
 * starts right after the previous semicolon. That slice therefore begins with
 * whitespace and comments that belong to no statement, and may end with a trailing
 * comment. This scanner separates trivia (whitespace, comments) from significant text
 * so callers can find the real first and last token of a statement, and so a statement
 * can be normalised for fingerprinting without touching string contents.
 *
 * It understands exactly what is needed for that and no more: line comments, nested
 * block comments (Postgres nests them), single-quoted strings (including E'' backslash
 * escapes), double-quoted identifiers, and dollar-quoted strings.
 */

export type SegmentKind = 'space' | 'comment' | 'quoted' | 'code';

export interface Segment {
  kind: SegmentKind;
  start: number;
  end: number;
}

function isSpace(code: number): boolean {
  return code === 32 || (code >= 9 && code <= 13);
}

function isIdentChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_$\u0080-￿]/.test(ch);
}

const DOLLAR_TAG = /\$(?:[A-Za-z_\u0080-￿][A-Za-z0-9_\u0080-￿]*)?\$/y;

/** Returns the dollar-quote opener at `i` (e.g. `$$` or `$fn$`), or null. */
function dollarOpener(sql: string, i: number): string | null {
  if (sql[i] !== '$' || isIdentChar(sql[i - 1])) return null;
  DOLLAR_TAG.lastIndex = i;
  const match = DOLLAR_TAG.exec(sql);
  return match ? match[0] : null;
}

function skipLineComment(sql: string, i: number, to: number): number {
  let j = i + 2;
  while (j < to && sql.charCodeAt(j) !== 10) j++;
  return j;
}

function skipBlockComment(sql: string, i: number, to: number): number {
  let depth = 1;
  let j = i + 2;
  while (j < to && depth > 0) {
    if (sql[j] === '/' && sql[j + 1] === '*') {
      depth++;
      j += 2;
    } else if (sql[j] === '*' && sql[j + 1] === '/') {
      depth--;
      j += 2;
    } else {
      j++;
    }
  }
  return Math.min(j, to);
}

function skipSingleQuoted(sql: string, i: number, to: number, backslashEscapes: boolean): number {
  let j = i + 1;
  while (j < to) {
    const ch = sql[j];
    if (backslashEscapes && ch === '\\') {
      j += 2;
    } else if (ch === "'") {
      if (sql[j + 1] === "'") j += 2;
      else return j + 1;
    } else {
      j++;
    }
  }
  return to;
}

function skipDoubleQuoted(sql: string, i: number, to: number): number {
  let j = i + 1;
  while (j < to) {
    if (sql[j] === '"') {
      if (sql[j + 1] === '"') j += 2;
      else return j + 1;
    } else {
      j++;
    }
  }
  return to;
}

function skipDollarQuoted(sql: string, i: number, to: number, opener: string): number {
  const close = sql.indexOf(opener, i + opener.length);
  if (close === -1 || close + opener.length > to) return to;
  return close + opener.length;
}

/** Split `sql[from, to)` into trivia and significant segments. */
export function scanSegments(sql: string, from = 0, to = sql.length): Segment[] {
  const segments: Segment[] = [];
  let i = from;
  while (i < to) {
    const code = sql.charCodeAt(i);
    const ch = sql[i];
    let end: number;
    let kind: SegmentKind;

    if (isSpace(code)) {
      end = i + 1;
      while (end < to && isSpace(sql.charCodeAt(end))) end++;
      kind = 'space';
    } else if (ch === '-' && sql[i + 1] === '-') {
      end = skipLineComment(sql, i, to);
      kind = 'comment';
    } else if (ch === '/' && sql[i + 1] === '*') {
      end = skipBlockComment(sql, i, to);
      kind = 'comment';
    } else if (ch === "'") {
      const prev = sql[i - 1];
      const escapeString = (prev === 'e' || prev === 'E') && !isIdentChar(sql[i - 2]);
      end = skipSingleQuoted(sql, i, to, escapeString);
      kind = 'quoted';
    } else if (ch === '"') {
      end = skipDoubleQuoted(sql, i, to);
      kind = 'quoted';
    } else {
      const opener = dollarOpener(sql, i);
      if (opener !== null) {
        end = skipDollarQuoted(sql, i, to, opener);
        kind = 'quoted';
      } else {
        // A run of ordinary characters, ended by anything that starts another segment.
        end = i + 1;
        while (end < to) {
          const c = sql.charCodeAt(end);
          const n = sql[end];
          if (isSpace(c) || n === "'" || n === '"') break;
          if (n === '-' && sql[end + 1] === '-') break;
          if (n === '/' && sql[end + 1] === '*') break;
          if (n === '$' && dollarOpener(sql, end) !== null) break;
          end++;
        }
        kind = 'code';
      }
    }

    segments.push({ kind, start: i, end });
    i = end;
  }
  return segments;
}

/**
 * Find the first and last significant character of a statement inside
 * `sql[from, to)`, ignoring leading and trailing whitespace and comments and the
 * statement's terminating semicolon. Returns null when the range holds no
 * significant text (comments or whitespace only).
 */
export function findStatementExtent(
  sql: string,
  from = 0,
  to = sql.length,
): { start: number; end: number } | null {
  const significant = scanSegments(sql, from, to).filter(
    (segment) => segment.kind === 'quoted' || segment.kind === 'code',
  );
  if (significant.length === 0) return null;

  let end = significant[significant.length - 1].end;
  // Drop the terminating semicolon(s), which may be a code run of its own or the tail
  // of one (`foo;`).
  for (let k = significant.length - 1; k >= 0; k--) {
    const segment = significant[k];
    if (segment.kind !== 'code') break;
    let segmentEnd = Math.min(segment.end, end);
    while (segmentEnd > segment.start && sql[segmentEnd - 1] === ';') segmentEnd--;
    end = segmentEnd;
    if (segmentEnd > segment.start) break;
  }

  let start = -1;
  for (const segment of significant) {
    if (segment.start >= end) break;
    start = segment.start;
    break;
  }
  if (start === -1) return null;
  return { start, end };
}

/**
 * Canonical form of a statement for fingerprinting: comments removed, every run of
 * whitespace collapsed to a single space, no leading or trailing whitespace, no
 * terminating semicolon, keywords and unquoted identifiers lower-cased. String literals and
 * quoted identifiers are preserved verbatim, so reformatting, re-casing or re-commenting a
 * statement does not change it but editing it does.
 */
export function normalizeStatementText(sql: string): string {
  const extent = findStatementExtent(sql);
  if (!extent) return '';
  let out = '';
  let pendingSpace = false;
  for (const segment of scanSegments(sql, extent.start, extent.end)) {
    if (segment.kind === 'space' || segment.kind === 'comment') {
      pendingSpace = out.length > 0;
      continue;
    }
    if (pendingSpace) {
      out += ' ';
      pendingSpace = false;
    }
    const text = sql.slice(segment.start, segment.end);
    // Keywords and unquoted identifiers are case-insensitive in Postgres, so recasing them
    // must not change a finding's identity. Quoted text is kept exactly as written.
    out += segment.kind === 'code' ? text.toLowerCase() : text;
  }
  return out;
}

/**
 * Split a statement into its leading trivia (whitespace and comments, such as the
 * `-- CreateIndex` line Prisma writes before every statement) and its body, which
 * starts at the first real token.
 *
 * Rewrites that anchor on the statement keyword (`^CREATE INDEX`, `^DROP INDEX`)
 * must run on the body, and must put the prefix back so `--fix`, which replaces the
 * statement's whole span, keeps the author's comments.
 */
export function splitLeadingTrivia(sql: string): { prefix: string; body: string } {
  const first = scanSegments(sql).find((segment) => segment.kind === 'code' || segment.kind === 'quoted');
  if (!first) return { prefix: '', body: sql };
  return { prefix: sql.slice(0, first.start), body: sql.slice(first.start) };
}
