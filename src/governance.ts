/**
 * The "what did pgfence NOT report, and why" summary of a run.
 *
 * Ignore comments, baselines, file excludes, --changed-since and severity overrides all
 * make a run quieter. Each of them is allowed to, and none of them is allowed to do it
 * invisibly: this summary is printed with every report that has something to say, and is a
 * `governance` object in the JSON report. It sits beside the coverage line, which is
 * unchanged: statements pgfence could not analyze are still counted there as UNKNOWN,
 * whatever is suppressed here.
 */

import { findStaleBaselineEntries } from './baseline.js';
import type { ExcludedFile, FileSelection } from './file-selection.js';
import { summarizeSeverityOverrides } from './severity.js';
import type { SeverityOverrideSummary } from './severity.js';
import type {
  AnalysisResult,
  BaselineEntry,
  IgnoreDiagnostic,
  PgfenceConfig,
  SuppressedFinding,
} from './types.js';

export interface GovernanceSummary {
  suppressed: {
    total: number;
    inlineIgnore: number;
    fileIgnore: number;
    baseline: number;
  };
  /** Findings still reported (checks and policy violations), so "new vs baselined" is visible. */
  reportedFindings: number;
  ignoreDiagnostics: IgnoreDiagnostic[];
  baseline?: {
    path: string;
    entries: number;
    /** Entries for analyzed files that no longer match any finding. */
    stale: BaselineEntry[];
  };
  excluded: ExcludedFile[];
  changedSince?: NonNullable<FileSelection['changedSince']>;
  severityOverrides: SeverityOverrideSummary;
  assumeInTransaction: boolean;
  /**
   * Config keys that are set but that this command does not apply (`trace` does not
   * apply `exclude` or `baseline`). Present only when non-empty, so the summary is
   * unchanged for commands that apply everything.
   */
  notApplied?: string[];
}

export function buildGovernanceSummary(
  results: readonly AnalysisResult[],
  config: PgfenceConfig,
  selection?: Pick<FileSelection, 'excluded' | 'changedSince'>,
  notApplied: readonly string[] = [],
): GovernanceSummary {
  const suppressedAll: SuppressedFinding[] = results.flatMap((result) => result.suppressed ?? []);
  const countBy = (source: SuppressedFinding['source']): number =>
    suppressedAll.filter((entry) => entry.source === source).length;

  const summary: GovernanceSummary = {
    suppressed: {
      total: suppressedAll.length,
      inlineIgnore: countBy('inline-ignore'),
      fileIgnore: countBy('file-ignore'),
      baseline: countBy('baseline'),
    },
    reportedFindings: results.reduce((sum, result) => sum + result.checks.length + result.policyViolations.length, 0),
    ignoreDiagnostics: results.flatMap((result) => result.ignoreDiagnostics ?? []),
    excluded: selection?.excluded ?? [],
    severityOverrides: summarizeSeverityOverrides(config.severityOverrides),
    assumeInTransaction: config.assumeInTransaction === true,
  };
  if (selection?.changedSince) summary.changedSince = selection.changedSince;
  if (notApplied.length > 0) summary.notApplied = [...notApplied];
  if (config.baseline) {
    summary.baseline = {
      path: config.baseline.path,
      entries: config.baseline.entries.length,
      stale: findStaleBaselineEntries(config.baseline, results),
    };
  }
  return summary;
}

/** True when there is anything worth printing. A run that uses none of the features stays quiet. */
export function hasGovernanceNotes(summary: GovernanceSummary): boolean {
  return (
    summary.suppressed.total > 0 ||
    summary.ignoreDiagnostics.length > 0 ||
    summary.baseline !== undefined ||
    summary.excluded.length > 0 ||
    summary.changedSince !== undefined ||
    summary.severityOverrides.off.length > 0 ||
    Object.keys(summary.severityOverrides.changed).length > 0 ||
    summary.assumeInTransaction ||
    (summary.notApplied?.length ?? 0) > 0
  );
}

const LIST_LIMIT = 10;

function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return count === 1 ? singular : pluralForm;
}

function suppressedSentence(summary: GovernanceSummary): string | null {
  const { total, inlineIgnore, fileIgnore, baseline } = summary.suppressed;
  if (total === 0) return null;
  const parts: string[] = [];
  if (inlineIgnore > 0) parts.push(`${inlineIgnore} by inline ignore`);
  if (fileIgnore > 0) parts.push(`${fileIgnore} by pgfence-ignore-file`);
  if (baseline > 0) parts.push(`${baseline} by baseline ${summary.baseline?.path ?? ''}`.trim());
  return `${total} ${plural(total, 'finding')} suppressed (${parts.join(', ')}).`;
}

