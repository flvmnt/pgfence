import { describe, it, expect } from 'vitest';
import { randomUUID } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { analyze } from '../src/analyzer.js';
import { findOverlongIdentifiers } from '../src/rules/identifier-length.js';
import { RiskLevel, LockMode } from '../src/types.js';
import type { AnalysisResult, PgfenceConfig } from '../src/types.js';

const config: PgfenceConfig = {
  format: 'auto',
  output: 'cli',
  minPostgresVersion: 14,
  maxAllowedRisk: RiskLevel.CRITICAL,
  requireLockTimeout: false,
  requireStatementTimeout: false,
};

async function run(sql: string, overrides: Partial<PgfenceConfig> = {}, ext = '.sql'): Promise<AnalysisResult> {
  const file = path.join(tmpdir(), `pgfence-stmt-rules-${randomUUID()}${ext}`);
  await writeFile(file, sql, 'utf8');
  try {
    const results = await analyze([file], { ...config, ...overrides });
    return results[0];
  } finally {
    await rm(file, { force: true });
  }
}

function checks(result: AnalysisResult, ruleId: string) {
  return result.checks.filter((c) => c.ruleId === ruleId);
}

function violations(result: AnalysisResult, ruleId: string) {
  return result.policyViolations.filter((v) => v.ruleId === ruleId);
}

describe('lock-table', () => {
  it('reports ACCESS EXCLUSIVE HIGH when no mode is given', async () => {
    const result = await run('LOCK TABLE users;');
    const [check] = checks(result, 'lock-table');
    expect(check).toBeDefined();
    expect(check.lockMode).toBe(LockMode.ACCESS_EXCLUSIVE);
    expect(check.risk).toBe(RiskLevel.HIGH);
    expect(check.tableName).toBe('users');
    expect(check.blocks).toEqual({ reads: true, writes: true, otherDdl: true });
  });

  it.each([
    ['LOCK TABLE users IN ACCESS EXCLUSIVE MODE;', LockMode.ACCESS_EXCLUSIVE, RiskLevel.HIGH],
    ['LOCK TABLE users IN EXCLUSIVE MODE;', LockMode.EXCLUSIVE, RiskLevel.HIGH],
    ['LOCK TABLE users IN SHARE ROW EXCLUSIVE MODE;', LockMode.SHARE_ROW_EXCLUSIVE, RiskLevel.HIGH],
    ['LOCK TABLE users IN SHARE MODE;', LockMode.SHARE, RiskLevel.MEDIUM],
    ['LOCK TABLE users IN ACCESS EXCLUSIVE MODE NOWAIT;', LockMode.ACCESS_EXCLUSIVE, RiskLevel.MEDIUM],
    ['LOCK TABLE users IN SHARE UPDATE EXCLUSIVE MODE;', LockMode.SHARE_UPDATE_EXCLUSIVE, RiskLevel.LOW],
    ['LOCK TABLE users IN ROW EXCLUSIVE MODE;', LockMode.ROW_EXCLUSIVE, RiskLevel.LOW],
    ['LOCK TABLE users IN ROW SHARE MODE;', LockMode.ROW_SHARE, RiskLevel.LOW],
    ['LOCK TABLE users IN ACCESS SHARE MODE;', LockMode.ACCESS_SHARE, RiskLevel.LOW],
  ])('%s', async (sql, lockMode, risk) => {
    const [check] = checks(await run(sql), 'lock-table');
    expect(check.lockMode).toBe(lockMode);
    expect(check.risk).toBe(risk);
  });

  it('reflects the real blocked operations of a weaker mode', async () => {
    const [check] = checks(await run('LOCK TABLE users IN SHARE MODE;'), 'lock-table');
    expect(check.blocks.reads).toBe(false);
    expect(check.blocks.writes).toBe(true);
  });

  it('reports one finding per locked table', async () => {
    const found = checks(await run('LOCK TABLE ONLY a, b IN SHARE MODE;'), 'lock-table');
    expect(found.map((c) => c.tableName)).toEqual(['a', 'b']);
  });

  it('does not fire on unrelated statements', async () => {
    expect(checks(await run('SELECT 1;'), 'lock-table')).toHaveLength(0);
  });

  it('counts an ACCESS EXCLUSIVE LOCK TABLE as a lock holder for the policy checks', async () => {
    const compounding = await run(`BEGIN;
LOCK TABLE users IN ACCESS EXCLUSIVE MODE;
ALTER TABLE users DROP COLUMN legacy;
COMMIT;`);
    expect(violations(compounding, 'statement-after-access-exclusive')).toHaveLength(1);

    const late = await run(`LOCK TABLE users;
SET lock_timeout = '2s';`);
    expect(violations(late, 'lock-timeout-after-dangerous-statement')).toHaveLength(1);
  });

  it('does not count a weak LOCK TABLE as an ACCESS EXCLUSIVE holder', async () => {
    const result = await run(`BEGIN;
LOCK TABLE users IN SHARE UPDATE EXCLUSIVE MODE;
ALTER TABLE users DROP COLUMN legacy;
COMMIT;`);
    expect(violations(result, 'statement-after-access-exclusive')).toHaveLength(0);
  });
});

