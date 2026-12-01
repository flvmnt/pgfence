/**
 * Rule: Identifiers longer than 63 bytes
 *
 * Detects:
 * - Any table, column, index, constraint, trigger or other identifier longer than
 *   NAMEDATALEN-1 = 63 BYTES in the statement text (LOW). PostgreSQL silently truncates it.
 *
 * This is a naming and correctness check, not a lock check: it takes no lock, so the reported lock
 * mode is the least restrictive one and nothing is blocked.
 *
 * Citation: https://www.postgresql.org/docs/current/sql-syntax-lexical.html#SQL-SYNTAX-IDENTIFIERS
 * ("The system uses no more than NAMEDATALEN-1 bytes of an identifier; longer names can be written
 * in commands, but they will be truncated. By default, NAMEDATALEN is 64 so the maximum identifier
 * length is 63 bytes"). The scanner (scansup.c truncate_identifier) truncates at a character
 * boundary (pg_mbcliplen) while lexing, so the parser AST already holds the truncated name.
 * That is why this rule lexes the statement TEXT itself instead of reading names from the AST:
 * an AST name can never be longer than 63 bytes.
 *
 * Length is measured in UTF-8 bytes (the usual database encoding), not characters. An identifier
 * written as U&"..." is not measured, because its escapes would have to be decoded first.
 */

import type { ParsedStatement } from '../parser.js';
import type { CheckResult } from '../types.js';
import { LockMode, RiskLevel } from '../types.js';
import { makePreview } from '../parser.js';
import { NO_BLOCKED_OPERATIONS } from './session-and-server.js';

/** NAMEDATALEN (64) minus the terminating NUL. */
export const MAX_IDENTIFIER_BYTES = 63;

export interface OverlongIdentifier {
  /** The identifier as PostgreSQL sees it (quotes removed, "" collapsed). */
  text: string;
  bytes: number;
  /** What PostgreSQL keeps after truncation. */
  truncated: string;
}

const IDENT_START = /[A-Za-z_\u0080-￿]/;
const IDENT_CONT = /[A-Za-z0-9_$\u0080-￿]/;

/** Clip a string to at most `maxBytes` UTF-8 bytes without splitting a character. */
function clipToBytes(text: string, maxBytes: number): string {
  let bytes = 0;
  let out = '';
  for (const ch of text) {
    const size = Buffer.byteLength(ch, 'utf8');
    if (bytes + size > maxBytes) break;
    bytes += size;
    out += ch;
  }
  return out;
}

/**
 * Find identifiers longer than 63 bytes in a SQL string. Skips comments, string literals
 * (standard, E'', U&'', dollar-quoted) and numeric literals so that only real identifiers
 * (plain or "quoted") are measured. Each distinct identifier is reported once.
 */
