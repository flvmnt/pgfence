import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { analyze } from '../src/analyzer.js';
import { mergeConfig } from '../src/config.js';
import { analyzeText } from '../src/lsp/analyze-text.js';
import { RiskLevel } from '../src/types.js';
import type { PgfenceConfig } from '../src/types.js';

const config: PgfenceConfig = {
  format: 'auto',
  output: 'cli',
  minPostgresVersion: 14,
  maxAllowedRisk: RiskLevel.HIGH,
  requireLockTimeout: true,
  requireStatementTimeout: true,
};

const TIMEOUTS = `SET lock_timeout = '2s';
SET statement_timeout = '5min';
SET application_name = 'x';
SET idle_in_transaction_session_timeout = '30s';
`;

const CONCURRENT = `${TIMEOUTS}CREATE INDEX CONCURRENTLY idx ON t (c);\n`;

describe('assume-in-transaction', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'pgfence-assume-tx-'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function run(name: string, content: string, overrides: Partial<PgfenceConfig> = {}) {
    const file = path.join(dir, name);
    await writeFile(file, content, 'utf8');
    const [result] = await analyze([file], { ...config, ...overrides });
    return result;
  }

  it('is off by default: CONCURRENTLY in a bare file is fine', async () => {
    const result = await run('m.sql', CONCURRENT);
    expect(result.policyViolations.some((v) => v.ruleId === 'concurrent-in-transaction')).toBe(false);
  });

  it('flags CONCURRENTLY as an error when the runner is assumed to wrap the file in a transaction', async () => {
    const result = await run('m.sql', CONCURRENT, { assumeInTransaction: true });
    const violation = result.policyViolations.find((v) => v.ruleId === 'concurrent-in-transaction');
    expect(violation?.severity).toBe('error');
  });

  it('also applies to the other transaction-state checks, such as NOT VALID then VALIDATE in one transaction', async () => {
    const sql = `${TIMEOUTS}ALTER TABLE t ADD CONSTRAINT c CHECK (x > 0) NOT VALID;\nALTER TABLE t VALIDATE CONSTRAINT c;\n`;
    const without = await run('m.sql', sql);
    const withAssume = await run('n.sql', sql, { assumeInTransaction: true });
    expect(without.policyViolations.some((v) => v.ruleId === 'not-valid-validate-same-tx')).toBe(false);
    expect(withAssume.policyViolations.some((v) => v.ruleId === 'not-valid-validate-same-tx')).toBe(true);
  });

  it('lets a file that says it is not in a transaction win (TypeORM transaction = false)', async () => {
    const orm = `import { MigrationInterface, QueryRunner } from 'typeorm';
export class Add1 implements MigrationInterface {
  transaction = false;
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('SET lock_timeout = \\'2s\\'');
    await queryRunner.query('CREATE INDEX CONCURRENTLY idx ON t (c)');
  }
  public async down(queryRunner: QueryRunner): Promise<void> {}
}
`;
    const result = await run('1-add.ts', orm, { assumeInTransaction: true, format: 'typeorm' });
    expect(result.policyViolations.some((v) => v.ruleId === 'concurrent-in-transaction')).toBe(false);
  });

  it('is read from the config file key', () => {
    expect(mergeConfig({ 'assume-in-transaction': true }, {}).assumeInTransaction).toBe(true);
    expect(mergeConfig({}, {}).assumeInTransaction).toBeUndefined();
    expect(mergeConfig({ 'assume-in-transaction': true }, { assumeInTransaction: false }).assumeInTransaction).toBe(false);
  });

  it('applies in the editor analysis too, so the CLI and LSP agree', async () => {
    const result = await analyzeText({
      content: CONCURRENT,
      filePath: 'm.sql',
      config: { ...config, assumeInTransaction: true },
    });
    expect(result.policyViolations.some((v) => v.ruleId === 'concurrent-in-transaction')).toBe(true);
  });
});