describe('non-transactional-in-transaction', () => {
  it.each([
    ['VACUUM users;', 'VACUUM'],
    ['VACUUM (ANALYZE) users;', 'VACUUM'],
    ['VACUUM ANALYZE users;', 'VACUUM'],
    ["ALTER SYSTEM SET work_mem = '64MB';", 'ALTER SYSTEM'],
    ['CREATE DATABASE tenant_a;', 'CREATE DATABASE'],
    ['DROP DATABASE tenant_a;', 'DROP DATABASE'],
    ["CREATE TABLESPACE fast LOCATION '/mnt/fast';", 'CREATE TABLESPACE'],
    ['DROP TABLESPACE fast;', 'DROP TABLESPACE'],
    ['CLUSTER;', 'CLUSTER'],
    ['REINDEX SCHEMA public;', 'REINDEX SCHEMA'],
    ['REINDEX DATABASE app;', 'REINDEX DATABASE'],
    ['REINDEX SYSTEM app;', 'REINDEX SYSTEM'],
    ['ALTER DATABASE app SET TABLESPACE fast;', 'ALTER DATABASE SET TABLESPACE'],
  ])('flags %s inside BEGIN/COMMIT', async (statement, label) => {
    const result = await run(`BEGIN;\n${statement}\nCOMMIT;`);
    const found = violations(result, 'non-transactional-in-transaction');
    expect(found).toHaveLength(1);
    expect(found[0].severity).toBe('error');
    expect(found[0].message).toContain(label);
  });

  it.each([
    'VACUUM users;',
    'VACUUM;',
    "ALTER SYSTEM SET work_mem = '64MB';",
    'CREATE DATABASE tenant_a;',
    'CLUSTER;',
    'REINDEX SCHEMA public;',
  ])('does not flag %s outside a transaction', async (statement) => {
    const result = await run(statement);
    expect(violations(result, 'non-transactional-in-transaction')).toHaveLength(0);
  });

  it.each([
    'ANALYZE users;',
    'CLUSTER users USING users_pkey;',
    'CLUSTER users;',
    'REINDEX TABLE users;',
    'REINDEX INDEX users_pkey;',
    "ALTER DATABASE app SET search_path TO app;",
    'ALTER DATABASE app OWNER TO app_owner;',
  ])('does not flag %s inside a transaction', async (statement) => {
    const result = await run(`BEGIN;\n${statement}\nCOMMIT;`);
    expect(violations(result, 'non-transactional-in-transaction')).toHaveLength(0);
  });

  it('does not duplicate concurrent-in-transaction for REINDEX ... CONCURRENTLY SCHEMA', async () => {
    const result = await run('BEGIN;\nREINDEX (CONCURRENTLY) SCHEMA public;\nCOMMIT;');
    expect(violations(result, 'concurrent-in-transaction')).toHaveLength(1);
    expect(violations(result, 'non-transactional-in-transaction')).toHaveLength(0);
  });

  it('stops flagging after COMMIT and resumes inside the next BEGIN', async () => {
    const result = await run(`BEGIN;
COMMIT;
VACUUM users;
BEGIN;
VACUUM orders;
COMMIT;`);
    const found = violations(result, 'non-transactional-in-transaction');
    expect(found).toHaveLength(1);
    expect(found[0].statementIndex).toBe(4);
  });

  it('honors an inline ignore directive', async () => {
    const result = await run(`BEGIN;
-- pgfence-ignore: non-transactional-in-transaction
VACUUM users;
COMMIT;`);
    expect(violations(result, 'non-transactional-in-transaction')).toHaveLength(0);
  });

  it('checks migrations that a wrapping ORM runner puts in a transaction', async () => {
    const source = `import { MigrationInterface, QueryRunner } from 'typeorm';
export class Vac1700000000000 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query('VACUUM users');
  }
  public async down(queryRunner: QueryRunner): Promise<void> {}
}
`;
    const result = await run(source, { format: 'typeorm' }, '.ts');
    expect(violations(result, 'non-transactional-in-transaction')).toHaveLength(1);
  });

  it('still reports ALTER SYSTEM itself inside a transaction', async () => {
    const result = await run("BEGIN;\nALTER SYSTEM SET work_mem = '64MB';\nCOMMIT;");
    expect(checks(result, 'alter-system')).toHaveLength(1);
    expect(violations(result, 'non-transactional-in-transaction')).toHaveLength(1);
  });
});

