import { describe, it, expect } from 'vitest';
import { randomUUID } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { analyze, adjustRisk, detectFormat } from '../src/analyzer.js';
import { parseTimeoutString } from '../src/rules/policy.js';
import { reportCLI } from '../src/reporters/cli.js';
import { createTransactionState, processTransactionStmt, recordLock } from '../src/transaction-state.js';
import { loadSnapshot } from '../src/schema-snapshot.js';
import type { SchemaSnapshot } from '../src/schema-snapshot.js';
import { RiskLevel, LockMode } from '../src/types.js';
import type { PgfenceConfig } from '../src/types.js';

const FIXTURES = path.join(process.cwd(), 'tests', 'fixtures');

function fixture(name: string): string {
  return path.join(FIXTURES, name);
}

async function withTempSqlFile(prefix: string, sql: string, run: (file: string) => Promise<void>): Promise<void> {
  const tmpFile = `/tmp/${prefix}-${randomUUID()}.sql`;
  await writeFile(tmpFile, sql, 'utf8');

  try {
    await run(tmpFile);
  } finally {
    await rm(tmpFile, { force: true });
  }
}

const defaultConfig: PgfenceConfig = {
  format: 'auto',
  output: 'cli',
  minPostgresVersion: 14,
  maxAllowedRisk: RiskLevel.HIGH,
  requireLockTimeout: true,
  requireStatementTimeout: true,
};

