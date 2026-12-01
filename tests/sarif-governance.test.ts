import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const distCliPath = path.join(process.cwd(), 'dist', 'index.js');
const srcCliPath = path.join(process.cwd(), 'src', 'index.ts');

function runCli(args: string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
  const [command, base] = existsSync(distCliPath)
    ? [process.execPath, [distCliPath]]
    : ['npx', ['tsx', srcCliPath]];
  return new Promise((resolve) => {
    execFile(command, [...base, ...args], { cwd, timeout: 120_000, env: { ...process.env, NO_COLOR: '1' } }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

const TIMEOUTS = `SET lock_timeout = '2s';
SET statement_timeout = '5min';
SET application_name = 'x';
SET idle_in_transaction_session_timeout = '30s';
`;

interface SarifRun {
  runs: Array<{
    properties: {
      coverageSummary: unknown;
      governance?: {
        severityOverrides: { off: string[] };
        excluded: Array<{ file: string; pattern: string }>;
        baseline?: { path: string };
        suppressed: { total: number; baseline: number };
      };
    };
  }>;
}

describe('SARIF carries the governance summary in the artifact', () => {
  let repo: string;

  beforeEach(async () => {
    repo = await realpath(await mkdtemp(path.join(tmpdir(), 'pgfence-sarif-gov-')));
    await mkdir(path.join(repo, '.git'));
    await mkdir(path.join(repo, 'migrations'));
    await mkdir(path.join(repo, 'legacy'));
    await writeFile(path.join(repo, 'migrations', '001.sql'), `${TIMEOUTS}DROP TABLE old_stuff;\nCREATE INDEX i ON t (c);\n`, 'utf8');
    await writeFile(path.join(repo, 'legacy', '000.sql'), 'DROP TABLE legacy;\n', 'utf8');
  });

  afterEach(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  it('records overrides, excludes and baselines in runs[0].properties.governance', async () => {
    const write = await runCli(['analyze', '--write-baseline', 'bl.json', 'migrations/001.sql'], repo);
    expect(write.code).toBe(0);
    await writeFile(
      path.join(repo, '.pgfence.json'),
      JSON.stringify({ rules: { 'create-index-not-concurrent': 'off' }, exclude: ['legacy/**'] }),
      'utf8',
    );

    const run = await runCli(
      ['analyze', '--output', 'sarif', '--baseline', 'bl.json', 'migrations/001.sql', 'legacy/000.sql'],
      repo,
    );
    const sarif = JSON.parse(run.stdout) as SarifRun;
    const properties = sarif.runs[0].properties;
    expect(properties.coverageSummary).toBeDefined();
    expect(properties.governance?.severityOverrides.off).toEqual(['create-index-not-concurrent']);
    expect(properties.governance?.excluded).toEqual([{ file: 'legacy/000.sql', pattern: 'legacy/**' }]);
    expect(properties.governance?.baseline?.path).toBe('bl.json');
    expect(properties.governance?.suppressed.baseline).toBeGreaterThan(0);
  });

  it('keeps the GitLab artifact a bare array and reports the notes on stderr', async () => {
    await writeFile(path.join(repo, '.pgfence.json'), JSON.stringify({ rules: { 'create-index-not-concurrent': 'off' } }), 'utf8');
    const run = await runCli(['analyze', '--output', 'gitlab', 'migrations/001.sql'], repo);
    expect(Array.isArray(JSON.parse(run.stdout))).toBe(true);
    expect(run.stderr).toContain('Rules switched off by config: create-index-not-concurrent');
  });

  it('omits the key when nothing was suppressed or skipped', async () => {
    const run = await runCli(['analyze', '--output', 'sarif', 'migrations/001.sql'], repo);
    const sarif = JSON.parse(run.stdout) as SarifRun;
    expect(sarif.runs[0].properties.governance).toBeUndefined();
  });
});
