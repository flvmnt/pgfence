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

describe('PostgreSQL 18 syntax: generated columns', () => {
  it('does not report a rewrite for ADD COLUMN ... GENERATED ALWAYS AS (...) VIRTUAL', async () => {
    const result = await analyzeSql(
      'ALTER TABLE orders ADD COLUMN total_cents bigint GENERATED ALWAYS AS (price * qty) VIRTUAL;',
    );
    expectAnalyzable(result);
    expect(ruleIds(result)).not.toContain('add-column-stored-generated');
    expect(result.checks).toEqual([]);
  });

  it('treats the keyword-less form (PG18 default kind) as VIRTUAL', async () => {
    const result = await analyzeSql(
      'ALTER TABLE orders ADD COLUMN total_cents bigint GENERATED ALWAYS AS (price * qty);',
    );
    expectAnalyzable(result);
    expect(ruleIds(result)).not.toContain('add-column-stored-generated');
  });

  it('still reports STORED as a HIGH table rewrite', async () => {
    const result = await analyzeSql(
      'ALTER TABLE orders ADD COLUMN total_cents bigint GENERATED ALWAYS AS (price * qty) STORED;',
    );
    expectAnalyzable(result);
    const check = result.checks.find((c) => c.ruleId === 'add-column-stored-generated');
    expect(check).toBeDefined();
    expect(check!.risk).toBe(RiskLevel.HIGH);
    expect(check!.lockMode).toBe(LockMode.ACCESS_EXCLUSIVE);
  });

  it('suggests VIRTUAL for STORED only when the target is PostgreSQL 18+', async () => {
    const sql = 'ALTER TABLE orders ADD COLUMN total_cents bigint GENERATED ALWAYS AS (price * qty) STORED;';
    const old = await analyzeSql(sql, { ...baseConfig, minPostgresVersion: 17 });
    const current = await analyzeSql(sql, { ...baseConfig, minPostgresVersion: 18 });
    const oldSteps = old.checks.find((c) => c.ruleId === 'add-column-stored-generated')!.safeRewrite!.steps.join('\n');
    const currentSteps = current.checks.find((c) => c.ruleId === 'add-column-stored-generated')!.safeRewrite!.steps.join('\n');
    expect(oldSteps).not.toContain('VIRTUAL');
    expect(currentSteps).toContain('VIRTUAL');
  });

  it('does not count a VIRTUAL generated column as an ACCESS EXCLUSIVE rewrite in a transaction', async () => {
    const virtual = await analyzeSql(
      [
        'BEGIN;',
        'ALTER TABLE orders ADD COLUMN total_cents bigint GENERATED ALWAYS AS (price * qty) VIRTUAL;',
        'ALTER TABLE orders ALTER COLUMN note TYPE bigint USING note::bigint;',
        'COMMIT;',
      ].join('\n'),
    );
    expect(virtual.policyViolations.map((v) => v.ruleId)).not.toContain('statement-after-access-exclusive');

    const stored = await analyzeSql(
      [
        'BEGIN;',
        'ALTER TABLE orders ADD COLUMN total_cents bigint GENERATED ALWAYS AS (price * qty) STORED;',
        'ALTER TABLE orders ALTER COLUMN note TYPE bigint USING note::bigint;',
        'COMMIT;',
      ].join('\n'),
    );
    expect(stored.policyViolations.map((v) => v.ruleId)).toContain('statement-after-access-exclusive');
  });

  it('analyzes VIRTUAL columns inside CREATE TABLE', async () => {
    const result = await analyzeSql(
      'CREATE TABLE orders (price int, qty int, total int GENERATED ALWAYS AS (price * qty) VIRTUAL);',
    );
    expectAnalyzable(result);
  });
});

