import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { analyze } from '../src/analyzer.js';
import { loadProjectConfig, mergeConfig } from '../src/config.js';
import { BUILTIN_RULE_IDS, describeUnknownRuleId } from '../src/rule-ids.js';
import { RiskLevel } from '../src/types.js';
import type { PgfenceConfig } from '../src/types.js';

const baseConfig: PgfenceConfig = {
  format: 'sql',
  output: 'cli',
  minPostgresVersion: 14,
  maxAllowedRisk: RiskLevel.HIGH,
  requireLockTimeout: true,
  requireStatementTimeout: true,
};

const MIGRATION = `SET lock_timeout = '2s';
SET statement_timeout = '5min';
CREATE INDEX idx_users_email ON users (email);
`;

describe('rule ID registry', () => {
  it('lists every ruleId literal under src/rules (add new rule IDs to src/rule-catalog.ts)', async () => {
    const rulesDir = path.join(process.cwd(), 'src', 'rules');
    const found = new Set<string>();
    for (const name of await readdir(rulesDir)) {
      if (!name.endsWith('.ts')) continue;
      const text = await readFile(path.join(rulesDir, name), 'utf8');
      for (const expression of text.matchAll(/ruleId:\s*([^,}]*)/g)) {
        // A literal is a rule ID when it is the whole value or a ternary branch, not a
        // value being compared (`defaultKind === 'constant' ? ...`).
        for (const literal of expression[1].matchAll(/(?:^|[?:])\s*'([a-z0-9-]+)'/g)) {
          found.add(literal[1]);
        }
      }
    }
    // Rule IDs declared as constants (`export const LOCK_HELD_RULE_ID = '...'`).
    for (const name of await readdir(rulesDir)) {
      if (!name.endsWith('.ts')) continue;
      const text = await readFile(path.join(rulesDir, name), 'utf8');
      for (const constant of text.matchAll(/\b[A-Z_]*RULE_ID[A-Z_]*\s*=\s*'([a-z0-9-]+)'/g)) {
        found.add(constant[1]);
      }
    }
    const registered = new Set(BUILTIN_RULE_IDS);
    expect([...found].filter((id) => !registered.has(id)).sort()).toEqual([]);
    expect([...registered].filter((id) => !found.has(id)).sort()).toEqual([]);
  });

  it('suggests the closest ID and lists the valid ones', () => {
    const message = describeUnknownRuleId('create-index-not-concurent');
    expect(message).toContain('Did you mean "create-index-not-concurrent"?');
    expect(message).toContain('Valid rule IDs:');
    expect(message).toContain('missing-lock-timeout');
  });
});

