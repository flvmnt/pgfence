import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const distCliPath = path.join(process.cwd(), 'dist', 'index.js');
const srcCliPath = path.join(process.cwd(), 'src', 'index.ts');

interface CliRun {
  code: number;
  stdout: string;
  stderr: string;
}

function runCli(args: string[], cwd: string): Promise<CliRun> {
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

describe('governance features through the CLI', () => {
  let repo: string;

  beforeEach(async () => {
    repo = await realpath(await mkdtemp(path.join(tmpdir(), 'pgfence-cli-governance-')));
    await mkdir(path.join(repo, '.git'));
    await mkdir(path.join(repo, 'migrations'));
    await writeFile(path.join(repo, 'migrations', '001.sql'), `${TIMEOUTS}DROP TABLE old_stuff;\n`, 'utf8');
  });

  afterEach(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  it('writes a baseline, then passes CI on it and fails CI on a new finding', async () => {
    const write = await runCli(['analyze', '--ci', '--write-baseline', 'pgfence-baseline.json', 'migrations/001.sql'], repo);
    // Recording a baseline is the success case even though --ci would fail on the findings.
    expect(write.code).toBe(0);
    expect(write.stderr).toContain('wrote');
    const baseline = JSON.parse(await readFile(path.join(repo, 'pgfence-baseline.json'), 'utf8')) as { entries: unknown[] };
    expect(baseline.entries.length).toBeGreaterThan(0);

    const clean = await runCli(['analyze', '--ci', '--baseline', 'pgfence-baseline.json', 'migrations/001.sql'], repo);
    expect(clean.code).toBe(0);
    expect(clean.stdout).toContain('suppressed');
    expect(clean.stdout).toContain('by baseline pgfence-baseline.json');
    // The coverage line is still there.
    expect(clean.stdout).toMatch(/Analyzed \d+ SQL statements?\./);

    await writeFile(path.join(repo, 'migrations', '002.sql'), `${TIMEOUTS}DROP TABLE another;\n`, 'utf8');
    const dirty = await runCli(
      ['analyze', '--ci', '--baseline', 'pgfence-baseline.json', 'migrations/001.sql', 'migrations/002.sql'],
      repo,
    );
    expect(dirty.code).toBe(1);
  });

  it('reads the baseline from config and keeps machine output parseable with governance in JSON', async () => {
    await runCli(['analyze', '--write-baseline', 'pgfence-baseline.json', 'migrations/001.sql'], repo);
    await writeFile(path.join(repo, '.pgfence.json'), JSON.stringify({ baseline: 'pgfence-baseline.json' }), 'utf8');
    const run = await runCli(['analyze', '--ci', '--output', 'json', 'migrations/001.sql'], repo);
    expect(run.code).toBe(0);
    const report = JSON.parse(run.stdout) as {
      coverage: { analyzedStatements: number };
      governance: { suppressed: { total: number; baseline: number }; baseline: { stale: unknown[] } };
    };
    expect(report.coverage.analyzedStatements).toBeGreaterThan(0);
    expect(report.governance.suppressed.baseline).toBeGreaterThan(0);
    expect(report.governance.baseline.stale).toEqual([]);
  });

  it('refuses --baseline together with --write-baseline, and a missing baseline file', async () => {
    const both = await runCli(['analyze', '--baseline', 'a.json', '--write-baseline', 'b.json', 'migrations/001.sql'], repo);
    expect(both.code).toBe(2);
    expect(both.stderr).toContain('cannot be used together');
    const missing = await runCli(['analyze', '--baseline', 'nope.json', 'migrations/001.sql'], repo);
    expect(missing.code).toBe(2);
    expect(missing.stderr).toContain('Cannot read baseline file');
  });

  it('excludes files by config glob and says so; all excluded is a reported exit 0', async () => {
    await mkdir(path.join(repo, 'migrations', 'legacy'));
    await writeFile(path.join(repo, 'migrations', 'legacy', '000.sql'), 'DROP TABLE legacy_thing;\n', 'utf8');
    await writeFile(path.join(repo, '.pgfence.json'), JSON.stringify({ exclude: ['migrations/legacy/'] }), 'utf8');

    const partial = await runCli(['analyze', '--ci', 'migrations/001.sql', 'migrations/legacy/000.sql'], repo);
    expect(partial.stdout).toContain('1 file excluded by config "exclude"');
    expect(partial.stdout).toContain('migrations/legacy/000.sql');
    expect(partial.stdout).not.toContain('legacy_thing');

    const all = await runCli(['analyze', '--ci', 'migrations/legacy/000.sql'], repo);
    expect(all.code).toBe(0);
    expect(all.stderr).toContain('excluded by the config "exclude" patterns');
  });

  it('finds the config from a subdirectory of the repository and honors --config', async () => {
    await writeFile(path.join(repo, '.pgfence.json'), JSON.stringify({ 'max-risk': 'critical' }), 'utf8');
    const sub = path.join(repo, 'migrations');
    const discovered = await runCli(['analyze', '--ci', '001.sql'], sub);
    // DROP TABLE is CRITICAL, which the discovered max-risk allows, and the timeouts are set.
    expect(discovered.code).toBe(0);

    await writeFile(path.join(repo, 'strict.json'), JSON.stringify({ 'max-risk': 'low' }), 'utf8');
    const explicit = await runCli(['analyze', '--ci', '--config', '../strict.json', '001.sql'], sub);
    expect(explicit.code).toBe(1);

    const missing = await runCli(['analyze', '--config', 'nope.toml', '001.sql'], sub);
    expect(missing.code).toBe(2);
    expect(missing.stderr).toContain('does not exist');
  });

  it('rejects an unknown rule ID in the rules table and lists the valid IDs', async () => {
    await writeFile(path.join(repo, '.pgfence.json'), JSON.stringify({ rules: { 'drop-tabel': 'off' } }), 'utf8');
    const run = await runCli(['analyze', 'migrations/001.sql'], repo);
    expect(run.code).toBe(2);
    expect(run.stderr).toContain('unknown rule ID "drop-tabel"');
    expect(run.stderr).toContain('Did you mean "drop-table"?');
    expect(run.stderr).toContain('Valid rule IDs:');
  });

  it('echoes severity overrides in the report so a switched-off rule is visible', async () => {
    await writeFile(path.join(repo, '.pgfence.json'), JSON.stringify({ rules: { 'drop-table': 'off', 'prefer-robust-drop-table': 'low' } }), 'utf8');
    const run = await runCli(['analyze', '--ci', 'migrations/001.sql'], repo);
    expect(run.code).toBe(0);
    expect(run.stdout).toContain('Rules switched off by config: drop-table');
    expect(run.stdout).toContain('prefer-robust-drop-table -> LOW');
  });

  it('--changed-since fails loudly on a bad ref and outside a repository, never analyzing nothing', async () => {
    const bad = await runCli(['analyze', '--changed-since', 'no-such-ref', 'migrations/001.sql'], repo);
    // The temp repo has an empty .git directory, so git itself is not a repository here.
    expect(bad.code).toBe(2);
    expect(bad.stderr).toMatch(/--changed-since requires a git repository|cannot compare against/);
  });
});