function limited(items: string[], render: (item: string) => string): string[] {
  const lines = items.slice(0, LIST_LIMIT).map(render);
  if (items.length > LIST_LIMIT) lines.push(render(`+${items.length - LIST_LIMIT} more`));
  return lines;
}

/** Plain-text lines, one note per line, indented items beneath. */
export function formatGovernanceLines(summary: GovernanceSummary): string[] {
  const lines: string[] = [];

  const suppressed = suppressedSentence(summary);
  if (suppressed) {
    const tail = summary.baseline
      ? ` ${summary.reportedFindings} ${plural(summary.reportedFindings, 'finding')} not in the baseline ${summary.reportedFindings === 1 ? 'is' : 'are'} reported.`
      : '';
    lines.push(`${suppressed}${tail}`);
  } else if (summary.baseline) {
    lines.push(
      `Baseline ${summary.baseline.path} (${summary.baseline.entries} ${plural(summary.baseline.entries, 'entry', 'entries')}) ` +
      `suppressed nothing in this run. ${summary.reportedFindings} ${plural(summary.reportedFindings, 'finding')} reported.`,
    );
  }

  if (summary.baseline && summary.baseline.stale.length > 0) {
    const stale = summary.baseline.stale;
    lines.push(
      `${stale.length} baseline ${plural(stale.length, 'entry', 'entries')} no longer ${plural(stale.length, 'matches', 'match')} ` +
      `any finding (fixed, or the statement changed). Regenerate with --write-baseline:`,
    );
    const rendered = stale.map((entry) => `${entry.ruleId} in ${entry.file}: ${entry.statement}`);
    lines.push(...limited(rendered, (item) => `  - ${item}`));
  }

  if (summary.ignoreDiagnostics.length > 0) {
    lines.push(`${summary.ignoreDiagnostics.length} ignore ${plural(summary.ignoreDiagnostics.length, 'comment needs', 'comments need')} attention:`);
    const rendered = summary.ignoreDiagnostics.map(
      (d) => `${d.filePath}${d.line ? `:${d.line}` : ''}: ${d.message}`,
    );
    lines.push(...limited(rendered, (item) => `  - ${item}`));
  }

  if (summary.excluded.length > 0) {
    const patterns = [...new Set(summary.excluded.map((entry) => entry.pattern))];
    lines.push(
      `${summary.excluded.length} ${plural(summary.excluded.length, 'file')} excluded by config "exclude" ` +
      `(${patterns.join(', ')}); not analyzed.`,
    );
    lines.push(...limited(summary.excluded.map((entry) => entry.file), (item) => `  - ${item}`));
  }

  if (summary.changedSince) {
    const { ref, considered, selected } = summary.changedSince;
    lines.push(
      `--changed-since ${ref}: analyzing ${selected} of ${considered} ${plural(considered, 'file')}; ` +
      `${considered - selected} unchanged ${plural(considered - selected, 'file')} not analyzed.`,
    );
  }

  const { off, changed } = summary.severityOverrides;
  if (off.length > 0) {
    lines.push(`Rules switched off by config: ${off.join(', ')}.`);
  }
  const changedEntries = Object.entries(changed);
  if (changedEntries.length > 0) {
    lines.push(`Rule severities changed by config: ${changedEntries.map(([rule, level]) => `${rule} -> ${level}`).join(', ')}.`);
  }
  if (summary.notApplied && summary.notApplied.length > 0) {
    lines.push(
      `Config ${summary.notApplied.map((key) => `"${key}"`).join(' and ')} ${summary.notApplied.length === 1 ? 'is' : 'are'} ` +
      `set but not applied by trace: every file given is traced and every finding is reported.`,
    );
  }
  if (summary.assumeInTransaction) {
    lines.push('assume-in-transaction is on: migrations are treated as running inside a transaction.');
  }
  return lines;
}

/** The same notes as markdown, for the GitHub PR comment. */
export function formatGovernanceMarkdown(summary: GovernanceSummary): string {
  const lines = formatGovernanceLines(summary);
  if (lines.length === 0) return '';
  const out: string[] = ['', '#### Suppressed and skipped', ''];
  for (const line of lines) {
    out.push(line.startsWith('  - ') ? line.replace(/^ {2}- /, '  - ') : `- ${line}`);
  }
  return out.join('\n');
}

export function formatGovernanceText(summary: GovernanceSummary): string {
  const lines = formatGovernanceLines(summary);
  return lines.length === 0 ? '' : `\n${lines.map((line) => `  ${line}`).join('\n')}\n`;
}
