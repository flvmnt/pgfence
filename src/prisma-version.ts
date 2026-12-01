/**
 * Prisma version detection, used to decide whether a Prisma migration.sql runs
 * inside one implicit transaction.
 *
 * Prisma before 7.4.0 executes the whole migration.sql with one simple-query
 * round trip, which PostgreSQL treats as a single implicit transaction, so a
 * lock taken by the first statement is held until the last statement finishes.
 * From 7.4.0 the schema engine splits the script and runs each statement on its
 * own (prisma-engines PR #5767, "Fixed an issue with PostgreSQL migration
 * scripts that prevented usage of CREATE INDEX CONCURRENTLY in migrations"), so
 * statements autocommit unless the file has an explicit BEGIN/COMMIT.
 *
 * The version is unknown unless it can be proven, and an unknown version means
 * "do not assume a transaction" (the long-standing pgfence behaviour for Prisma).
 *
 * Detection order:
 * 1. `prismaVersion` from config / --prisma-version (monorepos, CI images)
 * 2. nearest package.json above the migration that lists `prisma` or
 *    `@prisma/client`; the installed node_modules/<pkg>/package.json version is
 *    preferred over the declared range when present. Read-only: nothing is
 *    installed or executed.
 */

import { readFile } from 'node:fs/promises';
import path from 'node:path';

export interface PrismaVersion {
  major: number;
  minor: number;
  patch: number;
}

/** First Prisma version whose schema engine runs each migration statement separately. */
export const PRISMA_PER_STATEMENT_VERSION: PrismaVersion = { major: 7, minor: 4, patch: 0 };

const PRISMA_PACKAGES = ['prisma', '@prisma/client'] as const;

function compareVersions(a: PrismaVersion, b: PrismaVersion): number {
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch;
}

/**
 * Parse an exact version ("7.3.0", "v7.3.0", "7.4.0-dev.12") into numbers.
 * Returns null for anything that is not a plain version.
 */
export function parseExactVersion(value: string): PrismaVersion | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.+-]*)?$/.exec(value.trim());
  if (!match) return null;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
}

/**
 * The lowest version an npm semver range allows, e.g. "^7.3.0" is 7.3.0,
 * "~7.3" is 7.3.0, "7.x" is 7.0.0, ">=7.0.0 <8" is 7.0.0, "6 || 7" is 6.0.0.
 * Unparseable ranges (tags such as "latest", "workspace:*", "catalog:", "*",
 * upper-bound-only ranges, URLs) return null.
 */
export function minimumVersionOfRange(range: string): PrismaVersion | null {
  const trimmed = range.trim();
  if (!trimmed) return null;
  let lowest: PrismaVersion | null = null;
  for (const alternative of trimmed.split('||')) {
    const first = alternative.trim().split(/\s+/)[0] ?? '';
    // Hyphen ranges ("7.0.0 - 7.3.0") start with the lower bound, so the first token works.
    const match = /^(?:\^|~|>=|=|v)?\s*v?(\d+)(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:[-+][0-9A-Za-z.+-]*)?$/.exec(first);
    if (!match) return null;
    const num = (part: string | undefined): number => (part === undefined || !/^\d+$/.test(part) ? 0 : Number(part));
    const version: PrismaVersion = { major: Number(match[1]), minor: num(match[2]), patch: num(match[3]) };
    if (lowest === null || compareVersions(version, lowest) < 0) lowest = version;
  }
  return lowest;
}

/** Parse a user-supplied version or range (config / CLI override). */
export function parseVersionOrRange(value: string): PrismaVersion | null {
  return parseExactVersion(value) ?? minimumVersionOfRange(value);
}

export function isBeforePerStatementPrisma(version: PrismaVersion): boolean {
  return compareVersions(version, PRISMA_PER_STATEMENT_VERSION) < 0;
}