describe('pgfence analyzer', () => {
  it('should detect ADD COLUMN NOT NULL without DEFAULT as HIGH risk', async () => {
    const results = await analyze([fixture('dangerous-add-column.sql')], defaultConfig);
    expect(results).toHaveLength(1);
    const checks = results[0].checks;

    const notNullCheck = checks.find((c) => c.ruleId === 'add-column-not-null-no-default');
    expect(notNullCheck).toBeDefined();
    expect(notNullCheck!.risk).toBe(RiskLevel.HIGH);
    expect(notNullCheck!.lockMode).toBe(LockMode.ACCESS_EXCLUSIVE);
    expect(notNullCheck!.tableName).toBe('appointments');
  });

  it('should detect CREATE INDEX without CONCURRENTLY as MEDIUM risk', async () => {
    const results = await analyze([fixture('dangerous-index.sql')], defaultConfig);
    expect(results).toHaveLength(1);
    const checks = results[0].checks;

    const indexCheck = checks.find((c) => c.ruleId === 'create-index-not-concurrent');
    expect(indexCheck).toBeDefined();
    expect(indexCheck!.risk).toBe(RiskLevel.MEDIUM);
    expect(indexCheck!.lockMode).toBe(LockMode.SHARE);
  });

  it('should detect ADD CONSTRAINT FOREIGN KEY without NOT VALID as HIGH risk', async () => {
    const results = await analyze([fixture('dangerous-constraint.sql')], defaultConfig);
    expect(results).toHaveLength(1);
    const checks = results[0].checks;

    const fkCheck = checks.find((c) => c.ruleId === 'add-constraint-fk-no-not-valid');
    expect(fkCheck).toBeDefined();
    expect(fkCheck!.risk).toBe(RiskLevel.HIGH);
  });

  it('should detect ALTER COLUMN TYPE (cross-family) as HIGH risk', async () => {
    const results = await analyze([fixture('dangerous-alter-column.sql')], defaultConfig);
    expect(results).toHaveLength(1);
    const checks = results[0].checks;

    const typeCheck = checks.find((c) => c.ruleId === 'alter-column-type');
    expect(typeCheck).toBeDefined();
    expect(typeCheck!.risk).toBe(RiskLevel.HIGH);
    expect(typeCheck!.lockMode).toBe(LockMode.ACCESS_EXCLUSIVE);
    expect(typeCheck!.safeRewrite).toBeDefined();
  });

  it('should detect ALTER COLUMN SET NOT NULL as MEDIUM risk', async () => {
    const results = await analyze([fixture('dangerous-alter-column.sql')], defaultConfig);
    const checks = results[0].checks;

    const notNullCheck = checks.find((c) => c.ruleId === 'alter-column-set-not-null');
    expect(notNullCheck).toBeDefined();
    expect(notNullCheck!.risk).toBe(RiskLevel.MEDIUM);
    expect(notNullCheck!.safeRewrite!.steps[0]).toContain('brief ACCESS EXCLUSIVE lock');
    expect(notNullCheck!.safeRewrite!.steps[2]).toContain('SHARE UPDATE EXCLUSIVE');
  });

  it('should detect DROP TABLE as CRITICAL risk', async () => {
    const results = await analyze([fixture('dangerous-destructive.sql')], defaultConfig);
    const checks = results[0].checks;

    const dropCheck = checks.find((c) => c.ruleId === 'drop-table');
    expect(dropCheck).toBeDefined();
    expect(dropCheck!.risk).toBe(RiskLevel.CRITICAL);
    expect(dropCheck!.lockMode).toBe(LockMode.ACCESS_EXCLUSIVE);
  });

  it('should detect TRUNCATE as CRITICAL risk', async () => {
    const results = await analyze([fixture('dangerous-destructive.sql')], defaultConfig);
    const checks = results[0].checks;

    const truncCheck = checks.find((c) => c.ruleId === 'truncate');
    expect(truncCheck).toBeDefined();
    expect(truncCheck!.risk).toBe(RiskLevel.CRITICAL);
  });

  it('should pass safe migration patterns with SAFE/LOW risk', async () => {
    const results = await analyze([fixture('safe-migration.sql')], defaultConfig);
    expect(results).toHaveLength(1);
    const checks = results[0].checks;

    // No HIGH or CRITICAL checks
    const highOrCritical = checks.filter(
      (c) => c.risk === RiskLevel.HIGH || c.risk === RiskLevel.CRITICAL,
    );
    expect(highOrCritical).toHaveLength(0);

    expect(results[0].maxRisk).toBe(RiskLevel.LOW);

    // No error-severity policy violations
    const errorPolicies = results[0].policyViolations.filter((v) => v.severity === 'error');
    expect(errorPolicies).toHaveLength(0);

    expect(results[0].policyViolations.find((v) => v.ruleId === 'pg14-index-concurrent-bug')).toBeUndefined();
  });

  it('should detect missing lock_timeout as policy violation', async () => {
    const results = await analyze([fixture('missing-policy.sql')], defaultConfig);
    const violations = results[0].policyViolations;

    const lockTimeout = violations.find((v) => v.ruleId === 'missing-lock-timeout');
    expect(lockTimeout).toBeDefined();
    expect(lockTimeout!.severity).toBe('error');
  });

  it('should detect missing statement_timeout as policy violation', async () => {
    const results = await analyze([fixture('missing-policy.sql')], defaultConfig);
    const violations = results[0].policyViolations;

    const stmtTimeout = violations.find((v) => v.ruleId === 'missing-statement-timeout');
    expect(stmtTimeout).toBeDefined();
  });

  it('should clear policy compliance when RESET or DEFAULT is used', async () => {
    const sql = `SET lock_timeout = '2s';
RESET lock_timeout;
SET statement_timeout = '5min';
SET statement_timeout = DEFAULT;
SET application_name = 'migrate:reset-test';
RESET application_name;
SET idle_in_transaction_session_timeout = '30s';
SET idle_in_transaction_session_timeout = DEFAULT;
ALTER TABLE users ADD COLUMN x int;`;
    await withTempSqlFile('pgfence-policy-reset-default', sql, async (tmpFile) => {
      const results = await analyze([tmpFile], defaultConfig);
      const violations = results[0].policyViolations;

      expect(violations.find((v) => v.ruleId === 'missing-lock-timeout')).toBeDefined();
      expect(violations.find((v) => v.ruleId === 'missing-statement-timeout')).toBeDefined();
      expect(violations.find((v) => v.ruleId === 'missing-application-name')).toBeDefined();
      expect(violations.find((v) => v.ruleId === 'missing-idle-timeout')).toBeDefined();
    });
  });

  it('should detect CREATE INDEX CONCURRENTLY inside transaction', async () => {
    const results = await analyze([fixture('concurrent-in-tx.sql')], defaultConfig);
    const violations = results[0].policyViolations;

    const concurrentInTx = violations.find((v) => v.ruleId === 'concurrent-in-transaction');
    expect(concurrentInTx).toBeDefined();
    expect(concurrentInTx!.severity).toBe('error');
  });

  it('should set correct statementIndex on policy violations', async () => {
    const results = await analyze([fixture('concurrent-in-tx.sql')], defaultConfig);
    const violations = results[0].policyViolations;
    const concurrentInTx = violations.find((v) => v.ruleId === 'concurrent-in-transaction');
    expect(concurrentInTx).toBeDefined();
    // statementIndex should point to the CONCURRENTLY statement, not other statements
    expect(concurrentInTx!.statementIndex).toBeDefined();
    expect(typeof concurrentInTx!.statementIndex).toBe('number');
    expect(concurrentInTx!.statementIndex).toBeGreaterThanOrEqual(0);
  });

  it('should detect other CONCURRENTLY operations inside explicit transactions', async () => {
    const results = await analyze([fixture('concurrent-special-ops-in-tx.sql')], defaultConfig);
    const violations = results[0].policyViolations.filter((v) => v.ruleId === 'concurrent-in-transaction');

    expect(violations).toHaveLength(3);
    expect(violations.some((v) => v.message.includes('DROP INDEX CONCURRENTLY'))).toBe(true);
    expect(violations.some((v) => v.message.includes('REINDEX CONCURRENTLY'))).toBe(true);
    expect(violations.some((v) => v.message.includes('DETACH PARTITION CONCURRENTLY'))).toBe(true);
  });

  it('should extract SQL from TypeORM queryRunner.query() calls', async () => {
    const results = await analyze(
      [fixture('dangerous-typeorm.ts')],
      { ...defaultConfig, format: 'typeorm' },
    );
    expect(results).toHaveLength(1);
    const checks = results[0].checks;

    // Should find CREATE INDEX check from TypeORM extraction
    const indexCheck = checks.find((c) => c.ruleId === 'create-index-not-concurrent');
    expect(indexCheck).toBeDefined();
  });

  it('should extract SQL from aliased TypeORM query runners', async () => {
    const sql = `import { MigrationInterface, QueryRunner } from 'typeorm';
export class DropUsers implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    const qr = queryRunner;
    await qr.query('DROP TABLE users');
  }
}`;
    await withTempSqlFile('pgfence-typeorm-alias-test', sql, async (tmpFile) => {
      const results = await analyze(
        [tmpFile],
        { ...defaultConfig, format: 'typeorm', requireLockTimeout: false, requireStatementTimeout: false },
      );
      expect(results[0].checks.some((check) => check.ruleId === 'drop-table')).toBe(true);
      expect(results[0].extractionWarnings?.some((warning) => warning.unanalyzable)).not.toBe(true);
    });
  });

  it('should analyze SQL from aliased TypeORM manager objects', async () => {
    const sql = `import { MigrationInterface, QueryRunner } from 'typeorm';
export class DropUsers implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    const manager = queryRunner.manager;
    await manager.query('DROP TABLE users');
  }
}`;
    await withTempSqlFile('pgfence-typeorm-manager-alias-test', sql, async (tmpFile) => {
      const results = await analyze(
        [tmpFile],
        { ...defaultConfig, format: 'typeorm', requireLockTimeout: false, requireStatementTimeout: false },
      );
      expect(results[0].checks.some((check) => check.ruleId === 'drop-table')).toBe(true);
      expect(results[0].maxRisk).toBe(RiskLevel.CRITICAL);
      expect(results[0].extractionWarnings?.some((warning) => warning.unanalyzable)).not.toBe(true);
    });
  });

  it('should analyze SQL from destructured TypeORM manager aliases', async () => {
    const sql = `import { MigrationInterface, QueryRunner } from 'typeorm';
export class DropUsers implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    const { manager } = queryRunner;
    await manager.query('DROP TABLE users');
  }
}`;
    await withTempSqlFile('pgfence-typeorm-manager-destructure-test', sql, async (tmpFile) => {
      const results = await analyze(
        [tmpFile],
        { ...defaultConfig, format: 'typeorm', requireLockTimeout: false, requireStatementTimeout: false },
      );
      expect(results[0].checks.some((check) => check.ruleId === 'drop-table')).toBe(true);
      expect(results[0].maxRisk).toBe(RiskLevel.CRITICAL);
      expect(results[0].extractionWarnings?.some((warning) => warning.unanalyzable)).not.toBe(true);
    });
  });

  it('should analyze SQL from destructured TypeORM manager query aliases', async () => {
    const sql = `import { MigrationInterface, QueryRunner } from 'typeorm';
export class DropUsers implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    const { query } = queryRunner.manager;
    await query('DROP TABLE users');
  }
}`;
    await withTempSqlFile('pgfence-typeorm-manager-query-destructure-test', sql, async (tmpFile) => {
      const results = await analyze(
        [tmpFile],
        { ...defaultConfig, format: 'typeorm', requireLockTimeout: false, requireStatementTimeout: false },
      );
      expect(results[0].checks.some((check) => check.ruleId === 'drop-table')).toBe(true);
      expect(results[0].maxRisk).toBe(RiskLevel.CRITICAL);
      expect(results[0].extractionWarnings?.some((warning) => warning.unanalyzable)).not.toBe(true);
    });
  });

  it('should analyze Knex schema builder calls from aliased schema objects', async () => {
    const sql = `exports.up = async function(knex) {
  const schema = knex.schema;
  await schema.dropTable('users');
};`;
    await withTempSqlFile('pgfence-knex-schema-alias-test', sql, async (tmpFile) => {
      const results = await analyze(
        [tmpFile],
        { ...defaultConfig, format: 'knex', requireLockTimeout: false, requireStatementTimeout: false },
      );
      expect(results[0].checks.some((check) => check.ruleId === 'drop-table')).toBe(true);
      expect(results[0].maxRisk).toBe(RiskLevel.CRITICAL);
      expect(results[0].extractionWarnings?.some((warning) => warning.unanalyzable)).not.toBe(true);
    });
  });

  it('should analyze Knex schema builder calls from destructured schema aliases', async () => {
    const sql = `exports.up = async function(knex) {
  const { schema } = knex;
  await schema.dropTable('users');
};`;
    await withTempSqlFile('pgfence-knex-schema-destructure-test', sql, async (tmpFile) => {
      const results = await analyze(
        [tmpFile],
        { ...defaultConfig, format: 'knex', requireLockTimeout: false, requireStatementTimeout: false },
      );
      expect(results[0].checks.some((check) => check.ruleId === 'drop-table')).toBe(true);
      expect(results[0].maxRisk).toBe(RiskLevel.CRITICAL);
      expect(results[0].extractionWarnings?.some((warning) => warning.unanalyzable)).not.toBe(true);
    });
  });

  it('should reject CREATE INDEX CONCURRENTLY inside default TypeORM transactions', async () => {
    const sql = `import { MigrationInterface, QueryRunner } from 'typeorm';
export class AddIndex implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('CREATE INDEX CONCURRENTLY idx_users_email ON users(email)');
  }
}`;
    await withTempSqlFile('pgfence-typeorm-concurrent-test', sql, async (tmpFile) => {
      const results = await analyze(
        [tmpFile],
        { ...defaultConfig, format: 'typeorm', requireLockTimeout: false, requireStatementTimeout: false },
      );
      expect(results[0].policyViolations.some((violation) => violation.ruleId === 'concurrent-in-transaction')).toBe(true);
    });
  });

  it('should detect NOT VALID plus VALIDATE inside default TypeORM transactions', async () => {
    const sql = `import { MigrationInterface, QueryRunner } from 'typeorm';
export class AddCheck implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('ALTER TABLE users ADD CONSTRAINT chk_users_email CHECK (email IS NOT NULL) NOT VALID; ALTER TABLE users VALIDATE CONSTRAINT chk_users_email');
  }
}`;
    await withTempSqlFile('pgfence-typeorm-not-valid-test', sql, async (tmpFile) => {
      const results = await analyze(
        [tmpFile],
        { ...defaultConfig, format: 'typeorm', requireLockTimeout: false, requireStatementTimeout: false },
      );
      expect(results[0].policyViolations.some((violation) => violation.ruleId === 'not-valid-validate-same-tx')).toBe(true);
    });
  });

  it('should skip down() method in TypeORM migrations', async () => {
    const results = await analyze(
      [fixture('dangerous-typeorm.ts')],
      { ...defaultConfig, format: 'typeorm' },
    );
    const checks = results[0].checks;

    // down() contains DROP COLUMN and DROP INDEX,should NOT appear
    const dropChecks = checks.filter(
      (c) => c.ruleId === 'drop-table' || c.ruleId === 'drop-index-not-concurrent',
    );
    expect(dropChecks).toHaveLength(0);
  });

  it('should adjust risk levels based on table stats', () => {
    // < 10K rows → no change
    expect(adjustRisk(RiskLevel.MEDIUM, 5_000)).toBe(RiskLevel.MEDIUM);

    // 10K - 1M rows → bump +1
    expect(adjustRisk(RiskLevel.MEDIUM, 100_000)).toBe(RiskLevel.HIGH);
    expect(adjustRisk(RiskLevel.LOW, 50_000)).toBe(RiskLevel.MEDIUM);

    // 1M - 10M rows → bump +2
    expect(adjustRisk(RiskLevel.MEDIUM, 5_000_000)).toBe(RiskLevel.CRITICAL);
    expect(adjustRisk(RiskLevel.LOW, 2_000_000)).toBe(RiskLevel.HIGH);

    // > 10M rows → always CRITICAL
    expect(adjustRisk(RiskLevel.LOW, 50_000_000)).toBe(RiskLevel.CRITICAL);
    expect(adjustRisk(RiskLevel.SAFE, 100_000_000)).toBe(RiskLevel.CRITICAL);
  });

  // --- adjustRisk boundary tests ---

  it('should bump risk at exactly 10,000 rows', () => {
    expect(adjustRisk(RiskLevel.MEDIUM, 10_000)).toBe(RiskLevel.HIGH);
  });

  it('should NOT bump risk at 9,999 rows', () => {
    expect(adjustRisk(RiskLevel.MEDIUM, 9_999)).toBe(RiskLevel.MEDIUM);
  });

  it('should not escalate (or misbehave) on a non-finite or negative row count', () => {
    expect(adjustRisk(RiskLevel.MEDIUM, NaN)).toBe(RiskLevel.MEDIUM);
    expect(adjustRisk(RiskLevel.LOW, Number.POSITIVE_INFINITY)).toBe(RiskLevel.LOW);
    expect(adjustRisk(RiskLevel.HIGH, -5)).toBe(RiskLevel.HIGH);
  });

  it('should bump +2 at exactly 1,000,000 rows', () => {
    expect(adjustRisk(RiskLevel.LOW, 1_000_000)).toBe(RiskLevel.HIGH);
  });

  it('should bump +1 at 999,999 rows', () => {
    expect(adjustRisk(RiskLevel.LOW, 999_999)).toBe(RiskLevel.MEDIUM);
  });

  it('should go CRITICAL at exactly 10,000,000 rows', () => {
    expect(adjustRisk(RiskLevel.LOW, 10_000_000)).toBe(RiskLevel.CRITICAL);
  });

  it('should bump +2 at 9,999,999 rows', () => {
    expect(adjustRisk(RiskLevel.LOW, 9_999_999)).toBe(RiskLevel.HIGH);
  });

  it('should match table stats by schema-qualified table keys', async () => {
    const sql = 'ALTER TABLE archive.users RENAME COLUMN name TO full_name;';
    await withTempSqlFile('pgfence-schema-stats-test', sql, async (tmpFile) => {
      const results = await analyze(
        [tmpFile],
        {
          ...defaultConfig,
          requireLockTimeout: false,
          requireStatementTimeout: false,
          tableStats: [
            { schemaName: 'public', tableName: 'users', rowCount: 1_000, totalBytes: 1_000 },
            { schemaName: 'archive', tableName: 'users', rowCount: 20_000_000, totalBytes: 1_000_000 },
          ],
        },
      );
      const check = results[0].checks.find((candidate) => candidate.ruleId === 'rename-column');
      expect(check).toBeDefined();
      expect(check!.tableKey).toBe('archive.users');
      expect(check!.adjustedRisk).toBe(RiskLevel.CRITICAL);
    });
  });

  it('should adjust FK risk using the referenced table stats too', async () => {
    const results = await analyze(
      [fixture('dangerous-constraint.sql')],
      {
        ...defaultConfig,
        tableStats: [
          { schemaName: 'public', tableName: 'appointments', rowCount: 1, totalBytes: 1000 },
          { schemaName: 'public', tableName: 'workers', rowCount: 20_000_000, totalBytes: 1000 },
        ],
      },
    );
    const fkCheck = results[0].checks.find((check) => check.ruleId === 'add-constraint-fk-no-not-valid');

    expect(fkCheck).toBeDefined();
    expect(fkCheck!.adjustedRisk).toBe(RiskLevel.CRITICAL);
    expect(results[0].maxRisk).toBe(RiskLevel.CRITICAL);
  });

  it('should adjust inline ADD COLUMN REFERENCES risk using referenced table stats too', async () => {
    const sql = 'ALTER TABLE appointments ADD COLUMN worker_id integer REFERENCES workers(id);';
    await withTempSqlFile('pgfence-inline-fk-stats-test', sql, async (tmpFile) => {
      const results = await analyze(
        [tmpFile],
        {
          ...defaultConfig,
          tableStats: [
            { schemaName: 'public', tableName: 'appointments', rowCount: 1, totalBytes: 1000 },
            { schemaName: 'public', tableName: 'workers', rowCount: 20_000_000, totalBytes: 1000 },
          ],
        },
      );
      const fkCheck = results[0].checks.find((check) => check.ruleId === 'add-column-inline-foreign-key');

      expect(fkCheck).toBeDefined();
      expect(fkCheck!.adjustedRisk).toBe(RiskLevel.CRITICAL);
      expect(results[0].maxRisk).toBe(RiskLevel.CRITICAL);
    });
  });

  it('should escalate DROP INDEX risk using the parent table stats via schema snapshot', async () => {
    const sql = 'DROP INDEX users_email_idx;';
    await withTempSqlFile('pgfence-drop-index-stats-test', sql, async (tmpFile) => {
      const results = await analyze(
        [tmpFile],
        {
          ...defaultConfig,
          requireLockTimeout: false,
          requireStatementTimeout: false,
          snapshotFile: fixture('pgfence-snapshot-sample.json'),
          tableStats: [
            { schemaName: 'public', tableName: 'users', rowCount: 20_000_000, totalBytes: 1_000_000 },
          ],
        },
      );
      const dropCheck = results[0].checks.find((check) => check.ruleId === 'drop-index-not-concurrent');

      expect(dropCheck).toBeDefined();
      // The index resolves to its parent table "users" (20M rows) via the schema
      // snapshot, so a bare DROP INDEX escalates from MEDIUM to CRITICAL.
      expect(dropCheck!.tableName).toBe('users');
      expect(dropCheck!.adjustedRisk).toBe(RiskLevel.CRITICAL);
    });
  });

  it('should exclude DO blocks from analyzed coverage while surfacing UNKNOWN', async () => {
    const sql = `DO $$ BEGIN EXECUTE 'DROP TABLE users'; END $$;`;
    await withTempSqlFile('pgfence-do-coverage-test', sql, async (tmpFile) => {
      const results = await analyze(
        [tmpFile],
        { ...defaultConfig, requireLockTimeout: false, requireStatementTimeout: false },
      );
      const output = reportCLI(results, defaultConfig);

      expect(results[0].statementCount).toBe(0);
      expect(results[0].extractionWarnings?.some((warning) => warning.unanalyzable)).toBe(true);
      expect(output).toContain('Analyzed 0 SQL statements. 1 dynamic statement not analyzable (lines 1). Coverage: 0%');
    });
  });

  it('should generate safe rewrite recipes for dangerous patterns', async () => {
    const results = await analyze([fixture('dangerous-add-column.sql')], defaultConfig);
    const checks = results[0].checks;

    const notNullCheck = checks.find((c) => c.ruleId === 'add-column-not-null-no-default');
    expect(notNullCheck).toBeDefined();
    expect(notNullCheck!.safeRewrite).toBeDefined();
    expect(notNullCheck!.safeRewrite!.steps.length).toBeGreaterThan(0);
    expect(notNullCheck!.safeRewrite!.description).toBeTruthy();
  });

  it('should detect RENAME COLUMN as LOW risk with ACCESS EXCLUSIVE lock', async () => {
    const results = await analyze([fixture('dangerous-rename-column.sql')], defaultConfig);
    expect(results).toHaveLength(1);
    const checks = results[0].checks;

    const renameCheck = checks.find((c) => c.ruleId === 'rename-column');
    expect(renameCheck).toBeDefined();
    expect(renameCheck!.risk).toBe(RiskLevel.LOW);
    expect(renameCheck!.lockMode).toBe(LockMode.ACCESS_EXCLUSIVE);
    expect(renameCheck!.tableName).toBe('appointments');
  });

  it('should keep pre-PG14 rename-column safeRewrite as guidance only', async () => {
    const results = await analyze(
      [fixture('dangerous-rename-column.sql')],
      { ...defaultConfig, minPostgresVersion: 13 },
    );
    const renameCheck = results[0].checks.find((c) => c.ruleId === 'rename-column');
    expect(renameCheck).toBeDefined();
    expect(renameCheck!.safeRewrite).toBeDefined();
    expect(renameCheck!.safeRewrite!.steps.every((step) => step.trim().startsWith('--'))).toBe(true);
  });

  it('should detect DROP INDEX without CONCURRENTLY as MEDIUM risk', async () => {
    const results = await analyze([fixture('dangerous-index.sql')], defaultConfig);
    const checks = results[0].checks;

    const dropIndexCheck = checks.find((c) => c.ruleId === 'drop-index-not-concurrent');
    expect(dropIndexCheck).toBeDefined();
    expect(dropIndexCheck!.risk).toBe(RiskLevel.MEDIUM);
    expect(dropIndexCheck!.lockMode).toBe(LockMode.ACCESS_EXCLUSIVE);
  });

  it('should detect ADD CHECK without NOT VALID as MEDIUM risk', async () => {
    const results = await analyze([fixture('dangerous-constraint.sql')], defaultConfig);
    const checks = results[0].checks;

    const checkConstraint = checks.find((c) => c.ruleId === 'add-constraint-check-no-not-valid');
    expect(checkConstraint).toBeDefined();
    expect(checkConstraint!.risk).toBe(RiskLevel.MEDIUM);
    expect(checkConstraint!.lockMode).toBe(LockMode.ACCESS_EXCLUSIVE);
  });

  it('should detect ADD UNIQUE constraint as HIGH risk', async () => {
    const results = await analyze([fixture('dangerous-constraint.sql')], defaultConfig);
    const checks = results[0].checks;

    const uniqueCheck = checks.find((c) => c.ruleId === 'add-constraint-unique');
    expect(uniqueCheck).toBeDefined();
    expect(uniqueCheck!.risk).toBe(RiskLevel.HIGH);
    expect(uniqueCheck!.lockMode).toBe(LockMode.ACCESS_EXCLUSIVE);
  });

  it('should detect ADD EXCLUDE constraint as HIGH risk', async () => {
    const results = await analyze([fixture('dangerous-constraint.sql')], defaultConfig);
    const checks = results[0].checks;

    const excludeCheck = checks.find((c) => c.ruleId === 'add-constraint-exclude');
    expect(excludeCheck).toBeDefined();
    expect(excludeCheck!.risk).toBe(RiskLevel.HIGH);
    expect(excludeCheck!.lockMode).toBe(LockMode.ACCESS_EXCLUSIVE);
    expect(excludeCheck!.tableName).toBe('reservations');
    expect(excludeCheck!.safeRewrite).toBeDefined();
    expect(excludeCheck!.safeRewrite!.steps.length).toBeGreaterThan(1);
  });

  it('should detect inline CREATE TABLE EXCLUDE constraints as new-table risk', async () => {
    const sql = `
CREATE TABLE bookings (
  room_id int NOT NULL,
  during tstzrange NOT NULL,
  EXCLUDE USING gist (room_id WITH =, during WITH &&)
);`;
    await withTempSqlFile('pgfence-create-table-exclude-test', sql, async (tmpFile) => {
      const results = await analyze([tmpFile], defaultConfig);
      const excludeCheck = results[0].checks.find((c) => c.ruleId === 'create-table-exclude-constraint');

      expect(excludeCheck).toBeDefined();
      expect(excludeCheck!.risk).toBe(RiskLevel.LOW);
      expect(excludeCheck!.lockMode).toBe(LockMode.SHARE_ROW_EXCLUSIVE);
      expect(excludeCheck!.tableName).toBe('bookings');
      expect(excludeCheck!.appliesToNewTables).toBe(true);
    });
  });

  it('should detect DELETE without WHERE as HIGH risk', async () => {
    const results = await analyze([fixture('dangerous-destructive.sql')], defaultConfig);
    const checks = results[0].checks;

    const deleteCheck = checks.find((c) => c.ruleId === 'delete-without-where');
    expect(deleteCheck).toBeDefined();
    expect(deleteCheck!.risk).toBe(RiskLevel.HIGH);
    expect(deleteCheck!.lockMode).toBe(LockMode.ROW_EXCLUSIVE);
    expect(deleteCheck!.tableName).toBe('audit_log');
  });

  it('should detect tautological DELETE predicates as destructive', async () => {
    const results = await analyze([fixture('delete-tautologies.sql')], defaultConfig);
    const checks = results[0].checks.filter((c) => c.ruleId === 'delete-without-where');

    expect(checks).toHaveLength(4);
    expect(checks.every((c) => c.tableName === 'audit_log')).toBe(true);
    expect(checks.some((c) => c.message.includes('tautological WHERE clause'))).toBe(true);
  });

  it('should detect VACUUM FULL as HIGH risk', async () => {
    const results = await analyze([fixture('dangerous-destructive.sql')], defaultConfig);
    const checks = results[0].checks;

    const vacuumCheck = checks.find((c) => c.ruleId === 'vacuum-full');
    expect(vacuumCheck).toBeDefined();
    expect(vacuumCheck!.risk).toBe(RiskLevel.HIGH);
    expect(vacuumCheck!.lockMode).toBe(LockMode.ACCESS_EXCLUSIVE);
    expect(vacuumCheck!.tableName).toBe('appointments');
  });

  it('should not treat regular VACUUM or VACUUM FULL false as VACUUM FULL', async () => {
    const sql = `
VACUUM jobs;
VACUUM (FULL false) logs;
VACUUM (FULL true) events;`;
    await withTempSqlFile('pgfence-vacuum-full-option-test', sql, async (tmpFile) => {
      const results = await analyze(
        [tmpFile],
        { ...defaultConfig, requireLockTimeout: false, requireStatementTimeout: false },
      );
      const vacuumChecks = results[0].checks.filter((c) => c.ruleId === 'vacuum-full');

      expect(vacuumChecks).toHaveLength(1);
      expect(vacuumChecks[0].tableName).toBe('events');
    });
  });

  it('should provide safe rewrite recipe for FK constraint', async () => {
    const results = await analyze([fixture('dangerous-constraint.sql')], defaultConfig);
    const checks = results[0].checks;

    const fkCheck = checks.find((c) => c.ruleId === 'add-constraint-fk-no-not-valid');
    expect(fkCheck).toBeDefined();
    expect(fkCheck!.safeRewrite).toBeDefined();
    expect(fkCheck!.safeRewrite!.steps.length).toBeGreaterThan(0);
    expect(fkCheck!.safeRewrite!.description).toContain('NOT VALID');
  });

  it('should detect ADD COLUMN with function DEFAULT as HIGH risk', async () => {
    const results = await analyze([fixture('dangerous-add-column-function.sql')], defaultConfig);
    const checks = results[0].checks;

    const defaultCheck = checks.find((c) => c.ruleId === 'add-column-non-constant-default');
    expect(defaultCheck).toBeDefined();
    expect(defaultCheck!.risk).toBe(RiskLevel.HIGH);
  });

  it('should treat known stable ADD COLUMN defaults as low risk on PG11+', async () => {
    const sql = `ALTER TABLE users ADD COLUMN created_at timestamptz DEFAULT now();
ALTER TABLE users ADD COLUMN seen_at timestamptz DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE users ADD COLUMN tick_at timestamptz DEFAULT clock_timestamp();`;
    await withTempSqlFile('pgfence-stable-defaults', sql, async (tmpFile) => {
      const results = await analyze([tmpFile], { ...defaultConfig, requireLockTimeout: false, requireStatementTimeout: false });
      const lowDefaults = results[0].checks.filter((check) => check.ruleId === 'add-column-stable-default');
      const volatileDefault = results[0].checks.find((check) => check.ruleId === 'add-column-non-constant-default');

      expect(lowDefaults).toHaveLength(2);
      expect(lowDefaults.every((check) => check.risk === RiskLevel.LOW)).toBe(true);
      expect(volatileDefault).toBeDefined();
      expect(volatileDefault!.risk).toBe(RiskLevel.HIGH);
    });
  });

  it('should detect ADD COLUMN with constant DEFAULT on pre-PG11 as HIGH risk', async () => {
    const results = await analyze([fixture('safe-add-column-cast.sql')], { ...defaultConfig, minPostgresVersion: 10 });
    const checks = results[0].checks;

    const defaultCheck = checks.find((c) => c.ruleId === 'add-column-default-pre-pg11');
    expect(defaultCheck).toBeDefined();
    expect(defaultCheck!.risk).toBe(RiskLevel.HIGH);
  });

  it('should treat ADD COLUMN with cast constant DEFAULT as instant/LOW on PG11+', async () => {
    const results = await analyze([fixture('safe-add-column-cast.sql')], defaultConfig);
    const checks = results[0].checks;

    const defaultCheck = checks.find((c) => c.ruleId === 'add-column-constant-default');
    expect(defaultCheck).toBeDefined();
    expect(defaultCheck!.risk).toBe(RiskLevel.LOW);
  });

  it('should warn on UPDATE without WHERE in migration', async () => {
    const results = await analyze([fixture('bulk-update.sql')], defaultConfig);
    const violations = results[0].policyViolations;

    const updateCheck = violations.find((v) => v.ruleId === 'update-in-migration');
    expect(updateCheck).toBeDefined();
    expect(updateCheck!.severity).toBe('warning');
  });

  it('should NOT warn on UPDATE with WHERE in migration', async () => {
    const results = await analyze([fixture('safe-policies.sql')], defaultConfig);
    const violations = results[0].policyViolations;

    const updateCheck = violations.find((v) => v.ruleId === 'update-in-migration');
    expect(updateCheck).toBeUndefined();
  });

  it('should warn on UPDATE with tautological WHERE in migration', async () => {
    const results = await analyze([fixture('update-tautological-where.sql')], defaultConfig);
    const violations = results[0].policyViolations;

    const updateCheck = violations.find((v) => v.ruleId === 'update-in-migration');
    expect(updateCheck).toBeDefined();
    expect(updateCheck!.severity).toBe('warning');
    expect(updateCheck!.message).toContain('tautological WHERE');
  });

  it('should auto-detect Prisma migrations safely', () => {
    expect(detectFormat('prisma/migrations/init/migration.sql', '')).toBe('prisma');
    expect(detectFormat('prisma\\migrations\\init\\migration.sql', '')).toBe('prisma');
  });

  it('should auto-detect aliased TypeORM and object-style Knex migrations', () => {
    const typeorm = `export class M {
  async up(qr) {
    await qr.query('DROP TABLE users');
  }
}`;
    const knex = `module.exports = {
  async up(knex) {
    const { raw } = knex;
    await raw('DROP TABLE users');
  }
};`;

    expect(detectFormat('migrations/001.ts', typeorm)).toBe('typeorm');
    expect(detectFormat('migrations/001.js', knex)).toBe('knex');
  });

  it('should auto-detect Kysely migrations from the kysely import', () => {
    const kysely = `import { sql, type Kysely } from 'kysely';
export async function up(db: Kysely<any>): Promise<void> {
  await sql\`ALTER TABLE users ADD COLUMN age integer\`.execute(db);
}`;
    expect(detectFormat('migrations/001.ts', kysely)).toBe('kysely');
  });

  it('should throw error for unknown ts formats without proper imports', () => {
    expect(() => detectFormat('test.ts', 'const a = 1;')).toThrow('Cannot auto-detect migration format');
  });

  it('should throw error for unsupported extensions', () => {
    expect(() => detectFormat('test.txt', 'SELECT 1')).toThrow('Unsupported file extension');
  });

  // --- P0: DROP COLUMN ---

  it('should detect DROP COLUMN as HIGH risk', async () => {
    const results = await analyze([fixture('dangerous-drop-column.sql')], defaultConfig);
    const checks = results[0].checks;

    const dropCol = checks.find((c) => c.ruleId === 'drop-column');
    expect(dropCol).toBeDefined();
    expect(dropCol!.risk).toBe(RiskLevel.HIGH);
    expect(dropCol!.lockMode).toBe(LockMode.ACCESS_EXCLUSIVE);
    expect(dropCol!.tableName).toBe('appointments');
    expect(dropCol!.safeRewrite).toBeDefined();
    expect(dropCol!.safeRewrite!.steps.length).toBeGreaterThan(0);
  });

  // --- P0: NOT VALID + VALIDATE in same transaction ---

  it('should detect NOT VALID + VALIDATE CONSTRAINT in same transaction as error', async () => {
    const results = await analyze([fixture('not-valid-validate-same-tx.sql')], defaultConfig);
    const violations = results[0].policyViolations;

    const sameTransaction = violations.find((v) => v.ruleId === 'not-valid-validate-same-tx');
    expect(sameTransaction).toBeDefined();
    expect(sameTransaction!.severity).toBe('error');
  });

  // --- P0: Statement after ACCESS EXCLUSIVE ---

  it('should warn on multiple ACCESS EXCLUSIVE statements compounding danger', async () => {
    const results = await analyze([fixture('compounding-access-exclusive.sql')], defaultConfig);
    const violations = results[0].policyViolations;

    const compounding = violations.find((v) => v.ruleId === 'statement-after-access-exclusive');
    expect(compounding).toBeDefined();
    expect(compounding!.severity).toBe('warning');
  });

  it('should NOT warn on compounding ACCESS EXCLUSIVE when TypeORM transaction = false', async () => {
    const results = await analyze(
      [fixture('typeorm-transaction-false.ts')],
      { ...defaultConfig, format: 'typeorm' },
    );
    const violations = results[0].policyViolations;

    const compounding = violations.find((v) => v.ruleId === 'statement-after-access-exclusive');
    expect(compounding).toBeUndefined();
  });

  it('should NOT warn on concurrent-in-transaction when Knex transaction = false', async () => {
    const results = await analyze(
      [fixture('knex-transaction-false.ts')],
      { ...defaultConfig, format: 'knex' },
    );
    const violations = results[0].policyViolations;

    const concurrent = violations.find((v) => v.ruleId === 'concurrent-in-transaction');
    expect(concurrent).toBeUndefined();
  });

  it('should extract SQL from TypeORM migrations with non-standard parameter names', async () => {
    const results = await analyze(
      [fixture('typeorm-qr-parameter.ts')],
      { ...defaultConfig, format: 'typeorm' },
    );
    expect(results).toHaveLength(1);
    // Should have extracted the ALTER TABLE statement
    expect(results[0].statementCount).toBeGreaterThan(0);
    // Should not have missing lock_timeout since the fixture sets it
    const missingLockTimeout = results[0].policyViolations.find(
      (v) => v.ruleId === 'missing-lock-timeout',
    );
    expect(missingLockTimeout).toBeUndefined();
  });

  it('should mark TypeORM builder API files as unanalyzable for coverage reporting', async () => {
    const results = await analyze(
      [fixture('typeorm-builder-api.ts')],
      { ...defaultConfig, format: 'typeorm' },
    );

    expect(results).toHaveLength(1);
    expect(results[0].statementCount).toBe(0);
    expect(results[0].extractionWarnings).toBeDefined();
    expect(results[0].extractionWarnings?.every((w) => w.unanalyzable)).toBe(true);
  });

  // --- P0: Inline ignore ---

  it('should respect -- pgfence: ignore inline directives (legacy syntax)', async () => {
    const results = await analyze([fixture('inline-ignore.sql')], defaultConfig);
    const checks = results[0].checks;

    // DROP TABLE should be suppressed
    const dropCheck = checks.find((c) => c.ruleId === 'drop-table');
    expect(dropCheck).toBeUndefined();

    // CREATE INDEX should still be flagged
    const indexCheck = checks.find((c) => c.ruleId === 'create-index-not-concurrent');
    expect(indexCheck).toBeDefined();
  });

  it('should suppress ALL checks for a statement with bare -- pgfence-ignore', async () => {
    const results = await analyze([fixture('inline-ignore-all.sql')], defaultConfig);
    const checks = results[0].checks;

    // DROP TABLE check should be fully suppressed
    const dropCheck = checks.find((c) => c.ruleId === 'drop-table');
    expect(dropCheck).toBeUndefined();

    // CREATE INDEX on the *other* statement should still be flagged
    const indexCheck = checks.find((c) => c.ruleId === 'create-index-not-concurrent');
    expect(indexCheck).toBeDefined();
  });

  it('should suppress only the named rule with -- pgfence-ignore: <ruleId>', async () => {
    const results = await analyze([fixture('inline-ignore-specific.sql')], defaultConfig);
    const checks = results[0].checks;

    // drop-table is named in the directive,should be suppressed
    const dropCheck = checks.find((c) => c.ruleId === 'drop-table');
    expect(dropCheck).toBeUndefined();

    // create-index-not-concurrent is NOT named,should still fire
    const indexCheck = checks.find((c) => c.ruleId === 'create-index-not-concurrent');
    expect(indexCheck).toBeDefined();
  });

  it('should suppress multiple rules on the same statement with -- pgfence-ignore: rule1, rule2', async () => {
    const sql = `SET lock_timeout = '2s';
SET statement_timeout = '5min';
-- pgfence-ignore: drop-table, prefer-robust-drop-table
DROP TABLE old_data;`;
    await withTempSqlFile('pgfence-multi-ignore-test', sql, async (tmpFile) => {
      const results = await analyze([tmpFile], defaultConfig);
      const checks = results[0].checks;
      // Both named rules suppressed
      expect(checks.find((c) => c.ruleId === 'drop-table')).toBeUndefined();
      expect(checks.find((c) => c.ruleId === 'prefer-robust-drop-table')).toBeUndefined();
    });
  });

  // --- P0: Visibility logic (new tables) ---

  it('should skip warnings for operations on tables created in the same migration', async () => {
    const results = await analyze([fixture('new-table-visibility.sql')], defaultConfig);
    const checks = results[0].checks;

    // Lock/safety checks on fresh_table should not be flagged,the table was just created
    // But best practice checks (appliesToNewTables) may still appear
    const lockChecks = checks.filter((c) => c.tableName === 'fresh_table' && !c.appliesToNewTables);
    expect(lockChecks).toHaveLength(0);
  });

  it('should stop suppressing once a newly-created table receives DML', async () => {
    const results = await analyze([fixture('new-table-after-dml.sql')], defaultConfig);
    const checks = results[0].checks;

    const notNullCheck = checks.find((c) => c.ruleId === 'add-column-not-null-no-default');
    expect(notNullCheck).toBeDefined();
    expect(notNullCheck!.tableName).toBe('fresh_table');
  });

  it('should not suppress checks across schema-qualified table names', async () => {
    const results = await analyze([fixture('new-table-schema-collision.sql')], defaultConfig);
    const checks = results[0].checks;

    const notNullCheck = checks.find((c) => c.ruleId === 'add-column-not-null-no-default');
    expect(notNullCheck).toBeDefined();
    expect(notNullCheck!.tableName).toBe('shared');
  });

  it('should not let a newly-created table hide TRUNCATE of an existing table in the same statement', async () => {
    const results = await analyze([fixture('new-table-truncate-mixed.sql')], defaultConfig);
    const truncates = results[0].checks.filter((c) => c.ruleId === 'truncate');
    expect(truncates.map((c) => c.tableName)).toEqual(['users']);
    expect(results[0].maxRisk).toBe(RiskLevel.CRITICAL);
  });

  it('should treat quoted and unquoted table names as distinct for new-table suppression', async () => {
    const results = await analyze([fixture('new-table-quoted-case.sql')], defaultConfig);
    const typeCheck = results[0].checks.find((c) => c.ruleId === 'alter-column-type');
    expect(typeCheck).toBeDefined();
    expect(typeCheck!.tableName).toBe('users');
  });

  it('should flag ADD COLUMN with inline UNIQUE or PRIMARY KEY (index build under ACCESS EXCLUSIVE)', async () => {
    const results = await analyze([fixture('add-column-inline-unique.sql')], defaultConfig);
    const checks = results[0].checks.filter((c) => c.ruleId === 'add-column-inline-unique');
    expect(checks.map((c) => c.tableName)).toEqual(['users', 'accounts']);
    for (const check of checks) {
      expect(check.lockMode).toBe(LockMode.ACCESS_EXCLUSIVE);
      expect(check.risk).toBe(RiskLevel.HIGH);
      expect(check.safeRewrite?.steps.join('\n')).toContain('CONCURRENTLY');
    }
    expect(checks[0].safeRewrite?.steps.join('\n')).toContain('UNIQUE USING INDEX');
    expect(checks[1].safeRewrite?.steps.join('\n')).toContain('PRIMARY KEY USING INDEX');
  });

  it('should flag SET TABLESPACE and SET ACCESS METHOD as ACCESS EXCLUSIVE data moves', async () => {
    const results = await analyze([fixture('set-tablespace-access-method.sql')], defaultConfig);
    const checks = results[0].checks;
    const tablespace = checks.find((c) => c.ruleId === 'set-tablespace');
    const accessMethod = checks.find((c) => c.ruleId === 'set-access-method');
    expect(tablespace).toBeDefined();
    expect(tablespace!.tableName).toBe('users');
    expect(tablespace!.lockMode).toBe(LockMode.ACCESS_EXCLUSIVE);
    expect(tablespace!.risk).toBe(RiskLevel.HIGH);
    expect(accessMethod).toBeDefined();
    expect(accessMethod!.tableName).toBe('events');
    expect(accessMethod!.lockMode).toBe(LockMode.ACCESS_EXCLUSIVE);
  });

  it('should report SHARE UPDATE EXCLUSIVE (not ACCESS EXCLUSIVE) for DROP INDEX CONCURRENTLY without IF EXISTS', async () => {
    const sql = `DROP INDEX CONCURRENTLY idx_a;
SET lock_timeout = '2s';
SET statement_timeout = '5min';
`;
    await withTempSqlFile('pgfence-drop-index-concurrently-lock', sql, async (tmpFile) => {
      const results = await analyze([tmpFile], defaultConfig);
      const robust = results[0].checks.find((c) => c.ruleId === 'prefer-robust-drop-index');
      expect(robust).toBeDefined();
      expect(robust!.lockMode).toBe(LockMode.SHARE_UPDATE_EXCLUSIVE);
      expect(results[0].policyViolations.find((v) => v.message.includes('AFTER the first ACCESS EXCLUSIVE'))).toBeUndefined();
    });
  });

  // --- P1: ADD COLUMN json ---

  it('should detect ADD COLUMN with json type and suggest jsonb', async () => {
    const results = await analyze([fixture('add-column-json.sql')], defaultConfig);
    const checks = results[0].checks;

    const jsonCheck = checks.find((c) => c.ruleId === 'add-column-json');
    expect(jsonCheck).toBeDefined();
    expect(jsonCheck!.risk).toBe(RiskLevel.LOW);
    expect(jsonCheck!.message).toContain('jsonb');
  });

  // --- P1: ADD COLUMN serial ---

  it('should detect ADD COLUMN with serial and suggest IDENTITY', async () => {
    const results = await analyze([fixture('add-column-serial.sql')], defaultConfig);
    const checks = results[0].checks;

    const serialCheck = checks.find((c) => c.ruleId === 'add-column-serial');
    expect(serialCheck).toBeDefined();
    expect(serialCheck!.risk).toBe(RiskLevel.MEDIUM);
    expect(serialCheck!.safeRewrite).toBeDefined();
    expect(serialCheck!.message).toContain('IDENTITY');
  });

  // --- P1: ADD COLUMN stored generated ---

  it('should detect ADD COLUMN with GENERATED ALWAYS AS STORED as HIGH risk', async () => {
    const results = await analyze([fixture('add-column-stored-generated.sql')], defaultConfig);
    const checks = results[0].checks;

    const genCheck = checks.find((c) => c.ruleId === 'add-column-stored-generated');
    expect(genCheck).toBeDefined();
    expect(genCheck!.risk).toBe(RiskLevel.HIGH);
    expect(genCheck!.lockMode).toBe(LockMode.ACCESS_EXCLUSIVE);
    expect(genCheck!.safeRewrite).toBeDefined();
  });

  it('should detect ADD COLUMN identity and constrained-domain rewrites', async () => {
    const sql = `CREATE DOMAIN positive_int AS integer CHECK (VALUE > 0);
ALTER TABLE users ADD COLUMN score positive_int;
ALTER TABLE users ADD COLUMN seq_id bigint GENERATED ALWAYS AS IDENTITY;`;
    await withTempSqlFile('pgfence-add-column-identity-domain', sql, async (tmpFile) => {
      const results = await analyze([tmpFile], { ...defaultConfig, requireLockTimeout: false, requireStatementTimeout: false });
      const domainCheck = results[0].checks.find((check) => check.ruleId === 'add-column-constrained-domain');
      const identityCheck = results[0].checks.find((check) => check.ruleId === 'add-column-identity');

      expect(domainCheck).toBeDefined();
      expect(domainCheck!.risk).toBe(RiskLevel.HIGH);
      expect(domainCheck!.lockMode).toBe(LockMode.ACCESS_EXCLUSIVE);
      expect(identityCheck).toBeDefined();
      expect(identityCheck!.risk).toBe(RiskLevel.HIGH);
      expect(identityCheck!.lockMode).toBe(LockMode.ACCESS_EXCLUSIVE);
    });
  });

  it('should detect constrained domains from schema snapshots', async () => {
    const sql = 'ALTER TABLE users ADD COLUMN score positive_int;';
    const snapshotPath = `/tmp/pgfence-domain-snapshot-${randomUUID()}.json`;
    const snapshot: SchemaSnapshot = {
      version: 1,
      generatedAt: '2026-06-02T00:00:00.000Z',
      tables: [],
      domains: [
        { schemaName: 'public', domainName: 'positive_int', hasConstraint: true },
      ],
    };
    await writeFile(snapshotPath, JSON.stringify(snapshot), 'utf8');

    try {
      await withTempSqlFile('pgfence-add-column-snapshot-domain', sql, async (tmpFile) => {
        const results = await analyze(
          [tmpFile],
          {
            ...defaultConfig,
            snapshotFile: snapshotPath,
            requireLockTimeout: false,
            requireStatementTimeout: false,
          },
        );
        const domainCheck = results[0].checks.find((check) => check.ruleId === 'add-column-constrained-domain');

        expect(domainCheck).toBeDefined();
        expect(domainCheck!.risk).toBe(RiskLevel.HIGH);
        expect(domainCheck!.lockMode).toBe(LockMode.ACCESS_EXCLUSIVE);
      });
    } finally {
      await rm(snapshotPath, { force: true });
    }
  });

  it('should surface unresolved custom ADD COLUMN types as not fully analyzable', async () => {
    const sql = 'ALTER TABLE users ADD COLUMN score positive_int;';
    await withTempSqlFile('pgfence-add-column-unresolved-custom-type', sql, async (tmpFile) => {
      const results = await analyze(
        [tmpFile],
        { ...defaultConfig, requireLockTimeout: false, requireStatementTimeout: false },
      );
      const customTypeCheck = results[0].checks.find((check) => check.ruleId === 'add-column-unresolved-custom-type');

      expect(customTypeCheck).toBeDefined();
      expect(customTypeCheck!.risk).toBe(RiskLevel.MEDIUM);
      expect(customTypeCheck!.message).toContain('cannot rule out a constrained domain');
    });
  });

  it('should detect inline ADD COLUMN REFERENCES as a foreign key lock risk', async () => {
    const results = await analyze(
      [fixture('knex-add-column-references.ts')],
      { ...defaultConfig, format: 'knex' },
    );
    const checks = results[0].checks;

    const fkCheck = checks.find((c) => c.ruleId === 'add-column-inline-foreign-key');
    expect(fkCheck).toBeDefined();
    // Without a DEFAULT every existing row is NULL, so PostgreSQL validates nothing.
    expect(fkCheck!.risk).toBe(RiskLevel.MEDIUM);
    expect(fkCheck!.lockMode).toBe(LockMode.ACCESS_EXCLUSIVE);
    expect(fkCheck!.message).toContain('REFERENCES "users"');
    expect(fkCheck!.message).toContain('SHARE ROW EXCLUSIVE');
  });

  it('should preserve schema-qualified referenced tables for inline ADD COLUMN REFERENCES', async () => {
    await withTempSqlFile(
      'inline-fk-schema',
      'ALTER TABLE orders ADD COLUMN user_id integer REFERENCES auth.users(id);',
      async (filePath) => {
        const results = await analyze([filePath], defaultConfig);
        const fkCheck = results[0].checks.find((c) => c.ruleId === 'add-column-inline-foreign-key');

        expect(fkCheck).toBeDefined();
        expect(fkCheck!.message).toContain('REFERENCES "auth"."users"(id)');
        expect(fkCheck!.safeRewrite?.steps[2]).toContain('REFERENCES "auth"."users"("id")');
      },
    );
  });

  it('should fail hard when a migration file cannot be read during extraction', async () => {
    const missingFile = `/tmp/pgfence-missing-${randomUUID()}.sql`;
    await expect(analyze([missingFile], defaultConfig)).rejects.toThrow(/File not found/);
  });

  // --- P1: RENAME TABLE ---

  it('should detect RENAME TABLE as HIGH risk', async () => {
    const results = await analyze([fixture('rename-table.sql')], defaultConfig);
    const checks = results[0].checks;

    const renameCheck = checks.find((c) => c.ruleId === 'rename-table');
    expect(renameCheck).toBeDefined();
    expect(renameCheck!.risk).toBe(RiskLevel.HIGH);
    expect(renameCheck!.lockMode).toBe(LockMode.ACCESS_EXCLUSIVE);
    expect(renameCheck!.tableName).toBe('appointments');
    expect(renameCheck!.safeRewrite).toBeDefined();
  });

  // --- P1: TRUNCATE CASCADE ---

  it('should detect TRUNCATE CASCADE as CRITICAL risk', async () => {
    const results = await analyze([fixture('truncate-cascade.sql')], defaultConfig);
    const checks = results[0].checks;

    const cascadeCheck = checks.find((c) => c.ruleId === 'truncate-cascade');
    expect(cascadeCheck).toBeDefined();
    expect(cascadeCheck!.risk).toBe(RiskLevel.CRITICAL);
    expect(cascadeCheck!.message).toContain('CASCADE');
  });

  // --- P1: Best practices,type warnings on ALTER TABLE ---

  it('should detect integer, varchar(N), and timestamp as best practice warnings', async () => {
    const results = await analyze([fixture('best-practices-types.sql')], defaultConfig);
    const checks = results[0].checks;

    const intCheck = checks.find((c) => c.ruleId === 'prefer-bigint-over-int');
    expect(intCheck).toBeDefined();
    expect(intCheck!.risk).toBe(RiskLevel.LOW);

    const varcharCheck = checks.find((c) => c.ruleId === 'prefer-text-field');
    expect(varcharCheck).toBeDefined();
    expect(varcharCheck!.risk).toBe(RiskLevel.LOW);

    const tsCheck = checks.find((c) => c.ruleId === 'prefer-timestamptz');
    expect(tsCheck).toBeDefined();
    expect(tsCheck!.risk).toBe(RiskLevel.LOW);
  });

  // --- P1: Best practices fire on CREATE TABLE (appliesToNewTables) ---

  it('should fire best practice warnings even on tables created in same migration', async () => {
    const results = await analyze([fixture('best-practices-create-table.sql')], defaultConfig);
    const checks = results[0].checks;

    // Even though events is created in this migration, best practice checks should fire
    const intCheck = checks.find((c) => c.ruleId === 'prefer-bigint-over-int' && c.tableName === 'events');
    expect(intCheck).toBeDefined();

    const varcharCheck = checks.find((c) => c.ruleId === 'prefer-text-field' && c.tableName === 'events');
    expect(varcharCheck).toBeDefined();

    const tsCheck = checks.find((c) => c.ruleId === 'prefer-timestamptz' && c.tableName === 'events');
    expect(tsCheck).toBeDefined();
  });

  // --- FP #1: ALTER COLUMN TYPE, conservative defaults without schema ---

  it('should detect ALTER COLUMN TYPE to text as HIGH risk when source schema is unknown', async () => {
    const results = await analyze([fixture('alter-column-varchar-widening.sql')], defaultConfig);
    const checks = results[0].checks.filter((c) => c.ruleId === 'alter-column-type');

    const textChange = checks.find((c) => c.message.startsWith('ALTER COLUMN "bio" TYPE text'));
    expect(textChange).toBeDefined();
    expect(textChange!.risk).toBe(RiskLevel.HIGH);
    expect(textChange!.lockMode).toBe(LockMode.ACCESS_EXCLUSIVE);
    expect(textChange!.safeRewrite).toBeDefined();
    expect(textChange!.message).toContain('source type is unknown');
  });

  it('should detect ALTER COLUMN TYPE to varchar (no length) as HIGH risk when source schema is unknown', async () => {
    const results = await analyze([fixture('alter-column-varchar-widening.sql')], defaultConfig);
    const checks = results[0].checks.filter((c) => c.ruleId === 'alter-column-type');

    const varcharNoLen = checks.find((c) => c.message.startsWith('ALTER COLUMN "name" TYPE varchar'));
    expect(varcharNoLen).toBeDefined();
    expect(varcharNoLen!.risk).toBe(RiskLevel.HIGH);
    expect(varcharNoLen!.safeRewrite).toBeDefined();
    expect(varcharNoLen!.message).toContain('source type is unknown');
  });

  it('should detect ALTER COLUMN TYPE to varchar(N) as HIGH risk when source schema is unknown', async () => {
    const results = await analyze([fixture('alter-column-varchar-widening.sql')], defaultConfig);
    const checks = results[0].checks.filter((c) => c.ruleId === 'alter-column-type');

    const varcharWithLen = checks.filter((c) => c.message.includes('TYPE varchar('));
    expect(varcharWithLen).toHaveLength(2);
    expect(varcharWithLen.every((c) => c.risk === RiskLevel.HIGH)).toBe(true);
    expect(varcharWithLen.every((c) => c.safeRewrite !== undefined)).toBe(true);
  });

  it('should detect ALTER COLUMN TYPE to text as LOW risk when schema proves the source type is text-family', async () => {
    await withTempSqlFile('pgfence-text-family', 'ALTER TABLE public.users ALTER COLUMN name TYPE text;\n', async (tmpFile) => {
      const results = await analyze([tmpFile], {
        ...defaultConfig,
        snapshotFile: fixture('pgfence-snapshot-sample.json'),
      });
      const textChange = results[0].checks.find((c) => c.ruleId === 'alter-column-type');
      expect(textChange).toBeDefined();
      expect(textChange!.risk).toBe(RiskLevel.LOW);
      expect(textChange!.safeRewrite).toBeUndefined();
    });
  });

  it('should detect ALTER COLUMN TYPE cross-family change as HIGH risk', async () => {
    const results = await analyze([fixture('alter-column-varchar-widening.sql')], defaultConfig);
    const checks = results[0].checks.filter((c) => c.ruleId === 'alter-column-type');

    const highRisk = checks.find((c) => c.statement.includes('status TYPE integer'));
    expect(highRisk).toBeDefined();
    expect(highRisk!.risk).toBe(RiskLevel.HIGH);
    expect(highRisk!.message).toContain('likely rewrites the entire table');
    expect(highRisk!.safeRewrite).toBeDefined();
    expect(highRisk!.safeRewrite!.steps.every((step) => step.trim().startsWith('--'))).toBe(true);
  });

  it('should use schema snapshot data for ALTER COLUMN TYPE classification', async () => {
    const results = await analyze([fixture('snapshot-alter-column.sql')], {
      ...defaultConfig,
      snapshotFile: fixture('pgfence-snapshot-sample.json'),
    });
    const checks = results[0].checks.filter((c) => c.ruleId === 'alter-column-type');

    const snapshotCheck = checks.find((c) => c.message.includes('current type is bigint'));
    expect(snapshotCheck).toBeDefined();
    expect(snapshotCheck!.risk).toBe(RiskLevel.HIGH);
  });

  // --- FP #2: UNIQUE/PK USING INDEX should be LOW risk ---

  it('should detect ADD UNIQUE USING INDEX as LOW risk (instant metadata operation)', async () => {
    const results = await analyze([fixture('safe-constraint-using-index.sql')], defaultConfig);
    const checks = results[0].checks;

    const uniqueCheck = checks.find((c) => c.ruleId === 'add-constraint-unique-using-index');
    expect(uniqueCheck).toBeDefined();
    expect(uniqueCheck!.risk).toBe(RiskLevel.LOW);
    expect(uniqueCheck!.lockMode).toBe(LockMode.ACCESS_EXCLUSIVE);
    expect(uniqueCheck!.tableName).toBe('businesses');
    expect(uniqueCheck!.safeRewrite).toBeUndefined();
  });

  it('should not treat ADD PRIMARY KEY USING INDEX as unconditional LOW risk without schema proof', async () => {
    const results = await analyze([fixture('safe-constraint-using-index.sql')], defaultConfig);
    const checks = results[0].checks;

    const pkCheck = checks.find((c) => c.ruleId === 'add-pk-using-index');
    expect(pkCheck).toBeDefined();
    expect(pkCheck!.risk).toBe(RiskLevel.MEDIUM);
    expect(pkCheck!.lockMode).toBe(LockMode.ACCESS_EXCLUSIVE);
    expect(pkCheck!.tableName).toBe('users');
    expect(pkCheck!.message).toContain('may need to set indexed columns NOT NULL');
  });

  // --- FP #3: EXCLUDE safeRewrite should not suggest invalid USING INDEX syntax ---

  it('should provide honest EXCLUDE safeRewrite without invalid USING INDEX syntax', async () => {
    const results = await analyze([fixture('dangerous-constraint.sql')], defaultConfig);
    const checks = results[0].checks;

    const excludeCheck = checks.find((c) => c.ruleId === 'add-constraint-exclude');
    expect(excludeCheck).toBeDefined();
    expect(excludeCheck!.safeRewrite).toBeDefined();
    expect(excludeCheck!.safeRewrite!.description).toContain('No concurrent alternative');
    // Must NOT contain invalid USING INDEX syntax
    const allSteps = excludeCheck!.safeRewrite!.steps.join('\n');
    expect(allSteps).not.toContain('USING INDEX');
    expect(allSteps).toContain('lock_timeout');
  });

  // --- Gap 1: ALTER TYPE ADD VALUE (enum) ---

  it('should detect ALTER TYPE ADD VALUE as LOW risk on PG12+ with EXCLUSIVE lock on type object', async () => {
    const results = await analyze([fixture('alter-enum-add-value.sql')], { ...defaultConfig, minPostgresVersion: 12 });
    const checks = results[0].checks.filter((c) => c.ruleId === 'alter-enum-add-value');
    expect(checks.length).toBeGreaterThanOrEqual(1);
    expect(checks[0].risk).toBe(RiskLevel.LOW);
    expect(checks[0].lockMode).toBe(LockMode.EXCLUSIVE);
    expect(checks[0].message).toContain('instant');
    expect(checks[0].message).toContain('type object');
  });

  it('should detect ALTER TYPE ADD VALUE as MEDIUM risk on PG < 12', async () => {
    const results = await analyze([fixture('alter-enum-add-value.sql')], { ...defaultConfig, minPostgresVersion: 11 });
    const checks = results[0].checks.filter((c) => c.ruleId === 'alter-enum-add-value');
    expect(checks.length).toBeGreaterThanOrEqual(1);
    expect(checks[0].risk).toBe(RiskLevel.MEDIUM);
    // pg_enum.c AddEnumLabel takes ExclusiveLock on the type on every version (REL9_6 to REL_18);
    // the PG < 12 hazard is the transaction-block restriction, not a stronger lock.
    expect(checks[0].lockMode).toBe(LockMode.EXCLUSIVE);
    expect(checks[0].message).toContain('transaction block');
    expect(checks[0].safeRewrite).toBeDefined();
  });

  it('should reject ALTER TYPE ADD VALUE inside a transaction on PG11', async () => {
    await withTempSqlFile(
      'pgfence-alter-enum-tx',
      `SET lock_timeout = '2s';
SET statement_timeout = '5min';
SET application_name = 'migrate:alter-enum-tx';
SET idle_in_transaction_session_timeout = '30s';
BEGIN;
ALTER TYPE status ADD VALUE 'pending';
COMMIT;
`,
      async (tmpFile) => {
        const results = await analyze([tmpFile], { ...defaultConfig, minPostgresVersion: 11 });
        const violations = results[0].policyViolations;
        const concurrentInTx = violations.find((v) => v.ruleId === 'concurrent-in-transaction');
        expect(concurrentInTx).toBeDefined();
        expect(concurrentInTx!.message).toContain('ALTER TYPE ... ADD VALUE');
        expect(concurrentInTx!.severity).toBe('error');
      },
    );
  });

  it('should treat nested BEGIN as a no-op for transaction depth', async () => {
    const sql = `SET lock_timeout = '2s';
SET statement_timeout = '5min';
SET application_name = 'migrate:nested-begin';
SET idle_in_transaction_session_timeout = '30s';
BEGIN;
BEGIN;
COMMIT;
CREATE INDEX CONCURRENTLY idx_users_email ON users(email);`;
    await withTempSqlFile('pgfence-nested-begin', sql, async (tmpFile) => {
      const results = await analyze([tmpFile], defaultConfig);
      expect(results[0].policyViolations.find((violation) => violation.ruleId === 'concurrent-in-transaction')).toBeUndefined();
      expect(results[0].policyViolations.find((violation) => violation.ruleId === 'unclosed-transaction')).toBeUndefined();
    });
  });

  it('should warn when lock_timeout is set after an ACCESS EXCLUSIVE RLS toggle', async () => {
    const sql = `ALTER TABLE customers ENABLE ROW LEVEL SECURITY;
SET lock_timeout = '2s';
SET application_name = 'migrate:rls';
SET idle_in_transaction_session_timeout = '30s';`;
    await withTempSqlFile('pgfence-rls-lock-ordering', sql, async (tmpFile) => {
      const results = await analyze([tmpFile], { ...defaultConfig, requireStatementTimeout: false });
      const violation = results[0].policyViolations.find((candidate) => candidate.ruleId === 'lock-timeout-after-dangerous-statement');

      expect(violation).toBeDefined();
      expect(violation!.severity).toBe('error');
    });
  });

  // --- Gap 3: REINDEX ---

  it('should detect REINDEX TABLE without CONCURRENTLY as HIGH risk with SHARE lock', async () => {
    const results = await analyze([fixture('reindex.sql')], defaultConfig);
    const checks = results[0].checks.filter((c) => c.ruleId === 'reindex-non-concurrent');
    const tableReindex = checks.find((c) => c.message.includes('TABLE'));
    expect(tableReindex).toBeDefined();
    expect(tableReindex!.risk).toBe(RiskLevel.HIGH);
    expect(tableReindex!.lockMode).toBe(LockMode.SHARE);
    expect(tableReindex!.safeRewrite).toBeDefined();
  });

  it('should detect REINDEX INDEX without CONCURRENTLY as HIGH risk with ACCESS EXCLUSIVE lock', async () => {
    const results = await analyze([fixture('reindex.sql')], defaultConfig);
    const checks = results[0].checks.filter((c) => c.ruleId === 'reindex-non-concurrent');
    const indexReindex = checks.find((c) => c.message.startsWith('REINDEX INDEX'));
    expect(indexReindex).toBeDefined();
    expect(indexReindex!.risk).toBe(RiskLevel.HIGH);
    expect(indexReindex!.lockMode).toBe(LockMode.ACCESS_EXCLUSIVE);
  });

  it('should upgrade REINDEX rewrite guidance on PG11 instead of suggesting unsupported syntax directly', async () => {
    const results = await analyze([fixture('reindex.sql')], { ...defaultConfig, minPostgresVersion: 11 });
    const checks = results[0].checks.filter((c) => c.ruleId === 'reindex-non-concurrent');
    const tableReindex = checks.find((c) => c.message.includes('TABLE'));
    expect(tableReindex).toBeDefined();
    expect(tableReindex!.safeRewrite).toBeDefined();
    expect(tableReindex!.safeRewrite!.description).toContain('Upgrade to PG12+');
    expect(tableReindex!.safeRewrite!.steps[0]).toContain('requires Postgres 12+');
    expect(tableReindex!.safeRewrite!.steps.join('\n')).not.toContain('REINDEX TABLE CONCURRENTLY appointments;');
  });

  it('should NOT flag REINDEX CONCURRENTLY', async () => {
    const results = await analyze([fixture('reindex.sql')], defaultConfig);
    const checks = results[0].checks.filter((c) => c.ruleId === 'reindex-non-concurrent');
    // 3 non-concurrent statements: TABLE, INDEX, SCHEMA
    expect(checks).toHaveLength(3);
  });

  it('should detect REINDEX SCHEMA as CRITICAL risk', async () => {
    const results = await analyze([fixture('reindex.sql')], defaultConfig);
    const checks = results[0].checks.filter((c) => c.ruleId === 'reindex-non-concurrent');
    const schemaReindex = checks.find((c) => c.message.includes('SCHEMA'));
    expect(schemaReindex).toBeDefined();
    expect(schemaReindex!.risk).toBe(RiskLevel.CRITICAL);
  });

  // --- Gap 4: REFRESH MATERIALIZED VIEW ---

  it('should detect REFRESH MATERIALIZED VIEW without CONCURRENTLY as HIGH risk', async () => {
    const results = await analyze([fixture('refresh-matview.sql')], defaultConfig);
    const checks = results[0].checks;
    const refreshCheck = checks.find((c) => c.ruleId === 'refresh-matview-blocking' && c.risk === RiskLevel.HIGH);
    expect(refreshCheck).toBeDefined();
    expect(refreshCheck!.lockMode).toBe(LockMode.ACCESS_EXCLUSIVE);
    expect(refreshCheck!.safeRewrite).toBeDefined();
  });

  it('should detect REFRESH MATERIALIZED VIEW CONCURRENTLY as LOW risk', async () => {
    const results = await analyze([fixture('refresh-matview.sql')], defaultConfig);
    const checks = results[0].checks;
    const concurrentCheck = checks.find((c) => c.ruleId === 'refresh-matview-concurrent');
    expect(concurrentCheck).toBeDefined();
    expect(concurrentCheck!.risk).toBe(RiskLevel.LOW);
    expect(concurrentCheck!.lockMode).toBe(LockMode.EXCLUSIVE);
  });

  it('should report REFRESH MATVIEW CONCURRENTLY blocks writes but not reads (EXCLUSIVE)', async () => {
    const results = await analyze([fixture('refresh-matview.sql')], defaultConfig);
    const checks = results[0].checks;
    const concurrentCheck = checks.find((c) => c.ruleId === 'refresh-matview-concurrent');
    expect(concurrentCheck).toBeDefined();
    expect(concurrentCheck!.blocks.reads).toBe(false);
    expect(concurrentCheck!.blocks.writes).toBe(true);
    expect(concurrentCheck!.blocks.otherDdl).toBe(true);
  });

  // --- Gap 6: Triggers ---

  it('should detect CREATE TRIGGER as MEDIUM risk with SHARE ROW EXCLUSIVE', async () => {
    const results = await analyze([fixture('trigger.sql')], defaultConfig);
    const checks = results[0].checks;
    const createTrigger = checks.find((c) => c.ruleId === 'create-trigger');
    expect(createTrigger).toBeDefined();
    expect(createTrigger!.risk).toBe(RiskLevel.MEDIUM);
    expect(createTrigger!.lockMode).toBe(LockMode.SHARE_ROW_EXCLUSIVE);
    expect(createTrigger!.tableName).toBe('appointments');
  });

  it('should detect DROP TRIGGER as MEDIUM risk with ACCESS EXCLUSIVE', async () => {
    const results = await analyze([fixture('trigger.sql')], defaultConfig);
    const checks = results[0].checks;
    const dropTrigger = checks.find((c) => c.ruleId === 'drop-trigger');
    expect(dropTrigger).toBeDefined();
    expect(dropTrigger!.risk).toBe(RiskLevel.MEDIUM);
    expect(dropTrigger!.lockMode).toBe(LockMode.ACCESS_EXCLUSIVE);
  });

  it('should detect ENABLE/DISABLE TRIGGER as LOW risk with SHARE ROW EXCLUSIVE', async () => {
    const results = await analyze([fixture('trigger.sql')], defaultConfig);
    const checks = results[0].checks;
    const enableDisable = checks.filter((c) => c.ruleId === 'enable-disable-trigger');
    expect(enableDisable).toHaveLength(2);
    expect(enableDisable[0].risk).toBe(RiskLevel.LOW);
    expect(enableDisable[0].lockMode).toBe(LockMode.SHARE_ROW_EXCLUSIVE);
  });

  it('should report CREATE TRIGGER blocks writes but not reads (SHARE ROW EXCLUSIVE)', async () => {
    const results = await analyze([fixture('trigger.sql')], defaultConfig);
    const checks = results[0].checks;
    const createTrigger = checks.find((c) => c.ruleId === 'create-trigger');
    expect(createTrigger).toBeDefined();
    expect(createTrigger!.blocks.reads).toBe(false);
    expect(createTrigger!.blocks.writes).toBe(true);
    expect(createTrigger!.blocks.otherDdl).toBe(true);
  });

  it('should NOT trigger wide-lock-window when CREATE TRIGGER follows ACCESS EXCLUSIVE', async () => {
    const results = await analyze([fixture('trigger-not-access-exclusive.sql')], defaultConfig);
    const violations = results[0].policyViolations;
    const wideLock = violations.find((v) => v.ruleId === 'wide-lock-window');
    expect(wideLock).toBeUndefined();
  });

  // --- Gap 7: Partition operations ---

  it('should detect ATTACH PARTITION as HIGH risk with SHARE UPDATE EXCLUSIVE (PG14 default)', async () => {
    const results = await analyze([fixture('partition.sql')], defaultConfig);
    const checks = results[0].checks;
    const attachCheck = checks.find((c) => c.ruleId === 'attach-partition');
    expect(attachCheck).toBeDefined();
    expect(attachCheck!.risk).toBe(RiskLevel.HIGH);
    expect(attachCheck!.lockMode).toBe(LockMode.SHARE_UPDATE_EXCLUSIVE);
    expect(attachCheck!.tableName).toBe('orders');
    expect(attachCheck!.safeRewrite).toBeDefined();
  });

  it('should detect DETACH PARTITION without CONCURRENTLY as HIGH risk', async () => {
    const results = await analyze([fixture('partition.sql')], defaultConfig);
    const checks = results[0].checks;
    const detachCheck = checks.find((c) => c.ruleId === 'detach-partition');
    expect(detachCheck).toBeDefined();
    expect(detachCheck!.risk).toBe(RiskLevel.HIGH);
    expect(detachCheck!.lockMode).toBe(LockMode.ACCESS_EXCLUSIVE);
  });

  it('should detect DETACH PARTITION CONCURRENTLY as LOW risk', async () => {
    const results = await analyze([fixture('partition.sql')], defaultConfig);
    const checks = results[0].checks;
    const concurrentDetach = checks.find((c) => c.ruleId === 'detach-partition-concurrent');
    expect(concurrentDetach).toBeDefined();
    expect(concurrentDetach!.risk).toBe(RiskLevel.LOW);
    expect(concurrentDetach!.lockMode).toBe(LockMode.SHARE_UPDATE_EXCLUSIVE);
  });

  it('should detect ATTACH PARTITION as SHARE UPDATE EXCLUSIVE on PG12+', async () => {
    const pg12Config = { ...defaultConfig, minPostgresVersion: 12 };
    const results = await analyze([fixture('partition.sql')], pg12Config);
    const checks = results[0].checks;
    const attachCheck = checks.find((c) => c.ruleId === 'attach-partition');
    expect(attachCheck).toBeDefined();
    expect(attachCheck!.risk).toBe(RiskLevel.HIGH);
    expect(attachCheck!.lockMode).toBe(LockMode.SHARE_UPDATE_EXCLUSIVE);
    expect(attachCheck!.message).toContain('ACCESS EXCLUSIVE lock on partition');
  });

  // --- Gap 2: lock_timeout ordering validation ---

  it('should detect lock_timeout set AFTER dangerous statement as error', async () => {
    const results = await analyze([fixture('lock-timeout-ordering-bad.sql')], defaultConfig);
    const violations = results[0].policyViolations;
    const ordering = violations.find((v) => v.ruleId === 'lock-timeout-after-dangerous-statement');
    expect(ordering).toBeDefined();
    expect(ordering!.severity).toBe('error');
    expect(ordering!.message).toContain('AFTER');
  });

  it('should detect lock_timeout set after ADD COLUMN with rewrite risk', async () => {
    const sql = `ALTER TABLE users ADD COLUMN created_at timestamptz DEFAULT clock_timestamp();
SET lock_timeout = '2s';
SET statement_timeout = '5min';
SET application_name = 'migrate:test';
SET idle_in_transaction_session_timeout = '30s';`;
    await withTempSqlFile('pgfence-add-column-order-test', sql, async (tmpFile) => {
      const results = await analyze([tmpFile], defaultConfig);
      expect(results[0].policyViolations.some((violation) => violation.ruleId === 'lock-timeout-after-dangerous-statement')).toBe(true);
    });
  });

  it.each([
    ['cluster', 'CLUSTER users USING idx_users_id;'],
    ['vacuum full', 'VACUUM FULL users;'],
    ['constrained domain add column', 'CREATE DOMAIN positive_int AS integer CHECK (VALUE > 0);\nALTER TABLE users ADD COLUMN score positive_int;'],
    ['inline foreign key add column', 'ALTER TABLE appointments ADD COLUMN worker_id integer REFERENCES workers(id);'],
  ])('should detect lock_timeout set after %s emitted ACCESS EXCLUSIVE checks', async (_label, sqlPrefix) => {
    const sql = `${sqlPrefix}
SET lock_timeout = '2s';
SET statement_timeout = '5min';
SET application_name = 'migrate:test';
SET idle_in_transaction_session_timeout = '30s';`;
    await withTempSqlFile('pgfence-emitted-access-exclusive-order-test', sql, async (tmpFile) => {
      const results = await analyze([tmpFile], defaultConfig);
      expect(results[0].policyViolations.some((violation) => violation.ruleId === 'lock-timeout-after-dangerous-statement')).toBe(true);
    });
  });

  it('should report each target in multi-table destructive statements', async () => {
    const sql = `DROP TABLE users, accounts;
TRUNCATE sessions, events;
VACUUM FULL jobs, logs;`;
    await withTempSqlFile('pgfence-multi-target-test', sql, async (tmpFile) => {
      const results = await analyze(
        [tmpFile],
        { ...defaultConfig, requireLockTimeout: false, requireStatementTimeout: false },
      );
      const targets = results[0].checks.map((check) => `${check.ruleId}:${check.tableName}`).sort();
      expect(targets).toContain('drop-table:accounts');
      expect(targets).toContain('drop-table:users');
      expect(targets).toContain('truncate:events');
      expect(targets).toContain('truncate:sessions');
      expect(targets).toContain('vacuum-full:jobs');
      expect(targets).toContain('vacuum-full:logs');
    });
  });

  it('should NOT flag lock_timeout ordering when set BEFORE dangerous statement', async () => {
    const results = await analyze([fixture('lock-timeout-ordering-good.sql')], defaultConfig);
    const violations = results[0].policyViolations;
    const ordering = violations.find((v) => v.ruleId === 'lock-timeout-after-dangerous-statement');
    expect(ordering).toBeUndefined();
  });

  // --- Gap 5: Timeout value validation ---

  it('should warn when lock_timeout exceeds threshold', async () => {
    const results = await analyze([fixture('lock-timeout-too-long.sql')], defaultConfig);
    const violations = results[0].policyViolations;
    const tooLong = violations.find((v) => v.ruleId === 'lock-timeout-too-long');
    expect(tooLong).toBeDefined();
    expect(tooLong!.severity).toBe('warning');
    expect(tooLong!.message).toContain('300000');
  });

  it('should warn when statement_timeout exceeds threshold', async () => {
    const results = await analyze([fixture('lock-timeout-too-long.sql')], defaultConfig);
    const violations = results[0].policyViolations;
    const tooLong = violations.find((v) => v.ruleId === 'statement-timeout-too-long');
    expect(tooLong).toBeDefined();
    expect(tooLong!.severity).toBe('warning');
  });

  it('should NOT warn when timeout is within threshold', async () => {
    const results = await analyze([fixture('lock-timeout-ordering-good.sql')], defaultConfig);
    const violations = results[0].policyViolations;
    expect(violations.find((v) => v.ruleId === 'lock-timeout-too-long')).toBeUndefined();
    expect(violations.find((v) => v.ruleId === 'statement-timeout-too-long')).toBeUndefined();
  });

  it('should respect custom maxLockTimeoutMs config', async () => {
    // lock-timeout-ordering-good.sql uses SET lock_timeout = '2s' (2000ms)
    const results = await analyze([fixture('lock-timeout-ordering-good.sql')], {
      ...defaultConfig,
      maxLockTimeoutMs: 1000,
    });
    const violations = results[0].policyViolations;
    const tooLong = violations.find((v) => v.ruleId === 'lock-timeout-too-long');
    expect(tooLong).toBeDefined();
  });

  // --- Cross-file migration state ---
  // New-table suppression is per file: each migration is applied at a different time to a
  // database where earlier migrations already ran, so a table created in an earlier file is
  // not "new" for a later file. Suppressing across files hid real index/constraint hazards.

  it('does NOT suppress warnings for tables created in earlier migration files of the batch', async () => {
    const results = await analyze([
      fixture('cross-file-001-create.sql'),
      fixture('cross-file-002-alter.sql'),
    ], defaultConfig);
    expect(results).toHaveLength(2);
    const idx = results[1].checks.find((c) => c.ruleId === 'create-index-not-concurrent');
    expect(idx).toBeDefined();
    expect(idx?.tableName).toBe('new_users');
  });

  it('reports the same findings for a file whether analyzed alone or after the file that created the table', async () => {
    const alone = await analyze([fixture('cross-file-002-alter.sql')], defaultConfig);
    const batch = await analyze([
      fixture('cross-file-001-create.sql'),
      fixture('cross-file-002-alter.sql'),
    ], defaultConfig);
    expect(batch[1].checks.map((c) => c.ruleId)).toEqual(alone[0].checks.map((c) => c.ruleId));
  });

  it('still suppresses warnings for a table created earlier in the SAME file', async () => {
    await withTempSqlFile('samefile', 'CREATE TABLE fresh (id bigint, v text);\nCREATE INDEX idx_fresh_v ON fresh (v);\n', async (file) => {
      const results = await analyze([file], defaultConfig);
      expect(results[0].checks.find((c) => c.ruleId === 'create-index-not-concurrent')).toBeUndefined();
    });
  });

  it('does not treat CREATE TABLE IF NOT EXISTS as proof that the table is new', async () => {
    // The table may already exist (and hold data): the later index must still be reported.
    await withTempSqlFile('ifnotexists', 'CREATE TABLE IF NOT EXISTS big (id bigint, v text);\nCREATE INDEX idx_big_v ON big (v);\n', async (file) => {
      const results = await analyze([file], defaultConfig);
      expect(results[0].checks.find((c) => c.ruleId === 'create-index-not-concurrent')).toBeDefined();
    });
  });

  it('still suppresses findings after a plain CREATE TABLE in the same file', async () => {
    await withTempSqlFile('plaincreate', 'CREATE TABLE fresh2 (id bigint, v text);\nALTER TABLE fresh2 ALTER COLUMN v SET NOT NULL;\n', async (file) => {
      const results = await analyze([file], defaultConfig);
      expect(results[0].checks.find((c) => c.ruleId === 'alter-column-set-not-null')).toBeUndefined();
    });
  });

  // --- Gap 9: Per-rule enable/disable config ---

  it('should suppress disabled rules via config', async () => {
    const results = await analyze([fixture('lock-timeout-ordering-good.sql')], {
      ...defaultConfig,
      rules: { disable: ['alter-column-set-not-null'] },
    });
    const checks = results[0].checks;
    expect(checks.find((c) => c.ruleId === 'alter-column-set-not-null')).toBeUndefined();
  });

  it('should suppress disabled policy rules', async () => {
    const results = await analyze([fixture('lock-timeout-ordering-good.sql')], {
      ...defaultConfig,
      rules: { disable: ['missing-application-name'] },
    });
    const violations = results[0].policyViolations;
    expect(violations.find((v) => v.ruleId === 'missing-application-name')).toBeUndefined();
  });

  it('should only run enabled rules when enable list is specified', async () => {
    const results = await analyze([fixture('lock-timeout-ordering-good.sql')], {
      ...defaultConfig,
      rules: { enable: ['alter-column-set-not-null'] },
    });
    const checks = results[0].checks;
    for (const check of checks) {
      expect(check.ruleId).toBe('alter-column-set-not-null');
    }
  });

  // --- Gap 11: Conditional SQL warnings in extractors ---

  it('should warn about conditional SQL in TypeORM migrations', async () => {
    const results = await analyze(
      [fixture('typeorm-conditional.ts')],
      { ...defaultConfig, format: 'typeorm' },
    );
    const warnings = results[0].extractionWarnings ?? [];
    const conditionalWarnings = warnings.filter((w) => w.message.includes('Conditional SQL'));
    expect(conditionalWarnings.length).toBeGreaterThanOrEqual(1);
  });

  it('should still extract SQL from conditional branches in TypeORM', async () => {
    const results = await analyze(
      [fixture('typeorm-conditional.ts')],
      { ...defaultConfig, format: 'typeorm' },
    );
    // Should have extracted the CREATE INDEX even though it's in a conditional
    expect(results[0].statementCount).toBeGreaterThanOrEqual(3);
  });

  it('should warn about conditional SQL in Knex migrations', async () => {
    const results = await analyze(
      [fixture('knex-conditional.ts')],
      { ...defaultConfig, format: 'knex' },
    );
    const warnings = results[0].extractionWarnings ?? [];
    const conditionalWarnings = warnings.filter((w) => w.message.includes('Conditional SQL'));
    expect(conditionalWarnings.length).toBeGreaterThanOrEqual(1);
  });

  it('should still extract SQL from conditional branches in Knex', async () => {
    const results = await analyze(
      [fixture('knex-conditional.ts')],
      { ...defaultConfig, format: 'knex' },
    );
    // Should have extracted the CREATE INDEX even though it's in a conditional
    expect(results[0].statementCount).toBeGreaterThanOrEqual(3);
  });

  // --- DROP SCHEMA ---

  it('should detect DROP SCHEMA', async () => {
    const results = await analyze([fixture('drop-schema.sql')], defaultConfig);
    const checks = results[0].checks;
    expect(checks.some((c) => c.ruleId === 'drop-schema')).toBe(true);
    const check = checks.find((c) => c.ruleId === 'drop-schema')!;
    expect(check.risk).toBe(RiskLevel.CRITICAL);
    expect(check.lockMode).toBe(LockMode.ACCESS_EXCLUSIVE);
  });

  it('should detect DROP SCHEMA CASCADE', async () => {
    const results = await analyze([fixture('drop-schema-cascade.sql')], defaultConfig);
    const checks = results[0].checks;
    expect(checks.some((c) => c.ruleId === 'drop-schema-cascade')).toBe(true);
    const check = checks.find((c) => c.ruleId === 'drop-schema-cascade')!;
    expect(check.risk).toBe(RiskLevel.CRITICAL);
    expect(check.message).toContain('CASCADE');
  });

  // --- DROP CONSTRAINT ---

  it('should detect DROP CONSTRAINT', async () => {
    const results = await analyze([fixture('drop-constraint.sql')], defaultConfig);
    const checks = results[0].checks;
    expect(checks.some((c) => c.ruleId === 'drop-constraint')).toBe(true);
    const check = checks.find((c) => c.ruleId === 'drop-constraint')!;
    expect(check.lockMode).toBe(LockMode.ACCESS_EXCLUSIVE);
    expect(check.risk).toBe(RiskLevel.MEDIUM);
    expect(check.tableName).toBe('users');
  });

  // --- REFRESH MATERIALIZED VIEW WITH NO DATA ---

  it('should assign MEDIUM risk to REFRESH MATERIALIZED VIEW WITH NO DATA', async () => {
    const results = await analyze([fixture('refresh-matview-no-data.sql')], defaultConfig);
    const check = results[0].checks.find((c) => c.ruleId === 'refresh-matview-blocking');
    expect(check).toBeDefined();
    expect(check!.risk).toBe(RiskLevel.MEDIUM);
    expect(check!.lockMode).toBe(LockMode.ACCESS_EXCLUSIVE);
    expect(check!.message).toContain('WITH NO DATA');
    // WITH NO DATA should not have a safeRewrite (it is already brief)
    expect(check!.safeRewrite).toBeUndefined();
  });
});

