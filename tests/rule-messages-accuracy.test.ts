import { describe, it, expect } from 'vitest';
import { randomUUID } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { analyze } from '../src/analyzer.js';
import { RiskLevel, LockMode } from '../src/types.js';
import type { CheckResult, PgfenceConfig } from '../src/types.js';

const config: PgfenceConfig = {
  format: 'auto',
  output: 'cli',
  minPostgresVersion: 14,
  maxAllowedRisk: RiskLevel.HIGH,
  requireLockTimeout: false,
  requireStatementTimeout: false,
};

async function checksFor(sql: string, overrides: Partial<PgfenceConfig> = {}): Promise<CheckResult[]> {
  const file = path.join(tmpdir(), `pgfence-msg-${randomUUID()}.sql`);
  await writeFile(file, sql, 'utf8');
  try {
    const results = await analyze([file], { ...config, ...overrides });
    return results[0].checks;
  } finally {
    await rm(file, { force: true });
  }
}

function one(checks: CheckResult[], ruleId: string): CheckResult {
  const found = checks.filter((c) => c.ruleId === ruleId);
  expect(found, ruleId).toHaveLength(1);
  return found[0];
}

describe('ADD COLUMN PRIMARY KEY / UNIQUE with a DEFAULT', () => {
  // With a DEFAULT the implied NOT NULL is satisfied, so the old "implied NOT NULL fails on
  // non-empty tables" claim is false. A constant DEFAULT gives every existing row the same
  // value, so the unique index build fails once the table has more than one row.
  it('does not claim the implied NOT NULL fails when a DEFAULT supplies the value', async () => {
    const checks = await checksFor('ALTER TABLE t ADD COLUMN c bigint PRIMARY KEY DEFAULT 1;');
    const pk = one(checks, 'add-column-inline-unique');
    expect(pk.message).not.toContain('implied NOT NULL fails');
    expect(pk.message).toContain('same DEFAULT value');
  });

  it('keeps the NOT NULL claim for a PRIMARY KEY without a DEFAULT', async () => {
    const checks = await checksFor('ALTER TABLE t ADD COLUMN c bigint PRIMARY KEY;');
    expect(one(checks, 'add-column-inline-unique').message).toContain('implied NOT NULL fails');
  });

  it('warns that a constant DEFAULT collides under UNIQUE too', async () => {
    const checks = await checksFor('ALTER TABLE t ADD COLUMN c bigint UNIQUE DEFAULT 1;');
    expect(one(checks, 'add-column-inline-unique').message).toContain('same DEFAULT value');
  });
});

describe('constant DEFAULT finding next to a scanning inline constraint', () => {
  it('does not call the statement instant when an inline UNIQUE builds an index', async () => {
    const checks = await checksFor('ALTER TABLE t ADD COLUMN c bigint UNIQUE DEFAULT 1;');
    const def = one(checks, 'add-column-constant-default');
    expect(def.message).not.toContain('instant metadata-only');
    expect(def.message).toContain('add-column-inline-unique');
    expect(def.safeRewrite?.description ?? '').not.toContain('instant');
  });

  it('does not call the statement instant when an inline CHECK scans', async () => {
    const checks = await checksFor('ALTER TABLE t ADD COLUMN c bigint DEFAULT 1 CHECK (c > 0);');
    const def = one(checks, 'add-column-constant-default');
    expect(def.message).not.toContain('instant metadata-only');
    expect(def.message).toContain('add-column-inline-check');
  });

  it('does not call the statement instant next to a constrained domain', async () => {
    const checks = await checksFor('ALTER TABLE t ADD COLUMN c posint DEFAULT 1;', {
      constrainedDomains: new Set(['posint']),
    });
    const def = one(checks, 'add-column-constant-default');
    expect(def.message).not.toContain('instant metadata-only');
    expect(def.message).toContain('add-column-constrained-domain');
  });

  it('keeps the instant wording when nothing else scans', async () => {
    const checks = await checksFor('ALTER TABLE t ADD COLUMN c bigint DEFAULT 1;');
    expect(one(checks, 'add-column-constant-default').message).toContain('instant metadata-only');
  });
});

describe('DROP INDEX ... CASCADE', () => {
  it('does not claim an index drop destroys table columns', async () => {
    const checks = await checksFor('DROP INDEX idx_a CASCADE;');
    const cascade = one(checks, 'drop-cascade');
    expect(cascade.message).not.toContain('table columns');
    expect(cascade.message).toContain('foreign key');
  });

  it('still describes columns for CASCADE on a type', async () => {
    const checks = await checksFor('DROP TYPE mood CASCADE;');
    expect(one(checks, 'drop-cascade').message).toContain('table columns');
  });

  // RemoveRelations() in tablecmds.c: "DROP INDEX CONCURRENTLY does not support CASCADE".
  it('reports DROP INDEX CONCURRENTLY ... CASCADE as a statement PostgreSQL rejects', async () => {
    const checks = await checksFor('DROP INDEX CONCURRENTLY idx_a CASCADE;');
    const cascade = one(checks, 'drop-cascade');
    expect(cascade.message).toContain('does not support CASCADE');
    expect(cascade.message).toContain('rejects');
    expect(cascade.lockMode).not.toBe(LockMode.ACCESS_EXCLUSIVE);
    expect(cascade.message).not.toContain('takes ACCESS EXCLUSIVE');
    expect(cascade.risk).toBe(RiskLevel.HIGH);
  });
});
