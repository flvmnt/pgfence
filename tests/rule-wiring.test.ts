import { describe, it, expect } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { analyze } from '../src/analyzer.js';
import { LockMode, RiskLevel } from '../src/types.js';
import type { PgfenceConfig } from '../src/types.js';

// These rules take extra arguments (config, analysis context) from applyRules. Their unit
// tests call them directly, so this file guards the wiring through analyze() itself.

const baseConfig: PgfenceConfig = {
  format: 'sql',
  output: 'cli',
  minPostgresVersion: 14,
  maxAllowedRisk: RiskLevel.HIGH,
  requireLockTimeout: false,
  requireStatementTimeout: false,
};

async function checksFor(sql: string, config: Partial<PgfenceConfig> = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), 'pgfence-wiring-'));
  const file = path.join(dir, 'migration.sql');
  try {
    await writeFile(file, sql, 'utf8');
    const [result] = await analyze([file], { ...baseConfig, ...config });
    return result.checks;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe('rule wiring through analyze()', () => {
  it('passes minPostgresVersion to rename-object (index rename is ACCESS EXCLUSIVE before PG12)', async () => {
    const sql = 'ALTER INDEX i RENAME TO j;\n';
    const pg11 = (await checksFor(sql, { minPostgresVersion: 11 })).find((c) => c.ruleId === 'rename-object');
    const pg14 = (await checksFor(sql)).find((c) => c.ruleId === 'rename-object');
    expect(pg11?.lockMode).toBe(LockMode.ACCESS_EXCLUSIVE);
    expect(pg14?.lockMode).toBe(LockMode.SHARE_UPDATE_EXCLUSIVE);
  });

  it('passes the analysis context to destructive rules (dropping the recipe helper CHECK is LOW)', async () => {
    const checks = await checksFor(
      'ALTER TABLE t ADD CONSTRAINT chk_c_nn CHECK (c IS NOT NULL) NOT VALID;\n' +
        'ALTER TABLE t VALIDATE CONSTRAINT chk_c_nn;\n' +
        'ALTER TABLE t ALTER COLUMN c SET NOT NULL;\n' +
        'ALTER TABLE t DROP CONSTRAINT chk_c_nn;\n',
    );
    expect(checks.find((c) => c.ruleId === 'drop-constraint')?.risk).toBe(RiskLevel.LOW);
  });

  it('keeps DROP CONSTRAINT MEDIUM when pgfence cannot show it is a CHECK', async () => {
    const checks = await checksFor('ALTER TABLE t DROP CONSTRAINT some_fk;\n');
    expect(checks.find((c) => c.ruleId === 'drop-constraint')?.risk).toBe(RiskLevel.MEDIUM);
  });
});