describe('alter-system and alter-database-role-set', () => {
  it.each([
    "ALTER SYSTEM SET work_mem = '256MB';",
    'ALTER SYSTEM RESET ALL;',
    'ALTER SYSTEM RESET work_mem;',
  ])('flags %s as HIGH without claiming a table lock', async (sql) => {
    const [check] = checks(await run(sql), 'alter-system');
    expect(check.risk).toBe(RiskLevel.HIGH);
    expect(check.lockMode).toBe(LockMode.ACCESS_SHARE);
    expect(check.blocks).toEqual({ reads: false, writes: false, otherDdl: false });
  });

  it.each([
    'ALTER DATABASE app SET search_path TO app, public;',
    "ALTER ROLE app_user SET statement_timeout = '30s';",
    "ALTER USER app_user SET statement_timeout = '30s';",
    'ALTER ROLE app_user IN DATABASE app RESET search_path;',
    'ALTER ROLE ALL SET search_path = public;',
    'ALTER DATABASE app RESET ALL;',
  ])('flags %s as MEDIUM', async (sql) => {
    const [check] = checks(await run(sql), 'alter-database-role-set');
    expect(check).toBeDefined();
    expect(check.risk).toBe(RiskLevel.MEDIUM);
    expect(check.lockMode).toBe(LockMode.ACCESS_SHARE);
  });

  it.each([
    "SET LOCAL statement_timeout = '30s';",
    'ALTER DATABASE app OWNER TO app_owner;',
    'ALTER ROLE app_user RENAME TO app_rw;',
    'ALTER DATABASE app WITH CONNECTION LIMIT 5;',
    'ALTER ROLE app_user WITH LOGIN;',
  ])('does not flag %s', async (sql) => {
    const result = await run(sql);
    expect(checks(result, 'alter-system')).toHaveLength(0);
    expect(checks(result, 'alter-database-role-set')).toHaveLength(0);
  });
});

describe('create-unlogged-table', () => {
  it.each([
    'CREATE UNLOGGED TABLE session_cache (id bigint PRIMARY KEY, payload jsonb);',
    'CREATE UNLOGGED TABLE staging_events (LIKE events);',
    'CREATE UNLOGGED TABLE IF NOT EXISTS cache2 AS SELECT 1 AS id;',
    'CREATE UNLOGGED MATERIALIZED VIEW mv AS SELECT 1 AS id;',
  ])('flags %s as MEDIUM even though the table is new', async (sql) => {
    const [check] = checks(await run(sql), 'create-unlogged-table');
    expect(check).toBeDefined();
    expect(check.risk).toBe(RiskLevel.MEDIUM);
    expect(check.message).toContain('truncated after a crash');
  });

  it.each([
    'CREATE TABLE session_cache (id bigint PRIMARY KEY, payload jsonb);',
    'CREATE TEMP TABLE scratch (id bigint);',
    'CREATE TEMPORARY TABLE scratch2 (id bigint);',
    'CREATE TABLE a AS SELECT 1 AS id;',
  ])('does not flag %s', async (sql) => {
    expect(checks(await run(sql), 'create-unlogged-table')).toHaveLength(0);
  });

  it('leaves ALTER TABLE SET UNLOGGED to the existing set-logged-unlogged rule', async () => {
    const result = await run('ALTER TABLE events SET UNLOGGED;');
    expect(checks(result, 'set-logged-unlogged')).toHaveLength(1);
    expect(checks(result, 'create-unlogged-table')).toHaveLength(0);
  });
});

