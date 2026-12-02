/**
 * Registry of every built-in rule and policy ID pgfence can emit.
 *
 * Used to validate user-supplied rule IDs (per-rule severity overrides in config)
 * so a typo is a loud error that lists the valid IDs, never a silent no-op that
 * leaves a rule at its default severity while the user believes it was changed.
 *
 * Plugin rule IDs are namespaced with `plugin:` (see plugins.ts) and are not listed
 * here; they are validated against the loaded plugins at analysis time.
 *
 * Derived from the rule catalog (src/rule-catalog.ts), the single list of built-in rule
 * IDs. tests/severity-overrides.test.ts scans src/rules/ and fails with the exact IDs to
 * add to or remove from the catalog.
 */

import { RULE_CATALOG } from './rule-catalog.js';

export const BUILTIN_RULE_IDS: readonly string[] = Object.keys(RULE_CATALOG).sort();

const BUILTIN_SET: ReadonlySet<string> = new Set(BUILTIN_RULE_IDS);

export const PLUGIN_RULE_PREFIX = 'plugin:';

export function isBuiltinRuleId(ruleId: string): boolean {
  return BUILTIN_SET.has(ruleId);
}

export function isPluginRuleId(ruleId: string): boolean {
  return ruleId.startsWith(PLUGIN_RULE_PREFIX);
}

/**
 * Error text for an unknown rule ID. Always lists the valid IDs so the fix is one
 * copy-paste away, and points at the closest ID when there is an obvious one.
 */
export function describeUnknownRuleId(ruleId: string): string {
  const suggestion = closestRuleId(ruleId);
  const hint = suggestion ? ` Did you mean "${suggestion}"?` : '';
  return (
    `unknown rule ID "${ruleId}".${hint} ` +
    `Valid rule IDs: ${BUILTIN_RULE_IDS.join(', ')} ` +
    `(plugin rules use the "${PLUGIN_RULE_PREFIX}" prefix).`
  );
}

function closestRuleId(input: string): string | null {
  let best: string | null = null;
  let bestDistance = Infinity;
  for (const candidate of BUILTIN_RULE_IDS) {
    const distance = editDistance(input, candidate);
    if (distance < bestDistance) {
      best = candidate;
      bestDistance = distance;
    }
  }
  // Only suggest when the typo is small relative to the ID's length.
  return best !== null && bestDistance <= Math.max(2, Math.floor(best.length / 4)) ? best : null;
}

function editDistance(a: string, b: string): number {
  const previous = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i += 1) {
    let diagonal = previous[0];
    previous[0] = i;
    for (let j = 1; j <= b.length; j += 1) {
      const above = previous[j];
      previous[j] = Math.min(
        previous[j] + 1,
        previous[j - 1] + 1,
        diagonal + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      diagonal = above;
    }
  }
  return previous[b.length];
}
