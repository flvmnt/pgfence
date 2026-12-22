import { describe, expect, it } from 'vitest';
import { analyze } from '../src/analyzer.js';
import type { CheckResult } from '../src/types.js';
import { HEADER, checksFor, config, useTempDirs, writeTemp } from './helpers/accuracy.js';

useTempDirs();

function find(checks: CheckResult[], ruleId: string): CheckResult {
  const check = checks.find((c) => c.ruleId === ruleId);
  if (!check) throw new Error(`no ${ruleId} in: ${checks.map((c) => c.ruleId).join(', ') || 'nothing'}`);
  return check;
}

const recipe = (check: CheckResult): string => check.safeRewrite?.steps.join('\n') ?? '';

/**
 * Lock modes read from pg_locks on PostgreSQL 14 and 17 while each statement's transaction was open.
 */
describe('locks observed on a real server', () => {
  it.each([
    ['ALTER TABLE p OWNER TO t', 'brief-access-exclusive', 'ACCESS EXCLUSIVE', 'p'],
    ['ALTER TABLE p ALTER COLUMN b SET STORAGE EXTERNAL', 'brief-access-exclusive', 'ACCESS EXCLUSIVE', 'p'],
    ['ALTER TABLE p ALTER COLUMN b SET COMPRESSION pglz', 'brief-access-exclusive', 'ACCESS EXCLUSIVE', 'p'],
    ['ALTER TABLE p SET WITHOUT OIDS', 'brief-access-exclusive', 'ACCESS EXCLUSIVE', 'p'],
    ['ALTER TABLE p SET (user_catalog_table = true)', 'brief-access-exclusive', 'ACCESS EXCLUSIVE', 'p'],
    ['ALTER TABLE p REPLICA IDENTITY USING INDEX p_pkey', 'brief-access-exclusive', 'ACCESS EXCLUSIVE', 'p'],
    ['ALTER TABLE p DISABLE RULE rl', 'brief-access-exclusive', 'ACCESS EXCLUSIVE', 'p'],
    ['CREATE RULE r2 AS ON DELETE TO p DO INSTEAD NOTHING', 'brief-access-exclusive', 'ACCESS EXCLUSIVE', 'p'],
    ['DROP RULE rl ON app.p', 'brief-access-exclusive', 'ACCESS EXCLUSIVE', 'p'],
    ['CREATE OR REPLACE VIEW vw AS SELECT 1 AS a', 'brief-access-exclusive', 'ACCESS EXCLUSIVE', 'vw'],
    ['ALTER VIEW vw SET (security_barrier)', 'brief-access-exclusive', 'ACCESS EXCLUSIVE', 'vw'],
    ['CREATE TABLE np PARTITION OF part FOR VALUES FROM (30) TO (40)', 'create-table-partition-of', 'ACCESS EXCLUSIVE', 'part'],
    ['CREATE TABLE nt (id int PRIMARY KEY, pid int REFERENCES p (id))', 'create-table-foreign-key', 'SHARE ROW EXCLUSIVE', 'p'],
    ['CREATE TABLE nt (id int PRIMARY KEY, pid int, FOREIGN KEY (pid) REFERENCES p (id))', 'create-table-foreign-key', 'SHARE ROW EXCLUSIVE', 'p'],
    ['DROP TRIGGER trg ON app.users', 'drop-trigger', 'ACCESS EXCLUSIVE', 'users'],
    ['ALTER TABLE inhc INHERIT inhp', 'inherit', 'ACCESS EXCLUSIVE', 'inhc'],
  ])('%s', async (sql, ruleId, lockMode, tableName) => {
    const check = find(await checksFor(`${sql};`), ruleId);
    expect(check.lockMode).toBe(lockMode);
    expect(check.tableName).toBe(tableName);
  });

  it.each([
    'ALTER TABLE p ALTER COLUMN a SET STATISTICS 500',
    'ALTER TABLE p SET (fillfactor = 70)',
    'ALTER TABLE p CLUSTER ON p_a',
    'CREATE VIEW vw AS SELECT 1 AS a',
    'ALTER SEQUENCE sq RESTART',
  ])('reports no ACCESS EXCLUSIVE lock for %s', async (sql) => {
    const checks = await checksFor(`${sql};`);
    expect(checks.filter((c) => c.lockMode === 'ACCESS EXCLUSIVE')).toEqual([]);
  });

  it('reports DROP OWNED BY as destroying data', async () => {
    expect(find(await checksFor('DROP OWNED BY app;'), 'drop-owned').risk).toBe('CRITICAL');
  });

  it.each(['ALTER DOMAIN email SET NOT NULL', 'ALTER DOMAIN email VALIDATE CONSTRAINT ck'])('%s blocks writes', async (sql) => {
    const check = find(await checksFor(`${sql};`), 'alter-domain-validate');
    expect(check.blocks.writes).toBe(true);
    expect(check.blocks.reads).toBe(false);
  });

  it('does not say ALTER DOMAIN ... NOT VALID validates', async () => {
    const checks = await checksFor('ALTER DOMAIN email ADD CONSTRAINT ck CHECK (VALUE <> \'\') NOT VALID;');
    expect(checks.map((c) => c.ruleId)).not.toContain('ban-alter-domain-add-constraint');
  });
});