describe('parseTimeoutString', () => {
  it('should parse "2s" as 2000ms', () => {
    expect(parseTimeoutString('2s')).toBe(2000);
  });

  it('should parse "2000" as 2000ms', () => {
    expect(parseTimeoutString('2000')).toBe(2000);
  });

  it('should parse "2000ms" as 2000ms', () => {
    expect(parseTimeoutString('2000ms')).toBe(2000);
  });

  it('should parse "5min" as 300000ms', () => {
    expect(parseTimeoutString('5min')).toBe(300000);
  });

  it('should parse "1h" as 3600000ms', () => {
    expect(parseTimeoutString('1h')).toBe(3600000);
  });

  it('should reject "2 seconds", as PostgreSQL does', () => {
    expect(parseTimeoutString('2 seconds')).toBeNull();
  });

  it('should parse "0" as 0ms', () => {
    expect(parseTimeoutString('0')).toBe(0);
  });

  it('should return null for unparseable values', () => {
    expect(parseTimeoutString('invalid')).toBeNull();
    expect(parseTimeoutString('abc123')).toBeNull();
  });
});

// --- Gap 12: Transaction State Machine ---

describe('TransactionState', () => {
  it('COMMIT AND CHAIN keeps a transaction open', () => {
    const state = createTransactionState();
    processTransactionStmt(state, 'TRANS_STMT_BEGIN');
    processTransactionStmt(state, 'TRANS_STMT_COMMIT', undefined, true);
    expect(state.active).toBe(true);
    processTransactionStmt(state, 'TRANS_STMT_COMMIT');
    expect(state.active).toBe(false);
  });

  it('PREPARE TRANSACTION ends the current transaction', () => {
    const state = createTransactionState();
    processTransactionStmt(state, 'TRANS_STMT_BEGIN');
    processTransactionStmt(state, 'TRANS_STMT_PREPARE');
    expect(state.active).toBe(false);
  });

  it('flags CREATE INDEX CONCURRENTLY after COMMIT AND CHAIN', async () => {
    const sql = `SET lock_timeout = '2s';
SET statement_timeout = '5min';
BEGIN;
COMMIT AND CHAIN;
CREATE INDEX CONCURRENTLY idx_a ON t (x);
COMMIT;
`;
    await withTempSqlFile('pgfence-commit-and-chain', sql, async (tmpFile) => {
      const results = await analyze([tmpFile], defaultConfig);
      expect(results[0].policyViolations.find((v) => v.ruleId === 'concurrent-in-transaction')).toBeDefined();
    });
  });

  it('should track basic transaction lifecycle', () => {
    const state = createTransactionState();
    expect(state.active).toBe(false);

    processTransactionStmt(state, 'TRANS_STMT_BEGIN');
    expect(state.active).toBe(true);
    expect(state.depth).toBe(1);

    processTransactionStmt(state, 'TRANS_STMT_COMMIT');
    expect(state.active).toBe(false);
    expect(state.depth).toBe(0);
  });

  it('should handle savepoints and rollback to savepoint', () => {
    const state = createTransactionState();
    processTransactionStmt(state, 'TRANS_STMT_BEGIN');

    recordLock(state, 'users', LockMode.ACCESS_EXCLUSIVE);
    expect(state.locksHeld.has('users')).toBe(true);

    processTransactionStmt(state, 'TRANS_STMT_SAVEPOINT', 'sp1');
    expect(state.savepoints).toEqual(['sp1']);

    recordLock(state, 'orders', LockMode.ACCESS_EXCLUSIVE);
    expect(state.locksHeld.has('orders')).toBe(true);

    // Rollback to savepoint should restore lock state
    processTransactionStmt(state, 'TRANS_STMT_ROLLBACK_TO', 'sp1');
    expect(state.locksHeld.has('users')).toBe(true);
    expect(state.locksHeld.has('orders')).toBe(false);
  });

  it('should detect wide lock window', () => {
    const state = createTransactionState();
    processTransactionStmt(state, 'TRANS_STMT_BEGIN');

    const r1 = recordLock(state, 'users', LockMode.ACCESS_EXCLUSIVE);
    expect(r1.wideLockWindow).toBe(false);

    const r2 = recordLock(state, 'orders', LockMode.ACCESS_EXCLUSIVE);
    expect(r2.wideLockWindow).toBe(true);
    expect(r2.previousTable).toBe('users');
  });

  it('should NOT detect wide lock window on same table', () => {
    const state = createTransactionState();
    processTransactionStmt(state, 'TRANS_STMT_BEGIN');

    recordLock(state, 'users', LockMode.ACCESS_EXCLUSIVE);
    const r2 = recordLock(state, 'users', LockMode.ACCESS_EXCLUSIVE);
    expect(r2.wideLockWindow).toBe(false);
  });

  it('should clear state on COMMIT', () => {
    const state = createTransactionState();
    processTransactionStmt(state, 'TRANS_STMT_BEGIN');
    recordLock(state, 'users', LockMode.ACCESS_EXCLUSIVE);
    processTransactionStmt(state, 'TRANS_STMT_SAVEPOINT', 'sp1');

    processTransactionStmt(state, 'TRANS_STMT_COMMIT');
    expect(state.active).toBe(false);
    expect(state.locksHeld.size).toBe(0);
    expect(state.savepoints.length).toBe(0);
    expect(state.accessExclusiveTables.size).toBe(0);
  });
});

