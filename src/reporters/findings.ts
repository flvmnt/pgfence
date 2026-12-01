/**
 * Shared identity for findings across every machine-readable output.
 *
 * JSON, SARIF and GitLab Code Quality all need to say "this is the same finding as
 * last run". They share one fingerprint function so the identifiers agree and so a
 * finding keeps its identity when unrelated lines move.
 *
 * A fingerprint is a hash of: rule id, file path, the normalised statement text, and
 * an occurrence index. The line number is deliberately NOT an input: inserting a line
 * above a finding must not make a code-scanning tool report it as fixed and new.
 * Normalisation strips comments, collapses whitespace and drops the trailing
 * semicolon, so re-indenting or re-commenting a statement keeps its identity while
 * editing the statement does not. The occurrence index (0 for the first, 1 for the
 * next, ...) tells apart identical findings in one file, such as the same statement
 * twice.
 */

import { createHash } from 'node:crypto';
import path from 'node:path';
import type { AnalysisResult, ExtractionWarning, TraceResult } from '../types.js';
import { normalizeStatementText } from '../sql-scan.js';
import { checksForReport } from './checks.js';

/** Name of the SARIF partialFingerprints entry, versioned so the algorithm can change. */
export const FINGERPRINT_KEY = 'pgfence/v1';

/** Rule id used for findings that originate from extraction warnings. */
export const EXTRACTION_WARNING_RULE_ID = 'pgfence-extraction-warning';

/**
 * Path as it appears in reports: relative to the working directory with no leading
 * `./`, so the same file fingerprints identically on a laptop and in CI.
 */
export function normalizeReportPath(filePath: string): string {
  const slashed = filePath.replace(/\\/g, '/');
  if (path.isAbsolute(filePath)) {
    const relative = path.relative(process.cwd(), filePath);
    if (!relative.startsWith('..') && !path.isAbsolute(relative)) {
      return relative.replace(/\\/g, '/');
    }
  }
  return slashed.replace(/^\.\//, '').replace(/^\//, '');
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
 * (rule, path, statement) so identical findings stay distinct.
 */
export class FingerprintSequence {
  private readonly seen = new Map<string, number>();

  constructor(private readonly reportPath: string) {}

  next(ruleId: string, statement: string): string {
    const normalized = normalizeStatementText(statement);
    const key = `${ruleId}\n${normalized}`;
    const occurrence = this.seen.get(key) ?? 0;
    this.seen.set(key, occurrence + 1);
    return hashFingerprint(ruleId, this.reportPath, normalized, occurrence);
  }
}

/**
 * Text that identifies an extraction warning independent of where it sits: line
 * references inside the message are neutralised so the warning survives line shifts.
 */
export function warningFingerprintText(warning: ExtractionWarning): string {
  return warning.message.replace(/\b(lines?)\s+\d+/gi, '$1 N');
}

export interface FileFingerprints {
  /** One per entry of checksForReport(result), same order */
  checks: string[];
  /** One per extraction warning, same order */
  extractionWarnings: string[];
  /** One per policy violation, same order */
  policyViolations: string[];
  /** For the synthetic "no statements" finding */
  noStatements: string;
}

/** Fingerprints for every finding in one file's result. */
export function fingerprintFile(result: AnalysisResult): FileFingerprints {
  const reportPath = normalizeReportPath(result.filePath);
  const sequence = new FingerprintSequence(reportPath);
  return {
    checks: checksForReport(result).map((check) => sequence.next(check.ruleId, check.statement)),
    extractionWarnings: (result.extractionWarnings ?? []).map((warning) =>
      sequence.next(EXTRACTION_WARNING_RULE_ID, warningFingerprintText(warning)),
    ),
    policyViolations: result.policyViolations.map((violation) =>
      sequence.next(`policy-${violation.ruleId}`, violation.statement ?? ''),
    ),
    noStatements: sequence.next('pgfence-no-statements', ''),
  };
}

/**
 * Fingerprints for an arbitrary list of checks (used for the JSON `checks` and
 * `traceChecks` arrays, which are reported separately but must agree with the SARIF and
 * GitLab fingerprints for the same finding).
 */
export function fingerprintChecks(
  filePath: string,
  checks: Array<{ ruleId: string; statement: string }>,
): string[] {
  const sequence = new FingerprintSequence(normalizeReportPath(filePath));
  return checks.map((check) => sequence.next(check.ruleId, check.statement));
}

export function traceChecksOf(result: AnalysisResult): TraceResult['traceChecks'] | undefined {
  const traceChecks = (result as Partial<TraceResult>).traceChecks;
  return Array.isArray(traceChecks) ? traceChecks : undefined;
}