describe('set-tablespace-all and drop-tablespace', () => {
  it.each([
    ['ALTER TABLE ALL IN TABLESPACE slow SET TABLESPACE fast;', 'TABLE'],
    ['ALTER INDEX ALL IN TABLESPACE slow SET TABLESPACE fast;', 'INDEX'],
    ['ALTER MATERIALIZED VIEW ALL IN TABLESPACE slow SET TABLESPACE fast NOWAIT;', 'MATERIALIZED VIEW'],
    ['ALTER TABLE ALL IN TABLESPACE slow OWNED BY app SET TABLESPACE fast;', 'TABLE'],
  ])('flags %s as CRITICAL ACCESS EXCLUSIVE', async (sql, label) => {
    const result = await run(sql);
    const [check] = checks(result, 'set-tablespace-all');
    expect(check).toBeDefined();
    expect(check.risk).toBe(RiskLevel.CRITICAL);
    expect(check.lockMode).toBe(LockMode.ACCESS_EXCLUSIVE);
    expect(check.message).toContain(`ALTER ${label} ALL IN TABLESPACE`);
    // Not the single-relation rule.
    expect(checks(result, 'set-tablespace')).toHaveLength(0);
  });

  it('flags DROP TABLESPACE as MEDIUM', async () => {
    const [check] = checks(await run('DROP TABLESPACE slow;'), 'drop-tablespace');
    expect(check.risk).toBe(RiskLevel.MEDIUM);
  });

  it('keeps the single-table SET TABLESPACE rule separate and unaffected', async () => {
    const single = await run('ALTER TABLE users SET TABLESPACE fast;');
    expect(checks(single, 'set-tablespace')).toHaveLength(1);
    expect(checks(single, 'set-tablespace-all')).toHaveLength(0);
    expect(checks(single, 'drop-tablespace')).toHaveLength(0);
    const plain = await run('ALTER TABLE users ADD COLUMN note text;');
    expect(checks(plain, 'set-tablespace-all')).toHaveLength(0);
  });

  it('counts ALL IN TABLESPACE as an ACCESS EXCLUSIVE holder for lock_timeout ordering', async () => {
    const result = await run(`ALTER TABLE ALL IN TABLESPACE slow SET TABLESPACE fast;
SET lock_timeout = '2s';`);
    expect(violations(result, 'lock-timeout-after-dangerous-statement')).toHaveLength(1);
  });
});

describe('autovacuum-disabled', () => {
  it.each([
    'ALTER TABLE events SET (autovacuum_enabled = false);',
    'ALTER TABLE events SET (autovacuum_enabled = off);',
    "ALTER TABLE events SET (autovacuum_enabled = 'false');",
    'ALTER TABLE events SET (autovacuum_enabled = 0);',
    'ALTER TABLE events SET (autovacuum_enabled = no);',
    'ALTER TABLE events SET (toast.autovacuum_enabled = off);',
    'ALTER TABLE events SET (fillfactor = 80, autovacuum_enabled = false);',
    'ALTER MATERIALIZED VIEW mv SET (autovacuum_enabled = false);',
  ])('flags %s with SHARE UPDATE EXCLUSIVE', async (sql) => {
    const [check] = checks(await run(sql), 'autovacuum-disabled');
    expect(check).toBeDefined();
    expect(check.risk).toBe(RiskLevel.MEDIUM);
    expect(check.lockMode).toBe(LockMode.SHARE_UPDATE_EXCLUSIVE);
  });

  it('flags CREATE TABLE ... WITH (autovacuum_enabled = false) even on a new table', async () => {
    const [check] = checks(await run('CREATE TABLE events2 (id bigint) WITH (autovacuum_enabled = false);'), 'autovacuum-disabled');
    expect(check).toBeDefined();
    expect(check.risk).toBe(RiskLevel.MEDIUM);
  });

  it.each([
    'ALTER TABLE events SET (autovacuum_enabled = true);',
    'ALTER TABLE events SET (autovacuum_enabled = on);',
    'ALTER TABLE events SET (autovacuum_enabled);',
    'ALTER TABLE events SET (autovacuum_vacuum_scale_factor = 0.01);',
    'ALTER TABLE events RESET (autovacuum_enabled);',
    'ALTER TABLE events SET (fillfactor = 80);',
    'CREATE TABLE events2 (id bigint) WITH (fillfactor = 80);',
    'CREATE TABLE events3 (id bigint) WITH (autovacuum_enabled = true);',
  ])('does not flag %s', async (sql) => {
    expect(checks(await run(sql), 'autovacuum-disabled')).toHaveLength(0);
  });
});

