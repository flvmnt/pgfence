import { describe, it, expect } from 'vitest';
import { randomUUID } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import { analyze } from '../src/analyzer.js';
import { analyzeText } from '../src/lsp/analyze-text.js';
import { LockMode, RiskLevel } from '../src/types.js';
import type { CheckResult, PgfenceConfig } from '../src/types.js';
import type { SchemaSnapshot } from '../src/schema-snapshot.js';

const config: PgfenceConfig = {
  format: 'sql',
  output: 'cli',
  minPostgresVersion: 14,
  maxAllowedRisk: RiskLevel.HIGH,
  requireLockTimeout: false,
  requireStatementTimeout: false,
};

async function checksFor(sql: string, overrides: Partial<PgfenceConfig> = {}): Promise<CheckResult[]> {
  const tmpFile = `/tmp/pgfence-table-rules-${randomUUID()}.sql`;
  await writeFile(tmpFile, sql, 'utf8');
  try {
    const results = await analyze([tmpFile], { ...config, ...overrides });
    return results[0].checks;
  } finally {
    await rm(tmpFile, { force: true });
  }
}

function ids(checks: CheckResult[]): string[] {
  return checks.map((c) => c.ruleId);
}

function only(checks: CheckResult[], ruleId: string): CheckResult[] {
  return checks.filter((c) => c.ruleId === ruleId);
}

describe('alter-column-set-expression / alter-column-drop-expression', () => {
  it('flags SET EXPRESSION as HIGH under ACCESS EXCLUSIVE', async () => {
    const checks = await checksFor('ALTER TABLE orders ALTER COLUMN total SET EXPRESSION AS (subtotal + tax);');
    const [check] = only(checks, 'alter-column-set-expression');
    expect(check).toBeDefined();
    expect(check.risk).toBe(RiskLevel.HIGH);
    expect(check.lockMode).toBe(LockMode.ACCESS_EXCLUSIVE);
    expect(check.tableName).toBe('orders');
    expect(check.safeRewrite).toBeDefined();
  });

  it('flags DROP EXPRESSION as LOW without a rewrite claim', async () => {
    const checks = await checksFor('ALTER TABLE orders ALTER COLUMN total DROP EXPRESSION;');
    const [check] = only(checks, 'alter-column-drop-expression');
    expect(check).toBeDefined();
    expect(check.risk).toBe(RiskLevel.LOW);
    expect(check.lockMode).toBe(LockMode.ACCESS_EXCLUSIVE);
    expect(only(checks, 'alter-column-set-expression')).toHaveLength(0);
  });

  it('does not emit set-expression for SET DEFAULT', async () => {
    const checks = await checksFor('ALTER TABLE orders ALTER COLUMN total SET DEFAULT 0;');
    expect(only(checks, 'alter-column-set-expression')).toHaveLength(0);
    expect(only(checks, 'alter-column-drop-expression')).toHaveLength(0);
  });

  it('is suppressed on a table created earlier in the same file', async () => {
    const checks = await checksFor(
      'CREATE TABLE o2 (a int PRIMARY KEY, b int GENERATED ALWAYS AS (a * 2) STORED);\nALTER TABLE o2 ALTER COLUMN b SET EXPRESSION AS (a * 3);',
    );
    expect(only(checks, 'alter-column-set-expression')).toHaveLength(0);
  });
});