describe('per-rule severity overrides', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await realpath(await mkdtemp(path.join(tmpdir(), 'pgfence-severity-')));
    await mkdir(path.join(dir, '.git'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function configFrom(rules: Record<string, string>): Promise<PgfenceConfig> {
    await writeFile(path.join(dir, '.pgfence.json'), JSON.stringify({ rules }), 'utf8');
    const project = await loadProjectConfig(dir);
    return { ...baseConfig, ...mergeConfig(project?.config ?? null, { format: 'sql' }, project?.dir) };
  }

  async function analyzeMigration(config: PgfenceConfig, sql = MIGRATION) {
    const file = path.join(dir, 'migration.sql');
    await writeFile(file, sql, 'utf8');
    const [result] = await analyze([file], config);
    return result;
  }

  it('lowers a statement rule to the configured level', async () => {
    const baseline = await analyzeMigration(baseConfig);
    const original = baseline.checks.find((c) => c.ruleId === 'create-index-not-concurrent');
    expect(original?.risk).toBe(RiskLevel.MEDIUM);

    const result = await analyzeMigration(await configFrom({ 'create-index-not-concurrent': 'low' }));
    const lowered = result.checks.find((c) => c.ruleId === 'create-index-not-concurrent');
    expect(lowered?.risk).toBe(RiskLevel.LOW);
  });

  it('raises a statement rule and accepts any case', async () => {
    const result = await analyzeMigration(await configFrom({ 'create-index-not-concurrent': 'CRITICAL' }));
    const raised = result.checks.find((c) => c.ruleId === 'create-index-not-concurrent');
    expect(raised?.risk).toBe(RiskLevel.CRITICAL);
    expect(result.maxRisk).toBe(RiskLevel.CRITICAL);
  });

  it('"off" removes the finding, and only for that rule', async () => {
    const result = await analyzeMigration(await configFrom({ 'create-index-not-concurrent': 'off' }));
    expect(result.checks.find((c) => c.ruleId === 'create-index-not-concurrent')).toBeUndefined();
    const withOverride = (await analyzeMigration(baseConfig)).policyViolations.map((v) => v.ruleId);
    expect(result.policyViolations.map((v) => v.ruleId)).toEqual(withOverride);
  });

  it('maps policy overrides onto error and warning', async () => {
    const noTimeouts = 'CREATE TABLE t (id int);\nALTER TABLE t ADD COLUMN c text;\n';
    const defaults = await analyzeMigration(baseConfig, noTimeouts);
    expect(defaults.policyViolations.find((v) => v.ruleId === 'missing-lock-timeout')?.severity).toBe('error');

    const lowered = await analyzeMigration(await configFrom({ 'missing-lock-timeout': 'low' }), noTimeouts);
    expect(lowered.policyViolations.find((v) => v.ruleId === 'missing-lock-timeout')?.severity).toBe('warning');

    const raised = await analyzeMigration(await configFrom({ 'missing-statement-timeout': 'high' }), noTimeouts);
    expect(raised.policyViolations.find((v) => v.ruleId === 'missing-statement-timeout')?.severity).toBe('error');

    const off = await analyzeMigration(await configFrom({ 'missing-lock-timeout': 'off' }), noTimeouts);
    expect(off.policyViolations.find((v) => v.ruleId === 'missing-lock-timeout')).toBeUndefined();
    // Switching one policy off by name leaves its neighbours alone.
    expect(off.policyViolations.find((v) => v.ruleId === 'missing-statement-timeout')).toBeDefined();
  });

  it('an override never reaches rules it does not name', async () => {
    const noTimeouts = 'CREATE TABLE t (id int);\n';
    const result = await analyzeMigration(await configFrom({ 'create-index-not-concurrent': 'off' }), noTimeouts);
    expect(result.policyViolations.some((v) => v.ruleId === 'missing-lock-timeout')).toBe(true);
  });

  it('rejects an unknown rule ID and lists the valid ones', async () => {
    await writeFile(path.join(dir, '.pgfence.json'), JSON.stringify({ rules: { 'no-such-rule': 'off' } }), 'utf8');
    await expect(loadProjectConfig(dir)).rejects.toThrow(/unknown rule ID "no-such-rule"[\s\S]*Valid rule IDs:[\s\S]*missing-lock-timeout/);
  });

  it('rejects wildcard and prefix IDs instead of expanding them', async () => {
    await writeFile(path.join(dir, '.pgfence.json'), JSON.stringify({ rules: { 'missing-*': 'off' } }), 'utf8');
    await expect(loadProjectConfig(dir)).rejects.toThrow('unknown rule ID "missing-*"');
    await writeFile(path.join(dir, '.pgfence.json'), JSON.stringify({ rules: { '*': 'off' } }), 'utf8');
    await expect(loadProjectConfig(dir)).rejects.toThrow('unknown rule ID "*"');
  });

  it('rejects an unusable level', async () => {
    await writeFile(path.join(dir, '.pgfence.json'), JSON.stringify({ rules: { 'drop-column': 'severe' } }), 'utf8');
    await expect(loadProjectConfig(dir)).rejects.toThrow('must be one of off, safe, low, medium, high, critical');
    await writeFile(path.join(dir, '.pgfence.json'), JSON.stringify({ rules: { 'drop-column': false } }), 'utf8');
    await expect(loadProjectConfig(dir)).rejects.toThrow('must be one of');
  });

  it('reads the rules table from TOML', async () => {
    await writeFile(path.join(dir, '.pgfence.toml'), 'max-risk = "high"\n\n[rules]\ncreate-index-not-concurrent = "off"\n', 'utf8');
    const project = await loadProjectConfig(dir);
    expect(project?.config.rules).toEqual({ 'create-index-not-concurrent': 'off' });
    expect(mergeConfig(project?.config ?? null, {}).severityOverrides).toEqual({ 'create-index-not-concurrent': 'off' });
  });

  it('survives a --disable-rules override from the command line', async () => {
    const fileConfig = { rules: { 'drop-column': 'low' } };
    const merged = mergeConfig(fileConfig, { rules: { disable: ['rename-column'] } });
    expect(merged.severityOverrides).toEqual({ 'drop-column': RiskLevel.LOW });
    expect(merged.rules?.disable).toEqual(['rename-column']);
  });
});
