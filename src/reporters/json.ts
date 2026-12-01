/**
 * JSON reporter: machine-readable output.
 *
 * Wraps results in a metadata envelope with version and coverage stats.
 *
 * Schema history (additive changes only, so consumers of an older version keep working):
 *   1.1  coverage summary
 *   1.2  per finding: `fingerprint` (stable across line moves), `docsUrl`; per statement
 *        finding and statement-level policy violation: `location` (1-based line and
 *        column in the original source file) and `statement` on policy violations;
 *        per extraction warning: `fingerprint`, `docsUrl`; top level `governance` (what
 *        was suppressed, excluded, skipped by --changed-since or overridden, present
 *        only when a governance feature was in use, and carrying `notApplied` for
 *        trace); per result `suppressed` (findings hidden by an inline ignore, a
 *        file-level ignore or a baseline, with source, reason and fingerprint)
 */

import type { AnalysisResult, CheckResult, ExtractionWarning, PolicyViolation } from '../types.js';
import { hasGovernanceNotes } from '../governance.js';
import type { GovernanceSummary } from '../governance.js';
import { summarizeCoverage } from './coverage.js';
import { docsUrlForRule, EXTRACTION_WARNING_DOCS_URL } from '../rule-catalog.js';
import { fingerprintChecks, fingerprintFile, traceChecksOf } from './findings.js';

export const JSON_SCHEMA_VERSION = '1.2';

function enrichChecks<T extends CheckResult>(filePath: string, checks: T[]): Array<T & { fingerprint: string; docsUrl?: string }> {
  const fingerprints = fingerprintChecks(filePath, checks);
  return checks.map((check, i) => {
    const docsUrl = docsUrlForRule(check.ruleId);
    return { ...check, fingerprint: fingerprints[i], ...(docsUrl ? { docsUrl } : {}) };
  });
}

function enrichPolicyViolations(
  violations: PolicyViolation[],
  fingerprints: string[],
): Array<PolicyViolation & { fingerprint: string; docsUrl?: string }> {
  return violations.map((violation, i) => {
    const docsUrl = docsUrlForRule(violation.ruleId);
    return { ...violation, fingerprint: fingerprints[i], ...(docsUrl ? { docsUrl } : {}) };
  });
}

function enrichWarnings(
  warnings: ExtractionWarning[],
  fingerprints: string[],
): Array<ExtractionWarning & { fingerprint: string; docsUrl: string }> {
  return warnings.map((warning, i) => ({
    ...warning,
    fingerprint: fingerprints[i],
    docsUrl: EXTRACTION_WARNING_DOCS_URL,
  }));
}

function enrichResult(result: AnalysisResult): AnalysisResult {
  const fingerprints = fingerprintFile(result);
  const traceChecks = traceChecksOf(result);
  return {
    ...result,
    checks: enrichChecks(result.filePath, result.checks),
    ...(traceChecks ? { traceChecks: enrichChecks(result.filePath, traceChecks) } : {}),
    policyViolations: enrichPolicyViolations(result.policyViolations, fingerprints.policyViolations),
    ...(result.extractionWarnings
      ? { extractionWarnings: enrichWarnings(result.extractionWarnings, fingerprints.extractionWarnings) }
      : {}),
  };
}

export function reportJSON(results: AnalysisResult[], governance?: GovernanceSummary): string {
  const coverage = summarizeCoverage(results);

  const report = {
    version: JSON_SCHEMA_VERSION,
    coverage: {
      totalStatements: coverage.totalStatements,
      analyzedStatements: coverage.analyzedStatements,
      dynamicStatements: coverage.unanalyzableStatements,
      dynamicStatementLines: coverage.unanalyzableLines,
      coveragePercent: coverage.coveragePercent,
      analyzedNothing: coverage.analyzedNothing,
      filesWithNoStatements: coverage.filesWithNoStatements,
    },
    // What was suppressed or skipped, and why. Present only when something was.
    ...(governance && hasGovernanceNotes(governance) ? { governance } : {}),
    results: results.map(enrichResult),
  };

  return JSON.stringify(report, null, 2);
}
