import { describe, it, expect } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfigFile, mergeConfig } from '../src/config.js';
import { minimumVersionOfRange,parseExactVersion, parseVersionOrRange, isBeforePerStatementPrisma } from '../src/prisma-version.js';

describe('prisma version parsing', () => {
  it('takes the minimum version a range allows', () => {
    expect(minimumVersionOfRange('^7.3.0')).toEqual({ major: 7, minor: 3, patch: 0 });
    expect(minimumVersionOfRange('~7.3')).toEqual({ major: 7, minor: 3, patch: 0 });
    expect(minimumVersionOfRange('7.x')).toEqual({ major: 7, minor: 0, patch: 0 });
    expect(minimumVersionOfRange('>=7.0.0 <8')).toEqual({ major: 7, minor: 0, patch: 0 });
    expect(minimumVersionOfRange('6 || 7')).toEqual({ major: 6, minor: 0, patch: 0 });
    expect(minimumVersionOfRange('5.22.0')).toEqual({ major: 5, minor: 22, patch: 0 });
  });

  it('treats tags, protocols, wildcards and upper-bound-only ranges as unknown', () => {
    for (const range of ['latest', 'next', 'workspace:*', 'catalog:', '*', '<7.4.0', 'file:../prisma', '']) {
      expect(minimumVersionOfRange(range)).toBeNull();
    }
  });

  it('parses exact versions including prerelease builds', () => {
    expect(parseExactVersion('7.4.0')).toEqual({ major: 7, minor: 4, patch: 0 });
    expect(parseExactVersion('7.4.0-dev.12')).toEqual({ major: 7, minor: 4, patch: 0 });
    expect(parseExactVersion('^7.4.0')).toBeNull();
    expect(parseVersionOrRange('^7.3.0')).toEqual({ major: 7, minor: 3, patch: 0 });
  });

  it('7.4.0 is the first per-statement version', () => {
    expect(isBeforePerStatementPrisma({ major: 7, minor: 3, patch: 99 })).toBe(true);
    expect(isBeforePerStatementPrisma({ major: 7, minor: 4, patch: 0 })).toBe(false);
    expect(isBeforePerStatementPrisma({ major: 8, minor: 0, patch: 0 })).toBe(false);
  });
});

async function withConfigDir(json: Record<string, unknown>, run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), 'pgfence-prisma-config-'));
  try {
    await writeFile(path.join(dir, '.pgfence.json'), JSON.stringify(json), 'utf8');
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe('prisma-version config', () => {
  it('is read from .pgfence.json and merged into the config, CLI override wins', async () => {
    await withConfigDir({ 'prisma-version': '^7.3.0' }, async (dir) => {
      expect(mergeConfig(await loadConfigFile(dir), {}).prismaVersion).toBe('^7.3.0');
      expect(mergeConfig(await loadConfigFile(dir), { prismaVersion: '7.4.0' }).prismaVersion).toBe('7.4.0');
    });
  });

  it('rejects a value that is not a version or range', async () => {
    await withConfigDir({ 'prisma-version': 'latest' }, async (dir) => {
      await expect(loadConfigFile(dir)).rejects.toThrow('prisma-version');
    });
  });
});
