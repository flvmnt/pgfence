import { describe, it, expect } from 'vitest';
import { RiskLevel, LockMode } from '../src/types.js';
import { config, checksFor, ids, useTempDirs } from './helpers/accuracy.js';

useTempDirs();

describe('alter-enum-rename-value (D1)', () => {
  it('reports RENAME VALUE as its own finding, not as ADD VALUE', async () => {
    const checks = await checksFor("ALTER TYPE mood RENAME VALUE 'happy' TO 'glad';\n");
    expect(ids(checks)).toEqual(['alter-enum-rename-value']);
    const check = checks[0];
    expect(check.risk).toBe(RiskLevel.MEDIUM);
    expect(check.lockMode).toBe(LockMode.EXCLUSIVE);
    expect(check.message).toContain("'happy'");
    expect(check.message).toContain("'glad'");
    expect(check.safeRewrite).toBeDefined();
  });

  it('reports the same finding on PG11 (the lock does not depend on the version)', async () => {
    const checks = await checksFor("ALTER TYPE mood RENAME VALUE 'happy' TO 'glad';\n", { ...config, minPostgresVersion: 11 });
    expect(ids(checks)).toEqual(['alter-enum-rename-value']);
  });

  it('still reports ADD VALUE as add-value and never as rename', async () => {
    const checks = await checksFor("ALTER TYPE mood ADD VALUE 'ecstatic' AFTER 'glad';\n");
    expect(ids(checks)).toContain('alter-enum-add-value');
    expect(ids(checks)).not.toContain('alter-enum-rename-value');
  });

  it('does not report a type rename as rename-value', async () => {
    const checks = await checksFor('ALTER TYPE mood RENAME TO feeling;\n');
    expect(ids(checks)).not.toContain('alter-enum-rename-value');
    expect(ids(checks)).not.toContain('alter-enum-add-value');
  });
});