describe('security-definer-search-path', () => {
  const body = "AS $$ SELECT 'x' $$";

  it('flags SECURITY DEFINER with no search_path as MEDIUM', async () => {
    const [check] = checks(await run(`CREATE FUNCTION get_secret() RETURNS text LANGUAGE sql SECURITY DEFINER ${body};`), 'security-definer-search-path');
    expect(check).toBeDefined();
    expect(check.risk).toBe(RiskLevel.MEDIUM);
    expect(check.lockMode).toBe(LockMode.ACCESS_SHARE);
    expect(check.message).toContain('not a lock issue');
  });

  it('flags procedures and CREATE OR REPLACE', async () => {
    const proc = await run(`CREATE PROCEDURE p() LANGUAGE sql SECURITY DEFINER ${body};`);
    expect(checks(proc, 'security-definer-search-path')).toHaveLength(1);
    const replace = await run(`CREATE OR REPLACE FUNCTION f() RETURNS text EXTERNAL SECURITY DEFINER LANGUAGE sql ${body};`);
    expect(checks(replace, 'security-definer-search-path')).toHaveLength(1);
  });

  it('treats SET search_path TO DEFAULT as not pinned', async () => {
    const result = await run(`CREATE FUNCTION f() RETURNS text SECURITY DEFINER SET search_path TO DEFAULT LANGUAGE sql ${body};`);
    expect(checks(result, 'security-definer-search-path')[0]?.risk).toBe(RiskLevel.MEDIUM);
  });

  it('gives a LOW advisory when search_path does not end in pg_temp', async () => {
    const [check] = checks(
      await run(`CREATE OR REPLACE FUNCTION f() RETURNS text LANGUAGE sql SECURITY DEFINER SET search_path = public ${body};`),
      'security-definer-search-path',
    );
    expect(check.risk).toBe(RiskLevel.LOW);
    expect(check.message).toContain('pg_temp');
  });

  // Runtime config docs (search_path): "If [pg_temp] is not listed in the path then it is searched
  // first (even before pg_catalog). However, the temporary schema is only searched for relation ...
  // and data type names." An empty path does not list it, so unqualified relation names in the
  // body can still be shadowed by a temporary table.
  it('gives a LOW advisory for an empty search_path, which still searches pg_temp first', async () => {
    for (const value of ["''", "TO ''"]) {
      const [check] = checks(
        await run(`CREATE FUNCTION f() RETURNS text LANGUAGE sql SECURITY DEFINER SET search_path ${value.startsWith('TO') ? '' : '= '}${value} ${body};`),
        'security-definer-search-path',
      );
      expect(check, value).toBeDefined();
      expect(check.risk).toBe(RiskLevel.LOW);
      expect(check.message).toContain('empty search_path');
      expect(check.message).toContain('pg_temp');
      expect(check.safeRewrite?.steps.join(' ')).toContain('SET search_path = pg_temp');
    }
  });

  it('gives a LOW advisory when pg_temp is first', async () => {
    const result = await run(`CREATE FUNCTION f() RETURNS text LANGUAGE sql SECURITY DEFINER SET search_path = pg_temp, public ${body};`);
    expect(checks(result, 'security-definer-search-path')[0]?.risk).toBe(RiskLevel.LOW);
  });

  it.each([
    `CREATE FUNCTION f() RETURNS text LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp ${body};`,
    `CREATE FUNCTION f() RETURNS text LANGUAGE sql SECURITY DEFINER SET search_path = 'pg_catalog, pg_temp' ${body};`,
    `CREATE FUNCTION f() RETURNS text LANGUAGE sql SECURITY DEFINER SET search_path = pg_temp ${body};`,
    `CREATE FUNCTION f() RETURNS text LANGUAGE sql SECURITY DEFINER SET search_path FROM CURRENT ${body};`,
    `CREATE FUNCTION f() RETURNS text LANGUAGE sql ${body};`,
    `CREATE FUNCTION f() RETURNS text LANGUAGE sql SECURITY INVOKER ${body};`,
  ])('does not flag %s', async (sql) => {
    expect(checks(await run(sql), 'security-definer-search-path')).toHaveLength(0);
  });

  it('still reports the function body as unanalyzable', async () => {
    const result = await run(`CREATE FUNCTION f() RETURNS text LANGUAGE sql SECURITY DEFINER ${body};`);
    expect(result.extractionWarnings?.some((w) => w.unanalyzable)).toBe(true);
  });
});

