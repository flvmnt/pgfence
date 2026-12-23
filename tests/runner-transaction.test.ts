import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { analyze } from '../src/analyzer.js';
import { analyzeText } from '../src/lsp/analyze-text.js';
import type { PolicyViolation } from '../src/types.js';
import { config } from './helpers/accuracy.js';

const BUILD = 'CREATE INDEX CONCURRENTLY i ON users (email);';
const DROP = 'DROP INDEX CONCURRENTLY IF EXISTS i;';
const dirs: string[] = [];

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

/** The same result from the command line and from the editor. */
async function run(folder: string, sql: string, prismaVersion?: string): Promise<PolicyViolation[]> {
  const root = await mkdtemp(path.join(tmpdir(), 'pgfence-runner-'));
  dirs.push(root);
  const file = path.join(root, folder, 'migration.sql');
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, sql);
  const settings = { ...config, format: 'auto' as const, prismaVersion };
  const [cli] = await analyze([file], settings);
  const editor = await analyzeText({ content: sql, filePath: file, config: settings });
  expect(editor.policyViolations.map((v) => v.ruleId)).toEqual(cli.policyViolations.map((v) => v.ruleId));
  return cli.policyViolations;
}

const failures = async (...args: Parameters<typeof run>): Promise<PolicyViolation[]> =>
  (await run(...args)).filter((v) => v.ruleId === 'concurrent-in-transaction');

describe('Prisma', () => {
  const PRISMA = 'prisma/migrations/1_x';

  it.each(['6.19.3', '7.3.0'])('reports CONCURRENTLY next to a SET on %s', async (version) => {
    const [violation, ...rest] = await failures(PRISMA, `SET lock_timeout = 0;\n${BUILD}`, version);
    expect(rest).toEqual([]);
    expect(violation.severity).toBe('error');
    expect(violation.message).toContain('Prisma before 7.4');
    expect(violation.suggestion).toContain('not even a SET');
  });

  it.each(['7.4.0', '7.10.1', undefined])('accepts the same file on %s', async (version) => {
    expect(await failures(PRISMA, `SET lock_timeout = 0;\n${BUILD}`, version)).toEqual([]);
  });

  it.each(['6.19.3', '7.10.1', undefined])('reports DROP and CREATE in one file on %s', async (version) => {
    expect(await failures(PRISMA, `${DROP}\n${BUILD}`, version)).toHaveLength(2);
  });

  it.each(['6.19.3', '7.10.1', undefined])('has nothing to say about one statement on %s', async (version) => {
    expect(await run(PRISMA, `-- build it\n${BUILD}\n`, version)).toEqual([]);
    expect(await run(PRISMA, `${DROP}\n`, version)).toEqual([]);
  });

  it('knows that SET LOCAL does nothing from 7.4 on', async () => {
    const sql = "SET LOCAL lock_timeout = '2s';\nALTER TABLE users DROP COLUMN a;";
    const missing = async (version: string): Promise<boolean> =>
      (await run(PRISMA, sql, version)).some((v) => v.ruleId === 'missing-lock-timeout');
    expect(await missing('7.4.0')).toBe(true);
    expect(await missing('7.3.0')).toBe(false);
  });
});

describe('Drizzle', () => {
  it('reports CONCURRENTLY, also when it is alone in the file', async () => {
    const [violation] = await failures('drizzle', BUILD);
    expect(violation.message).toContain('Drizzle runs all pending migrations in one transaction');
    expect(violation.suggestion).toContain('psql');
  });

  it('says nothing about a plain SQL folder', async () => {
    expect(await failures('migrations', `SELECT 1;\n${BUILD}`)).toEqual([]);
  });
});