describe('alter-column-default', () => {
  it('flags SET DEFAULT as LOW', async () => {
    const checks = await checksFor("ALTER TABLE users ALTER COLUMN status SET DEFAULT 'active';");
    const [check] = only(checks, 'alter-column-default');
    expect(check).toBeDefined();
    expect(check.risk).toBe(RiskLevel.LOW);
    expect(check.lockMode).toBe(LockMode.ACCESS_EXCLUSIVE);
  });

  it('keeps DROP DEFAULT at LOW without a snapshot and says the NOT NULL case is unknown', async () => {
    const checks = await checksFor('ALTER TABLE users ALTER COLUMN status DROP DEFAULT;');
    const [check] = only(checks, 'alter-column-default');
    expect(check.risk).toBe(RiskLevel.LOW);
    expect(check.message).toContain('snapshot');
  });

  it('raises DROP DEFAULT to MEDIUM when the snapshot says the column is NOT NULL', async () => {
    const snapshotPath = `/tmp/pgfence-default-snapshot-${randomUUID()}.json`;
    const snapshot: SchemaSnapshot = {
      version: 1,
      generatedAt: '2026-12-01T00:00:00.000Z',
      tables: [
        {
          schemaName: 'public',
          tableName: 'users',
          columns: [
            { columnName: 'status', dataType: 'text', udtName: 'text', characterMaximumLength: null, numericPrecision: null, numericScale: null, isNullable: false, columnDefault: "'active'::text" },
            { columnName: 'nick', dataType: 'text', udtName: 'text', characterMaximumLength: null, numericPrecision: null, numericScale: null, isNullable: true, columnDefault: "'x'::text" },
          ],
          constraints: [],
          indexes: [],
        },
      ],
    };
    await writeFile(snapshotPath, JSON.stringify(snapshot), 'utf8');
    try {
      const notNull = await checksFor('ALTER TABLE users ALTER COLUMN status DROP DEFAULT;', { snapshotFile: snapshotPath });
      expect(only(notNull, 'alter-column-default')[0].risk).toBe(RiskLevel.MEDIUM);
      const nullable = await checksFor('ALTER TABLE users ALTER COLUMN nick DROP DEFAULT;', { snapshotFile: snapshotPath });
      expect(only(nullable, 'alter-column-default')[0].risk).toBe(RiskLevel.LOW);
    } finally {
      await rm(snapshotPath, { force: true });
    }
  });

  it('does not fire for ADD COLUMN ... DEFAULT or CREATE TABLE defaults', async () => {
    const checks = await checksFor(
      "ALTER TABLE users ADD COLUMN status text DEFAULT 'active';\nCREATE TABLE u2 (id bigint PRIMARY KEY, status text DEFAULT 'active');",
    );
    expect(only(checks, 'alter-column-default')).toHaveLength(0);
  });

  it('does not fire for ALTER VIEW ... SET DEFAULT', async () => {
    const checks = await checksFor("ALTER VIEW v ALTER COLUMN a SET DEFAULT 1;");
    expect(only(checks, 'alter-column-default')).toHaveLength(0);
  });
});

describe('alter-column-identity', () => {
  it('flags ADD / SET / DROP identity on an existing column', async () => {
    const checks = await checksFor(
      [
        'ALTER TABLE users ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY;',
        'ALTER TABLE users ALTER COLUMN id SET GENERATED BY DEFAULT;',
        'ALTER TABLE users ALTER COLUMN id DROP IDENTITY;',
      ].join('\n'),
    );
    const found = only(checks, 'alter-column-identity');
    expect(found).toHaveLength(3);
    expect(found.map((c) => c.risk)).toEqual([RiskLevel.LOW, RiskLevel.LOW, RiskLevel.MEDIUM]);
    for (const check of found) expect(check.lockMode).toBe(LockMode.ACCESS_EXCLUSIVE);
  });

  it('warns that the new sequence starts at 1 when adding an identity', async () => {
    const checks = await checksFor('ALTER TABLE users ALTER COLUMN id ADD GENERATED ALWAYS AS IDENTITY;');
    expect(only(checks, 'alter-column-identity')[0].message).toContain('starts at 1');
  });

  it('does not fire for ADD COLUMN identity or SET DEFAULT', async () => {
    const checks = await checksFor(
      'ALTER TABLE users ADD COLUMN id bigint GENERATED ALWAYS AS IDENTITY;\nALTER TABLE users ALTER COLUMN id SET DEFAULT 1;',
    );
    expect(only(checks, 'alter-column-identity')).toHaveLength(0);
    expect(only(checks, 'add-column-identity')).toHaveLength(1);
  });
});

