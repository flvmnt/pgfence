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
 * Keep this list in sync with the `ruleId:` literals in src/rules/. The test in
 * tests/rule-ids.test.ts scans src/rules/ and fails with the exact IDs to add or remove.
 */

export const BUILTIN_RULE_IDS: readonly string[] = [
  'add-column-constant-default',
  'add-column-constrained-domain',
  'add-column-default-pre-pg11',
  'add-column-identity',
  'add-column-inline-foreign-key',
  'add-column-inline-foreign-key-not-valid',
  'add-column-inline-unique',
  'add-column-json',
  'add-column-non-constant-default',
  'add-column-not-null-no-default',
  'add-column-serial',
  'add-column-stable-default',
  'add-column-stored-generated',
  'add-column-unresolved-custom-type',
  'add-constraint-check-no-not-valid',
  'add-constraint-check-not-valid',
  'add-constraint-exclude',
  'add-constraint-fk-no-not-valid',
  'add-constraint-unique',
  'add-constraint-unique-using-index',
  'add-constraint-unknown-type',
  'add-pk-using-index',
  'add-pk-without-using-index',
  'alter-column-set-not-null',
  'alter-column-type',
  'alter-enum-add-value',
  'alter-enum-no-ordering',
  'alter-policy',
  'attach-partition',
  'ban-alter-domain-add-constraint',
  'ban-char-field',
  'ban-create-domain-with-constraint',
  'cluster',
  'concurrent-in-transaction',
  'create-enum-type',
  'create-index-not-concurrent',
  'create-policy',
  'create-table-exclude-constraint',
  'create-trigger',
  'delete-without-where',
  'detach-partition',
  'detach-partition-concurrent',
  'disable-rls',
  'drop-column',
  'drop-constraint',
  'drop-database',
  'drop-index-not-concurrent',
  'drop-not-null',
  'drop-policy',
  'drop-schema',
  'drop-schema-cascade',
  'drop-table',
  'drop-trigger',
  'enable-disable-trigger',
  'enable-rls',
  'fk-missing-index',
  'force-rls',
  'inherit',
  'lock-timeout-after-dangerous-statement',
  'lock-timeout-too-long',
  'lock-timeout-zero',
  'missing-application-name',
  'missing-idle-timeout',
  'missing-lock-timeout',
  'missing-statement-timeout',
  'no-force-rls',
  'no-inherit',
  'not-valid-validate-same-tx',
  'prefer-bigint-over-int',
  'prefer-identity',
  'prefer-robust-create-index',
  'prefer-robust-create-table',
  'prefer-robust-drop-index',
  'prefer-robust-drop-table',
  'prefer-text-field',
  'prefer-timestamptz',
  'refresh-matview-blocking',
  'refresh-matview-concurrent',
  'reindex-non-concurrent',
  'rename-column',
  'rename-schema',
  'rename-table',
  'replica-identity-full',
  'set-access-method',
  'set-logged-unlogged',
  'set-tablespace',
  'statement-after-access-exclusive',
  'statement-timeout-too-long',
  'truncate',
  'truncate-cascade',
  'unclosed-transaction',
  'update-in-migration',
  'vacuum-full',
  'validate-constraint',
  'wide-lock-window',
];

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