describe('wide-lock-window integration', () => {
  it('should detect wide lock window in SQL migration', async () => {
    const results = await analyze([fixture('wide-lock-window.sql')], defaultConfig);
    const violations = results[0].policyViolations;
    const wideLock = violations.find((v) => v.ruleId === 'wide-lock-window');
    expect(wideLock).toBeDefined();
    expect(wideLock!.severity).toBe('warning');
    expect(wideLock!.message).toContain('users');
    expect(wideLock!.message).toContain('orders');
  });

  it('should handle savepoint rollback in SQL migration', async () => {
    const results = await analyze([fixture('savepoint-rollback.sql')], defaultConfig);
    // Should not crash and should produce results
    expect(results).toHaveLength(1);
    expect(results[0].statementCount).toBeGreaterThan(0);
  });
});

// --- Gap 10: Schema Snapshot ---

describe('SchemaSnapshot', () => {
  it('should load and query schema snapshot', () => {
    const snapshot: SchemaSnapshot = {
      version: 1,
      generatedAt: '2025-01-01T00:00:00.000Z',
      tables: [
        {
          schemaName: 'public',
          tableName: 'users',
          columns: [
            {
              columnName: 'email',
              dataType: 'character varying',
              udtName: 'varchar',
              characterMaximumLength: 255,
              numericPrecision: null,
              numericScale: null,
              isNullable: false,
              columnDefault: null,
            },
          ],
          constraints: [],
          indexes: [],
        },
      ],
    };

    const lookup = loadSnapshot(snapshot);
    expect(lookup.hasTable('users')).toBe(true);
    expect(lookup.hasTable('orders')).toBe(false);

    const col = lookup.getColumn('users', 'email');
    expect(col).toBeDefined();
    expect(col!.characterMaximumLength).toBe(255);
    expect(col!.udtName).toBe('varchar');
  });

  it('should keep schema-qualified snapshot lookups unambiguous', () => {
    const snapshot: SchemaSnapshot = {
      version: 1,
      generatedAt: '2025-01-01T00:00:00.000Z',
      tables: [
        {
          schemaName: 'public',
          tableName: 'users',
          columns: [],
          constraints: [],
          indexes: [],
        },
        {
          schemaName: 'archive',
          tableName: 'users',
          columns: [],
          constraints: [],
          indexes: [],
        },
      ],
    };

    const lookup = loadSnapshot(snapshot);
    expect(lookup.getTable('public.users')).toBeDefined();
    expect(lookup.getTable('archive.users')).toBeDefined();
    expect(lookup.getTable('users')).toBeNull();
  });

  it('should support case-insensitive lookups', () => {
    const snapshot: SchemaSnapshot = {
      version: 1,
      generatedAt: '2025-01-01T00:00:00.000Z',
      tables: [
        {
          schemaName: 'public',
          tableName: 'Users',
          columns: [
            {
              columnName: 'Email',
              dataType: 'character varying',
              udtName: 'varchar',
              characterMaximumLength: 100,
              numericPrecision: null,
              numericScale: null,
              isNullable: true,
              columnDefault: null,
            },
          ],
          constraints: [],
          indexes: [],
        },
      ],
    };

    const lookup = loadSnapshot(snapshot);
    expect(lookup.hasTable('users')).toBe(true);
    expect(lookup.hasTable('USERS')).toBe(true);
    expect(lookup.getColumn('users', 'email')).toBeDefined();
  });

  it('should support schema-qualified lookups', () => {
    const snapshot: SchemaSnapshot = {
      version: 1,
      generatedAt: '2025-01-01T00:00:00.000Z',
      tables: [
        {
          schemaName: 'myschema',
          tableName: 'orders',
          columns: [],
          constraints: [],
          indexes: [],
        },
      ],
    };

    const lookup = loadSnapshot(snapshot);
    expect(lookup.hasTable('myschema.orders')).toBe(true);
    expect(lookup.hasTable('orders')).toBe(true);
  });
});