describe('locks a new table takes on existing ones', () => {
  it('says nothing about a reference to a table from the same file, or to itself', async () => {
    const checks = await checksFor(
      'CREATE TABLE a (id int PRIMARY KEY, parent int REFERENCES a (id));\nCREATE TABLE b (id int PRIMARY KEY, a_id int REFERENCES a (id));',
    );
    expect(checks.filter((c) => c.ruleId === 'create-table-foreign-key')).toEqual([]);
  });

  it('still reports it when the key is added by ALTER TABLE on the new table', async () => {
    const checks = await checksFor(
      'CREATE TABLE b (id int PRIMARY KEY, a_id int);\nALTER TABLE b ADD CONSTRAINT fk FOREIGN KEY (a_id) REFERENCES app.a (id);',
    );
    expect(find(checks, 'create-table-foreign-key').tableName).toBe('app.a');
  });
});

describe('REINDEX', () => {
  it('treats CONCURRENTLY false as a blocking rebuild', async () => {
    const check = find(await checksFor('REINDEX (CONCURRENTLY false) TABLE app."Users";'), 'reindex-non-concurrent');
    expect(check.blocks.reads).toBe(true);
    expect(recipe(check)).toContain('REINDEX TABLE CONCURRENTLY app."Users";');
  });

  it('does not offer CONCURRENTLY for system catalogs, which PostgreSQL rejects', async () => {
    expect(recipe(find(await checksFor('REINDEX SYSTEM app;'), 'reindex-non-concurrent'))).not.toContain('REINDEX SYSTEM CONCURRENTLY');
  });
});

describe('partitions', () => {
  it('reports ALTER INDEX ... ATTACH PARTITION as a catalog change', async () => {
    const check = find(await checksFor('ALTER INDEX parent_i ATTACH PARTITION child_i;'), 'attach-partition');
    expect(check.risk).toBe('LOW');
    expect(check.safeRewrite).toBeUndefined();
  });
});

