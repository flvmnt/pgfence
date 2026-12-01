/**
 * Suppression bookkeeping for one analyzed file.
 *
 * Findings can be suppressed three ways: an inline ignore comment on a statement, a
 * `pgfence-ignore-file` comment, or a baseline. None of them may make a finding
 * disappear without a trace, so every suppression is recorded here and ends up on the
 * file's result. This class also produces the ignore diagnostics: an ignore that
 * suppressed nothing, an ignore that has expired, and an ignore whose expiry could not be
 * understood.
 */

import { directiveCovers, findActiveDirective } from './ignores.js';
import type { IgnoreDirective } from './ignores.js';
import { identifyFindings } from './baseline.js';
import { makePreview } from './parser.js';
import type { ParsedStatement } from './parser.js';
import type { PolicySuppression } from './rules/policy.js';
import type {
  CheckResult,
  IgnoreDiagnostic,
  LoadedBaseline,
  PgfenceConfig,
  PolicyViolation,
  SuppressedFinding,
  SuppressionSource,
} from './types.js';

const PREVIEW_LENGTH = 80;

export class FileSuppressions {
  readonly suppressed: SuppressedFinding[] = [];
  private readonly used = new Set<IgnoreDirective>();
  /** Expired directives, with how many findings they would have covered. */
  private readonly expiredHits = new Map<IgnoreDirective, number>();

  constructor(
    private readonly filePath: string,
    /** True when the SQL is the file's own text, so comment line numbers are file line numbers. */
    private readonly linesAreFileLines: boolean,
    private readonly config: PgfenceConfig,
  ) {}

  private record(
    source: SuppressionSource,
    kind: 'check' | 'policy',
    ruleId: string,
    statement: string | undefined,
    directive?: IgnoreDirective,
    fingerprint?: string,
  ): void {
    if (directive) this.used.add(directive);
    this.suppressed.push({
      ruleId,
      kind,
      source,
      ...(statement ? { statementPreview: makePreview(statement, PREVIEW_LENGTH) } : {}),
      ...(directive?.reason ? { reason: directive.reason } : {}),
      ...(directive?.expires ? { expires: directive.expires } : {}),
      ...(fingerprint ? { fingerprint } : {}),
    });
  }

  /** True (and recorded) when an inline ignore comment on `stmt` suppresses `check`. */
  suppressCheckInline(stmt: ParsedStatement, check: CheckResult): boolean {
    const covered = stmt.ignoredRules?.includes('*') === true || stmt.ignoredRules?.includes(check.ruleId) === true;
    if (!covered) {
      // Not suppressed. If an expired comment would have covered it, remember that, so the
      // diagnostic can say this finding is reported again because the ignore ran out.
      for (const directive of stmt.ignoreDirectives ?? []) {
        if (directive.status !== 'active' && directiveCovers(directive, check.ruleId)) {
          this.expiredHits.set(directive, (this.expiredHits.get(directive) ?? 0) + 1);
        }
      }
      return false;
    }
    this.record(
      'inline-ignore',
      'check',
      check.ruleId,
      stmt.sql,
      findActiveDirective(stmt.ignoreDirectives, check.ruleId),
    );
    return true;
  }

  /** Callback for `checkPolicies`: records a policy violation an inline ignore suppressed. */
  policySuppressed = (event: PolicySuppression): void => {
    this.record(
      'inline-ignore',
      'policy',
      event.ruleId,
      event.fileLevel ? undefined : event.stmt?.sql,
      event.directive,
    );
  };

  /** Drop findings covered by an active `pgfence-ignore-file` comment. */
  applyFileIgnores<T extends CheckResult | PolicyViolation>(
    items: T[],
    kind: 'check' | 'policy',
    fileDirectives: readonly IgnoreDirective[],
  ): T[] {
    if (fileDirectives.length === 0) return items;
    const kept: T[] = [];
    for (const item of items) {
      const directive = findActiveDirective(fileDirectives, item.ruleId);
      if (!directive) {
        for (const expired of fileDirectives) {
          if (expired.status !== 'active' && directiveCovers(expired, item.ruleId)) {
            this.expiredHits.set(expired, (this.expiredHits.get(expired) ?? 0) + 1);
          }
        }
        kept.push(item);
        continue;
      }
      this.record('file-ignore', kind, item.ruleId, statementOf(item), directive);
    }
    return kept;
  }

