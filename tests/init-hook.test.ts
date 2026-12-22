import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installHooks } from '../src/init.js';

/** Runs the generated hook with a stand-in for pgfence that records its arguments. */
describe('generated pre-commit hook', () => {
  let repo: string;
  const git = (...args: string[]): void => {
    execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
  };
  const write = (path: string, content: string): void => {
    mkdirSync(join(repo, path, '..'), { recursive: true });
    writeFileSync(join(repo, path), content);
  };
  const stubPgfence = (exitCode: number): void => {
    write('node_modules/.bin/pgfence', `#!/bin/sh\nprintf '%s\\n' "$@" > called.txt\nexit ${exitCode}\n`);
    chmodSync(join(repo, 'node_modules/.bin/pgfence'), 0o755);
  };
  const runHook = (): number | null => spawnSync('sh', ['.git/hooks/pre-commit'], { cwd: repo }).status;

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'pgfence-hook-'));
    git('init', '-q');
    vi.spyOn(process, 'cwd').mockReturnValue(repo);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(repo, { recursive: true, force: true });
  });

  it('passes only the staged migrations to pgfence, spaces in the path included', async () => {
    write('prisma/migrations/1_old/migration.sql', 'SELECT 1;');
    write('prisma/migrations/2_add users/migration.sql', 'SELECT 1;');
    write('seed.sql', 'SELECT 1;');
    stubPgfence(0);
    await installHooks();
    git('add', 'prisma/migrations/2_add users', 'seed.sql');

    expect(runHook()).toBe(0);
    const called = readFileSync(join(repo, 'called.txt'), 'utf8').trim().split('\n');
    expect(called.filter((arg) => arg.endsWith('.sql'))).toEqual(['prisma/migrations/2_add users/migration.sql']);
  });

  it('blocks the commit when pgfence fails', async () => {
    write('migrations/1.sql', 'SELECT 1;');
    stubPgfence(1);
    await installHooks();
    git('add', 'migrations');
    expect(runHook()).toBe(1);
  });

  it('does nothing when no migration is staged', async () => {
    write('migrations/1.sql', 'SELECT 1;');
    stubPgfence(1);
    await installHooks();
    expect(runHook()).toBe(0);
  });

  it('checks a non-ASCII file name', async () => {
    write('migrations/001_adaugă.sql', 'SELECT 1;');
    stubPgfence(0);
    await installHooks();
    git('add', 'migrations');
    expect(runHook()).toBe(0);
    expect(readFileSync(join(repo, 'called.txt'), 'utf8')).toContain('migrations/001_adaugă.sql');
  });

  it('stops when the file on disk is not what is staged', async () => {
    write('migrations/1.sql', 'DROP TABLE users;');
    stubPgfence(0);
    await installHooks();
    git('add', 'migrations');
    write('migrations/1.sql', 'SELECT 1;');
    expect(runHook()).toBe(1);
  });

  it('works for a project in a subdirectory, with ORM migrations', async () => {
    write('packages/api/src/migrations/1.ts', 'export {}');
    write('packages/api/node_modules/.bin/pgfence', '#!/bin/sh\nexit 1\n');
    chmodSync(join(repo, 'packages/api/node_modules/.bin/pgfence'), 0o755);
    vi.spyOn(process, 'cwd').mockReturnValue(join(repo, 'packages/api'));
    await installHooks();
    git('add', 'packages/api/src');
    expect(runHook()).toBe(1);
  });
});