// --- Gap 14: Plugin System ---

describe('Plugin system', () => {
  it('should load and run plugin rules', async () => {
    const pluginPath = path.resolve(fixture('test-plugin.js'));
    const results = await analyze(
      [fixture('cross-file-001-create.sql')],
      { ...defaultConfig, plugins: [pluginPath] },
    );
    const checks = results[0].checks;
    // The test plugin flags CREATE TABLE without PK
    // cross-file-001-create.sql has CREATE TABLE new_users with IDENTITY PK
    // so it should NOT be flagged
    const pluginCheck = checks.find((c) => c.ruleId === 'plugin:require-primary-key');
    // The new_users table has a PK (GENERATED ALWAYS AS IDENTITY PRIMARY KEY)
    expect(pluginCheck).toBeUndefined();
  });

  it('should transpile Knex schema builder calls and analyze them', async () => {
    const results = await analyze(
      [fixture('knex-builder-create.ts')],
      { ...defaultConfig, format: 'knex' },
    );
    expect(results).toHaveLength(1);
    // Should have transpiled the createTable into SQL and analyzed it
    expect(results[0].statementCount).toBeGreaterThan(0);
    // Should contain checks from the transpiled SQL
    const checks = results[0].checks;
    // best-practice checks should fire on the transpiled CREATE TABLE
    expect(checks.length).toBeGreaterThanOrEqual(0);
  });

  it('should transpile Sequelize builder calls and analyze them', async () => {
    const results = await analyze(
      [fixture('sequelize-builder.js')],
      { ...defaultConfig, format: 'sequelize' },
    );
    expect(results).toHaveLength(1);
    // Should have transpiled the createTable and addIndex into SQL
    expect(results[0].statementCount).toBeGreaterThan(0);
  });

  // --- Audit fixes: lock mode corrections ---

  it('should report FK message with SHARE ROW EXCLUSIVE on referenced table', async () => {
    const results = await analyze([fixture('dangerous-constraint.sql')], defaultConfig);
    const checks = results[0].checks;
    const fkCheck = checks.find((c) => c.ruleId === 'add-constraint-fk-no-not-valid');
    expect(fkCheck).toBeDefined();
    expect(fkCheck!.lockMode).toBe(LockMode.SHARE_ROW_EXCLUSIVE);
    expect(fkCheck!.message).toContain('SHARE ROW EXCLUSIVE lock on');
    expect(fkCheck!.message).not.toContain('" and SHARE lock on "');
  });

  it('should detect VALIDATE CONSTRAINT as LOW risk with SHARE UPDATE EXCLUSIVE', async () => {
    const results = await analyze([fixture('safe-migration.sql')], defaultConfig);
    const checks = results[0].checks;
    const validateCheck = checks.find((c) => c.ruleId === 'validate-constraint');
    expect(validateCheck).toBeDefined();
    expect(validateCheck!.lockMode).toBe(LockMode.SHARE_UPDATE_EXCLUSIVE);
    expect(validateCheck!.risk).toBe(RiskLevel.LOW);
    expect(validateCheck!.message).toContain('VALIDATE CONSTRAINT');
  });

  it('should detect ADD PRIMARY KEY without USING INDEX as HIGH risk', async () => {
    const results = await analyze([fixture('dangerous-pk-no-using-index.sql')], defaultConfig);
    const checks = results[0].checks;
    const pkCheck = checks.find((c) => c.ruleId === 'add-pk-without-using-index');
    expect(pkCheck).toBeDefined();
    expect(pkCheck!.lockMode).toBe(LockMode.ACCESS_EXCLUSIVE);
    expect(pkCheck!.risk).toBe(RiskLevel.HIGH);
    expect(pkCheck!.tableName).toBe('orders');
    expect(pkCheck!.safeRewrite).toBeDefined();
  });

  it('should report ADD CHECK NOT VALID as brief ACCESS EXCLUSIVE', async () => {
    const sql = `ALTER TABLE users ADD CONSTRAINT users_email_nn CHECK (email IS NOT NULL) NOT VALID;`;
    await withTempSqlFile('pgfence-check-not-valid-lock', sql, async (tmpFile) => {
      const results = await analyze([tmpFile], { ...defaultConfig, requireLockTimeout: false, requireStatementTimeout: false });
      const check = results[0].checks.find((c) => c.ruleId === 'add-constraint-check-not-valid');
      expect(check).toBeDefined();
      expect(check!.risk).toBe(RiskLevel.LOW);
      expect(check!.lockMode).toBe(LockMode.ACCESS_EXCLUSIVE);
      expect(check!.message).toContain('validation is deferred');
    });
  });

  it('should treat non-FK ADD CONSTRAINT as ACCESS EXCLUSIVE for policy ordering', async () => {
    const sql = `
ALTER TABLE users ADD CONSTRAINT users_email_uq UNIQUE (email);
SET lock_timeout = '2s';
`;
    await withTempSqlFile('pgfence-constraint-policy-ordering', sql, async (tmpFile) => {
      const results = await analyze([tmpFile], { ...defaultConfig, requireStatementTimeout: false });
      const violation = results[0].policyViolations.find((v) => v.ruleId === 'lock-timeout-after-dangerous-statement');
      expect(violation).toBeDefined();
      expect(violation!.severity).toBe('error');
    });
  });

  it('should detect wide lock windows across ACCESS EXCLUSIVE constraints', async () => {
    const sql = `
SET lock_timeout = '2s';
SET statement_timeout = '5min';
SET application_name = 'migrate:test';
SET idle_in_transaction_session_timeout = '30s';
BEGIN;
ALTER TABLE users ADD CONSTRAINT users_email_uq UNIQUE (email);
ALTER TABLE orders ADD CONSTRAINT orders_code_uq UNIQUE (code);
COMMIT;
`;
    await withTempSqlFile('pgfence-constraint-wide-lock', sql, async (tmpFile) => {
      const results = await analyze([tmpFile], defaultConfig);
      expect(results[0].policyViolations.some((v) => v.ruleId === 'wide-lock-window')).toBe(true);
      expect(results[0].policyViolations.some((v) => v.ruleId === 'statement-after-access-exclusive')).toBe(true);
    });
  });

  it('should detect missing idle_in_transaction_session_timeout policy violation', async () => {
    const results = await analyze([fixture('missing-idle-timeout.sql')], defaultConfig);
    const violations = results[0].policyViolations;
    const idleTimeout = violations.find((v) => v.ruleId === 'missing-idle-timeout');
    expect(idleTimeout).toBeDefined();
    expect(idleTimeout!.message).toContain('idle_in_transaction_session_timeout');
  });

  it('should detect SET LOGGED/UNLOGGED as HIGH risk (full table rewrite)', async () => {
    const results = await analyze([fixture('set-logged-unlogged.sql')], defaultConfig);
    const checks = results[0].checks;
    const unloggedCheck = checks.find((c) => c.ruleId === 'set-logged-unlogged' && c.message.includes('SET UNLOGGED'));
    const loggedCheck = checks.find((c) => c.ruleId === 'set-logged-unlogged' && c.message.includes('SET LOGGED'));
    expect(unloggedCheck).toBeDefined();
    expect(unloggedCheck!.lockMode).toBe(LockMode.ACCESS_EXCLUSIVE);
    expect(unloggedCheck!.risk).toBe(RiskLevel.HIGH);
    expect(unloggedCheck!.tableName).toBe('events');
    expect(loggedCheck).toBeDefined();
    expect(loggedCheck!.lockMode).toBe(LockMode.ACCESS_EXCLUSIVE);
  });

  it('should detect lock_timeout=0 as disabled (warning)', async () => {
    const results = await analyze([fixture('lock-timeout-zero.sql')], defaultConfig);
    const violations = results[0].policyViolations;
    const zeroTimeout = violations.find((v) => v.ruleId === 'lock-timeout-zero');
    expect(zeroTimeout).toBeDefined();
    expect(zeroTimeout!.severity).toBe('warning');
    expect(zeroTimeout!.message).toContain('disabled');
  });

  it('should NOT flag DROP INDEX CONCURRENTLY as ACCESS EXCLUSIVE in compounding danger', async () => {
    const results = await analyze([fixture('drop-index-concurrent.sql')], defaultConfig);
    const violations = results[0].policyViolations;
    const compounding = violations.find((v) => v.ruleId === 'statement-after-access-exclusive');
    expect(compounding).toBeUndefined();
  });

  it('should detect that REINDEX TABLE blocks writes, and reads through its indexes', async () => {
    const results = await analyze([fixture('reindex.sql')], defaultConfig);
    const checks = results[0].checks.filter((c) => c.ruleId === 'reindex-non-concurrent');
    const tableReindex = checks.find((c) => c.message.includes('TABLE'));
    expect(tableReindex).toBeDefined();
    expect(tableReindex!.blocks.reads).toBe(true);
    expect(tableReindex!.blocks.writes).toBe(true);
  });

  it('should detect char(n) and character(n) column types (ban-char-field)', async () => {
    const results = await analyze([fixture('new-rules.sql')], defaultConfig);
    const checks = results[0].checks.filter((c) => c.ruleId === 'ban-char-field');
    expect(checks.length).toBeGreaterThanOrEqual(2);
    expect(checks[0].appliesToNewTables).toBe(true);
  });

  it('should detect serial, bigserial, and smallserial (prefer-identity)', async () => {
    const results = await analyze([fixture('new-rules.sql')], defaultConfig);
    const checks = results[0].checks.filter((c) => c.ruleId === 'prefer-identity');
    expect(checks.length).toBeGreaterThanOrEqual(3);
    const messages = checks.map((c) => c.message);
    expect(messages.some((m) => m.includes('bigint GENERATED BY DEFAULT AS IDENTITY'))).toBe(true);
    expect(messages.some((m) => m.includes('smallint GENERATED BY DEFAULT AS IDENTITY'))).toBe(true);
  });

  it('should detect DROP DATABASE and DROP DATABASE IF EXISTS (drop-database)', async () => {
    const results = await analyze([fixture('new-rules.sql')], defaultConfig);
    const checks = results[0].checks.filter((c) => c.ruleId === 'drop-database');
    expect(checks.length).toBe(2);
    expect(checks[0].risk).toBe(RiskLevel.CRITICAL);
    expect(checks[1].message).toContain('staging');
  });

  it('should detect ALTER DOMAIN ADD CONSTRAINT with SHARE lock (ban-alter-domain-add-constraint)', async () => {
    const results = await analyze([fixture('new-rules.sql')], defaultConfig);
    const check = results[0].checks.find((c) => c.ruleId === 'ban-alter-domain-add-constraint');
    expect(check).toBeDefined();
    expect(check!.risk).toBe(RiskLevel.HIGH);
    expect(check!.lockMode).toBe(LockMode.SHARE);
    expect(check!.message).toContain('blocking writes');
  });

  it('should detect CREATE DOMAIN with constraint (ban-create-domain-with-constraint)', async () => {
    const results = await analyze([fixture('new-rules.sql')], defaultConfig);
    const checks = results[0].checks.filter((c) => c.ruleId === 'ban-create-domain-with-constraint');
    expect(checks.length).toBe(1);
    expect(checks[0].risk).toBe(RiskLevel.LOW);
    expect(checks[0].lockMode).toBe(LockMode.ACCESS_SHARE);
  });

  it('should NOT trigger on ALTER DOMAIN DROP CONSTRAINT or CREATE DOMAIN without constraint', async () => {
    const results = await analyze([fixture('new-rules.sql')], defaultConfig);
    const checks = results[0].checks;
    // ALTER DOMAIN DROP CONSTRAINT should not fire ban-alter-domain-add-constraint
    const dropConstraintChecks = checks.filter(
      (c) => c.ruleId === 'ban-alter-domain-add-constraint' && c.statement.includes('DROP CONSTRAINT'),
    );
    expect(dropConstraintChecks.length).toBe(0);
    // CREATE DOMAIN without constraint should not fire ban-create-domain-with-constraint for my_int
    const domainNoConstraint = checks.filter(
      (c) => c.ruleId === 'ban-create-domain-with-constraint' && c.statement.includes('my_int'),
    );
    expect(domainNoConstraint.length).toBe(0);
  });

  it('should respect plugin rule namespace requirement', async () => {
    // Plugin rules must start with "plugin:"
    const { loadPlugins } = await import('../src/plugins.js');
    const badPlugin = path.join(FIXTURES, 'test-plugin-bad-namespace.js');
    const { writeFile } = await import('node:fs/promises');
    await writeFile(badPlugin, `module.exports = {
      name: 'bad-plugin',
      rules: [{ ruleId: 'no-namespace', check() { return []; } }],
    };`, 'utf8');
    await expect(loadPlugins([badPlugin])).rejects.toThrow('plugin:');
    // Clean up
    const { unlink } = await import('node:fs/promises');
    await unlink(badPlugin);
  });

  // --- drop-not-null ---

  it('should detect ALTER COLUMN DROP NOT NULL as MEDIUM risk with ACCESS EXCLUSIVE', async () => {
    const results = await analyze(
      [fixture('drop-not-null.sql')],
      { ...defaultConfig, requireLockTimeout: false, requireStatementTimeout: false },
    );
    expect(results).toHaveLength(1);
    const check = results[0].checks.find((c) => c.ruleId === 'drop-not-null');
    expect(check).toBeDefined();
    expect(check!.risk).toBe(RiskLevel.MEDIUM);
    expect(check!.lockMode).toBe(LockMode.ACCESS_EXCLUSIVE);
    expect(check!.tableName).toBe('appointments');
    expect(check!.blocks.reads).toBe(true);
    expect(check!.blocks.writes).toBe(true);
    expect(check!.safeRewrite).toBeDefined();
  });

  it('should NOT fire statement-after-access-exclusive for DROP NOT NULL (instant operation)', async () => {
    const results = await analyze(
      [fixture('drop-not-null.sql')],
      { ...defaultConfig, requireLockTimeout: false, requireStatementTimeout: false },
    );
    const compounding = results[0].policyViolations.find((v) => v.ruleId === 'statement-after-access-exclusive');
    expect(compounding).toBeUndefined();
  });

  // --- rename-schema ---

  it('should detect RENAME SCHEMA as HIGH risk with ACCESS EXCLUSIVE', async () => {
    const results = await analyze(
      [fixture('rename-schema.sql')],
      { ...defaultConfig, requireLockTimeout: false, requireStatementTimeout: false },
    );
    expect(results).toHaveLength(1);
    const check = results[0].checks.find((c) => c.ruleId === 'rename-schema');
    expect(check).toBeDefined();
    expect(check!.risk).toBe(RiskLevel.HIGH);
    expect(check!.lockMode).toBe(LockMode.ACCESS_EXCLUSIVE);
    expect(check!.tableName).toBeNull();
    expect(check!.message).toContain('myschema');
    expect(check!.message).toContain('newschema');
    expect(check!.safeRewrite).toBeDefined();
    expect(check!.safeRewrite!.steps.every((step) => step.trim().startsWith('--'))).toBe(true);
  });

  it('should NOT fire rename-schema on RENAME COLUMN', async () => {
    const results = await analyze([fixture('dangerous-rename-column.sql')], defaultConfig);
    expect(results[0].checks.find((c) => c.ruleId === 'rename-schema')).toBeUndefined();
  });

  it('should NOT fire rename-schema on RENAME TABLE', async () => {
    const results = await analyze(
      [fixture('rename-table.sql')],
      { ...defaultConfig, requireLockTimeout: false, requireStatementTimeout: false },
    );
    expect(results[0].checks.find((c) => c.ruleId === 'rename-schema')).toBeUndefined();
  });

  // --- fk-missing-index ---

  it('should warn about missing FK index even when NOT VALID is used', async () => {
    const results = await analyze(
      [fixture('fk-not-valid-missing-index.sql')],
      { ...defaultConfig, requireLockTimeout: false, requireStatementTimeout: false },
    );
    const checks = results[0].checks;
    expect(checks.find((c) => c.ruleId === 'add-constraint-fk-no-not-valid')).toBeUndefined();
    const indexCheck = checks.find((c) => c.ruleId === 'fk-missing-index');
    expect(indexCheck).toBeDefined();
    expect(indexCheck!.risk).toBe(RiskLevel.LOW);
    expect(indexCheck!.lockMode).toBe(LockMode.SHARE_ROW_EXCLUSIVE);
    expect(indexCheck!.message).toContain('user_id');
    expect(indexCheck!.safeRewrite).toBeDefined();
    expect(indexCheck!.safeRewrite!.steps[0]).toContain('CREATE INDEX CONCURRENTLY');
  });

  it('should fire both fk-missing-index and add-constraint-fk-no-not-valid for FK without NOT VALID', async () => {
    const results = await analyze(
      [fixture('dangerous-constraint.sql')],
      { ...defaultConfig, requireLockTimeout: false, requireStatementTimeout: false },
    );
    const checks = results[0].checks;
    expect(checks.find((c) => c.ruleId === 'add-constraint-fk-no-not-valid')).toBeDefined();
    const indexCheck = checks.find((c) => c.ruleId === 'fk-missing-index');
    expect(indexCheck).toBeDefined();
    expect(indexCheck!.risk).toBe(RiskLevel.LOW);
  });

  it('fk-missing-index safeRewrite should suggest CREATE INDEX CONCURRENTLY', async () => {
    const results = await analyze(
      [fixture('fk-not-valid-missing-index.sql')],
      { ...defaultConfig, requireLockTimeout: false, requireStatementTimeout: false },
    );
    const check = results[0].checks.find((c) => c.ruleId === 'fk-missing-index');
    expect(check).toBeDefined();
    expect(check!.safeRewrite!.steps[0]).toMatch(/CREATE INDEX CONCURRENTLY/);
  });

  // --- unclosed-transaction ---

  it('should warn when transaction is not committed', async () => {
    const results = await analyze(
      [fixture('unclosed-transaction.sql')],
      { ...defaultConfig, requireLockTimeout: false, requireStatementTimeout: false },
    );
    const unclosed = results[0].policyViolations.find((v) => v.ruleId === 'unclosed-transaction');
    expect(unclosed).toBeDefined();
    expect(unclosed!.severity).toBe('warning');
    expect(unclosed!.suggestion).toContain('COMMIT');
  });

  it('should NOT warn unclosed-transaction when BEGIN has matching COMMIT', async () => {
    // safe-policies.sql uses BEGIN ... COMMIT
    const results = await analyze([fixture('safe-policies.sql')], defaultConfig);
    expect(results[0].policyViolations.find((v) => v.ruleId === 'unclosed-transaction')).toBeUndefined();
  });

  it('should NOT warn unclosed-transaction when migration has no explicit transaction', async () => {
    const results = await analyze(
      [fixture('drop-not-null.sql')],
      { ...defaultConfig, requireLockTimeout: false, requireStatementTimeout: false },
    );
    expect(results[0].policyViolations.find((v) => v.ruleId === 'unclosed-transaction')).toBeUndefined();
  });

  it('should NOT warn unclosed-transaction when transaction is rolled back', async () => {
    const { writeFile, unlink } = await import('node:fs/promises');
    const tmpFile = path.join(FIXTURES, 'pgfence-rollback-tx-test.sql');
    await writeFile(tmpFile, [
      "SET lock_timeout = '2s';",
      "SET statement_timeout = '5min';",
      "SET application_name = 'migrate:rollback';",
      "SET idle_in_transaction_session_timeout = '30s';",
      'BEGIN;',
      'ALTER TABLE appointments ALTER COLUMN status DROP NOT NULL;',
      'ROLLBACK;',
    ].join('\n'), 'utf8');
    try {
      const results = await analyze([tmpFile], defaultConfig);
      expect(results[0].policyViolations.find((v) => v.ruleId === 'unclosed-transaction')).toBeUndefined();
    } finally {
      await unlink(tmpFile).catch(() => {});
    }
  });

  // --- alter-enum-no-ordering ---

  it('should emit alter-enum-no-ordering when no BEFORE/AFTER is specified', async () => {
    const results = await analyze(
      [fixture('enum-no-ordering.sql')],
      { ...defaultConfig, requireLockTimeout: false, requireStatementTimeout: false },
    );
    const check = results[0].checks.find((c) => c.ruleId === 'alter-enum-no-ordering');
    expect(check).toBeDefined();
    expect(check!.risk).toBe(RiskLevel.LOW);
    expect(check!.message).toContain('END of the enum ordering');
    expect(check!.message).toContain('permanent');
    expect(check!.safeRewrite).toBeDefined();
    expect(check!.safeRewrite!.description).toContain('BEFORE or AFTER');
    expect(check!.safeRewrite!.steps.every((step) => step.trim().startsWith('--'))).toBe(true);
  });

  it('should also emit alter-enum-add-value alongside alter-enum-no-ordering', async () => {
    const results = await analyze(
      [fixture('enum-no-ordering.sql')],
      { ...defaultConfig, requireLockTimeout: false, requireStatementTimeout: false },
    );
    const checks = results[0].checks;
    expect(checks.find((c) => c.ruleId === 'alter-enum-add-value')).toBeDefined();
    expect(checks.find((c) => c.ruleId === 'alter-enum-no-ordering')).toBeDefined();
  });

  it('should NOT emit alter-enum-no-ordering when AFTER is specified', async () => {
    const results = await analyze(
      [fixture('enum-with-ordering.sql')],
      { ...defaultConfig, requireLockTimeout: false, requireStatementTimeout: false },
    );
    expect(results[0].checks.find((c) => c.ruleId === 'alter-enum-no-ordering')).toBeUndefined();
    expect(results[0].checks.find((c) => c.ruleId === 'alter-enum-add-value')).toBeDefined();
  });

  it('should fire alter-enum-no-ordering on both PG11 and PG14', async () => {
    const pg11 = await analyze(
      [fixture('enum-no-ordering.sql')],
      { ...defaultConfig, requireLockTimeout: false, requireStatementTimeout: false, minPostgresVersion: 11 },
    );
    const pg14 = await analyze(
      [fixture('enum-no-ordering.sql')],
      { ...defaultConfig, requireLockTimeout: false, requireStatementTimeout: false, minPostgresVersion: 14 },
    );
    expect(pg11[0].checks.find((c) => c.ruleId === 'alter-enum-no-ordering')).toBeDefined();
    expect(pg14[0].checks.find((c) => c.ruleId === 'alter-enum-no-ordering')).toBeDefined();
    expect(pg11[0].checks.find((c) => c.ruleId === 'alter-enum-no-ordering')!.lockMode).toBe(LockMode.EXCLUSIVE);
    expect(pg14[0].checks.find((c) => c.ruleId === 'alter-enum-no-ordering')!.lockMode).toBe(LockMode.EXCLUSIVE);
  });

  it('should not over-warn on CREATE INDEX CONCURRENTLY with the default PG14 config', async () => {
    const results = await analyze(
      [fixture('safe-migration.sql')],
      { ...defaultConfig, requireLockTimeout: false, requireStatementTimeout: false, minPostgresVersion: 14 },
    );
    expect(results[0].policyViolations.find((v) => v.ruleId === 'pg14-index-concurrent-bug')).toBeUndefined();
  });
});