describe('drop-cascade and drop-object', () => {
  it('flags DROP ... CASCADE as HIGH drop-cascade only', async () => {
    const sql = [
      'DROP TYPE mood CASCADE;',
      'DROP DOMAIN email_t CASCADE;',
      'DROP EXTENSION hstore CASCADE;',
      'DROP FUNCTION audit_fn() CASCADE;',
      'DROP VIEW v_active CASCADE;',
    ].join('\n');
    const checks = await checksFor(sql);
    const cascades = only(checks, 'drop-cascade');
    expect(cascades).toHaveLength(5);
    for (const check of cascades) {
      expect(check.risk).toBe(RiskLevel.HIGH);
      expect(check.lockMode).toBe(LockMode.ACCESS_EXCLUSIVE);
    }
    expect(only(checks, 'drop-object')).toHaveLength(0);
  });

  it('flags non-cascade drops of views, functions, sequences and types as MEDIUM drop-object', async () => {
    const sql = [
      'DROP VIEW v_active;',
      'DROP FUNCTION audit_fn();',
      'DROP SEQUENCE legacy_seq;',
      'DROP TYPE mood;',
      'DROP DOMAIN email_t;',
      'DROP EXTENSION hstore;',
      'DROP MATERIALIZED VIEW mv;',
    ].join('\n');
    const checks = await checksFor(sql);
    const found = only(checks, 'drop-object');
    expect(found).toHaveLength(7);
    for (const check of found) expect(check.risk).toBe(RiskLevel.MEDIUM);
    expect(only(checks, 'drop-cascade')).toHaveLength(0);
  });

  it('claims blocked table traffic only for relation drops, not function or type drops', async () => {
    const checks = await checksFor('DROP VIEW v1;\nDROP FUNCTION f1();');
    const [view, fn] = only(checks, 'drop-object');
    expect(view.blocks.reads).toBe(true);
    expect(fn.blocks.reads).toBe(false);
    expect(fn.blocks.writes).toBe(false);
  });

  it('emits one finding per dropped object', async () => {
    const checks = await checksFor('DROP VIEW a, b, c;');
    expect(only(checks, 'drop-object')).toHaveLength(3);
  });

  it('leaves DROP TABLE, DROP SCHEMA CASCADE and DROP INDEX to the existing rules', async () => {
    const checks = await checksFor(
      'DROP TABLE t CASCADE;\nDROP SCHEMA s CASCADE;\nDROP INDEX CONCURRENTLY IF EXISTS idx_a;\nDROP TRIGGER tr ON t;',
    );
    expect(only(checks, 'drop-cascade')).toHaveLength(0);
    expect(only(checks, 'drop-object')).toHaveLength(0);
    expect(ids(checks)).toContain('drop-table');
    expect(ids(checks)).toContain('drop-schema-cascade');
  });

  it('flags DROP INDEX ... CASCADE, which can drop constraints', async () => {
    const checks = await checksFor('DROP INDEX idx_a CASCADE;');
    expect(only(checks, 'drop-cascade')).toHaveLength(1);
  });

  it('does not fire for objects created earlier in the same file', async () => {
    const sql = [
      'CREATE VIEW v_new AS SELECT 1 AS a;',
      'CREATE SEQUENCE seq_new;',
      "CREATE TYPE mood_new AS ENUM ('a');",
      'CREATE DOMAIN dom_new AS int;',
      "CREATE FUNCTION fn_new(a int) RETURNS int LANGUAGE sql AS 'select 1';",
      'DROP VIEW v_new;',
      'DROP SEQUENCE seq_new;',
      'DROP TYPE mood_new CASCADE;',
      'DROP DOMAIN dom_new;',
      'DROP FUNCTION fn_new(int);',
    ].join('\n');
    const checks = await checksFor(sql);
    expect(only(checks, 'drop-object')).toHaveLength(0);
    expect(only(checks, 'drop-cascade')).toHaveLength(0);
  });

  it('still fires when the drop does not match the created object', async () => {
    const sql = [
      "CREATE FUNCTION fn_new(a int) RETURNS int LANGUAGE sql AS 'select 1';",
      'DROP FUNCTION fn_new(int, int);',
      'DROP FUNCTION fn_new;',
      'CREATE OR REPLACE VIEW v_repl AS SELECT 1 AS a;',
      'DROP VIEW v_repl;',
      'CREATE SEQUENCE IF NOT EXISTS seq_maybe;',
      'DROP SEQUENCE seq_maybe;',
    ].join('\n');
    const checks = await checksFor(sql);
    expect(only(checks, 'drop-object')).toHaveLength(4);
  });

  it('matches the CLI behavior in the LSP analyzer', async () => {
    const result = await analyzeText({
      content: 'CREATE VIEW v_new AS SELECT 1 AS a;\nDROP VIEW v_new;\nDROP VIEW v_old;\n',
      filePath: 'm.sql',
      config,
    });
    expect(only(result.checks, 'drop-object')).toHaveLength(1);
  });
});

