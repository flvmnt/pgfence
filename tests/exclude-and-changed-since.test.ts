import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { createExcludeMatcher, globToRegExp } from '../src/glob.js';
import { changedFilesSince } from '../src/git-changes.js';
import { selectFiles } from '../src/file-selection.js';
import { loadProjectConfig } from '../src/config.js';

const execFileAsync = promisify(execFile);

describe('exclude globs', () => {
  const matcher = (patterns: string[]) => createExcludeMatcher(patterns, '/repo');
  const excluded = (patterns: string[], file: string) => matcher(patterns).match(file) !== null;

  it('matches * within one path segment only', () => {
    expect(excluded(['migrations/*.sql'], '/repo/migrations/001.sql')).toBe(true);
    expect(excluded(['migrations/*.sql'], '/repo/migrations/legacy/001.sql')).toBe(false);
  });

  it('matches ** across directories, including zero', () => {
    expect(excluded(['migrations/**/*.sql'], '/repo/migrations/001.sql')).toBe(true);
    expect(excluded(['migrations/**/*.sql'], '/repo/migrations/a/b/001.sql')).toBe(true);
    expect(excluded(['**/generated/**'], '/repo/db/generated/x.sql')).toBe(true);
    expect(excluded(['**/generated/**'], '/repo/db/other/x.sql')).toBe(false);
  });

  it('matches a pattern with no slash at any depth, like gitignore', () => {
    expect(excluded(['seed.sql'], '/repo/db/seed.sql')).toBe(true);
    expect(excluded(['seed.sql'], '/repo/seed.sql')).toBe(true);
    expect(excluded(['seed.sql'], '/repo/db/seed.sql.bak')).toBe(false);
  });

  it('excludes everything under a directory pattern, with or without a trailing slash', () => {
    expect(excluded(['migrations/legacy/'], '/repo/migrations/legacy/001.sql')).toBe(true);
    expect(excluded(['migrations/legacy'], '/repo/migrations/legacy/deep/001.sql')).toBe(true);
    expect(excluded(['migrations/legacy'], '/repo/migrations/legacy-ish/001.sql')).toBe(false);
  });

  it('supports ?, character classes and {a,b}', () => {
    expect(excluded(['00?.sql'], '/repo/001.sql')).toBe(true);
    expect(excluded(['00[12].sql'], '/repo/003.sql')).toBe(false);
    expect(excluded(['00[!1].sql'], '/repo/001.sql')).toBe(false);
    expect(excluded(['*.{sql,ts}'], '/repo/a.ts')).toBe(true);
    expect(excluded(['*.{sql,ts}'], '/repo/a.js')).toBe(false);
  });

  it('is relative to the config directory and reports which pattern matched', () => {
    expect(matcher(['migrations/old/**', 'x']).match('/repo/migrations/old/1.sql')).toBe('migrations/old/**');
    expect(excluded(['migrations/old/**'], '/elsewhere/migrations/old/1.sql')).toBe(false);
  });

  it('does not treat regex metacharacters in a pattern as regex', () => {
    expect(excluded(['a+b.sql'], '/repo/a+b.sql')).toBe(true);
    expect(excluded(['a+b.sql'], '/repo/aab.sql')).toBe(false);
    expect(excluded(['(x).sql'], '/repo/(x).sql')).toBe(true);
  });

  it('rejects an empty pattern', () => {
    expect(() => globToRegExp('  ')).toThrow('empty glob pattern');
  });

  it('is validated when the config loads', async () => {
    const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'pgfence-exclude-cfg-')));
    try {
      await writeFile(path.join(dir, '.pgfence.json'), JSON.stringify({ exclude: ['ok/**', ''] }), 'utf8');
      await expect(loadProjectConfig(dir)).rejects.toThrow('"exclude" must be an array of non-empty strings');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('file selection and --changed-since', () => {
  let repo: string;

  async function git(...args: string[]): Promise<string> {
    const { stdout } = await execFileAsync('git', args, { cwd: repo });
    return stdout.trim();
  }

  async function commitAll(message: string): Promise<void> {
    await git('add', '-A');
    await git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '-m', message);
  }

  beforeEach(async () => {
    repo = await realpath(await mkdtemp(path.join(tmpdir(), 'pgfence-changed-')));
    await git('init', '-q', '-b', 'main');
    await mkdir(path.join(repo, 'migrations'));
    await writeFile(path.join(repo, 'migrations', '001.sql'), 'SELECT 1;\n', 'utf8');
    await writeFile(path.join(repo, 'migrations', '002.sql'), 'SELECT 2;\n', 'utf8');
    await commitAll('base');
    await git('branch', 'base-ref');
  });

  afterEach(async () => {
    await rm(repo, { recursive: true, force: true });
  });

  it('includes committed, staged, unstaged and untracked files, and excludes deleted ones', async () => {
    await writeFile(path.join(repo, 'migrations', '003.sql'), 'SELECT 3;\n', 'utf8');
    await commitAll('add 003');
    await writeFile(path.join(repo, 'migrations', '002.sql'), 'SELECT 22;\n', 'utf8');
    await git('add', 'migrations/002.sql');
    await writeFile(path.join(repo, 'migrations', '001.sql'), 'SELECT 11;\n', 'utf8');
    await writeFile(path.join(repo, 'migrations', '004.sql'), 'SELECT 4;\n', 'utf8');
    await rm(path.join(repo, 'migrations', '003.sql'));

    const changed = await changedFilesSince('base-ref', repo);
    const names = [...changed].map((p) => path.basename(p)).sort();
    expect(names).toEqual(['001.sql', '002.sql', '004.sql']);
  });

  it('diffs against the merge base, so commits that landed on the base branch are not "changes"', async () => {
    await git('checkout', '-q', '-b', 'feature');
    await writeFile(path.join(repo, 'migrations', '010.sql'), 'SELECT 10;\n', 'utf8');
    await commitAll('feature change');
    await git('checkout', '-q', 'main');
    await writeFile(path.join(repo, 'migrations', '020.sql'), 'SELECT 20;\n', 'utf8');
    await commitAll('landed on main');
    await git('checkout', '-q', 'feature');

    const names = [...(await changedFilesSince('main', repo))].map((p) => path.basename(p));
    expect(names).toEqual(['010.sql']);
  });

  it('selects only changed files from the files given, in the order given', async () => {
    await writeFile(path.join(repo, 'migrations', '002.sql'), 'SELECT 22;\n', 'utf8');
    const selection = await selectFiles(
      ['migrations/001.sql', 'migrations/002.sql'],
      {},
      { changedSince: 'base-ref', cwd: repo },
    );
    expect(selection.files).toEqual(['migrations/002.sql']);
    expect(selection.changedSince).toEqual({ ref: 'base-ref', considered: 2, selected: 1 });
  });

  it('applies excludes before --changed-since and reports what they removed', async () => {
    await writeFile(path.join(repo, 'migrations', '002.sql'), 'SELECT 22;\n', 'utf8');
    const selection = await selectFiles(
      ['migrations/001.sql', 'migrations/002.sql'],
      { exclude: ['migrations/002.sql'], projectRoot: repo },
      { changedSince: 'base-ref', cwd: repo },
    );
    expect(selection.files).toEqual([]);
    expect(selection.excluded).toEqual([{ file: 'migrations/002.sql', pattern: 'migrations/002.sql' }]);
  });

  it('is an error, never an empty set, for an unknown ref', async () => {
    await expect(changedFilesSince('no-such-ref', repo)).rejects.toThrow(/cannot compare against "no-such-ref"/);
    await expect(changedFilesSince('no-such-ref', repo)).rejects.toThrow('fetch-depth: 0');
  });

  it('is an error outside a git repository', async () => {
    const outside = await realpath(await mkdtemp(path.join(tmpdir(), 'pgfence-not-a-repo-')));
    try {
      await expect(changedFilesSince('main', outside)).rejects.toThrow('requires a git repository');
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it('refuses a ref that looks like an option', async () => {
    await expect(changedFilesSince('--output=/tmp/x', repo)).rejects.toThrow('needs a git ref');
    await expect(changedFilesSince('', repo)).rejects.toThrow('needs a git ref');
  });

  it('is an error, not an empty selection, when git is not on PATH', async () => {
    const original = process.env.PATH;
    process.env.PATH = path.join(repo, 'no-bin');
    try {
      await expect(changedFilesSince('base-ref', repo)).rejects.toThrow(/git is not installed|requires a git repository/);
    } finally {
      process.env.PATH = original;
    }
  });
});
