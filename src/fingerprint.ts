/**
 * Stable finding identity: the ONE fingerprint function.
 *
 * A fingerprint identifies a finding by WHAT it is, not WHERE it sits:
 *
 *   rule ID  +  file path  +  normalized statement text  +  occurrence index
 *
 * so inserting a line above a statement, or reformatting its whitespace and comments,
 * leaves the fingerprint alone, while editing the statement itself, moving it to another
 * file, or adding an identical copy produces a new one. The occurrence index (0 for the
 * first) numbers identical (rule, statement) findings within one file in source order,
 * which keeps two copies of the same statement apart.
 *
 * Baselines, JSON, SARIF and GitLab Code Quality all call this module, so a baseline entry
 * written by `--write-baseline` is the same string as the `fingerprint` the JSON, SARIF
 * (`partialFingerprints["pgfence/v1"]`) and GitLab reports carry for that finding. Reports
 * hash the file path relative to the working directory; a baseline hashes it relative to
 * the directory the baseline file lives in, so the two agree when the baseline sits in the
 * directory pgfence runs from (the documented setup) and a baseline keeps working from
 * any other working directory.
 *
 * Algorithm: SHA-256, hex, over `rule id \n path \n statement \n occurrence`. This is the
 * algorithm JSON schema 1.2 ships; do not change it without bumping the SARIF key.
 */

import { createHash } from 'node:crypto';
import path from 'node:path';
import { normalizeStatementText } from './sql-scan.js';

export { normalizeStatementText };

/**
 * Path used in a fingerprint: relative to `baseDir`, with `/` separators and no leading
 * `./`, so the same file fingerprints the same on every OS. A path outside `baseDir` is
 * kept relative (`../x.sql`) when it was given relative, and as an absolute path without
 * its leading slash when it was given absolute.
 */
export function normalizeReportPath(filePath: string, baseDir: string = process.cwd()): string {
  const resolved = path.resolve(filePath);
  const relative = path.relative(path.resolve(baseDir), resolved);
  const inside = relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
  if (inside) return relative.split(path.sep).join('/');
  const slashed = filePath.replace(/\\/g, '/');
  if (path.isAbsolute(filePath)) return slashed.replace(/^\//, '');
  return (relative === '' ? '.' : relative).split(path.sep).join('/');
}

/**
 * Path shown in a baseline entry: relative to `baseDir`, `/` separators, `.` for the
 * directory itself. Display and stale-entry matching only; it is not hashed.
 */
export function normalizeFindingPath(filePath: string, baseDir: string = process.cwd()): string {
  const absolute = path.resolve(filePath);
  const relative = path.relative(path.resolve(baseDir), absolute);
  return (relative === '' ? '.' : relative).split(path.sep).join('/');
}

export function hashFingerprint(
  ruleId: string,
  filePath: string,
  statement: string,
  occurrence: number,
): string {
  return createHash('sha256')
    .update([ruleId, filePath, statement, String(occurrence)].join('\n'))
    .digest('hex');
}

/**
 * Hands out fingerprints for one file, counting repeats of the same
 * (rule, statement) so identical findings stay distinct. `statement` is normalized here.
 */
export class FingerprintSequence {
  private readonly seen = new Map<string, number>();

  constructor(private readonly reportPath: string) {}

  next(ruleId: string, statement: string): string {
    return this.nextWithOccurrence(ruleId, statement).fingerprint;
  }

  nextWithOccurrence(ruleId: string, statement: string): { fingerprint: string; statement: string; occurrence: number } {
    const normalized = normalizeStatementText(statement);
    const key = `${ruleId}\n${normalized}`;
    const occurrence = this.seen.get(key) ?? 0;
    this.seen.set(key, occurrence + 1);
    return { fingerprint: hashFingerprint(ruleId, this.reportPath, normalized, occurrence), statement: normalized, occurrence };
  }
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
  /** 0-based index among findings with the same rule and statement in this file. */
  occurrence: number;
}

/**
 * Fingerprint the findings of ONE file, in the order given. The caller must pass them in
 * a deterministic order (the analyzer's own order is) because the occurrence index depends
 * on it. `baseDir` is what the path is made relative to.
 */
export function fingerprintFindings(
  filePath: string,
  findings: readonly FingerprintInput[],
  baseDir: string = process.cwd(),
): FingerprintedFinding[] {
  const sequence = new FingerprintSequence(normalizeReportPath(filePath, baseDir));
  return findings.map((finding) => ({
    ruleId: finding.ruleId,
    ...sequence.nextWithOccurrence(finding.ruleId, finding.statement),
  }));
}
