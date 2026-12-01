/**
 * Baselines: adopt pgfence on a codebase that already has findings.
 *
 * `pgfence analyze --write-baseline pgfence-baseline.json <files>` records every current
 * finding. `pgfence analyze --baseline pgfence-baseline.json <files>` then suppresses the
 * findings present in that file, reports anything new, and lists baseline entries that no
 * longer match anything.
 *
 * What a baseline can and cannot hide:
 *   - It covers statement findings and policy violations, identified by fingerprint (see
 *     fingerprint.ts), so a finding survives line moves and reformatting but a changed
 *     statement is a new finding.
 *   - It NEVER covers statements that could not be analyzed (dynamic SQL, parse failures).
 *     Those stay UNKNOWN in every report and in the coverage line, baseline or not.
 *   - Suppressed findings are counted in every report, never silently dropped.
 */

import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { AnalysisResult, BaselineEntry, CheckResult, LoadedBaseline, PolicyViolation } from './types.js';
import { fingerprintFindings, normalizeFindingPath } from './fingerprint.js';

/**
 * Version 2 baselines carry the shared 64-hex fingerprint (src/fingerprint.ts), the same
 * value the JSON, SARIF and GitLab reports carry. Version 1 was an unreleased format with
 * its own 40-hex hash; its entries can never match, so it is rejected, not half-honored.
 */
export const BASELINE_VERSION = 2;

/** Statement text kept in an entry is for human review of the baseline diff only. */
const ENTRY_STATEMENT_MAX = 160;

export interface BaselineFile {
  version: typeof BASELINE_VERSION;
  entries: BaselineEntry[];
}

/** A finding's baseline identity, in the order it appears in its file's result. */
export interface FindingIdentity {
  kind: 'check' | 'policy';
  ruleId: string;
  /** Normalized statement text. */
  statement: string;
  fingerprint: string;
}

/**
 * Fingerprint one file's findings: statement checks first, then policy violations, each in
 * analyzer order. Writing a baseline and reading one use this same function on the same
 * lists, which is what keeps the two in agreement.
 */
export function identifyFindings(
  filePath: string,
  checks: readonly CheckResult[],
  violations: readonly PolicyViolation[],
  baseDir: string,
): FindingIdentity[] {
  const inputs = [
    ...checks.map((check) => ({ kind: 'check' as const, ruleId: check.ruleId, statement: check.statement })),
    ...violations.map((violation) => ({
      kind: 'policy' as const,
      ruleId: violation.ruleId,
      statement: violation.statement ?? '',
    })),
  ];
  // Policy violations are fingerprinted as `policy-<ruleId>`, exactly as the reporters do,
  // so the baseline entry equals the finding's `fingerprint` in JSON, SARIF and GitLab.
  const fingerprinted = fingerprintFindings(
    filePath,
    inputs.map((input) => ({
      ruleId: input.kind === 'policy' ? `policy-${input.ruleId}` : input.ruleId,
      statement: input.statement,
    })),
    baseDir,
  );
  return fingerprinted.map((entry, index) => ({
    kind: inputs[index].kind,
    ruleId: inputs[index].ruleId,
    statement: entry.statement,
    fingerprint: entry.fingerprint,
  }));
}

function truncate(text: string): string {
  return text.length <= ENTRY_STATEMENT_MAX ? text : `${text.slice(0, ENTRY_STATEMENT_MAX - 3)}...`;
}

/** Entries for every finding currently in `results`, sorted so the file diffs cleanly. */
export function buildBaselineEntries(results: readonly AnalysisResult[], baseDir: string): BaselineEntry[] {
  const entries: BaselineEntry[] = [];
  for (const result of results) {
    const file = normalizeFindingPath(result.filePath, baseDir);
    for (const finding of identifyFindings(result.filePath, result.checks, result.policyViolations, baseDir)) {
      entries.push({
        fingerprint: finding.fingerprint,
        ruleId: finding.ruleId,
        file,
        kind: finding.kind,
        statement: truncate(finding.statement),
      });
    }
  }
  // Array.prototype.sort is stable, so identical (file, rule, statement) entries keep
  // their occurrence order.
  return entries.sort(
    (a, b) =>
      a.file.localeCompare(b.file) ||
      a.ruleId.localeCompare(b.ruleId) ||
      a.statement.localeCompare(b.statement),
  );
}

