/**
 * GitLab Code Quality reporter.
 *
 * Produces a JSON array consumable by GitLab CI as a Code Quality artifact:
 *   artifacts:
 *     reports:
 *       codequality: gl-code-quality-report.json
 *
 * See: https://docs.gitlab.com/ci/testing/code_quality/
 *
 * Statement findings report the line of the statement in the original migration file
 * (the line of the query call for ORM migrations). Findings with no known position, such
 * as file-level policy violations, report line 1. Fingerprints are shared with the JSON
 * and SARIF outputs and do not depend on line numbers.
 *
 * The Code Quality format is a bare array of violations with no run-level field, so the
 * governance summary (suppressions, baselines, excludes, severity overrides) cannot live
 * in this artifact without inventing fields that make the report invalid. It is written to
 * stderr by the CLI instead; capture it in the CI log or use `--output json` or
 * `--output sarif`, which carry it in the artifact.
 */

import type { AnalysisResult, SourceLocation } from '../types.js';
import { RiskLevel } from '../types.js';
import { countUnanalyzable, formatCoverageLine, summarizeCoverage } from './coverage.js';
import { checksForReport } from './checks.js';
import {
  EXTRACTION_WARNING_RULE_ID,
  fingerprintFile,
  hashFingerprint,
  normalizeReportPath,
} from './findings.js';

type GitLabSeverity = 'info' | 'minor' | 'major' | 'critical' | 'blocker';

interface GitLabViolation {
  description: string;
  check_name: string;
  fingerprint: string;
  severity: GitLabSeverity;
  location: {
    path: string;
    lines: { begin: number; end?: number };
  };
}

function riskToSeverity(risk: RiskLevel): GitLabSeverity {
  switch (risk) {
    case RiskLevel.CRITICAL: return 'blocker';
    case RiskLevel.HIGH: return 'major';
    case RiskLevel.MEDIUM: return 'minor';
    case RiskLevel.LOW:
    case RiskLevel.SAFE: return 'info';
  }
}

function linesOf(location: SourceLocation | undefined): { begin: number; end?: number } {
  if (!location) return { begin: 1 };
  return location.endLine > location.startLine
    ? { begin: location.startLine, end: location.endLine }
    : { begin: location.startLine };
}

export function reportGitLab(results: AnalysisResult[]): string {
  const violations: GitLabViolation[] = [];

  for (const result of results) {
    const filePath = normalizeReportPath(result.filePath);
    const fingerprints = fingerprintFile(result);

    for (const [index, check] of checksForReport(result).entries()) {
      const effectiveRisk = check.adjustedRisk ?? check.risk;
      violations.push({
        description: check.message,
        check_name: check.ruleId,
        fingerprint: fingerprints.checks[index],
        severity: riskToSeverity(effectiveRisk),
        location: { path: filePath, lines: linesOf(check.location) },
      });
    }

    for (const [index, warning] of (result.extractionWarnings ?? []).entries()) {
      violations.push({
        description: `${warning.message}${warning.unanalyzable ? ' [UNANALYZABLE]' : ''}`,
        check_name: EXTRACTION_WARNING_RULE_ID,
        fingerprint: fingerprints.extractionWarnings[index],
        severity: warning.unanalyzable ? 'minor' : 'info',
        location: { path: filePath, lines: { begin: warning.line ?? 1 } },
      });
    }

    for (const [index, v] of result.policyViolations.entries()) {
      violations.push({
        description: `${v.message} Fix: ${v.suggestion}`,
        check_name: `policy-${v.ruleId}`,
        fingerprint: fingerprints.policyViolations[index],
        severity: v.severity === 'error' ? 'critical' : 'minor',
        location: { path: filePath, lines: linesOf(v.location) },
      });
    }

    // 'major', not 'info': a file that was never checked has to be able to fail a
    // realistic GitLab Code Quality threshold.
    if (result.statementCount === 0 && countUnanalyzable(result) === 0) {
      violations.push({
        description: '0 SQL statements found. Nothing in this file was checked.',
        check_name: 'pgfence-no-statements',
        fingerprint: fingerprints.noStatements,
        severity: 'major',
        location: { path: filePath, lines: { begin: 1 } },
      });
    }
  }

  const firstWarningResult = results.find((result) =>
    result.extractionWarnings?.some((warning) => typeof warning.line === 'number'),
  );
  const firstPath = normalizeReportPath(
    firstWarningResult?.filePath ?? results[0]?.filePath ?? 'pgfence-coverage',
  );
  const firstWarningLine = firstWarningResult?.extractionWarnings
    ?.find((warning) => typeof warning.line === 'number')?.line;
  const coverage = summarizeCoverage(results);
  violations.push({
    description: formatCoverageLine(coverage),
    check_name: 'pgfence-coverage-summary',
    severity: coverage.analyzedNothing ? 'major' : 'info',
    location: { path: firstPath, lines: { begin: firstWarningLine ?? 1 } },
    fingerprint: hashFingerprint('pgfence-coverage-summary', firstPath, '', 0),
  });

  return JSON.stringify(violations, null, 2);
}
