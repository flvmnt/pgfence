/**
 * SARIF 2.1.0 reporter: consumed by GitHub Code Scanning.
 *
 * Upload the output with actions/upload-sarif in your CI workflow to get
 * pgfence findings as inline annotations on pull requests.
 *
 * Statement results carry a region (line and column in the original migration file,
 * when known). File-level results, such as policy violations about the whole file, have
 * an artifact location but no region. Every result carries a `pgfence/v1` partial
 * fingerprint that survives unrelated line moves, and a rule entry with a title, full
 * description, default level, tags and help URI.
 *
 * See: https://docs.github.com/en/code-security/code-scanning/integrating-with-code-scanning/sarif-support-for-code-scanning
 */

import type { AnalysisResult, SourceLocation } from '../types.js';
import { RiskLevel } from '../types.js';
import { countUnanalyzable, summarizeCoverage } from './coverage.js';
import { hasGovernanceNotes } from '../governance.js';
import type { GovernanceSummary } from '../governance.js';
import { checksForReport } from './checks.js';
import { EXTRACTION_WARNING_RULE_ID, FINGERPRINT_KEY, fingerprintFile } from './findings.js';
import {
  EXTRACTION_WARNING_DOCS_URL,
  NO_STATEMENTS_DOCS_URL,
  categoryForRule,
  docsUrlForRule,
  getRuleMetadata,
} from '../rule-catalog.js';

interface SarifRegion {
  startLine: number;
  startColumn?: number;
  endLine?: number;
  endColumn?: number;
}

interface SarifLocation {
  physicalLocation: {
    artifactLocation: { uri: string; uriBaseId?: string };
    region?: SarifRegion;
  };
}

type SarifLevel = 'error' | 'warning' | 'note';

interface SarifResult {
  ruleId: string;
  level: SarifLevel;
  message: { text: string };
  locations: SarifLocation[];
  partialFingerprints: Record<string, string>;
}

interface SarifRule {
  id: string;
  name: string;
  shortDescription: { text: string };
  fullDescription: { text: string };
  helpUri?: string;
  help?: { text: string; markdown: string };
  /** The most severe level any finding of this rule reached in this run */
  defaultConfiguration: { level: SarifLevel };
  properties: { tags: string[] };
}

interface RuleDocs {
  helpUri: string | undefined;
  tags: string[];
  title?: string;
  description?: string;
}

const LEVEL_ORDER: SarifLevel[] = ['note', 'warning', 'error'];

function maxLevel(a: SarifLevel, b: SarifLevel): SarifLevel {
  return LEVEL_ORDER.indexOf(a) >= LEVEL_ORDER.indexOf(b) ? a : b;
}

function riskToLevel(risk: RiskLevel): SarifLevel {
  switch (risk) {
    case RiskLevel.CRITICAL:
    case RiskLevel.HIGH:
      return 'error';
    case RiskLevel.MEDIUM:
      return 'warning';
    case RiskLevel.LOW:
    case RiskLevel.SAFE:
      return 'note';
  }
}

function ruleName(id: string): string {
  return id
    .split(/[-:]/)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join('');
}

function regionOf(location: SourceLocation | undefined): SarifRegion | undefined {
  if (!location) return undefined;
  return {
    startLine: location.startLine,
    startColumn: location.startColumn,
    endLine: location.endLine,
    endColumn: location.endColumn,
  };
}

function locationFor(uri: string, region?: SarifRegion): SarifLocation {
  return {
    physicalLocation: {
      artifactLocation: { uri, uriBaseId: '%SRCROOT%' },
      ...(region ? { region } : {}),
    },
  };
}

/**
 * Register a rule, or fold a further finding into an existing registration. The rule's
 * defaultConfiguration.level is the most severe level any of its findings reached.
 */
function registerRule(
  rules: Map<string, SarifRule>,
  id: string,
  fallbackText: string,
  level: SarifLevel,
  docs: RuleDocs,
): void {
  const existing = rules.get(id);
  if (existing) {
    existing.defaultConfiguration.level = maxLevel(existing.defaultConfiguration.level, level);
    return;
  }
  const title = docs.title ?? fallbackText;
  const description = docs.description ?? fallbackText;
  rules.set(id, {
    id,
    name: ruleName(id),
    shortDescription: { text: title },
    fullDescription: { text: description },
    ...(docs.helpUri
      ? {
          helpUri: docs.helpUri,
          help: {
            text: `${description}\n\nDocumentation: ${docs.helpUri}`,
            markdown: `${description}\n\n[Documentation](${docs.helpUri})`,
          },
        }
      : {}),
    defaultConfiguration: { level },
    properties: { tags: docs.tags },
  });
}

