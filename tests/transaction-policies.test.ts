import { describe, expect, it } from 'vitest';
import { analyze } from '../src/analyzer.js';
import { parseSQL } from '../src/parser.js';
import type { AnalysisResult, PolicyViolation } from '../src/types.js';
import { config, useTempDirs, writeTemp } from './helpers/accuracy.js';

useTempDirs();

async function run(sql: string, extra: Partial<typeof config> = {}): Promise<AnalysisResult> {
  const [file] = await writeTemp([sql]);
  const [result] = await analyze([file], { ...config, ...extra });
  return result;
}

const LOCK_RULES = ['missing-lock-timeout', 'lock-timeout-after-dangerous-statement'];
const lockViolations = (result: AnalysisResult): PolicyViolation[] =>
  result.policyViolations.filter((v) => LOCK_RULES.includes(v.ruleId));
const ids = (result: AnalysisResult): string[] => result.policyViolations.map((v) => v.ruleId);

const DROP = 'ALTER TABLE users DROP COLUMN a;';

describe('lock_timeout follows the session and the transaction', () => {
  it.each([
    ['set once, set again later', `SET lock_timeout = '2s';\n${DROP}\nSET lock_timeout = '1s';\n${DROP}`],
    ['set again with SET LOCAL', `SET LOCAL lock_timeout = '2s';\n${DROP}\nSET LOCAL lock_timeout = '1s';\n${DROP}`],
    ['reset after the work is done', `SET lock_timeout = '2s';\n${DROP}\nRESET lock_timeout;`],
    ['set through set_config', `SELECT set_config('lock_timeout', '2s', false);\n${DROP}`],
  ])('accepts it when %s', async (_name, sql) => {
    expect(lockViolations(await run(sql))).toEqual([]);
  });

  it.each([
    ['SET LOCAL ended with its transaction', `BEGIN;\nSET LOCAL lock_timeout = '2s';\nCOMMIT;\n${DROP}`],
    ['RESET came first', `SET lock_timeout = '2s';\nRESET ALL;\n${DROP}`],
    ['ROLLBACK took the SET back', `BEGIN;\nSET lock_timeout = '2s';\nROLLBACK;\n${DROP}`],
  ])('reports the unprotected statement when %s', async (_name, sql) => {
    const [violation] = lockViolations(await run(sql));
    expect(violation.ruleId).toBe('missing-lock-timeout');
    expect(violation.message).toContain('no longer in force');
    expect(violation.message).toContain('DROP COLUMN a');
  });

  it('still reports a SET that comes too late', async () => {
    expect(lockViolations(await run(`${DROP}\nSET lock_timeout = '2s';`)).map((v) => v.ruleId))
      .toEqual(['lock-timeout-after-dangerous-statement']);
  });
});

describe('timeout values', () => {
  it.each(["'2 seconds'", "'5 minutes'", "'2S'"])('reports %s, which PostgreSQL rejects', async (value) => {
    expect(ids(await run(`SET lock_timeout = ${value};`))).toContain('invalid-timeout-value');
  });

  it.each(["'2s'", "'1.5s'", "'500 ms'", '2000', "'1d'"])('accepts %s', async (value) => {
    expect(ids(await run(`SET lock_timeout = ${value};`))).not.toContain('invalid-timeout-value');
  });

  it('can be ignored inline', async () => {
    const result = await run("-- pgfence-ignore: lock-timeout-too-long\nSET lock_timeout = '1min';");
    expect(ids(result)).not.toContain('lock-timeout-too-long');
    expect(result.suppressed?.map((s) => s.ruleId)).toContain('lock-timeout-too-long');
  });
});

describe('transaction warnings', () => {
  it('skips locks on tables the same file creates', async () => {
    const result = await run(
      "SET lock_timeout = '2s';\nBEGIN;\nCREATE TABLE a (id int PRIMARY KEY);\nCREATE TABLE b (id int PRIMARY KEY);\n" +
      'ALTER TABLE a ADD CONSTRAINT a_c CHECK (id > 0);\nALTER TABLE b ADD CONSTRAINT b_c CHECK (id > 0);\nCOMMIT;',
    );
    expect(ids(result)).not.toContain('wide-lock-window');
    expect(ids(result)).not.toContain('statement-after-access-exclusive');
  });

  it('does not count renaming a role or an index as ACCESS EXCLUSIVE', async () => {
    const result = await run("SET lock_timeout = '2s';\nBEGIN;\nALTER ROLE a RENAME TO b;\nALTER INDEX i RENAME TO j;\nCOMMIT;");
    expect(ids(result)).not.toContain('statement-after-access-exclusive');
  });
});

describe('lock-held-across-long-operation', () => {
  const held = async (sql: string): Promise<number> =>
    (await run(`BEGIN;\n${sql}\nCOMMIT;`)).checks.filter((c) => c.ruleId === 'lock-held-across-long-operation').length;

  it('does not confuse tables of the same name in two schemas', async () => {
    expect(await held('CREATE TABLE audit.users (id int PRIMARY KEY);\nALTER TABLE app.users DROP COLUMN a;\nUPDATE app.orders SET x = 1 WHERE y = 2;')).toBe(1);
  });

  it('does not take CREATE TABLE IF NOT EXISTS as proof that the table is new', async () => {
    expect(await held('CREATE TABLE IF NOT EXISTS users (id int PRIMARY KEY);\nALTER TABLE users DROP COLUMN a;\nUPDATE orders SET x = 1 WHERE y = 2;')).toBe(1);
  });
});

describe('parser', () => {
  it('starts a statement after empty ones', async () => {
    expect((await parseSQL('SELECT 1;;\n;SELECT 2;')).map((s) => s.sql)).toEqual(['SELECT 1', 'SELECT 2']);
  });

  it('keeps offsets right after non-ASCII text', async () => {
    const sql = "SELECT 'ăîș 🦩';\nSELECT 2;\nSELECT 'ț';";
    for (const stmt of await parseSQL(sql)) expect(sql.slice(stmt.startOffset, stmt.endOffset).trim()).toBe(stmt.sql);
  });

  it('handles thousands of statements without slowing down quadratically', async () => {
    const statements = await parseSQL("INSERT INTO t VALUES (1, 'ă');\n".repeat(20_000));
    expect(statements).toHaveLength(20_000);
  }, 10_000);
});
