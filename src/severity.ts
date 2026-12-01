/**
 * Per-rule severity overrides (the `rules` table in .pgfence.toml / .pgfence.json).
 *
 * An override is keyed by an exact rule ID and is either `off` or a risk level:
 *
 *   - For a statement check, the level replaces the check's base `risk`. Size-aware
 *     scoring (--db-url / --stats-file) still applies on top of the overridden level.
 *   - For a policy check, which only has `error` and `warning`, SAFE / LOW / MEDIUM map to
 *     `warning` and HIGH / CRITICAL map to `error`. `error` is what fails a run.
 *   - `off` removes the rule's findings, exactly like `disable-rules`.
 *
 * Nothing here ever matches a rule by pattern: a rule is turned down or off only when its
 * ID is written out, and every active override is echoed in the run's governance summary
 * so a lowered or disabled rule is visible in the report, never silent.
 */

import type { LoadedPlugins } from './plugins.js';
import { RiskLevel } from './types.js';
import type { CheckResult, PolicyViolation, RuleSeverityOverride } from './types.js';
import { describeUnknownRuleId, isBuiltinRuleId } from './rule-ids.js';

export type SeverityOverrides = Record<string, RuleSeverityOverride>;

export function policySeverityForRisk(risk: RiskLevel): PolicyViolation['severity'] {
  return risk === RiskLevel.HIGH || risk === RiskLevel.CRITICAL ? 'error' : 'warning';
}

/** True when the rule is switched off by name in the severity overrides. */
export function isRuleOff(ruleId: string, overrides?: SeverityOverrides): boolean {
  return overrides?.[ruleId] === 'off';
}

/** Drop findings for rules set to `off` and apply the overridden risk to the rest. */
export function applyCheckSeverityOverrides(
  checks: CheckResult[],
  overrides?: SeverityOverrides,
): CheckResult[] {
  if (!overrides || Object.keys(overrides).length === 0) return checks;
  const kept: CheckResult[] = [];
  for (const check of checks) {
    const override = overrides[check.ruleId];
    if (override === 'off') continue;
    if (override !== undefined) check.risk = override;
    kept.push(check);
  }
  return kept;
}

/** Drop violations for rules set to `off` and map the overridden level to error/warning. */
export function applyPolicySeverityOverrides(
  violations: PolicyViolation[],
  overrides?: SeverityOverrides,
): PolicyViolation[] {
  if (!overrides || Object.keys(overrides).length === 0) return violations;
  const kept: PolicyViolation[] = [];
  for (const violation of violations) {
    const override = overrides[violation.ruleId];
    if (override === 'off') continue;
    if (override !== undefined) violation.severity = policySeverityForRisk(override);
    kept.push(violation);
  }
  return kept;
}

/**
 * Config-file validation can only vouch for built-in rule IDs; a `plugin:` ID is checked
 * here, once the plugins are actually loaded, so a typo in a plugin rule ID is as loud as
 * a typo in a built-in one.
 */
export function validateSeverityOverrides(overrides: SeverityOverrides | undefined, plugins: LoadedPlugins): void {
  if (!overrides) return;
  const pluginIds = new Set([...plugins.rules, ...plugins.policies].map((entry) => entry.ruleId));
  for (const ruleId of Object.keys(overrides)) {
    if (isBuiltinRuleId(ruleId) || pluginIds.has(ruleId)) continue;
    const loaded = pluginIds.size > 0 ? ` Loaded plugin rule IDs: ${[...pluginIds].join(', ')}.` : ' No plugins are loaded.';
    throw new Error(`Invalid "rules" config: ${describeUnknownRuleId(ruleId)}${loaded}`);
  }
}

export interface SeverityOverrideSummary {
  /** Rule IDs switched off by name. */
  off: string[];
  /** Rule IDs whose level was changed, with the level they were set to. */
  changed: Record<string, string>;
}

export function summarizeSeverityOverrides(overrides?: SeverityOverrides): SeverityOverrideSummary {
  const summary: SeverityOverrideSummary = { off: [], changed: {} };
  for (const [ruleId, level] of Object.entries(overrides ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
    if (level === 'off') summary.off.push(ruleId);
    else summary.changed[ruleId] = level;
  }
  return summary;
}
