import { describe, it, expect } from 'vitest';
import { randomUUID } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { analyze } from '../src/analyzer.js';
import { RiskLevel, LockMode } from '../src/types.js';
import type { AnalysisResult, PgfenceConfig } from '../src/types.js';

const baseConfig: PgfenceConfig = {
  format: 'auto',
  output: 'cli',
  minPostgresVersion: 14,
  maxAllowedRisk: RiskLevel.HIGH,
  requireLockTimeout: false,
  requireStatementTimeout: false,
};

async function analyzeSql(sql: string, config: PgfenceConfig = baseConfig): Promise<AnalysisResult> {
  const file = path.join(os.tmpdir(), `pgfence-pg18-${randomUUID()}.sql`);
  await writeFile(file, sql, 'utf8');
  try {
    const results = await analyze([file], config);
    return results[0];
  } finally {
    await rm(file, { force: true });
  }
}

function ruleIds(result: AnalysisResult): string[] {
  return result.checks.map((c) => c.ruleId);
}

function expectAnalyzable(result: AnalysisResult): void {
  expect(result.statementCount).toBeGreaterThan(0);
  expect((result.extractionWarnings ?? []).filter((w) => w.unanalyzable)).toEqual([]);
}

describe('alter-constraint-enforced', () => {
  it('flags ALTER CONSTRAINT ... ENFORCED as HIGH under ACCESS EXCLUSIVE with a NOT VALID rewrite', async () => {
    const result = await analyzeSql('ALTER TABLE orders ALTER CONSTRAINT fk_orders_user ENFORCED;');
    expectAnalyzable(result);
    const check = result.checks.find((c) => c.ruleId === 'alter-constraint-enforced');
    expect(check).toBeDefined();
    expect(check!.risk).toBe(RiskLevel.HIGH);
    expect(check!.lockMode).toBe(LockMode.ACCESS_EXCLUSIVE);
    expect(check!.tableName).toBe('orders');
    const steps = check!.safeRewrite!.steps.join('\n');
    expect(steps).toContain('NOT VALID');
    expect(steps).toContain('VALIDATE CONSTRAINT "fk_orders_user"');
  });

  it('flags ENFORCED combined with a deferrability change', async () => {
    const result = await analyzeSql('ALTER TABLE orders ALTER CONSTRAINT fk_orders_user ENFORCED DEFERRABLE INITIALLY DEFERRED;');
    expectAnalyzable(result);
    expect(ruleIds(result)).toContain('alter-constraint-enforced');
    expect(ruleIds(result)).toContain('alter-constraint');
  });

  it('reports ALTER CONSTRAINT ... NOT ENFORCED as a brief LOW metadata change', async () => {
    const result = await analyzeSql('ALTER TABLE orders ALTER CONSTRAINT fk_orders_user NOT ENFORCED;');
    expectAnalyzable(result);
    expect(ruleIds(result)).not.toContain('alter-constraint-enforced');
    const check = result.checks.find((c) => c.ruleId === 'alter-constraint');
    expect(check).toBeDefined();
    expect(check!.risk).toBe(RiskLevel.LOW);
    expect(check!.lockMode).toBe(LockMode.ACCESS_EXCLUSIVE);
    expect(check!.message).toContain('NOT ENFORCED');
  });

  it('reports ALTER CONSTRAINT ... DEFERRABLE as LOW metadata and not as enforced', async () => {
    const result = await analyzeSql('ALTER TABLE orders ALTER CONSTRAINT fk_orders_user DEFERRABLE INITIALLY DEFERRED;');
    expectAnalyzable(result);
    expect(ruleIds(result)).not.toContain('alter-constraint-enforced');
    const check = result.checks.find((c) => c.ruleId === 'alter-constraint');
    expect(check).toBeDefined();
    expect(check!.risk).toBe(RiskLevel.LOW);
    expect(check!.message).toContain('DEFERRABLE INITIALLY DEFERRED');
  });

  it('reports not-null INHERIT as a scan and NO INHERIT as catalog-only', async () => {
    const inherit = await analyzeSql('ALTER TABLE parent ALTER CONSTRAINT parent_a_nn INHERIT;');
    expectAnalyzable(inherit);
    expect(inherit.checks.find((c) => c.ruleId === 'alter-constraint')!.risk).toBe(RiskLevel.MEDIUM);

    const noInherit = await analyzeSql('ALTER TABLE parent ALTER CONSTRAINT parent_a_nn NO INHERIT;');
    expectAnalyzable(noInherit);
    expect(noInherit.checks.find((c) => c.ruleId === 'alter-constraint')!.risk).toBe(RiskLevel.LOW);
  });

  it('does not fire for VALIDATE CONSTRAINT or ADD CONSTRAINT', async () => {
    const result = await analyzeSql(
      [
        'ALTER TABLE orders ADD CONSTRAINT fk_orders_user FOREIGN KEY (user_id) REFERENCES users (id) NOT VALID;',
        'ALTER TABLE orders VALIDATE CONSTRAINT fk_orders_user;',
      ].join('\n'),
    );
    expectAnalyzable(result);
    expect(ruleIds(result)).not.toContain('alter-constraint-enforced');
    expect(ruleIds(result)).not.toContain('alter-constraint');
  });

  it('does not fire for other ALTER TABLE statements', async () => {
    const result = await analyzeSql('ALTER TABLE orders ADD COLUMN note text;');
    expect(ruleIds(result)).not.toContain('alter-constraint-enforced');
    expect(ruleIds(result)).not.toContain('alter-constraint');
  });
});
