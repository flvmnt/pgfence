import { describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { analyze } from '../src/analyzer.js';
import { extractDrizzleSQL } from '../src/extractors/drizzle.js';
import { analyzeText } from '../src/lsp/analyze-text.js';
import { RiskLevel } from '../src/types.js';
import type { PgfenceConfig } from '../src/types.js';

const config: PgfenceConfig = {
  format: 'drizzle',
  output: 'cli',
  minPostgresVersion: 14,
  maxAllowedRisk: RiskLevel.HIGH,
  requireLockTimeout: false,
  requireStatementTimeout: false,
};

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function writeMigration(content: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'pgfence-drizzle-parity-'));
  dirs.push(dir);
  const file = path.join(dir, '0001_init.sql');
  await writeFile(file, content, 'utf8');
  return file;
}

async function both(content: string) {
  const file = await writeMigration(content);
  const [cli] = await analyze([file], config);
  const lsp = await analyzeText({ content, filePath: file, config });
  return { cli, lsp };
}

const summary = (result: { checks: Array<{ ruleId: string }>; policyViolations: Array<{ ruleId: string }> }) => ({
  checks: result.checks.map((c) => c.ruleId),
  policies: result.policyViolations.map((p) => p.ruleId),
});

describe('Drizzle: CLI and editor extract the same SQL', () => {
  it('the CLI extractor keeps the source text and goes through the raw-SQL path', async () => {
    const file = await writeMigration('-- +goose Up\nSELECT 1;\n-- +goose Down\nDROP TABLE users;\n');
    const extraction = await extractDrizzleSQL(file);
    expect(extraction.sourceText).toContain('DROP TABLE users');
    expect(extraction.sql).not.toContain('DROP TABLE');
    expect(extraction.autoCommit).toBe(false);
  });

  it('the Down section is not analyzed as forward SQL in either path', async () => {
    const { cli, lsp } = await both('-- +goose Up\nSELECT 1;\n-- +goose Down\nDROP TABLE users;\n');
    expect(cli.checks.map((c) => c.ruleId)).not.toContain('drop-table');
    expect(summary(lsp)).toEqual(summary(cli));
  });

  it('a NO TRANSACTION marker lets CREATE INDEX CONCURRENTLY pass in both paths', async () => {
    const content = '-- +goose NO TRANSACTION\n-- +goose Up\nCREATE INDEX CONCURRENTLY idx ON users (email);\n-- +goose Down\nDROP INDEX idx;\n';
    const { cli, lsp } = await both(content);
    expect(cli.policyViolations.map((p) => p.ruleId)).not.toContain('concurrent-in-transaction');
    expect(summary(lsp)).toEqual(summary(cli));
  });

  it('the Up/Down split transaction marker still flags CONCURRENTLY inside a wrapped migration in both paths', async () => {
    const content = '-- +goose Up\nCREATE INDEX CONCURRENTLY idx ON users (email);\n-- +goose Down\nDROP INDEX idx;\n';
    const { cli, lsp } = await both(content);
    expect(summary(lsp)).toEqual(summary(cli));
  });

  it('check locations agree', async () => {
    const content = '-- header\n\n-- +goose Up\nALTER TABLE users ADD COLUMN a text NOT NULL;\n';
    const { cli, lsp } = await both(content);
    const cliCheck = cli.checks.find((c) => c.ruleId === 'add-column-not-null-no-default');
    expect(cliCheck?.location?.startLine).toBe(4);
    expect(lsp.checks.find((c) => c.ruleId === 'add-column-not-null-no-default')?.location).toEqual(cliCheck?.location);
  });
});