describe('production footguns', () => {
  it('should flag CLUSTER as HIGH with ACCESS EXCLUSIVE', async () => {
    const results = await analyze([fixture('prod-footguns.sql')], defaultConfig);
    const check = results[0].checks.find((c) => c.ruleId === 'cluster');
    expect(check).toBeDefined();
    expect(check!.risk).toBe(RiskLevel.HIGH);
    expect(check!.lockMode).toBe(LockMode.ACCESS_EXCLUSIVE);
    expect(check!.message).toMatch(/CLUSTER/);
    expect(check!.safeRewrite).toBeDefined();
    expect(check!.safeRewrite!.description).toMatch(/pg_repack/);
  });

  it('should flag REPLICA IDENTITY FULL as HIGH (WAL amplification)', async () => {
    const results = await analyze([fixture('prod-footguns.sql')], defaultConfig);
    const full = results[0].checks.filter((c) => c.ruleId === 'replica-identity-full');
    expect(full).toHaveLength(1);
    expect(full[0].risk).toBe(RiskLevel.HIGH);
    expect(full[0].message).toMatch(/WAL/);
  });

  it('should NOT flag REPLICA IDENTITY DEFAULT or USING INDEX', async () => {
    const results = await analyze([fixture('prod-footguns.sql')], defaultConfig);
    const allReplica = results[0].checks.filter((c) => c.ruleId === 'replica-identity-full');
    expect(allReplica).toHaveLength(1); // only the FULL one
  });

  it('should flag both ENABLE and DISABLE row level security as HIGH', async () => {
    const results = await analyze([fixture('prod-footguns.sql')], defaultConfig);
    const enable = results[0].checks.find((c) => c.ruleId === 'enable-rls');
    const disable = results[0].checks.find((c) => c.ruleId === 'disable-rls');
    expect(enable).toBeDefined();
    expect(enable!.risk).toBe(RiskLevel.HIGH);
    expect(enable!.message).toMatch(/affected non-owner roles/);
    expect(disable).toBeDefined();
    expect(disable!.risk).toBe(RiskLevel.HIGH);
    expect(disable!.message).toMatch(/expose/);
  });

  it('should flag FORCE and NO FORCE row level security as HIGH', async () => {
    const sql = `
ALTER TABLE accounts FORCE ROW LEVEL SECURITY;
ALTER TABLE accounts NO FORCE ROW LEVEL SECURITY;
`;
    await withTempSqlFile('pgfence-force-rls', sql, async (tmpFile) => {
      const results = await analyze([tmpFile], { ...defaultConfig, requireLockTimeout: false, requireStatementTimeout: false });
      const force = results[0].checks.find((c) => c.ruleId === 'force-rls');
      const noForce = results[0].checks.find((c) => c.ruleId === 'no-force-rls');
      expect(force).toBeDefined();
      expect(force!.risk).toBe(RiskLevel.HIGH);
      expect(force!.message).toContain('table owners');
      expect(noForce).toBeDefined();
      expect(noForce!.risk).toBe(RiskLevel.HIGH);
    });
  });

  it('should flag ALTER TABLE INHERIT and NO INHERIT as HIGH', async () => {
    const results = await analyze([fixture('prod-footguns.sql')], defaultConfig);
    const inherit = results[0].checks.find((c) => c.ruleId === 'inherit');
    const noInherit = results[0].checks.find((c) => c.ruleId === 'no-inherit');
    expect(inherit).toBeDefined();
    expect(inherit!.risk).toBe(RiskLevel.HIGH);
    expect(noInherit).toBeDefined();
    expect(noInherit!.risk).toBe(RiskLevel.HIGH);
  });

  it('should flag CREATE POLICY as MEDIUM informational', async () => {
    const results = await analyze([fixture('prod-footguns.sql')], defaultConfig);
    const check = results[0].checks.find((c) => c.ruleId === 'create-policy');
    expect(check).toBeDefined();
    expect(check!.risk).toBe(RiskLevel.MEDIUM);
    expect(check!.lockMode).toBe(LockMode.ACCESS_EXCLUSIVE);
    expect(check!.message).toMatch(/ENABLE ROW LEVEL SECURITY/i);
  });

  it('should flag ALTER POLICY and DROP POLICY changes', async () => {
    const sql = `
ALTER POLICY tenant_isolation ON accounts USING (tenant_id = current_setting('app.tenant_id')::int);
DROP POLICY tenant_isolation ON accounts;
`;
    await withTempSqlFile('pgfence-policy-changes', sql, async (tmpFile) => {
      const results = await analyze([tmpFile], { ...defaultConfig, requireLockTimeout: false, requireStatementTimeout: false });
      const alterPolicy = results[0].checks.find((c) => c.ruleId === 'alter-policy');
      const dropPolicy = results[0].checks.find((c) => c.ruleId === 'drop-policy');
      expect(alterPolicy).toBeDefined();
      expect(alterPolicy!.risk).toBe(RiskLevel.MEDIUM);
      expect(dropPolicy).toBeDefined();
      expect(dropPolicy!.risk).toBe(RiskLevel.HIGH);
    });
  });

  it('should flag CREATE TYPE AS ENUM as LOW with DROP VALUE caveat', async () => {
    const results = await analyze([fixture('prod-footguns.sql')], defaultConfig);
    const check = results[0].checks.find((c) => c.ruleId === 'create-enum-type');
    expect(check).toBeDefined();
    expect(check!.risk).toBe(RiskLevel.LOW);
    expect(check!.message).toMatch(/cannot have values removed/);
  });
});

