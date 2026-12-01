import { describe, it, expect } from 'vitest';
import { randomUUID } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { analyze } from '../src/analyzer.js';
import { RiskLevel, LockMode } from '../src/types.js';
import type { AnalysisResult, PgfenceConfig } from '../src/types.js';

const config: PgfenceConfig = {
  format: 'auto',
  output: 'cli',
  minPostgresVersion: 14,
  maxAllowedRisk: RiskLevel.HIGH,
  requireLockTimeout: false,
  requireStatementTimeout: false,
};

async function run(sql: string): Promise<AnalysisResult> {
  const file = path.join(tmpdir(), `pgfence-inline-check-${randomUUID()}.sql`);
  await writeFile(file, sql, 'utf8');
  try {
    const results = await analyze([file], config);
    return results[0];
  } finally {
    await rm(file, { force: true });
  }
}

function inlineChecks(result: AnalysisResult) {
  return result.checks.filter((c) => c.ruleId === 'add-column-inline-check');
}

// parse_utilcmd.c turns an inline column CHECK into an AT_AddConstraint (and, for
// ALTER TABLE, transformCheckConstraints is called with skipValidation = false).
// tablecmds.c ATAddCheckNNConstraint queues the constraint for the phase 3 scan
// (tab->constraints), and ATRewriteTable sets needscan for CONSTR_CHECK, so the
// whole table is scanned under ACCESS EXCLUSIVE.
describe('ADD COLUMN with an inline CHECK', () => {
  it('flags the full-table scan', async () => {
    const result = await run('ALTER TABLE t ADD COLUMN c bigint CHECK (c > 0);');
    const checks = inlineChecks(result);
    expect(checks).toHaveLength(1);
    expect(checks[0].risk).toBe(RiskLevel.MEDIUM);
    expect(checks[0].lockMode).toBe(LockMode.ACCESS_EXCLUSIVE);
    expect(checks[0].message).toContain('scans');
    expect(checks[0].safeRewrite?.steps.join('\n')).toContain('NOT VALID');
    expect(checks[0].safeRewrite?.steps.join('\n')).toContain('VALIDATE CONSTRAINT');
  });

  it('flags a named inline CHECK together with a default', async () => {
    const result = await run('ALTER TABLE t ADD COLUMN c bigint DEFAULT 1 CONSTRAINT c_pos CHECK (c > 0);');
    const checks = inlineChecks(result);
    expect(checks).toHaveLength(1);
    expect(checks[0].message).toContain('c_pos');
  });

  it('flags the check even when a NOT NULL without default already fails', async () => {
    const result = await run('ALTER TABLE t ADD COLUMN c bigint NOT NULL CHECK (c > 0);');
    expect(inlineChecks(result)).toHaveLength(1);
  });

  it('does not flag a column without a CHECK', async () => {
    const result = await run('ALTER TABLE t ADD COLUMN c bigint DEFAULT 1;');
    expect(inlineChecks(result)).toHaveLength(0);
  });

  it('does not flag the recommended recipe (NOT VALID, then VALIDATE)', async () => {
    const result = await run(
      'ALTER TABLE t ADD COLUMN c bigint;\n' +
      'ALTER TABLE t ADD CONSTRAINT c_pos CHECK (c > 0) NOT VALID;\n' +
      'ALTER TABLE t VALIDATE CONSTRAINT c_pos;',
    );
    expect(inlineChecks(result)).toHaveLength(0);
    expect(result.checks.some((c) => c.ruleId === 'add-constraint-check-no-not-valid')).toBe(false);
  });

  it('does not flag an inline CHECK on a table created in the same migration', async () => {
    const result = await run('CREATE TABLE t (id bigint);\nALTER TABLE t ADD COLUMN c bigint CHECK (c > 0);');
    expect(inlineChecks(result)).toHaveLength(0);
  });

  it('does not flag a PG18 NOT ENFORCED inline CHECK (never validated)', async () => {
    const result = await run('ALTER TABLE t ADD COLUMN c bigint CHECK (c > 0) NOT ENFORCED;');
    expect(inlineChecks(result)).toHaveLength(0);
  });
});