describe('recipes keep schema, quoting and columns', () => {
  it.each([
    ['ALTER TABLE app."Orders" ADD CONSTRAINT "Fk" FOREIGN KEY ("userId") REFERENCES auth.users (id);', 'add-constraint-fk-no-not-valid',
      'ALTER TABLE app."Orders" ADD CONSTRAINT "Fk" FOREIGN KEY ("userId") REFERENCES auth.users (id) NOT VALID;'],
    ['REFRESH MATERIALIZED VIEW app."Mv";', 'refresh-matview-blocking', 'REFRESH MATERIALIZED VIEW CONCURRENTLY app."Mv";'],
    ['DROP TABLE app."Orders";', 'drop-table', 'DROP TABLE IF EXISTS app."Orders";'],
    ['DELETE FROM app."Orders";', 'delete-without-where', 'DELETE FROM app."Orders" WHERE ctid IN'],
    ['ALTER TABLE app.t DETACH PARTITION app.t_1;', 'detach-partition', 'app.t_1'],
    ['LOCK TABLE app.t;', 'lock-table', 'LOCK TABLE app.t IN'],
  ])('%s', async (sql, ruleId, expected) => {
    expect(recipe(find(await checksFor(sql), ruleId))).toContain(expected);
  });

  it('proves the columns NOT NULL before the primary key', async () => {
    const steps = recipe(find(await checksFor('ALTER TABLE t ADD CONSTRAINT t_pk PRIMARY KEY (a, b);'), 'add-pk-without-using-index'));
    expect(steps).toContain('ALTER TABLE t ALTER COLUMN a SET NOT NULL;');
    expect(steps).toContain('ALTER TABLE t ALTER COLUMN b SET NOT NULL;');
    expect(steps.indexOf('SET NOT NULL')).toBeLessThan(steps.indexOf('PRIMARY KEY USING INDEX'));
  });

  it('drops several indexes one by one, and never suggests CONCURRENTLY with CASCADE', async () => {
    expect(recipe(find(await checksFor('DROP INDEX app.a, b;'), 'drop-index-not-concurrent')))
      .toBe('DROP INDEX CONCURRENTLY IF EXISTS app.a;\nDROP INDEX CONCURRENTLY IF EXISTS b;');
    const cascade = (await checksFor('DROP INDEX a CASCADE;')).map(recipe).join('\n');
    expect(cascade).not.toMatch(/DROP INDEX CONCURRENTLY[^\n]*CASCADE;/);
  });
});

describe('ADD COLUMN', () => {
  it('reports serial as a rewrite of the table', async () => {
    const check = find(await checksFor('ALTER TABLE p ADD COLUMN z serial;'), 'add-column-non-constant-default');
    expect(check.risk).toBe('HIGH');
  });

  it.each(["current_setting('TimeZone')", "concat('a', 'b')", 'now()'])('does not report a rewrite for DEFAULT %s', async (value) => {
    const ids = (await checksFor(`ALTER TABLE p ADD COLUMN z text DEFAULT ${value};`)).map((c) => c.ruleId);
    expect(ids).not.toContain('add-column-non-constant-default');
  });

  it('knows DEFAULT NULL gives the existing rows nothing', async () => {
    const ids = (await checksFor('ALTER TABLE p ADD COLUMN z int NOT NULL DEFAULT NULL;')).map((c) => c.ruleId);
    expect(ids).toContain('add-column-not-null-no-default');
  });

  it('does not say NOT NULL fails on a generated column', async () => {
    const ids = (await checksFor('ALTER TABLE p ADD COLUMN z int GENERATED ALWAYS AS (a * 2) STORED NOT NULL;')).map((c) => c.ruleId);
    expect(ids).toContain('add-column-stored-generated');
    expect(ids).not.toContain('add-column-not-null-no-default');
  });
});

describe('statements inside other statements', () => {
  it.each([
    'WITH gone AS (DELETE FROM users RETURNING id) SELECT count(*) FROM gone;',
    'PREPARE wipe AS DELETE FROM users;',
    'EXPLAIN (ANALYZE) DELETE FROM users;',
  ])('finds the DELETE in %s', async (sql) => {
    expect(find(await checksFor(sql), 'delete-without-where').tableName).toBe('users');
  });

  it('leaves a plain EXPLAIN alone, it executes nothing', async () => {
    expect(await checksFor('EXPLAIN DELETE FROM users;')).toEqual([]);
  });

  it.each(['CALL refresh_everything();', 'EXECUTE wipe;'])('counts %s as not analyzed', async (sql) => {
    const [file] = await writeTemp([HEADER + sql]);
    const [result] = await analyze([file], config);
    expect(result.extractionWarnings?.filter((w) => w.unanalyzable)).toHaveLength(1);
  });
});

