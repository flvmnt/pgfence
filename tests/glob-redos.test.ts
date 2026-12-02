import { describe, expect, it } from 'vitest';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createExcludeMatcher } from '../src/glob.js';
import { loadProjectConfig } from '../src/config.js';

/** Time one match; a backtracking matcher takes seconds on these inputs, a linear one microseconds. */
function timed(patterns: string[], file: string): { ms: number; hit: string | null } {
  const matcher = createExcludeMatcher(patterns, '/repo');
  const start = performance.now();
  const hit = matcher.match(file);
  return { ms: performance.now() - start, hit };
}

const BUDGET_MS = 250;

describe('exclude globs are matched in linear time', () => {
  it('does not blow up on repeated ** segments over a deep path', () => {
    const pattern = `${'**/'.repeat(10)}x`;
    const { ms, hit } = timed([pattern], `/repo/${'a/'.repeat(25)}y`);
    expect(hit).toBeNull();
    expect(ms).toBeLessThan(BUDGET_MS);
  });

  it('does not blow up on many * against a long non-matching name', () => {
    const { ms, hit } = timed(['*a*a*a*a*a*a*a*a*a*b'], `/repo/${'a'.repeat(40)}`);
    expect(hit).toBeNull();
    expect(ms).toBeLessThan(BUDGET_MS);
  });

  it('does not blow up on interleaved ** and literal segments', () => {
    const pattern = `${'**/a/'.repeat(12)}z`;
    const { ms, hit } = timed([pattern], `/repo/${'a/'.repeat(60)}y`);
    expect(hit).toBeNull();
    expect(ms).toBeLessThan(BUDGET_MS);
  });

  it('still matches what it should after the rewrite', () => {
    expect(timed(['**/**/**/x'], '/repo/a/b/x').hit).toBe('**/**/**/x');
    expect(timed(['*a*a*b'], '/repo/aaab').hit).toBe('*a*a*b');
    expect(timed(['*a*a*b'], '/repo/aaaa').hit).toBeNull();
    expect(timed(['a/**/b'], '/repo/a/b').hit).toBe('a/**/b');
    expect(timed(['a/**/b'], '/repo/a/x/y/b').hit).toBe('a/**/b');
  });
});

describe('exclude pattern limits', () => {
  async function loadWith(exclude: string[]): Promise<unknown> {
    const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'pgfence-glob-limit-')));
    try {
      await writeFile(path.join(dir, '.pgfence.json'), JSON.stringify({ exclude }), 'utf8');
      return await loadProjectConfig(dir);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  it('rejects an overlong pattern with a clear config error', async () => {
    await expect(loadWith(['a'.repeat(600)])).rejects.toThrow(/exclude" pattern .* is not valid: .*too long/);
  });

  it('rejects a brace expansion that would explode', async () => {
    await expect(loadWith(['{a,b}'.repeat(12)])).rejects.toThrow(/is not valid: .*alternatives/);
  });

  it('accepts ordinary patterns', async () => {
    await expect(loadWith(['migrations/legacy/**', '**/generated/*.{sql,ts}'])).resolves.toBeTruthy();
  });
});