describe('identifier-too-long', () => {
  const name63 = 'a'.repeat(63);
  const name64 = 'a'.repeat(64);

  it('measures bytes, not characters', () => {
    const twoByte = 'é'.repeat(33);
    expect(twoByte.length).toBe(33);
    expect(Buffer.byteLength(twoByte, 'utf8')).toBe(66);
    const found = findOverlongIdentifiers(`CREATE TABLE ${twoByte} (id bigint)`);
    expect(found).toHaveLength(1);
    expect(found[0].bytes).toBe(66);
    expect(Buffer.byteLength(found[0].truncated, 'utf8')).toBeLessThanOrEqual(63);
  });

  it('fires on a 64-byte table name even though the parser already truncated it', async () => {
    expect(Buffer.byteLength(name64, 'utf8')).toBe(64);
    const [check] = checks(await run(`CREATE TABLE ${name64} (id bigint);`), 'identifier-too-long');
    expect(check).toBeDefined();
    expect(check.risk).toBe(RiskLevel.LOW);
    expect(check.lockMode).toBe(LockMode.ACCESS_SHARE);
    expect(check.message).toContain('64 bytes');
  });

  it('fires on a multi-byte name that is under 64 characters but over 63 bytes', async () => {
    const twoByte = 'é'.repeat(32);
    expect(Buffer.byteLength(twoByte, 'utf8')).toBe(64);
    const result = await run(`CREATE TABLE ${twoByte} (id bigint);`);
    expect(checks(result, 'identifier-too-long')).toHaveLength(1);
  });

  it('fires for index, column and constraint names and for quoted identifiers', async () => {
    const long = 'idx_orders_customer_id_created_at_status_total_amount_currency_extra_x';
    expect(Buffer.byteLength(long, 'utf8')).toBeGreaterThan(63);
    expect(checks(await run(`CREATE INDEX ${long} ON orders (customer_id);`), 'identifier-too-long')).toHaveLength(1);
    expect(checks(await run(`ALTER TABLE orders ADD COLUMN ${long} text;`), 'identifier-too-long')).toHaveLength(1);
    expect(checks(await run(`ALTER TABLE orders ADD CONSTRAINT ${long} CHECK (id > 0) NOT VALID;`), 'identifier-too-long')).toHaveLength(1);
    expect(checks(await run(`ALTER TABLE orders RENAME COLUMN a TO "${long}";`), 'identifier-too-long')).toHaveLength(1);
  });

  it('does not fire at exactly 63 bytes', async () => {
    expect(Buffer.byteLength(name63, 'utf8')).toBe(63);
    expect(checks(await run(`CREATE TABLE ${name63} (id bigint);`), 'identifier-too-long')).toHaveLength(0);
    expect(findOverlongIdentifiers(`CREATE TABLE "${name63}" (id bigint)`)).toHaveLength(0);
  });

  it('ignores long text in literals, comments, dollar quotes and numbers', async () => {
    const sql = `-- ${name64}
/* ${name64} /* nested ${name64} */ ${name64} */
COMMENT ON TABLE users IS '${name64}';
SELECT E'${name64}\\'${name64}', U&'${name64}', 0x${'F'.repeat(70)};
SELECT $q$ ${name64} $q$, $$ ${name64} $$;`;
    expect(findOverlongIdentifiers(sql)).toHaveLength(0);
    expect(checks(await run(sql), 'identifier-too-long')).toHaveLength(0);
  });

  it('reports each distinct identifier once per statement', () => {
    const found = findOverlongIdentifiers(`ALTER TABLE ${name64} ADD COLUMN ${name64}x text, ADD COLUMN ${name64}x int`);
    expect(found.map((f) => f.text)).toEqual([name64, `${name64}x`]);
  });
});

