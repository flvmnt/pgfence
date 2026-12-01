import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadBaselineFile } from '../src/baseline.js';
import { fingerprintFindings } from '../src/fingerprint.js';
import { fingerprintChecks } from '../src/reporters/findings.js';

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

interface JsonFinding {
  fingerprint: string;
}
interface JsonReport {
  results: Array<{ checks: JsonFinding[]; policyViolations: JsonFinding[] }>;
}

describe('one fingerprint for baselines and reporters', () => {
  let repo: string;

  beforeEach(async () => {
    repo = await realpath(await mkdtemp(path.join(tmpdir(), 'pgfence-fingerprint-')));
    await mkdir(path.join(repo, '.git'));
    await mkdir(path.join(repo, 'migrations'));
    // No timeouts set, so policy violations exist too; a repeated statement exercises occurrence counting.
    await writeFile(
      path.join(repo, 'migrations', '001.sql'),
      'DROP TABLE old_stuff;\nCREATE INDEX i ON t (c);\nDROP TABLE old_stuff;\n',
      'utf8',
    );
  });

  afterEach(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  it('writes baseline entries equal to the JSON fingerprints of the same run', async () => {
    const json = await runCli(['analyze', '--output', 'json', 'migrations/001.sql'], repo);
    const report = JSON.parse(json.stdout) as JsonReport;
    const reported = report.results.flatMap((r) => [...r.checks, ...r.policyViolations]).map((f) => f.fingerprint);
    expect(reported.length).toBeGreaterThan(3);

    const write = await runCli(['analyze', '--write-baseline', 'bl.json', 'migrations/001.sql'], repo);
    expect(write.code).toBe(0);
    const baseline = JSON.parse(await readFile(path.join(repo, 'bl.json'), 'utf8')) as { entries: Array<{ fingerprint: string }> };
    expect(baseline.entries.map((e) => e.fingerprint).sort()).toEqual([...reported].sort());
    expect(baseline.entries.every((e) => /^[0-9a-f]{64}$/.test(e.fingerprint))).toBe(true);
  });

  it('suppresses everything it recorded when the baseline is applied', async () => {
    await runCli(['analyze', '--write-baseline', 'bl.json', 'migrations/001.sql'], repo);
    const run = await runCli(['analyze', '--output', 'json', '--baseline', 'bl.json', 'migrations/001.sql'], repo);
    const report = JSON.parse(run.stdout) as JsonReport;
    expect(report.results.flatMap((r) => [...r.checks, ...r.policyViolations])).toEqual([]);
  });

  it('uses the same function for baselines and reporters', () => {
    const findings = [
      { ruleId: 'drop-table', statement: 'DROP TABLE t;' },
      { ruleId: 'drop-table', statement: '-- c\ndrop table t' },
    ];
    const fromBaseline = fingerprintFindings('migrations/001.sql', findings, process.cwd()).map((f) => f.fingerprint);
    const fromReporter = fingerprintChecks('migrations/001.sql', findings);
    expect(fromBaseline).toEqual(fromReporter);
  });

  it('rejects a baseline written in the old format with a regenerate hint', async () => {
    await writeFile(path.join(repo, 'old.json'), JSON.stringify({ version: 1, entries: [] }), 'utf8');
    await expect(loadBaselineFile('old.json', repo)).rejects.toThrow(/older pgfence build.*--write-baseline old\.json/s);
  });
});