export function findOverlongIdentifiers(sql: string): OverlongIdentifier[] {
  const found = new Map<string, OverlongIdentifier>();
  const n = sql.length;
  let i = 0;

  const record = (text: string): void => {
    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes <= MAX_IDENTIFIER_BYTES || found.has(text)) return;
    found.set(text, { text, bytes, truncated: clipToBytes(text, MAX_IDENTIFIER_BYTES) });
  };

  /** Skip a '...' literal starting at the opening quote; returns the index after the closing quote. */
  const skipString = (start: number, backslashEscapes: boolean): number => {
    let j = start + 1;
    while (j < n) {
      const ch = sql[j];
      if (backslashEscapes && ch === '\\') {
        j += 2;
        continue;
      }
      if (ch === "'") {
        if (sql[j + 1] === "'") {
          j += 2;
          continue;
        }
        return j + 1;
      }
      j++;
    }
    return n;
  };

  /** Read a "..." identifier starting at the opening quote. */
  const readQuoted = (start: number): { value: string; end: number } => {
    let j = start + 1;
    let value = '';
    while (j < n) {
      if (sql[j] === '"') {
        if (sql[j + 1] === '"') {
          value += '"';
          j += 2;
          continue;
        }
        return { value, end: j + 1 };
      }
      value += sql[j];
      j++;
    }
    return { value, end: n };
  };

  while (i < n) {
    const c = sql[i];

    if (c === '-' && sql[i + 1] === '-') {
      const nl = sql.indexOf('\n', i);
      i = nl === -1 ? n : nl + 1;
      continue;
    }

    if (c === '/' && sql[i + 1] === '*') {
      // Block comments nest in PostgreSQL.
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') {
          depth++;
          i += 2;
        } else if (sql[i] === '*' && sql[i + 1] === '/') {
          depth--;
          i += 2;
        } else {
          i++;
        }
      }
      continue;
    }

    if (c === "'") {
      i = skipString(i, false);
      continue;
    }

    if (c === '"') {
      const { value, end } = readQuoted(i);
      record(value);
      i = end;
      continue;
    }

    if (c === '$') {
      // Dollar quoting: $$...$$ or $tag$...$tag$. A parameter such as $1 is not a quote.
      const open = /^\$([A-Za-z_\u0080-￿][A-Za-z0-9_\u0080-￿]*)?\$/.exec(sql.slice(i, i + 200));
      if (open) {
        const closeTag = open[0];
        const close = sql.indexOf(closeTag, i + closeTag.length);
        i = close === -1 ? n : close + closeTag.length;
      } else {
        i++;
      }
      continue;
    }

    if (c >= '0' && c <= '9') {
      // Numeric literals, including 0x1F, 1e10 and 1_000.
      i++;
      while (i < n && /[0-9A-Za-z_.]/.test(sql[i])) i++;
      continue;
    }

    if (IDENT_START.test(c)) {
      let j = i + 1;
      while (j < n && IDENT_CONT.test(sql[j])) j++;
      const word = sql.slice(i, j);

      // E'...' allows backslash escapes inside the literal.
      if ((word === 'e' || word === 'E') && sql[j] === "'") {
        i = skipString(j, true);
        continue;
      }
      // U&'...' and U&"..." use Unicode escapes. The string form is skipped; the identifier form
      // is skipped without measuring (its escapes would need decoding).
      if ((word === 'u' || word === 'U') && sql[j] === '&' && (sql[j + 1] === "'" || sql[j + 1] === '"')) {
        i = sql[j + 1] === "'" ? skipString(j + 1, false) : readQuoted(j + 1).end;
        continue;
      }
      // B'..', X'..' and N'..' are plain string-like literals: the quote is handled next loop.
      if ((/^[bBxXnN]$/.test(word)) && sql[j] === "'") {
        i = skipString(j, false);
        continue;
      }

      record(word);
      i = j;
      continue;
    }

    i++;
  }

  return [...found.values()];
}

export function checkIdentifierLength(stmt: ParsedStatement): CheckResult[] {
  const results: CheckResult[] = [];
  for (const ident of findOverlongIdentifiers(stmt.sql)) {
    const shown = ident.text.length > 40 ? `${ident.text.slice(0, 40)}...` : ident.text;
    results.push({
      statement: stmt.sql,
      statementPreview: makePreview(stmt.sql),
      tableName: null,
      // A name has no lock; the least restrictive mode avoids claiming that anything is blocked.
      lockMode: LockMode.ACCESS_SHARE,
      blocks: NO_BLOCKED_OPERATIONS,
      risk: RiskLevel.LOW,
      message: `Identifier "${shown}" is ${ident.bytes} bytes (limit 63, NAMEDATALEN-1): PostgreSQL silently truncates it to "${ident.truncated}". Two long names that share their first 63 bytes collide, and with IF NOT EXISTS the second statement is silently skipped. Length is counted in UTF-8 bytes, not characters. This is a naming issue, not a lock issue`,
      ruleId: 'identifier-too-long',
      appliesToNewTables: true,
      safeRewrite: {
        description: 'Shorten the identifier to 63 bytes or fewer (count UTF-8 bytes, not characters)',
        steps: [
          `-- Use a name of at most 63 bytes, for example:`,
          `-- ${ident.truncated}`,
        ],
      },
    });
  }
  return results;
}