describe('set-schema and rename-object', () => {
  it('flags SET SCHEMA as HIGH', async () => {
    const checks = await checksFor(
      [
        'ALTER TABLE users SET SCHEMA archive;',
        'ALTER VIEW v_active SET SCHEMA archive;',
        'ALTER SEQUENCE users_id_seq SET SCHEMA archive;',
        'ALTER TYPE mood SET SCHEMA archive;',
        'ALTER FUNCTION audit_fn() SET SCHEMA archive;',
      ].join('\n'),
    );
    const found = only(checks, 'set-schema');
    expect(found).toHaveLength(5);
    for (const check of found) {
      expect(check.risk).toBe(RiskLevel.HIGH);
      expect(check.lockMode).toBe(LockMode.ACCESS_EXCLUSIVE);
    }
    expect(found[0].blocks.reads).toBe(true);
    expect(found[3].blocks.reads).toBe(false);
  });

  it('flags renames of non-table objects as MEDIUM rename-object', async () => {
    const checks = await checksFor(
      [
        'ALTER INDEX idx_users_email RENAME TO idx_users_email_v2;',
        'ALTER TABLE users RENAME CONSTRAINT users_email_key TO users_email_uq;',
        'ALTER VIEW v_active RENAME TO v_enabled;',
        'ALTER TYPE mood RENAME TO feeling;',
        'ALTER FUNCTION audit_fn() RENAME TO audit_fn_v2;',
        'ALTER TRIGGER tr ON users RENAME TO tr2;',
        'ALTER POLICY p ON users RENAME TO p2;',
      ].join('\n'),
    );
    const found = only(checks, 'rename-object');
    expect(found).toHaveLength(7);
    for (const check of found) expect(check.risk).toBe(RiskLevel.MEDIUM);
  });

  it('reports the real lock mode per renamed object', async () => {
    const checks = await checksFor(
      'ALTER INDEX i1 RENAME TO i2;\nALTER TABLE t1 RENAME CONSTRAINT a TO b;\nALTER FUNCTION f() RENAME TO g;',
    );
    const [index, constraint, fn] = only(checks, 'rename-object');
    expect(index.lockMode).toBe(LockMode.SHARE_UPDATE_EXCLUSIVE);
    expect(constraint.lockMode).toBe(LockMode.ACCESS_EXCLUSIVE);
    expect(constraint.blocks.reads).toBe(true);
    expect(fn.lockMode).toBe(LockMode.ACCESS_EXCLUSIVE);
    expect(fn.blocks.reads).toBe(false);
  });

  it('leaves table, column and schema renames to the existing rules', async () => {
    const checks = await checksFor(
      'ALTER TABLE users RENAME TO accounts;\nALTER TABLE users RENAME COLUMN a TO b;\nALTER SCHEMA s RENAME TO t;',
    );
    expect(only(checks, 'rename-object')).toHaveLength(0);
    expect(only(checks, 'set-schema')).toHaveLength(0);
    expect(ids(checks)).toEqual(expect.arrayContaining(['rename-table', 'rename-column', 'rename-schema']));
  });

  it('does not fire for ALTER TYPE ... ADD VALUE', async () => {
    const checks = await checksFor("ALTER TYPE mood ADD VALUE 'ecstatic' AFTER 'glad';");
    expect(only(checks, 'rename-object')).toHaveLength(0);
  });
});

describe('replica-identity-nothing', () => {
  it('flags REPLICA IDENTITY NOTHING as MEDIUM under ACCESS EXCLUSIVE', async () => {
    const checks = await checksFor('ALTER TABLE orders REPLICA IDENTITY NOTHING;');
    const [check] = only(checks, 'replica-identity-nothing');
    expect(check).toBeDefined();
    expect(check.risk).toBe(RiskLevel.MEDIUM);
    expect(check.lockMode).toBe(LockMode.ACCESS_EXCLUSIVE);
    expect(only(checks, 'replica-identity-full')).toHaveLength(0);
  });

  it('does not fire for DEFAULT, USING INDEX, or FULL (which keeps its own rule)', async () => {
    const checks = await checksFor(
      'ALTER TABLE orders REPLICA IDENTITY DEFAULT;\nALTER TABLE orders REPLICA IDENTITY USING INDEX orders_uq;\nALTER TABLE orders REPLICA IDENTITY FULL;',
    );
    expect(only(checks, 'replica-identity-nothing')).toHaveLength(0);
    expect(only(checks, 'replica-identity-full')).toHaveLength(1);
  });
});