describe('MERGE coverage', () => {
  it('flags MERGE ... WHEN MATCHED THEN DELETE with an always-true ON as delete-without-where', async () => {
    const result = await run('MERGE INTO t USING s ON true WHEN MATCHED THEN DELETE;');
    const [check] = checks(result, 'delete-without-where');
    expect(check).toBeDefined();
    expect(check.risk).toBe(RiskLevel.HIGH);
    expect(check.lockMode).toBe(LockMode.ROW_EXCLUSIVE);
    expect(check.tableName).toBe('t');

    const one = await run('MERGE INTO t USING s ON 1 = 1 WHEN MATCHED THEN DELETE;');
    expect(checks(one, 'delete-without-where')).toHaveLength(1);
  });

  it.each([
    'MERGE INTO t USING s ON t.id = s.id WHEN MATCHED THEN DELETE;',
    'MERGE INTO t USING s ON true WHEN MATCHED AND s.gone THEN DELETE;',
    'MERGE INTO t USING s ON true WHEN MATCHED AND s.keep THEN UPDATE SET a = 1 WHEN MATCHED THEN DELETE;',
    'MERGE INTO t USING s ON true WHEN NOT MATCHED THEN INSERT (id) VALUES (s.id);',
    'MERGE INTO t USING s ON true WHEN MATCHED THEN DO NOTHING;',
  ])('does not flag %s', async (sql) => {
    const result = await run(sql);
    expect(checks(result, 'delete-without-where')).toHaveLength(0);
    expect(violations(result, 'update-in-migration')).toHaveLength(0);
  });

  it('flags an unconditional MERGE UPDATE with an always-true ON as update-in-migration', async () => {
    const result = await run('MERGE INTO t USING s ON true WHEN MATCHED THEN UPDATE SET a = 1;');
    expect(violations(result, 'update-in-migration')).toHaveLength(1);
  });

  it('keeps a joined MERGE UPDATE quiet, like UPDATE ... FROM', async () => {
    const result = await run('MERGE INTO t USING s ON t.id = s.id WHEN MATCHED THEN UPDATE SET a = s.a;');
    expect(violations(result, 'update-in-migration')).toHaveLength(0);
  });

  it('honors disabling the delete-without-where rule', async () => {
    const result = await run('MERGE INTO t USING s ON true WHEN MATCHED THEN DELETE;', { rules: { disable: ['delete-without-where'] } });
    expect(checks(result, 'delete-without-where')).toHaveLength(0);
  });
});

