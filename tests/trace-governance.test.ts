import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFile, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { formatGovernanceLines, hasGovernanceNotes } from '../src/governance.js';
import type { GovernanceSummary } from '../src/governance.js';

const distCliPath = path.join(process.cwd(), 'dist', 'index.js');
const srcCliPath = path.join(process.cwd(), 'src', 'index.ts');

function runCli(args: string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
  const [command, base] = existsSync(distCliPath)
    ? [process.execPath, [distCliPath]]
    : ['npx', ['tsx', srcCliPath]];
  return new Promise((resolve) => {
    execFile(command, [...base, ...args], { cwd, timeout: 240_000, env: { ...process.env, NO_COLOR: '1' } }, (error, stdout, stderr) => {
      const code = error ? (typeof error.code === 'number' ? error.code : 1) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

/** trace needs a working Docker daemon and the default image already present (no pulls in tests). */
function dockerImageAvailable(image: string): boolean {
  try {
    return spawnSync('docker', ['image', 'inspect', image], { stdio: 'ignore', timeout: 15_000 }).status === 0;
  } catch {
    return false;
  }
}

const TRACE_IMAGE = 'postgres:17-alpine';
const canTrace = dockerImageAvailable(TRACE_IMAGE);

const emptySummary = (): GovernanceSummary => ({
  suppressed: { total: 0, inlineIgnore: 0, fileIgnore: 0, baseline: 0 },
  reportedFindings: 0,
  ignoreDiagnostics: [],
  excluded: [],
  severityOverrides: { off: [], changed: {} },
  assumeInTransaction: false,
});

describe('governance notes for options trace does not apply', () => {
  it('says so when config exclude or baseline are set but trace ignores them', () => {
    const summary = { ...emptySummary(), notApplied: ['exclude', 'baseline'] };
    expect(hasGovernanceNotes(summary)).toBe(true);
    const text = formatGovernanceLines(summary).join('\n');
    expect(text).toContain('not applied by trace');
    expect(text).toContain('exclude');
    expect(text).toContain('baseline');
  });

  it('stays quiet when nothing is set', () => {
    expect(hasGovernanceNotes(emptySummary())).toBe(false);
  });
});

describe.skipIf(!canTrace)('trace reports the governance summary like analyze', () => {
  let repo: string;
  const MIGRATION = `SET lock_timeout = '2s';
SET statement_timeout = '5s';
CREATE TABLE users (id int, email text);
CREATE INDEX idx_a ON users (email);
`;

  beforeEach(async () => {
    repo = await realpath(await mkdtemp(path.join(tmpdir(), 'pgfence-trace-gov-')));
    await mkdir(path.join(repo, '.git'));
    await writeFile(path.join(repo, 'm.sql'), MIGRATION, 'utf8');
    await writeFile(
      path.join(repo, '.pgfence.json'),
      JSON.stringify({ rules: { 'create-index-not-concurrent': 'off' }, exclude: ['legacy/**'] }),
      'utf8',
    );
  });

  afterEach(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  it('prints the notes on stdout for the cli format', async () => {
    const run = await runCli(['trace', 'm.sql'], repo);
    expect(run.stdout).toContain('Rules switched off by config: create-index-not-concurrent');
    expect(run.stdout).toContain('not applied by trace');
  }, 240_000);

  it('adds a governance key to the json report', async () => {
    const run = await runCli(['trace', '--output', 'json', 'm.sql'], repo);
    const report = JSON.parse(run.stdout) as { governance?: { severityOverrides: { off: string[] }; notApplied?: string[] } };
    expect(report.governance?.severityOverrides.off).toEqual(['create-index-not-concurrent']);
    expect(report.governance?.notApplied).toEqual(['exclude']);
  }, 240_000);

  it('keeps stdout byte-clean for sarif and puts the notes on stderr', async () => {
    const run = await runCli(['trace', '--output', 'sarif', 'm.sql'], repo);
    expect(() => JSON.parse(run.stdout)).not.toThrow();
    expect(run.stderr).toContain('Rules switched off by config: create-index-not-concurrent');
  }, 240_000);
});