  /**
   * Drop findings present in `baseline`. Only ever applied to checks and policy violations,
   * never to extraction warnings: a statement pgfence could not analyze stays UNKNOWN.
   */
  applyBaseline(
    checks: CheckResult[],
    violations: PolicyViolation[],
    baseline: LoadedBaseline,
  ): { checks: CheckResult[]; violations: PolicyViolation[] } {
    const known = new Set(baseline.entries.map((entry) => entry.fingerprint));
    const identities = identifyFindings(this.filePath, checks, violations, baseline.baseDir);
    const keptChecks: CheckResult[] = [];
    const keptViolations: PolicyViolation[] = [];
    checks.forEach((check, index) => {
      const identity = identities[index];
      if (known.has(identity.fingerprint)) {
        this.record('baseline', 'check', check.ruleId, check.statement, undefined, identity.fingerprint);
      } else {
        keptChecks.push(check);
      }
    });
    violations.forEach((violation, index) => {
      const identity = identities[checks.length + index];
      if (known.has(identity.fingerprint)) {
        this.record('baseline', 'policy', violation.ruleId, violation.statement, undefined, identity.fingerprint);
      } else {
        keptViolations.push(violation);
      }
    });
    return { checks: keptChecks, violations: keptViolations };
  }

  /** Diagnostics for every ignore comment in the file that is not working as intended. */
  diagnostics(directives: readonly IgnoreDirective[]): IgnoreDiagnostic[] {
    const diagnostics: IgnoreDiagnostic[] = [];
    for (const directive of directives) {
      const base = {
        filePath: this.filePath,
        ...(this.linesAreFileLines ? { line: directive.line } : {}),
        rules: directive.rules,
        scope: directive.scope,
        ...(directive.reason ? { reason: directive.reason } : {}),
        ...(directive.expires ? { expires: directive.expires } : {}),
      };
      const text = `"-- ${directive.raw}"`;
      if (directive.status === 'invalid-expiry') {
        diagnostics.push({
          ...base,
          kind: 'invalid-expiry',
          message:
            `Ignore with an unusable expiry: ${text}. "${directive.expires}" is not a YYYY-MM-DD date, ` +
            `so this ignore is NOT applied and the finding is reported.`,
        });
      } else if (directive.status === 'expired') {
        const hits = this.expiredHits.get(directive) ?? 0;
        const effect = hits > 0
          ? `${hits} finding${hits === 1 ? ' is' : 's are'} reported again`
          : 'it no longer suppresses anything';
        diagnostics.push({
          ...base,
          kind: 'expired',
          message:
            `Expired ignore: ${text} expired on ${directive.expires}; ${effect}. ` +
            `Re-review it, then extend the date or remove the comment.`,
        });
      } else if (!this.used.has(directive) && !this.allRulesTurnedOff(directive)) {
        diagnostics.push({
          ...base,
          kind: 'unused',
          message:
            `Unused ignore: ${text} did not suppress any finding. ` +
            `Remove it, or check that the rule ID is spelled correctly.`,
        });
      }
    }
    return diagnostics;
  }

  /**
   * An ignore for a rule that this run has switched off (`disable-rules`, `--enable-rules`
   * that leaves it out, or a severity override of `off`) cannot suppress anything, and
   * saying so would be noise: the rule is not running, the comment is not wrong.
   */
  private allRulesTurnedOff(directive: IgnoreDirective): boolean {
    if (directive.rules.includes('*')) return false;
    return directive.rules.every((ruleId) => isRuleTurnedOff(ruleId, this.config));
  }
}

export function isRuleTurnedOff(ruleId: string, config: PgfenceConfig): boolean {
  if (config.severityOverrides?.[ruleId] === 'off') return true;
  if (config.rules?.disable?.includes(ruleId)) return true;
  const enable = config.rules?.enable;
  return enable !== undefined && enable.length > 0 && !enable.includes(ruleId);
}

function statementOf(item: CheckResult | PolicyViolation): string | undefined {
  return 'statement' in item ? item.statement : undefined;
}
