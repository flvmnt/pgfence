import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { selectFiles } from '../src/file-selection.js';

const execFileAsync = promisify(execFile);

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

describe('--changed-since only trusts git for files it can vouch for', () => {
  let repo: string;

  async function git(...args: string[]): Promise<void> {
    await execFileAsync('git', args, { cwd: repo });
  }

  beforeEach(async () => {
    repo = await realpath(await mkdtemp(path.join(tmpdir(), 'pgfence-changed-vouch-')));
    await git('init', '-q', '-b', 'main');
    await mkdir(path.join(repo, 'migrations'));
    await writeFile(path.join(repo, 'migrations', '001.sql'), 'SELECT 1;\n', 'utf8');
    await writeFile(path.join(repo, '.gitignore'), 'gen/\n', 'utf8');
    await git('add', '-A');
    await git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', 'base');
    await git('branch', 'base-ref');
  });

  afterEach(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  it('still drops a tracked file that is unmodified versus the ref', async () => {
    const selection = await selectFiles(['migrations/001.sql'], {}, { changedSince: 'base-ref', cwd: repo });
    expect(selection.files).toEqual([]);
  });

  it('analyzes a gitignored file, because git cannot say it is unchanged', async () => {
    await mkdir(path.join(repo, 'gen'));
    await writeFile(path.join(repo, 'gen', '005.sql'), 'DROP TABLE t;\n', 'utf8');
    const selection = await selectFiles(
      ['migrations/001.sql', 'gen/005.sql'],
      {},
      { changedSince: 'base-ref', cwd: repo },
    );
    expect(selection.files).toEqual(['gen/005.sql']);
  });

  it('keeps a nonexistent path so the run fails the way it does without the flag', async () => {
    const selection = await selectFiles(['migrations/missing.sql'], {}, { changedSince: 'base-ref', cwd: repo });
    expect(selection.files).toEqual(['migrations/missing.sql']);
  });

  it('analyzes a file outside the repository', async () => {
    const outside = await realpath(await mkdtemp(path.join(tmpdir(), 'pgfence-outside-')));
    try {
      const file = path.join(outside, 'x.sql');
      await writeFile(file, 'DROP TABLE t;\n', 'utf8');
      const selection = await selectFiles([file], {}, { changedSince: 'base-ref', cwd: repo });
      expect(selection.files).toEqual([file]);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it('analyzes a tracked file that was deleted from the working tree', async () => {
    await rm(path.join(repo, 'migrations', '001.sql'));
    const selection = await selectFiles(['migrations/001.sql'], {}, { changedSince: 'base-ref', cwd: repo });
    expect(selection.files).toEqual(['migrations/001.sql']);
  });

  it('exits 2 for a missing path with the flag, like without it', async () => {
    const without = await runCli(['analyze', 'migrations/missing.sql'], repo);
    const withFlag = await runCli(['analyze', '--changed-since', 'base-ref', 'migrations/missing.sql'], repo);
    expect(without.code).toBe(2);
    expect(withFlag.code).toBe(without.code);
  });

  it('fails CI on a dangerous gitignored file instead of reporting nothing changed', async () => {
    await mkdir(path.join(repo, 'gen'));
    await writeFile(path.join(repo, 'gen', '005.sql'), 'DROP TABLE t;\n', 'utf8');
    const run = await runCli(['analyze', '--ci', '--changed-since', 'base-ref', 'gen/005.sql'], repo);
    expect(run.stdout + run.stderr).not.toContain('Nothing to analyze');
    expect(run.code).toBe(1);
  });

  it('refuses --write-baseline together with --changed-since, which would record a partial baseline', async () => {
    const run = await runCli(
      ['analyze', '--changed-since', 'base-ref', '--write-baseline', 'bl.json', 'migrations/001.sql'],
      repo,
    );
    expect(run.code).toBe(2);
    expect(run.stderr).toContain('--write-baseline cannot be combined with --changed-since');
    expect(existsSync(path.join(repo, 'bl.json'))).toBe(false);
  });
});