async function readJson(filePath: string): Promise<Record<string, unknown> | null> {
  let text: string;
  try {
    text = await readFile(filePath, 'utf8');
  } catch (err) {
    // A missing or unreadable file just means "not here"; any other failure is a real error.
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'EACCES' || code === 'EISDIR') return null;
    throw err;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    // Unparseable package.json: treat the version as unknown rather than failing the analysis.
    return null;
  }
}

function declaredRange(pkg: Record<string, unknown>, name: string): string | null {
  for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
    const deps = pkg[field];
    if (deps !== null && typeof deps === 'object') {
      const value = (deps as Record<string, unknown>)[name];
      if (typeof value === 'string') return value;
    }
  }
  return null;
}

/** Version of the installed package, looked up from `startDir` upwards (node_modules resolution). */
async function installedVersion(startDir: string, name: string): Promise<PrismaVersion | null> {
  let dir = startDir;
  for (;;) {
    const pkg = await readJson(path.join(dir, 'node_modules', name, 'package.json'));
    if (pkg && typeof pkg.version === 'string') {
      const parsed = parseExactVersion(pkg.version);
      if (parsed) return parsed;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * Detect the Prisma version for a migration file, or null when it is unknown.
 * `cache` (optional) memoizes per start directory across files of one run.
 */
export async function detectPrismaVersion(
  migrationPath: string,
  override?: string,
  cache?: Map<string, PrismaVersion | null>,
): Promise<PrismaVersion | null> {
  if (override !== undefined && override.trim() !== '') {
    return parseVersionOrRange(override);
  }

  const startDir = path.dirname(path.resolve(migrationPath));
  if (cache?.has(startDir)) return cache.get(startDir) ?? null;

  let result: PrismaVersion | null = null;
  let dir = startDir;
  for (;;) {
    const pkg = await readJson(path.join(dir, 'package.json'));
    if (pkg) {
      const declared = PRISMA_PACKAGES
        .map((name) => ({ name, range: declaredRange(pkg, name) }))
        .filter((entry): entry is { name: typeof PRISMA_PACKAGES[number]; range: string } => entry.range !== null);
      if (declared.length > 0) {
        // The nearest package.json that lists Prisma decides. Prefer what is installed.
        const versions: PrismaVersion[] = [];
        let unknown = false;
        for (const entry of declared) {
          const installed = await installedVersion(dir, entry.name);
          const version = installed ?? minimumVersionOfRange(entry.range);
          if (version) versions.push(version);
          else unknown = true;
        }
        // If any listed Prisma package has an unresolvable version, the answer is unknown.
        if (!unknown && versions.length > 0) {
          result = versions.reduce((lowest, v) => (compareVersions(v, lowest) < 0 ? v : lowest));
        }
        break;
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  cache?.set(startDir, result);
  return result;
}

export type ImplicitTransaction = 'prisma-legacy' | 'runner';

/** Formats whose runner always executes the migration in one transaction. */
const RUNNER_TRANSACTION_FORMATS = new Set(['drizzle', 'kysely']);

/**
 * Single source of truth for "does the runner wrap this migration in one
 * transaction on its own, without an explicit BEGIN in the file?".
 *
 * - drizzle: pg-core migrate() wraps all pending migrations in session.transaction
 * - kysely: Migrator uses a transaction when the adapter supports transactional
 *   DDL and `disableTransactions` is not set
 * - prisma: only before 7.4.0 (see the file header). An unknown version is not assumed.
 *
 * Extractors that already report `autoCommit` (TypeORM, Knex, goose-style
 * runners) are handled through `autoCommit`, not here.
 */
export async function resolveImplicitTransaction(
  format: string | undefined,
  filePath: string,
  prismaVersionOverride?: string,
  cache?: Map<string, PrismaVersion | null>,
): Promise<ImplicitTransaction | undefined> {
  if (format !== undefined && RUNNER_TRANSACTION_FORMATS.has(format)) return 'runner';
  if (format === 'prisma') {
    const version = await detectPrismaVersion(filePath, prismaVersionOverride, cache);
    return version && isBeforePerStatementPrisma(version) ? 'prisma-legacy' : undefined;
  }
  return undefined;
}