describe('PostgreSQL 18 syntax: NOT NULL constraints', () => {
  it('reports ADD CONSTRAINT ... NOT NULL ... NOT VALID as a brief metadata change', async () => {
    const result = await analyzeSql('ALTER TABLE users ADD CONSTRAINT users_email_nn NOT NULL email NOT VALID;');
    expectAnalyzable(result);
    const check = result.checks.find((c) => c.ruleId === 'add-constraint-not-null-not-valid');
    expect(check).toBeDefined();
    expect(check!.risk).toBe(RiskLevel.LOW);
    expect(check!.lockMode).toBe(LockMode.ACCESS_EXCLUSIVE);
    expect(ruleIds(result)).not.toContain('add-constraint-not-null-no-not-valid');
  });

  it('reports ADD CONSTRAINT ... NOT NULL without NOT VALID as a full scan under ACCESS EXCLUSIVE', async () => {
    const result = await analyzeSql('ALTER TABLE users ADD CONSTRAINT users_email_nn NOT NULL email;');
    expectAnalyzable(result);
    const check = result.checks.find((c) => c.ruleId === 'add-constraint-not-null-no-not-valid');
    expect(check).toBeDefined();
    expect(check!.risk).toBe(RiskLevel.MEDIUM);
    expect(check!.lockMode).toBe(LockMode.ACCESS_EXCLUSIVE);
    expect(check!.safeRewrite!.steps.join('\n')).toContain('NOT VALID');
    expect(check!.safeRewrite!.steps.join('\n')).toContain('VALIDATE CONSTRAINT "users_email_nn"');
  });

  it('treats the NOT NULL NOT VALID plus VALIDATE recipe as VALIDATE CONSTRAINT (SHARE UPDATE EXCLUSIVE)', async () => {
    const result = await analyzeSql(
      [
        'ALTER TABLE users ADD CONSTRAINT users_email_nn NOT NULL email NOT VALID;',
        'ALTER TABLE users VALIDATE CONSTRAINT users_email_nn;',
      ].join('\n'),
    );
    expectAnalyzable(result);
    const validate = result.checks.find((c) => c.ruleId === 'validate-constraint');
    expect(validate).toBeDefined();
    expect(validate!.lockMode).toBe(LockMode.SHARE_UPDATE_EXCLUSIVE);
    expect(result.checks.every((c) => c.risk === RiskLevel.LOW)).toBe(true);
  });
});

describe('PostgreSQL 18 syntax: NOT ENFORCED / ENFORCED', () => {
  it('describes a NOT ENFORCED CHECK as a metadata-only add', async () => {
    const result = await analyzeSql('ALTER TABLE orders ADD CONSTRAINT ck_total CHECK (total >= 0) NOT ENFORCED;');
    expectAnalyzable(result);
    const check = result.checks.find((c) => c.ruleId === 'add-constraint-check-not-valid');
    expect(check).toBeDefined();
    expect(check!.risk).toBe(RiskLevel.LOW);
    expect(check!.message).toContain('NOT ENFORCED');
    expect(ruleIds(result)).not.toContain('add-constraint-check-no-not-valid');
  });

  it('still flags an explicitly ENFORCED CHECK without NOT VALID', async () => {
    const result = await analyzeSql('ALTER TABLE orders ADD CONSTRAINT ck_total CHECK (total >= 0) ENFORCED;');
    expectAnalyzable(result);
    expect(ruleIds(result)).toContain('add-constraint-check-no-not-valid');
  });

  it('does not report a validation scan for a NOT ENFORCED foreign key', async () => {
    const result = await analyzeSql(
      'ALTER TABLE orders ADD CONSTRAINT fk_user FOREIGN KEY (user_id) REFERENCES users (id) NOT ENFORCED;',
    );
    expectAnalyzable(result);
    expect(ruleIds(result)).not.toContain('add-constraint-fk-no-not-valid');
  });

  it('still flags an enforced foreign key without NOT VALID', async () => {
    const result = await analyzeSql(
      'ALTER TABLE orders ADD CONSTRAINT fk_user FOREIGN KEY (user_id) REFERENCES users (id) ENFORCED;',
    );
    expectAnalyzable(result);
    expect(ruleIds(result)).toContain('add-constraint-fk-no-not-valid');
  });

  it('treats ADD COLUMN ... REFERENCES ... NOT ENFORCED like a non-validating foreign key', async () => {
    const notEnforced = await analyzeSql('ALTER TABLE orders ADD COLUMN user_id bigint REFERENCES users (id) NOT ENFORCED;');
    expectAnalyzable(notEnforced);
    const lax = notEnforced.checks.find((c) => c.ruleId === 'add-column-inline-foreign-key-not-valid');
    expect(lax).toBeDefined();
    expect(lax!.risk).toBe(RiskLevel.LOW);
    expect(lax!.message).toContain('NOT ENFORCED');
    expect(lax!.message).toMatch(/SHARE ROW EXCLUSIVE on "?users"?,/);
    expect(lax!.message).toContain('not for new rows either');
    expect(ruleIds(notEnforced)).not.toContain('add-column-inline-foreign-key');

    const enforced = await analyzeSql('ALTER TABLE orders ADD COLUMN user_id bigint REFERENCES users (id);');
    expect(ruleIds(enforced)).toContain('add-column-inline-foreign-key');
  });

  it('does not let a NOT ENFORCED attribute on another constraint hide the foreign key', async () => {
    const result = await analyzeSql(
      'ALTER TABLE orders ADD COLUMN user_id bigint CHECK (user_id > 0) NOT ENFORCED REFERENCES users (id);',
    );
    expectAnalyzable(result);
    expect(ruleIds(result)).toContain('add-column-inline-foreign-key');
  });
});
