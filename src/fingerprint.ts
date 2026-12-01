/**
 * Stable finding identity.
 *
 * A fingerprint identifies a finding by WHAT it is, not WHERE it sits:
 *
 *   rule ID  +  file path  +  normalized statement text  +  occurrence index
 *
 * so inserting a line above a statement, or reformatting its whitespace and comments,
 * leaves the fingerprint alone, while editing the statement itself, moving it to another
 * file, or adding an identical copy produces a new one. The occurrence index numbers
 * identical (rule, statement) findings within one file in source order, which keeps two
 * copies of the same statement apart.
 *
 * Baselines use this today; any reporter that needs a stable per-finding ID (SARIF
 * partialFingerprints, GitLab Code Quality) should call `fingerprintFindings` rather than
 * hash its own inputs, so every output agrees on what "the same finding" means.
 */

import { createHash } from 'node:crypto';
import path from 'node:path';

/** Length of the hex fingerprint. 160 bits is far beyond any collision concern here. */
const FINGERPRINT_LENGTH = 40;

/**
 * Normalize SQL for identity: comments removed, whitespace collapsed, a trailing `;`
 * dropped, and keywords / unquoted identifiers lower-cased. String literals, quoted
 * identifiers and dollar-quoted bodies are copied verbatim, because changing a literal
 * changes the statement.
 */
export function normalizeStatementText(sql: string): string {
  let out = '';
  let pendingSpace = false;
  let i = 0;
  const n = sql.length;

  const append = (text: string): void => {
    if (pendingSpace && out.length > 0) out += ' ';
    pendingSpace = false;
    out += text;
  };

  while (i < n) {
    const char = sql[i];
    const next = sql[i + 1];

    if (char === '-' && next === '-') {
      while (i < n && sql[i] !== '\n') i += 1;
      pendingSpace = true;
    } else if (char === '/' && next === '*') {
      // PostgreSQL block comments nest.
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') {
          depth += 1;
          i += 2;
        } else if (sql[i] === '*' && sql[i + 1] === '/') {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      pendingSpace = true;
    } else if (char === "'" || char === '"') {
      const quote = char;
      let end = i + 1;
      while (end < n) {
        if (sql[end] === quote) {
          if (sql[end + 1] === quote) {
            end += 2;
            continue;
          }
          break;
        }
        end += 1;
      }
      append(sql.slice(i, end + 1));
      i = end + 1;
    } else if (char === '$') {
      const tag = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i, i + 64));
      const close = tag ? sql.indexOf(tag[0], i + tag[0].length) : -1;
      if (tag && close >= 0) {
        append(sql.slice(i, close + tag[0].length));
        i = close + tag[0].length;
      } else {
        append(char);
        i += 1;
      }
    } else if (/\s/.test(char)) {
      pendingSpace = true;
      i += 1;
    } else {
      append(char.toLowerCase());
      i += 1;
    }
  }

  return out.replace(/\s*;\s*$/, '').trim();
}

/**
 * Path used in a fingerprint: relative to `baseDir`, with `/` separators and no leading
 * `./`, so the same file fingerprints the same on every OS and from any working directory.
 */
export function normalizeFindingPath(filePath: string, baseDir: string = process.cwd()): string {
  const absolute = path.resolve(filePath);
  const relative = path.relative(path.resolve(baseDir), absolute);
  return (relative === '' ? '.' : relative).split(path.sep).join('/');
}

export function hashFingerprintParts(parts: ReadonlyArray<string | number>): string {
  return createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, FINGERPRINT_LENGTH);
}

export interface FingerprintInput {
  ruleId: string;
  /** The statement the finding applies to, as written. Empty for file-level findings. */
  statement: string;
}

export interface FingerprintedFinding {
  fingerprint: string;
  ruleId: string;
  /** Normalized statement text, untruncated. */
  statement: string;
  /** 1-based index among findings with the same rule and statement in this file. */
  occurrence: number;
}

/**
 * Fingerprint the findings of ONE file, in the order given. The caller must pass them in
 * a deterministic order (the analyzer's own order is) because the occurrence index depends
 * on it.
 */
export function fingerprintFindings(
  filePath: string,
  findings: readonly FingerprintInput[],
  baseDir: string = process.cwd(),
): FingerprintedFinding[] {
  const normalizedPath = normalizeFindingPath(filePath, baseDir);
  const seen = new Map<string, number>();
  return findings.map((finding) => {
    const statement = normalizeStatementText(finding.statement);
    const key = `${finding.ruleId}\u0000${statement}`;
    const occurrence = (seen.get(key) ?? 0) + 1;
    seen.set(key, occurrence);
    return {
      fingerprint: hashFingerprintParts([finding.ruleId, normalizedPath, statement, occurrence]),
      ruleId: finding.ruleId,
      statement,
      occurrence,
    };
  });
}
