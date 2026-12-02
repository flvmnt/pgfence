import { describe, it, expect } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { analyze } from '../src/analyzer.js';
import { extractSequelizeSQL } from '../src/extractors/sequelize.js';
import { RiskLevel } from '../src/types.js';
import type { PgfenceConfig } from '../src/types.js';

const config: PgfenceConfig = {
  format: 'sequelize',
  output: 'cli',
  minPostgresVersion: 14,
  maxAllowedRisk: RiskLevel.HIGH,
  requireLockTimeout: false,
  requireStatementTimeout: false,
};

async function withMigration<T>(body: string, run: (file: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(tmpdir(), 'pgfence-seq-defaults-'));
  const file = path.join(dir, '20260101000000-migration.js');
  await writeFile(file, `'use strict';
module.exports = {
  async up(queryInterface, Sequelize) {
    ${body}
  },
  async down() {},
};
`, 'utf8');
  try {
    return await run(file);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe('Sequelize extractor keeps defaultValue and ARRAY element types', () => {
  // Reduced from outline 20261031120000-add-owner-ids-to-documents.js
  it('addColumn ARRAY(UUID) with defaultValue [] becomes uuid[] NOT NULL DEFAULT empty array', async () => {
    await withMigration(
      `await queryInterface.addColumn("documents", "ownerIds", { type: Sequelize.ARRAY(Sequelize.UUID), allowNull: false, defaultValue: [] });`,
      async (file) => {
        const extraction = await extractSequelizeSQL(file);
        expect(extraction.sql).toContain('"ownerIds" uuid[]');
        expect(extraction.sql).toContain("DEFAULT '{}'");
        expect(extraction.sql).not.toContain('text[]');
        expect(extraction.warnings.filter((w) => w.unanalyzable)).toHaveLength(0);

        const [result] = await analyze([file], config);
        const rules = result.checks.map((c) => c.ruleId);
        expect(rules).not.toContain('add-column-not-null-no-default');
        expect(rules).not.toContain('add-column-non-constant-default');
        expect(rules).toContain('add-column-constant-default');
      },
    );
  });

  it('ARRAY element types map to their SQL types', async () => {
    await withMigration(
      `await queryInterface.addColumn("t", "a", { type: Sequelize.ARRAY(Sequelize.STRING(40)) });
       await queryInterface.addColumn("t", "b", { type: Sequelize.ARRAY(Sequelize.INTEGER) });`,
      async (file) => {
        const { sql } = await extractSequelizeSQL(file);
        expect(sql).toContain('"a" varchar(40)[]');
        expect(sql).toContain('"b" integer[]');
      },
    );
  });

  it('an ARRAY whose element type cannot be resolved fails closed instead of degrading to text[]', async () => {
    await withMigration(
      `await queryInterface.addColumn("t", "a", { type: Sequelize.ARRAY(Sequelize.GEOMETRY), allowNull: true });`,
      async (file) => {
        const extraction = await extractSequelizeSQL(file);
        expect(extraction.sql).toBe('');
        expect(extraction.warnings.some((w) => w.unanalyzable && w.message.includes('Could not resolve Sequelize column type'))).toBe(true);
      },
    );
  });

  it('array literals, JSON objects and numbers are rendered', async () => {
    await withMigration(
      `await queryInterface.addColumn("t", "tags", { type: Sequelize.ARRAY(Sequelize.TEXT), defaultValue: ['a', 'b'] });
       await queryInterface.addColumn("t", "meta", { type: Sequelize.JSONB, defaultValue: { enabled: true } });
       await queryInterface.addColumn("t", "list", { type: Sequelize.JSONB, defaultValue: [] });
       await queryInterface.addColumn("t", "n", { type: Sequelize.INTEGER, defaultValue: -1 });`,
      async (file) => {
        const { sql } = await extractSequelizeSQL(file);
        expect(sql).toContain(`"tags" text[] DEFAULT ARRAY['a', 'b']`);
        expect(sql).toContain(`"meta" jsonb DEFAULT '{"enabled":true}'`);
        expect(sql).toContain(`"list" jsonb DEFAULT '[]'`);
        expect(sql).toContain('"n" integer DEFAULT -1');
      },
    );
  });

  it('defaultValue before type in the property list still sees the column type', async () => {
    await withMigration(
      `await queryInterface.addColumn("t", "meta", { defaultValue: [], type: Sequelize.JSONB });`,
      async (file) => {
        const { sql } = await extractSequelizeSQL(file);
        expect(sql).toContain(`"meta" jsonb DEFAULT '[]'`);
      },
    );
  });

  it('NOW and fn() defaults render as stable SQL, volatile fn() stays volatile', async () => {
    await withMigration(
      `await queryInterface.addColumn("t", "a", { type: Sequelize.DATE, allowNull: false, defaultValue: Sequelize.NOW });
       await queryInterface.addColumn("t", "b", { type: Sequelize.UUID, allowNull: false, defaultValue: Sequelize.fn('gen_random_uuid') });`,
      async (file) => {
        const { sql } = await extractSequelizeSQL(file);
        expect(sql).toContain('"a" timestamp with time zone NOT NULL DEFAULT now()');
        expect(sql).toContain('"b" uuid NOT NULL DEFAULT gen_random_uuid()');
        const [result] = await analyze([file], config);
        const byRule = result.checks.map((c) => c.ruleId);
        expect(byRule).toContain('add-column-stable-default');
        expect(byRule).toContain('add-column-non-constant-default');
      },
    );
  });

  it('client-side UUIDV4 defaults emit no DEFAULT (Sequelize never sends them to the database)', async () => {
    await withMigration(
      `await queryInterface.addColumn("t", "id2", { type: Sequelize.UUID, allowNull: true, defaultValue: Sequelize.UUIDV4 });`,
      async (file) => {
        const extraction = await extractSequelizeSQL(file);
        expect(extraction.sql).toContain('"id2" uuid');
        expect(extraction.sql).not.toContain('DEFAULT');
        expect(extraction.warnings.filter((w) => w.unanalyzable)).toHaveLength(0);
      },
    );
  });

  it('an unresolvable defaultValue warns and is assumed non-constant instead of being dropped', async () => {
    await withMigration(
      `const DEFAULT_ROLE = computeDefault();
       await queryInterface.addColumn("t", "role", { type: Sequelize.STRING, allowNull: false, defaultValue: DEFAULT_ROLE });`,
      async (file) => {
        const extraction = await extractSequelizeSQL(file);
        const warning = extraction.warnings.find((w) => w.message.includes('defaultValue could not be statically resolved'));
        expect(warning).toBeDefined();
        expect(warning!.unanalyzable).toBe(true);
        expect(extraction.sql).toContain('DEFAULT pgfence_volatile_expr()');
        // The analyzer must not claim the column fails on non-empty tables.
        const [result] = await analyze([file], config);
        expect(result.checks.map((c) => c.ruleId)).not.toContain('add-column-not-null-no-default');
      },
    );
  });

  it('unresolvable defaults in createTable do not discard the whole table', async () => {
    await withMigration(
      `await queryInterface.createTable("things", { id: { type: Sequelize.INTEGER, primaryKey: true }, role: { type: Sequelize.STRING, defaultValue: someVar } });`,
      async (file) => {
        const extraction = await extractSequelizeSQL(file);
        expect(extraction.sql).toContain('CREATE TABLE "things"');
        expect(extraction.warnings.filter((w) => w.unanalyzable)).toHaveLength(0);
      },
    );
  });

  it('keeps existing scalar and literal() defaults unchanged', async () => {
    await withMigration(
      `await queryInterface.addColumn("t", "s", { type: Sequelize.STRING, defaultValue: "it's" });
       await queryInterface.addColumn("t", "b", { type: Sequelize.BOOLEAN, defaultValue: true });
       await queryInterface.addColumn("t", "l", { type: Sequelize.DATE, defaultValue: Sequelize.literal('NOW()') });`,
      async (file) => {
        const { sql } = await extractSequelizeSQL(file);
        expect(sql).toContain(`DEFAULT 'it''s'`);
        expect(sql).toContain('"b" boolean DEFAULT true');
        expect(sql).toContain('DEFAULT pgfence_volatile_expr()');
      },
    );
  });
});