function toSarifResults(
  result: AnalysisResult,
  rules: Map<string, SarifRule>,
): SarifResult[] {
  const sarifResults: SarifResult[] = [];
  const uri = result.filePath.replace(/\\/g, '/');
  const fingerprints = fingerprintFile(result);

  for (const [checkIndex, check] of checksForReport(result).entries()) {
    const effectiveRisk = check.adjustedRisk ?? check.risk;
    if (effectiveRisk === RiskLevel.SAFE) continue;

    const level = riskToLevel(effectiveRisk);
    const meta = getRuleMetadata(check.ruleId);
    registerRule(rules, check.ruleId, check.message, level, {
      helpUri: docsUrlForRule(check.ruleId),
      tags: ['postgres', 'migration', categoryForRule(check.ruleId)],
      title: meta?.title,
      description: meta?.description,
    });

    const messageText = check.safeRewrite
      ? `${check.message} Safe rewrite: ${check.safeRewrite.description}`
      : check.message;

    sarifResults.push({
      ruleId: check.ruleId,
      level,
      message: { text: messageText },
      locations: [locationFor(uri, regionOf(check.location))],
      partialFingerprints: { [FINGERPRINT_KEY]: fingerprints.checks[checkIndex] },
    });
  }

  for (const [violationIndex, v] of result.policyViolations.entries()) {
    const policyRuleId = `policy-${v.ruleId}`;
    const level: SarifLevel = v.severity === 'error' ? 'error' : 'warning';
    const meta = getRuleMetadata(v.ruleId);
    registerRule(rules, policyRuleId, v.message, level, {
      helpUri: docsUrlForRule(v.ruleId),
      tags: ['postgres', 'migration', 'policy'],
      title: meta?.title,
      description: meta?.description,
    });

    sarifResults.push({
      ruleId: policyRuleId,
      level,
      message: { text: `${v.message} Fix: ${v.suggestion}` },
      locations: [locationFor(uri, regionOf(v.location))],
      partialFingerprints: { [FINGERPRINT_KEY]: fingerprints.policyViolations[violationIndex] },
    });
  }

  for (const [warningIndex, warning] of (result.extractionWarnings ?? []).entries()) {
    const level: SarifLevel = warning.unanalyzable ? 'warning' : 'note';
    registerRule(rules, EXTRACTION_WARNING_RULE_ID, 'SQL extraction warning', level, {
      helpUri: EXTRACTION_WARNING_DOCS_URL,
      tags: ['postgres', 'migration', 'coverage'],
      title: 'SQL extraction warning',
      description:
        'pgfence could not statically analyze part of this migration, for example SQL built at runtime. Anything it could not see was not checked.',
    });

    const messageText = warning.unanalyzable
      ? `${warning.message} Statement could not be statically analyzed.`
      : warning.message;
    // Extraction warnings carry a 0-based column; SARIF columns are 1-based.
    const region: SarifRegion | undefined = warning.line != null
      ? {
          startLine: warning.line,
          ...(warning.column != null ? { startColumn: warning.column + 1 } : {}),
        }
      : undefined;

    sarifResults.push({
      ruleId: EXTRACTION_WARNING_RULE_ID,
      level,
      message: { text: messageText },
      locations: [locationFor(uri, region)],
      partialFingerprints: { [FINGERPRINT_KEY]: fingerprints.extractionWarnings[warningIndex] },
    });
  }

  // level 'error', not 'warning': a default GitHub code-scanning gate does not fail on
  // a warning, and a file that was never checked must not upload as a clean run.
  if (result.statementCount === 0 && countUnanalyzable(result) === 0) {
    const noStmtRuleId = 'pgfence-no-statements';
    registerRule(rules, noStmtRuleId, 'File produced no SQL statements', 'error', {
      helpUri: NO_STATEMENTS_DOCS_URL,
      tags: ['postgres', 'migration', 'coverage'],
      title: 'File produced no SQL statements',
      description:
        'pgfence found no SQL statements in this file, so nothing in it was checked. It is reported as an error so that an unchecked file cannot upload as a clean run.',
    });
    sarifResults.push({
      ruleId: noStmtRuleId,
      level: 'error',
      message: { text: '0 SQL statements found. Nothing in this file was checked.' },
      locations: [locationFor(uri)],
      partialFingerprints: { [FINGERPRINT_KEY]: fingerprints.noStatements },
    });
  }

  return sarifResults;
}

/**
 * `governance`, when given and non-empty, is recorded in `runs[0].properties.governance`
 * (a SARIF property bag) next to `coverageSummary`, so a stored artifact still says what
 * was suppressed, excluded, baselined or overridden.
 */
export function reportSARIF(results: AnalysisResult[], governance?: GovernanceSummary): string {
  const rules = new Map<string, SarifRule>();
  const sarifResults: SarifResult[] = [];

  for (const result of results) {
    sarifResults.push(...toSarifResults(result, rules));
  }
  const coverage = summarizeCoverage(results);

  const sarif = {
    $schema: 'https://raw.githubusercontent.com/oasis-tcs/sarif-spec/master/Schemata/sarif-schema-2.1.0.json',
    version: '2.1.0',
    runs: [
      {
        columnKind: 'utf16CodeUnits',
        tool: {
          driver: {
            name: 'pgfence',
            informationUri: 'https://pgfence.com',
            rules: Array.from(rules.values()),
          },
        },
        results: sarifResults,
        properties: {
          coverageSummary: {
            totalStatements: coverage.totalStatements,
            analyzedStatements: coverage.analyzedStatements,
            dynamicStatements: coverage.unanalyzableStatements,
            dynamicStatementLines: coverage.unanalyzableLines,
            coveragePercent: coverage.coveragePercent,
            analyzedNothing: coverage.analyzedNothing,
            filesWithNoStatements: coverage.filesWithNoStatements,
          },
          ...(governance && hasGovernanceNotes(governance) ? { governance } : {}),
        },
      },
    ],
  };

  return JSON.stringify(sarif, null, 2);
}