describe('merge-alter-table', () => {
  it('fires on two consecutive SET NOT NULL statements for one table', async () => {
    const result = await run(`ALTER TABLE users ALTER COLUMN a SET NOT NULL;
ALTER TABLE users ALTER COLUMN b SET NOT NULL;`);
    const found = checks(result, 'merge-alter-table');
    expect(found).toHaveLength(1);
    expect(found[0].risk).toBe(RiskLevel.LOW);
    expect(found[0].message).toContain('ALTER COLUMN a SET NOT NULL');
  });

  // tablecmds.c ATExecSetNotNull(): PG12+ skips the phase 3 scan when a validated CHECK proves
  // the column non-null, and this rule cannot see that proof, so it must not claim a scan.
  it('words SET NOT NULL as a possible scan, not a certain one', async () => {
    const result = await run(`ALTER TABLE users ALTER COLUMN a SET NOT NULL;
ALTER TABLE users ALTER COLUMN b SET NOT NULL;`);
    const [found] = checks(result, 'merge-alter-table');
    expect(found.message).toContain('may scan');
    expect(found.message).toContain('unless a validated CHECK');
    expect(found.message).not.toContain('scans or rewrites the table separately');
  });

  it('keeps the definite wording for type changes', async () => {
    const result = await run(`ALTER TABLE users ALTER COLUMN a TYPE bigint;
ALTER TABLE users ALTER COLUMN b TYPE bigint;`);
    const [found] = checks(result, 'merge-alter-table');
    expect(found.message).toContain('scans or rewrites the table separately');
    expect(found.message).not.toContain('unless a validated CHECK');
  });

  it('fires on repeated type changes and validated CHECK adds, and across schema-less case differences only once', async () => {
    const types = await run(`ALTER TABLE users ALTER COLUMN a TYPE bigint;
ALTER TABLE users ALTER COLUMN b TYPE bigint;`);
    expect(checks(types, 'merge-alter-table')).toHaveLength(1);
    const mixed = await run(`ALTER TABLE users ADD CONSTRAINT c1 CHECK (a > 0);
ALTER TABLE users ALTER COLUMN b SET NOT NULL;`);
    expect(checks(mixed, 'merge-alter-table')).toHaveLength(1);
  });

  it('reports the third statement of a run too', async () => {
    const result = await run(`ALTER TABLE users ALTER COLUMN a SET NOT NULL;
ALTER TABLE users ALTER COLUMN b SET NOT NULL;
ALTER TABLE users ALTER COLUMN c SET NOT NULL;`);
    expect(checks(result, 'merge-alter-table')).toHaveLength(2);
  });

  it.each([
    ['already merged', 'ALTER TABLE users ALTER COLUMN a SET NOT NULL, ALTER COLUMN b SET NOT NULL;'],
    ['metadata-only adds', 'ALTER TABLE users ADD COLUMN a text;\nALTER TABLE users ADD COLUMN b text;'],
    ['different tables', 'ALTER TABLE users ALTER COLUMN a SET NOT NULL;\nALTER TABLE orders ALTER COLUMN a SET NOT NULL;'],
    ['one scanning statement', 'ALTER TABLE users ADD COLUMN a text;\nALTER TABLE users ALTER COLUMN b SET NOT NULL;'],
    ['NOT VALID then VALIDATE', 'ALTER TABLE users ADD CONSTRAINT c CHECK (a > 0) NOT VALID;\nALTER TABLE users VALIDATE CONSTRAINT c;'],
    ['two foreign keys (separate validations)', 'ALTER TABLE users ADD CONSTRAINT f1 FOREIGN KEY (a) REFERENCES t1 (id);\nALTER TABLE users ADD CONSTRAINT f2 FOREIGN KEY (b) REFERENCES t2 (id);'],
    ['two unique constraints (separate index builds)', 'ALTER TABLE users ADD CONSTRAINT u1 UNIQUE (a);\nALTER TABLE users ADD CONSTRAINT u2 UNIQUE (b);'],
  ])('does not fire for %s', async (_label, sql) => {
    expect(checks(await run(sql), 'merge-alter-table')).toHaveLength(0);
  });

  it('does not fire across an intervening statement such as a backfill', async () => {
    const result = await run(`ALTER TABLE users ALTER COLUMN a SET NOT NULL;
UPDATE users SET b = 1 WHERE b IS NULL;
ALTER TABLE users ALTER COLUMN b SET NOT NULL;`);
    expect(checks(result, 'merge-alter-table')).toHaveLength(0);
  });

  it('does not fire for a table created in the same migration', async () => {
    const result = await run(`CREATE TABLE fresh (a int, b int);
ALTER TABLE fresh ALTER COLUMN a SET NOT NULL;
ALTER TABLE fresh ALTER COLUMN b SET NOT NULL;`);
    expect(checks(result, 'merge-alter-table')).toHaveLength(0);
  });
});