describe('suggestions keep every clause of the statement', () => {
  it('keeps the options of a foreign key', async () => {
    const checks = await checksFor('ALTER TABLE a ADD CONSTRAINT fk FOREIGN KEY (b_id) REFERENCES b (id) MATCH FULL ON DELETE CASCADE ON UPDATE SET NULL DEFERRABLE INITIALLY DEFERRED;');
    expect(recipe(find(checks, 'add-constraint-fk-no-not-valid'))).toContain(
      'REFERENCES b (id) MATCH FULL ON DELETE CASCADE ON UPDATE SET NULL DEFERRABLE INITIALLY DEFERRED NOT VALID;',
    );
  });

  it('keeps the options of a unique constraint', async () => {
    const steps = recipe(find(
      await checksFor('ALTER TABLE a ADD CONSTRAINT u UNIQUE NULLS NOT DISTINCT (x) INCLUDE (y) DEFERRABLE;'),
      'add-constraint-unique',
    ));
    expect(steps).toContain('CREATE UNIQUE INDEX CONCURRENTLY u_idx ON a (x) INCLUDE (y) NULLS NOT DISTINCT;');
    expect(steps).toContain('ADD CONSTRAINT u UNIQUE USING INDEX u_idx DEFERRABLE;');
  });

  it('sets the default for new rows when the default is volatile', async () => {
    const check = find(await checksFor('ALTER TABLE t ADD COLUMN k uuid DEFAULT gen_random_uuid();'), 'add-column-non-constant-default');
    expect(recipe(check)).toContain('ALTER TABLE t ALTER COLUMN k SET DEFAULT <default>;');
  });

  it('repeats the statement when only lock_timeout is added', async () => {
    expect(recipe(find(await checksFor('ALTER TABLE t OWNER TO app;'), 'brief-access-exclusive'))).toContain('ALTER TABLE t OWNER TO app;');
  });
});

describe('statements a second look found', () => {
  it('validates existing rows for DEFAULT NULL REFERENCES', async () => {
    const check = find(await checksFor('ALTER TABLE p ADD COLUMN z int DEFAULT NULL REFERENCES ch (id);'), 'add-column-inline-foreign-key');
    expect(check.risk).toBe('HIGH');
  });

  it('reports attaching a table that is in use to a new parent', async () => {
    const create = 'CREATE TABLE events_new (ts int) PARTITION BY RANGE (ts);\n';
    const check = find(
      await checksFor(`${create}ALTER TABLE events_new ATTACH PARTITION events FOR VALUES FROM (0) TO (10);`),
      'attach-partition',
    );
    expect(check.risk).toBe('HIGH');
  });

  it('keeps attaching a new, empty partition at LOW', async () => {
    const checks = await checksFor('CREATE TABLE m1 (LIKE m);\nALTER TABLE m ATTACH PARTITION m1 FOR VALUES FROM (0) TO (10);');
    expect(checks.filter((c) => c.ruleId === 'attach-partition').map((c) => c.risk)).toEqual(['LOW']);
  });

  it('reports ALTER ATTRIBUTE ... CASCADE, which changes typed tables', async () => {
    expect(find(await checksFor('ALTER TYPE cmp ALTER ATTRIBUTE a TYPE bigint CASCADE;'), 'alter-column-type').risk).toBe('HIGH');
  });

  it.each([
    'COPY (DELETE FROM users RETURNING *) TO STDOUT;',
    'CREATE TABLE old AS WITH d AS (DELETE FROM users RETURNING *) SELECT * FROM d;',
  ])('sees the DELETE inside %s', async (sql) => {
    find(await checksFor(sql), 'delete-without-where');
  });

  it('ignores a rule on a table created in the same file', async () => {
    const checks = await checksFor('CREATE TABLE t (id int PRIMARY KEY);\nCREATE RULE r AS ON DELETE TO t DO INSTEAD NOTHING;');
    expect(checks.map((c) => c.ruleId)).not.toContain('brief-access-exclusive');
  });
});