export function serializeBaseline(entries: readonly BaselineEntry[]): string {
  const file: BaselineFile = { version: BASELINE_VERSION, entries: [...entries] };
  return `${JSON.stringify(file, null, 2)}\n`;
}

export async function writeBaselineFile(
  baselinePath: string,
  results: readonly AnalysisResult[],
): Promise<number> {
  const resolved = path.resolve(baselinePath);
  const entries = buildBaselineEntries(results, path.dirname(resolved));
  await writeFile(resolved, serializeBaseline(entries), 'utf8');
  return entries.length;
}

function isEntry(value: unknown): value is BaselineEntry {
  if (typeof value !== 'object' || value === null) return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.fingerprint === 'string' &&
    entry.fingerprint.length > 0 &&
    typeof entry.ruleId === 'string' &&
    typeof entry.file === 'string' &&
    (entry.kind === 'check' || entry.kind === 'policy') &&
    typeof entry.statement === 'string'
  );
}

export async function loadBaselineFile(baselinePath: string, cwd: string = process.cwd()): Promise<LoadedBaseline> {
  const resolved = path.resolve(cwd, baselinePath);
  let raw: string;
  try {
    raw = await readFile(resolved, 'utf8');
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(
      `Cannot read baseline file "${baselinePath}": ${message}. ` +
      `Create it with: pgfence analyze --write-baseline ${baselinePath} <files>`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`Baseline file "${baselinePath}" is not valid JSON: ${message}`);
  }
  const file = parsed as (Partial<Omit<BaselineFile, 'version'>> & { version?: unknown }) | null;
  if (typeof file === 'object' && file !== null && file.version === 1) {
    throw new Error(
      `Baseline file "${baselinePath}" was written by an older pgfence build (format version 1) and its ` +
      `fingerprints no longer match. Regenerate it with: pgfence analyze --write-baseline ${baselinePath} <files>`,
    );
  }
  if (typeof file !== 'object' || file === null || file.version !== BASELINE_VERSION) {
    throw new Error(
      `Baseline file "${baselinePath}" has an unsupported format (expected version ${BASELINE_VERSION}). ` +
      `Regenerate it with: pgfence analyze --write-baseline ${baselinePath} <files>`,
    );
  }
  if (!Array.isArray(file.entries) || !file.entries.every(isEntry)) {
    throw new Error(
      `Baseline file "${baselinePath}" is malformed: "entries" must be a list of ` +
      `{ fingerprint, ruleId, file, kind, statement } objects`,
    );
  }
  return { path: baselinePath, baseDir: path.dirname(resolved), entries: file.entries };
}

/**
 * Baseline entries that matched nothing in this run. Only files that were analyzed are
 * considered: an entry for a file that was not part of this run (a `--changed-since`
 * subset, a narrower glob) is not evidence that anything was fixed.
 */
export function findStaleBaselineEntries(
  baseline: LoadedBaseline,
  results: readonly AnalysisResult[],
): BaselineEntry[] {
  const analyzedFiles = new Set(results.map((result) => normalizeFindingPath(result.filePath, baseline.baseDir)));
  const matched = new Set<string>();
  for (const result of results) {
    for (const suppressed of result.suppressed ?? []) {
      if (suppressed.source === 'baseline' && suppressed.fingerprint) matched.add(suppressed.fingerprint);
    }
  }
  return baseline.entries.filter((entry) => analyzedFiles.has(entry.file) && !matched.has(entry.fingerprint));
}
