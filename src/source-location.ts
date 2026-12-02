/**
 * Maps parsed statements back to positions in the ORIGINAL source file.
 *
 * Two consumers share this: the analyzer (line/column per finding for JSON, SARIF,
 * GitLab and the CLI) and the LSP (byte-offset ranges for diagnostics). Keeping one
 * implementation means the CLI and the editor can never disagree about where a
 * statement is.
 *
 * Raw SQL files: libpg-query's stmt_location starts right after the previous
 * semicolon, so the slice begins with whitespace and comments that belong to no
 * statement. The reported position skips them and points at the first real token.
 *
 * ORM files: the extractor joins every query it found with ";\n" and records, per
 * query, the source range of the literal (or call) it came from. A parsed statement is
 * mapped to its query through its offset in the joined text. When the literal's source
 * text is identical to the extracted query (no escapes, no interpolation) the position
 * is exact. Otherwise it falls back to the start and end of the literal or call, which
 * is still the right line for the common single-line query call.
 */

import type { ParsedStatement } from './parser.js';
import type { ExtractionResult, SourceLocation } from './types.js';
import { findStatementExtent } from './sql-scan.js';

export interface SourceRange {
  startOffset: number;
  endOffset: number;
}

export interface StatementSource {
  /**
   * Coarse range for editor diagnostics. For raw SQL it is the statement's own
   * offsets; for ORM files it is the extracted query's literal or call range.
   */
  range: SourceRange;
  /** First significant character of the statement, as an offset into the source text. */
  start: number;
  /** Just past the last significant character (exclusive, semicolon excluded). */
  end: number;
}

export interface LineIndex {
  /** Offsets at which each line starts; lineStarts[0] is always 0. */
  lineStarts: number[];
}

export function createLineIndex(text: string): LineIndex {
  const lineStarts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) lineStarts.push(i + 1);
  }
  return { lineStarts };
}

/** 1-based line and column for an offset. */
export function offsetToLineColumn(index: LineIndex, offset: number): { line: number; column: number } {
  const starts = index.lineStarts;
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return { line: lo + 1, column: offset - starts[lo] + 1 };
}

export function toSourceLocation(index: LineIndex, start: number, end: number): SourceLocation {
  const from = offsetToLineColumn(index, start);
  const to = offsetToLineColumn(index, Math.max(start, end));
  return { startLine: from.line, startColumn: from.column, endLine: to.line, endColumn: to.column };
}

type LocatableExtraction = Pick<ExtractionResult, 'sql' | 'sourceRanges' | 'sourceText' | 'statements'>;

/**
 * Offsets at which each extracted query starts inside the joined SQL, or null when the
 * joined SQL is not the plain ";\n" join of `statements` (then the caller falls back to
 * index-based mapping).
 */
function pieceStartOffsets(extraction: LocatableExtraction): number[] | null {
  const pieces = extraction.statements;
  if (!pieces || pieces.length === 0) return null;
  if (pieces.join(';\n') !== extraction.sql) return null;
  const starts: number[] = [];
  let offset = 0;
  for (const piece of pieces) {
    starts.push(offset);
    offset += piece.length + 2;
  }
  return starts;
}

function pieceIndexAt(starts: number[], offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/**
 * Resolve where each parsed statement lives in the original source.
 * `stmts` must be the statements parsed from `extraction`, in order.
 */
export function locateStatements(
  extraction: LocatableExtraction,
  stmts: ParsedStatement[],
): StatementSource[] {
  const ranges = extraction.sourceRanges;
  const pieces = extraction.statements;
  const source = extraction.sourceText ?? extraction.sql;
  const starts = ranges ? pieceStartOffsets(extraction) : null;

  return stmts.map((stmt, index): StatementSource => {
    // Raw SQL (no per-query ranges): offsets in the extracted SQL are offsets in the file.
    if (!ranges) {
      const extent = findStatementExtent(extraction.sql, stmt.startOffset, stmt.endOffset);
      return {
        range: { startOffset: stmt.startOffset, endOffset: stmt.endOffset },
        start: extent?.start ?? stmt.startOffset,
        end: extent?.end ?? stmt.endOffset,
      };
    }

    // ORM: find which extracted query this statement came from, and its offset inside it.
    let pieceIndex: number;
    let text: string;
    let localStart: number;
    let localEnd: number;
    if (stmt.sourcePieceIndex != null && pieces) {
      pieceIndex = stmt.sourcePieceIndex;
      text = pieces[pieceIndex] ?? '';
      const extent = findStatementExtent(text, stmt.startOffset, stmt.endOffset);
      localStart = extent?.start ?? 0;
      localEnd = extent?.end ?? text.length;
    } else if (starts) {
      const extent = findStatementExtent(extraction.sql, stmt.startOffset, stmt.endOffset);
      const absoluteStart = extent?.start ?? stmt.startOffset;
      pieceIndex = pieceIndexAt(starts, absoluteStart);
      text = pieces?.[pieceIndex] ?? '';
      localStart = Math.max(0, absoluteStart - starts[pieceIndex]);
      localEnd = Math.min(text.length, (extent?.end ?? stmt.endOffset) - starts[pieceIndex]);
    } else {
      // Joined text is not a plain join of the queries: assume one statement per query.
      pieceIndex = index;
      text = '';
      localStart = 0;
      localEnd = 0;
    }

    const range = ranges[pieceIndex] ?? ranges[ranges.length - 1] ?? { startOffset: 0, endOffset: 0 };
    const exact = text.length > 0 && source.slice(range.startOffset, range.endOffset) === text;
    return {
      range,
      start: exact ? range.startOffset + localStart : range.startOffset,
      end: exact ? range.startOffset + Math.max(localStart, localEnd) : range.endOffset,
    };
  });
}

/** Convenience: SourceLocation for each statement, using the source text of `extraction`. */
export function locateStatementLocations(
  extraction: LocatableExtraction,
  stmts: ParsedStatement[],
): SourceLocation[] {
  const index = createLineIndex(extraction.sourceText ?? extraction.sql);
  return locateStatements(extraction, stmts).map((s) => toSourceLocation(index, s.start, s.end));
}
