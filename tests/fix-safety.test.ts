import { describe, expect, it } from 'vitest';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { analyze } from '../src/analyzer.js';
import { applyFixesToFile } from '../src/fix/index.js';
import type { FileFixReport } from '../src/fix/index.js';
import { HEADER, config, useTempDirs, writeTemp } from './helpers/accuracy.js';

useTempDirs();

async function fix(sql: string, split = false): Promise<{ text: string; report: FileFixReport; file: string }> {
  const [file] = await writeTemp([sql]);
  const [result] = await analyze([file], config);
  const report = await applyFixesToFile(file, result, config, { split });
  return { text: await readFile(file, 'utf8'), report, file };
}

describe('--fix never damages the file', () => {
  it.each([
    ['goose', '-- +goose Up', '-- +goose Down'],
    ['dbmate', '-- migrate:up', '-- migrate:down'],
    ['sql-migrate', '-- +migrate Up', '-- +migrate Down'],
  ])('never drops the rollback section of a %s file', async (_runner, up, down) => {
    const rollback = `${down}\nDROP INDEX i;\nALTER TABLE users ADD COLUMN age int; -- put it back\n`;
    const { text } = await fix(`${up}\nCREATE INDEX i ON users (email);\nALTER TABLE users DROP COLUMN age;\n${rollback}`);
    expect(text).toContain("SET lock_timeout = '2s';");
    expect(text.endsWith(rollback)).toBe(true);
    expect(text.split(down)).toHaveLength(2);
    expect(text.startsWith(up)).toBe(true);
  });

  it.each([
    'CREATE INDEX i ON users (email);\n',
    'CREATE INDEX CONCURRENTLY i ON users (email);\nALTER TABLE users DROP COLUMN age;\n',
  ])('adds no short timeout in front of a concurrent build: %s', async (sql) => {
    const { text } = await fix(sql);
    expect(text).toContain('CREATE INDEX CONCURRENTLY i ON users (email);');
    expect(text).not.toContain('SET lock_timeout');
    expect(text).not.toContain('SET statement_timeout');
  });

  it('keeps the goose Down section and its line endings', async () => {
    const down = '-- +goose Down\nDROP INDEX i;\nDROP TABLE keep_me;\n';
    const { text } = await fix(`-- +goose NO TRANSACTION\n-- +goose Up\nCREATE INDEX i ON users (email);\n${down}`);
    expect(text.endsWith(down)).toBe(true);
    expect(text).toContain('CREATE INDEX CONCURRENTLY i ON users (email);');
    expect(text.indexOf('-- +goose Up')).toBeLessThan(text.indexOf('SET idle_in_transaction_session_timeout'));
  });

  it('does not add CONCURRENTLY where the runner opens a transaction', async () => {
    const { text, report } = await fix('-- +goose Up\nCREATE INDEX i ON users (email);\n-- +goose Down\nDROP INDEX i;\n');
    expect(text).not.toContain('CONCURRENTLY');
    expect(report.tier1.find((f) => f.ruleId === 'create-index-not-concurrent')?.status).toBe('skipped');
  });

  it('leaves a comment before the semicolon where it is', async () => {
    const { text } = await fix(`${HEADER}CREATE INDEX i ON users (email) -- for login\n;\nSELECT 1;\n`);
    expect(text).toBe(`${HEADER}CREATE INDEX CONCURRENTLY i ON users (email) -- for login\n;\nSELECT 1;\n`);
  });

  it('does not claim a fix it did not make', async () => {
    const sql = `${HEADER}CREATE UNIQUE /* why */ INDEX i ON users (email);\n`;
    const { text, report } = await fix(sql);
    expect(text).toBe(sql);
    expect(report.modified).toBe(false);
    expect(report.tier1.every((f) => f.status === 'skipped')).toBe(true);
  });

  it('keeps a byte order mark', async () => {
    const { text } = await fix(`\uFEFF${HEADER}CREATE INDEX i ON users (email);\n`);
    expect(text.charCodeAt(0)).toBe(0xfeff);
  });
});

describe('--split', () => {
  const generated = async (file: string, part: string): Promise<string> => {
    const name = (await readdir(path.dirname(file))).find((entry) => entry.includes(part));
    if (!name) throw new Error(`no ${part} file`);
    return readFile(path.join(path.dirname(file), name), 'utf8');
  };

  it('cuts the statement at the right place after non-ASCII text', async () => {
    const { file } = await fix(`${HEADER}ALTER TABLE "comenzi_șterse_ăîâ" ADD COLUMN stare text NOT NULL;\n`, true);
    expect(await generated(file, '1-expand')).toContain('ALTER TABLE "comenzi_șterse_ăîâ" ADD COLUMN IF NOT EXISTS stare text;');
  });

  it('refuses UNIQUE ... WITHOUT OVERLAPS', async () => {
    const { report } = await fix(`${HEADER}ALTER TABLE r ADD CONSTRAINT u UNIQUE (room, during WITHOUT OVERLAPS);\n`, true);
    expect(report.tier2[0].status).toBe('skipped');
    expect(report.tier2[0].reason).toContain('WITHOUT OVERLAPS');
  });
});

describe('--fix and a rollback section', () => {
  it('keeps the Down section when the last Up statement has no semicolon', async () => {
    const down = '-- migrate:down\nDROP INDEX i;\nDROP TABLE x;\n';
    const { text } = await fix(`-- migrate:up transaction:false\nCREATE INDEX i ON users (email)\n${down}`);
    expect(text.endsWith(down)).toBe(true);
    expect(text).toContain('CREATE INDEX CONCURRENTLY i ON users (email)');
  });
});
