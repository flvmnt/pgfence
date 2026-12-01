import { describe, it, expect } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { analyze } from '../src/analyzer.js';
import { extractRawSQL } from '../src/extractors/raw-sql.js';
import { splitMigrationSections } from '../src/extractors/migration-sections.js';
import { RiskLevel } from '../src/types.js';
import type { PgfenceConfig } from '../src/types.js';

const config: PgfenceConfig = {
  format: 'auto',
  output: 'cli',
  minPostgresVersion: 14,
  maxAllowedRisk: RiskLevel.HIGH,
  requireLockTimeout: false,
  requireStatementTimeout: false,
};

async function withSqlFile(sql: string, run: (file: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), 'pgfence-sections-'));
  const file = path.join(dir, '20260101000000_migration.sql');
  await writeFile(file, sql, 'utf8');
  try {
    await run(file);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// Reduced from hatchet's goose migrations: the Up section is a harmless
// nullable ADD COLUMN, the Down section is rollback code (DROP COLUMN, DROP TABLE).
const GOOSE_MIGRATION = `-- +goose Up
-- +goose StatementBegin
ALTER TABLE v1_task ADD COLUMN is_durable boolean;
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
ALTER TABLE v1_task DROP COLUMN is_durable;
DROP TABLE v1_task_old;
-- +goose StatementEnd
`;

describe('goose / sql-migrate / dbmate Up and Down sections', () => {
  it('goose: does not analyze the Down section as forward SQL', async () => {
    await withSqlFile(GOOSE_MIGRATION, async (file) => {
      const [result] = await analyze([file], config);
      const rules = result.checks.map((c) => c.ruleId);
      expect(rules).not.toContain('drop-column');
      expect(rules).not.toContain('drop-table');
      expect(result.statementCount).toBe(1);
      expect([RiskLevel.HIGH, RiskLevel.CRITICAL]).not.toContain(result.maxRisk);
    });
  });

  it('goose: keeps analyzing the Up section', async () => {
    const sql = `-- +goose Up
CREATE INDEX idx_task_name ON v1_task (name);
-- +goose Down
DROP INDEX idx_task_name;
`;
    await withSqlFile(sql, async (file) => {
      const [result] = await analyze([file], config);
      expect(result.checks.some((c) => c.ruleId === 'create-index-not-concurrent')).toBe(true);
      expect(result.checks.some((c) => c.ruleId.startsWith('drop-index'))).toBe(false);
    });
  });

  it('sql-migrate: skips the Down section', async () => {
    const sql = `-- +migrate Up
ALTER TABLE people ADD COLUMN age integer;
-- +migrate Down
ALTER TABLE people DROP COLUMN age;
`;
    const sections = splitMigrationSections(sql);
    expect(sections.runner).toBe('sql-migrate');
    expect(sections.downStripped).toBe(true);
    expect(sections.sql).not.toContain('DROP COLUMN');
    await withSqlFile(sql, async (file) => {
      const [result] = await analyze([file], config);
      expect(result.checks.some((c) => c.ruleId === 'drop-column')).toBe(false);
    });
  });

  it('dbmate: skips the migrate:down section', async () => {
    const sql = `-- migrate:up
ALTER TABLE users ADD COLUMN nick text;

-- migrate:down
ALTER TABLE users DROP COLUMN nick;
`;
    const sections = splitMigrationSections(sql);
    expect(sections.runner).toBe('dbmate');
    expect(sections.downStripped).toBe(true);
    expect(sections.sql).not.toContain('DROP COLUMN');
  });

  it('preserves offsets and line numbers of the Up section', () => {
    const sections = splitMigrationSections(GOOSE_MIGRATION);
    expect(sections.sql.length).toBe(GOOSE_MIGRATION.length);
    expect(sections.sql.split('\n').length).toBe(GOOSE_MIGRATION.split('\n').length);
    expect(sections.sql.indexOf('ADD COLUMN')).toBe(GOOSE_MIGRATION.indexOf('ADD COLUMN'));
  });

  it('is case-insensitive and tolerates CRLF line endings', () => {
    const sql = '-- +GOOSE UP\r\nSELECT 1;\r\n-- +goose down\r\nDROP TABLE t;\r\n';
    const sections = splitMigrationSections(sql);
    expect(sections.downStripped).toBe(true);
    expect(sections.sql).not.toContain('DROP TABLE');
  });

  describe('fail-safe on malformed markers', () => {
    const cases: Array<[string, string]> = [
      ['Down marker without an Up marker', 'ALTER TABLE t DROP COLUMN a;\n-- +goose Down\nDROP TABLE t;\n'],
      ['Down before Up', '-- +goose Down\nDROP TABLE t;\n-- +goose Up\nALTER TABLE t ADD COLUMN a int;\n'],
      ['duplicate Down markers', '-- +goose Up\nSELECT 1;\n-- +goose Down\nDROP TABLE a;\n-- +goose Down\nDROP TABLE b;\n'],
      ['duplicate Up markers', '-- +goose Up\nSELECT 1;\n-- +goose Up\nSELECT 2;\n-- +goose Down\nDROP TABLE b;\n'],
      ['mixed runner dialects', '-- +goose Up\nSELECT 1;\n-- migrate:down\nDROP TABLE b;\n'],
      [
        'Down marker inside a dollar-quoted body',
        '-- +goose Up\nCREATE FUNCTION f() RETURNS void AS $$\nBEGIN\n-- +goose Down\nDROP TABLE x;\nEND;\n$$ LANGUAGE plpgsql;\n',
      ],
      ['Down marker inside a block comment', '-- +goose Up\n/*\n-- +goose Down\n*/\nDROP TABLE x;\n'],
    ];
    for (const [name, sql] of cases) {
      it(`keeps all SQL: ${name}`, () => {
        const sections = splitMigrationSections(sql);
        expect(sections.downStripped).toBe(false);
        expect(sections.sql).toBe(sql);
      });
    }

    it('reports the dropped SQL when the file is malformed (analyzes everything)', async () => {
      await withSqlFile('ALTER TABLE t DROP COLUMN a;\n-- +goose Down\nDROP TABLE t;\n', async (file) => {
        const [result] = await analyze([file], config);
        expect(result.checks.some((c) => c.ruleId === 'drop-column')).toBe(true);
        expect(result.checks.some((c) => c.ruleId === 'drop-table')).toBe(true);
      });
    });
  });

  describe('transaction mode', () => {
    it('goose NO TRANSACTION sets autoCommit so CONCURRENTLY is not flagged', async () => {
      const sql = `-- +goose Up
-- +goose NO TRANSACTION
CREATE INDEX CONCURRENTLY idx_a ON t (a);
-- +goose Down
DROP INDEX CONCURRENTLY idx_a;
`;
      await withSqlFile(sql, async (file) => {
        const extraction = await extractRawSQL(file);
        expect(extraction.autoCommit).toBe(true);
        const [result] = await analyze([file], config);
        expect(result.policyViolations.some((v) => v.ruleId === 'concurrent-in-transaction')).toBe(false);
      });
    });

    it('goose without NO TRANSACTION wraps the migration, so CONCURRENTLY is flagged', async () => {
      const sql = `-- +goose Up
CREATE INDEX CONCURRENTLY idx_a ON t (a);
-- +goose Down
DROP INDEX idx_a;
`;
      await withSqlFile(sql, async (file) => {
        const extraction = await extractRawSQL(file);
        expect(extraction.autoCommit).toBe(false);
        const [result] = await analyze([file], config);
        expect(result.policyViolations.some((v) => v.ruleId === 'concurrent-in-transaction')).toBe(true);
      });
    });

    it('sql-migrate notransaction and dbmate transaction:false disable the wrapping transaction', () => {
      expect(splitMigrationSections('-- +migrate Up notransaction\nSELECT 1;\n-- +migrate Down\nSELECT 2;\n').noTransaction).toBe(true);
      expect(splitMigrationSections('-- migrate:up transaction:false\nSELECT 1;\n-- migrate:down\nSELECT 2;\n').noTransaction).toBe(true);
      expect(splitMigrationSections('-- migrate:up\nSELECT 1;\n-- migrate:down\nSELECT 2;\n').noTransaction).toBe(false);
    });

    it('plain SQL files stay unaffected (no autoCommit claim)', async () => {
      await withSqlFile('CREATE INDEX CONCURRENTLY idx_a ON t (a);\n', async (file) => {
        const extraction = await extractRawSQL(file);
        expect(extraction.autoCommit).toBeUndefined();
      });
    });
  });
});
