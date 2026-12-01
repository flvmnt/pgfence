import { describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { analyze } from '../../src/analyzer.js';
import { analyzeText } from '../../src/lsp/analyze-text.js';
import { RiskLevel } from '../../src/types.js';
import type { PgfenceConfig } from '../../src/types.js';

const config: PgfenceConfig = {
  format: 'auto',
  output: 'cli',
  minPostgresVersion: 14,
  maxAllowedRisk: RiskLevel.HIGH,
  requireLockTimeout: true,
  requireStatementTimeout: true,
};

const dirs: string[] = [];
afterEach(async () => {
  while (dirs.length > 0) {
    const dir = dirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function viaCli(content: string): Promise<{ checks: string[]; policies: string[] }> {
  const dir = await mkdtemp(path.join(tmpdir(), 'pgfence-file-ignore-'));
  dirs.push(dir);
  const file = path.join(dir, '001.sql');
  await writeFile(file, content, 'utf8');
  const [result] = await analyze([file], config);
  return {
    checks: result.checks.map((c) => c.ruleId),
    policies: result.policyViolations.map((p) => p.ruleId),
  };
}

async function viaLsp(content: string) {
  return analyzeText({ content, filePath: 'migrations/001.sql', config });
}

const INDEX = 'CREATE INDEX idx ON users (email);\n';

describe('pgfence-ignore-file in the editor (LSP) matches the CLI', () => {
  // Baselines are a CLI CI concept and are intentionally not applied in the editor.
  it('suppresses a named check rule', async () => {
    const content = `-- pgfence-ignore-file: create-index-not-concurrent\n${INDEX}`;
    const cli = await viaCli(content);
    const lsp = await viaLsp(content);
    expect(cli.checks).not.toContain('create-index-not-concurrent');
    expect(lsp.checks.map((c) => c.ruleId)).not.toContain('create-index-not-concurrent');
  });

  it('suppresses a named policy rule and keeps the policy source ranges aligned', async () => {
    const content = `-- pgfence-ignore-file: missing-lock-timeout\n${INDEX}`;
    const cli = await viaCli(content);
    const lsp = await viaLsp(content);
    expect(cli.policies).not.toContain('missing-lock-timeout');
    expect(lsp.policyViolations.map((p) => p.ruleId)).not.toContain('missing-lock-timeout');
    expect(lsp.policySourceRanges).toHaveLength(lsp.policyViolations.length);
    expect(lsp.sourceRanges).toHaveLength(lsp.checks.length);
  });

  it('a bare directive suppresses every check and policy finding', async () => {
    const content = `-- pgfence-ignore-file -- reason: generated\n${INDEX}`;
    const lsp = await viaLsp(content);
    const cli = await viaCli(content);
    expect(cli.checks).toEqual([]);
    expect(lsp.checks).toEqual([]);
    expect(lsp.policyViolations).toEqual([]);
    expect(lsp.sourceRanges).toEqual([]);
    expect(lsp.policySourceRanges).toEqual([]);
  });

  it('only suppresses the named rule, not others', async () => {
    const content = `-- pgfence-ignore-file: drop-table\n${INDEX}`;
    const lsp = await viaLsp(content);
    expect(lsp.checks.map((c) => c.ruleId)).toContain('create-index-not-concurrent');
  });

  it('an expired directive does not suppress anything', async () => {
    const content = `-- pgfence-ignore-file -- expires: 2000-01-01\n${INDEX}`;
    const lsp = await viaLsp(content);
    const cli = await viaCli(content);
    expect(cli.checks).toContain('create-index-not-concurrent');
    expect(lsp.checks.map((c) => c.ruleId)).toContain('create-index-not-concurrent');
  });

  it('never suppresses extraction warnings (UNKNOWN stays UNKNOWN)', async () => {
    const content = '-- pgfence-ignore-file\nDO $$ BEGIN PERFORM 1; END $$;\n';
    const lsp = await viaLsp(content);
    expect(lsp.extractionWarnings.some((w) => w.unanalyzable === true)).toBe(true);
  });
});