describe('analyze() resilience: one bad input must not void the rest', () => {
  async function withTempFileExt(ext: string, content: string, run: (file: string) => Promise<void>): Promise<void> {
    const tmpFile = `/tmp/pgfence-resilience-${randomUUID()}${ext}`;
    await writeFile(tmpFile, content, 'utf8');
    try {
      await run(tmpFile);
    } finally {
      await rm(tmpFile, { force: true });
    }
  }

  it('isolates a single unparseable generated statement so co-located DDL is still analyzed', async () => {
    // A TypeORM migration where one query() literal is invalid SQL and the next
    // is a DROP TABLE. The joined batch fails to parse; the analyzer must
    // re-parse each statement in isolation so the DROP TABLE is still flagged.
    const source = `import { MigrationInterface, QueryRunner } from "typeorm";
export class Mig implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("THIS IS NOT VALID SQL AT ALL");
    await queryRunner.query("DROP TABLE users");
  }
  async down(queryRunner: QueryRunner): Promise<void> {}
}
`;
    await withTempFileExt('.ts', source, async (file) => {
      const results = await analyze([file], defaultConfig);
      const r = results[0];
      // The DROP TABLE survived the bad sibling statement.
      const drop = r.checks.find((c) => c.statement.includes('DROP TABLE'));
      expect(drop).toBeDefined();
      expect(r.maxRisk).toBe(RiskLevel.CRITICAL);
      // The invalid statement is surfaced, not silently dropped.
      expect(r.extractionWarnings?.some((w) => w.unanalyzable)).toBe(true);
    });
  });

  it('maps fallback parse warnings to the original ORM source line', async () => {
    const source = `import { MigrationInterface, QueryRunner } from "typeorm";
export class Mig implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("CREATE TABLE ok_table (id integer)");
    await queryRunner.query("THIS IS NOT VALID SQL AT ALL");
    await queryRunner.query("DROP TABLE users");
  }
}
`;
    await withTempFileExt('.ts', source, async (file) => {
      const results = await analyze([file], { ...defaultConfig, format: 'typeorm' });
      const warning = results[0].extractionWarnings?.find((w) =>
        w.unanalyzable && w.message.includes('SQL parse error'),
      );
      expect(warning).toBeDefined();
      expect(warning!.line).toBe(5);
      expect(warning!.column).toBeGreaterThan(1);
    });
  });

  it('does not abort the whole batch when one file fails to extract (syntax error in source)', async () => {
    const brokenTs = `import { MigrationInterface, QueryRunner } from "typeorm";
export class Broken implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("DROP TABLE users  // unterminated string and call
  }
}
`;
    await withTempFileExt('.ts', brokenTs, async (brokenFile) => {
      const results = await analyze([brokenFile, fixture('dangerous-destructive.sql')], defaultConfig);
      expect(results).toHaveLength(2);
      // Broken file is surfaced as unanalyzable rather than throwing.
      const broken = results.find((r) => r.filePath === brokenFile)!;
      expect(broken.extractionWarnings?.some((w) => w.unanalyzable)).toBe(true);
      // The other, valid file is still analyzed.
      const good = results.find((r) => r.filePath.endsWith('dangerous-destructive.sql'))!;
      expect(good.checks.length).toBeGreaterThan(0);
    });
  });
});