describe('create-table-no-primary-key', () => {
  it('flags a plain keyless table as LOW, even though the table is new', async () => {
    const checks = await checksFor('CREATE TABLE audit_log (at timestamptz, who text);');
    const [check] = only(checks, 'create-table-no-primary-key');
    expect(check).toBeDefined();
    expect(check.risk).toBe(RiskLevel.LOW);
    expect(check.tableName).toBe('audit_log');
  });

  it('does not fire when a primary key, or a unique NOT NULL key, exists', async () => {
    const checks = await checksFor(
      [
        'CREATE TABLE a1 (id bigint PRIMARY KEY, at timestamptz);',
        'CREATE TABLE a2 (id bigint, PRIMARY KEY (id));',
        'CREATE TABLE a3 (id bigint NOT NULL, UNIQUE (id));',
        'CREATE TABLE a4 (id bigint NOT NULL UNIQUE);',
        'CREATE TABLE a5 (id bigint GENERATED ALWAYS AS IDENTITY, UNIQUE (id));',
      ].join('\n'),
    );
    expect(only(checks, 'create-table-no-primary-key')).toHaveLength(0);
  });

  it('still fires for a UNIQUE key on nullable columns, which cannot be a replica identity', async () => {
    const checks = await checksFor('CREATE TABLE a6 (id bigint, UNIQUE (id));');
    expect(only(checks, 'create-table-no-primary-key')).toHaveLength(1);
  });

  it('does not fire for LIKE, temp, unlogged tables or partitions', async () => {
    const checks = await checksFor(
      [
        'CREATE TABLE a7 (LIKE audit_log INCLUDING ALL);',
        'CREATE TEMP TABLE scratch (a int);',
        'CREATE UNLOGGED TABLE fast (a int);',
        'CREATE TABLE part_1 PARTITION OF parent FOR VALUES IN (1);',
      ].join('\n'),
    );
    expect(only(checks, 'create-table-no-primary-key')).toHaveLength(0);
  });

  it('fires for a keyless partitioned parent', async () => {
    const checks = await checksFor('CREATE TABLE events (at timestamptz, who text) PARTITION BY RANGE (at);');
    expect(only(checks, 'create-table-no-primary-key')).toHaveLength(1);
  });

  it('does not fire when a later statement in the same file adds the key', async () => {
    const checks = await checksFor(
      [
        'CREATE TABLE later_pk (id bigint, v text);',
        'ALTER TABLE later_pk ADD PRIMARY KEY (id);',
        'CREATE TABLE later_pk2 (id bigint, v text);',
        'ALTER TABLE public.later_pk2 ADD CONSTRAINT pk2 PRIMARY KEY USING INDEX idx_pk2;',
        'CREATE TABLE later_col (v text);',
        'ALTER TABLE later_col ADD COLUMN id bigint PRIMARY KEY;',
        'CREATE TABLE later_ri (v text);',
        'ALTER TABLE later_ri REPLICA IDENTITY USING INDEX later_ri_uq;',
      ].join('\n'),
    );
    expect(only(checks, 'create-table-no-primary-key')).toHaveLength(0);
  });

  it('still fires when the key is added to a different table or before the CREATE', async () => {
    const checks = await checksFor(
      'CREATE TABLE no_key (id bigint);\nALTER TABLE other ADD PRIMARY KEY (id);\nALTER TABLE no_key REPLICA IDENTITY NOTHING;',
    );
    expect(only(checks, 'create-table-no-primary-key')).toHaveLength(1);
  });

  it('can be suppressed inline', async () => {
    const checks = await checksFor('-- pgfence-ignore: create-table-no-primary-key\nCREATE TABLE audit_log (at timestamptz);');
    expect(only(checks, 'create-table-no-primary-key')).toHaveLength(0);
  });

  it('matches the CLI behavior in the LSP analyzer', async () => {
    const keyless = await analyzeText({ content: 'CREATE TABLE t1 (a int);', filePath: 'm.sql', config });
    expect(only(keyless.checks, 'create-table-no-primary-key')).toHaveLength(1);
    const later = await analyzeText({
      content: 'CREATE TABLE t1 (a int);\nALTER TABLE t1 ADD PRIMARY KEY (a);',
      filePath: 'm.sql',
      config,
    });
    expect(only(later.checks, 'create-table-no-primary-key')).toHaveLength(0);
  });
});
