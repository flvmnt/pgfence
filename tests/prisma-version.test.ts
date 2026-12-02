import { describe, it, expect } from 'vitest';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfigFile, mergeConfig } from '../src/config.js';
import {
  detectPrismaVersion,
  isBeforePerStatementPrisma,
  minimumVersionOfRange,
  parseExactVersion,
  parseVersionOrRange,
} from '../src/prisma-version.js';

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
    for (const range of ['latest', 'next', 'workspace:*', 'catalog:', '*', 'file:../prisma', '']) {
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

describe('upper-bound ranges and npm aliases', () => {
  const before = { major: 0, minor: 0, patch: 0 };

  it('resolves upper-bound-only ranges that prove the version is before 7.4.0', () => {
    for (const range of ['<7.4.0', '<7.4', '<=7.3.9', '<=7.3', '<7', '< 7.4.0', '<7.4.0 || <6.0.0']) {
      const version = minimumVersionOfRange(range);
      expect(version, range).toEqual(before);
      expect(isBeforePerStatementPrisma(version!), range).toBe(true);
    }
  });

  it('keeps upper-bound ranges that allow 7.4.0 or later unknown', () => {
    for (const range of ['<8', '<=7.4', '<=7', '<=7.4.0', '<7.5.0', '<7.4.1', '<7.4.0 || <8']) {
      expect(minimumVersionOfRange(range), range).toBeNull();
    }
  });

  it('uses a lower bound that follows an upper bound', () => {
    expect(minimumVersionOfRange('<8 >=7.2.0')).toEqual({ major: 7, minor: 2, patch: 0 });
  });

  it('resolves npm aliases of the prisma packages', () => {
    expect(minimumVersionOfRange('npm:prisma@7.3.0')).toEqual({ major: 7, minor: 3, patch: 0 });
    expect(minimumVersionOfRange('npm:prisma@^7.4.1')).toEqual({ major: 7, minor: 4, patch: 1 });
    expect(minimumVersionOfRange('npm:@prisma/client@~7.3.0')).toEqual({ major: 7, minor: 3, patch: 0 });
    expect(minimumVersionOfRange('npm:prisma@<7.4.0')).toEqual(before);
  });

  it('treats aliases of other packages, or without a version, as unknown', () => {
    expect(minimumVersionOfRange('npm:other-package@7.3.0')).toBeNull();
    expect(minimumVersionOfRange('npm:prisma')).toBeNull();
    expect(minimumVersionOfRange('npm:@prisma/client')).toBeNull();
  });
});

describe('prisma version detection never throws on filesystem errors', () => {
  it('a package.json that is a symlink loop (ELOOP) leaves the version unknown', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'pgfence-prisma-eloop-'));
    try {
      await symlink(path.join(dir, 'package.json'), path.join(dir, 'package.json'));
      await expect(detectPrismaVersion(path.join(dir, 'migration.sql'))).resolves.toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('reads a package.json declaring an upper-bound range or an npm alias', async () => {
    for (const [range, expected] of [
      ['<7.4.0', { major: 0, minor: 0, patch: 0 }],
      ['npm:prisma@7.3.0', { major: 7, minor: 3, patch: 0 }],
    ] as const) {
      const dir = await mkdtemp(path.join(tmpdir(), 'pgfence-prisma-range-'));
      try {
        await writeFile(path.join(dir, 'package.json'), JSON.stringify({ devDependencies: { prisma: range } }), 'utf8');
        await expect(detectPrismaVersion(path.join(dir, 'migration.sql'))).resolves.toEqual(expected);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
  });
});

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
