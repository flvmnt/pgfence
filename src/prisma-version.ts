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

const LOWER_BOUND_PATTERN = /^(?:\^|~|>=|=|v)?\s*v?(\d+)(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:[-+][0-9A-Za-z.+-]*)?$/;
const UPPER_BOUND_PATTERN = /^(<=?)\s*v?(\d+)(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:[-+][0-9A-Za-z.+-]*)?$/;

function numberOrZero(part: string | undefined): number {
  return part === undefined || !/^\d+$/.test(part) ? 0 : Number(part);
}

function versionFromLowerBound(match: RegExpExecArray): PrismaVersion {
  return { major: Number(match[1]), minor: numberOrZero(match[2]), patch: numberOrZero(match[3]) };
}

/**
 * Exclusive upper bound of an upper-bound token (`<7.4.0`, `<=7.3.9`, `<=7.3`,
 * `<=7`), following npm's desugaring of partial versions: `<=7.3` is
 * `<7.4.0-0` and `<=7` is `<8.0.0-0`. Null when the token is not an upper bound.
 */
function exclusiveUpperBound(token: string): PrismaVersion | null {
  const match = UPPER_BOUND_PATTERN.exec(token);
  if (!match) return null;
  const major = Number(match[2]);
  const minorGiven = match[3] !== undefined && /^\d+$/.test(match[3]);
  const patchGiven = match[4] !== undefined && /^\d+$/.test(match[4]);
  const minor = numberOrZero(match[3]);
  const patch = numberOrZero(match[4]);
  if (match[1] === '<') return { major, minor, patch };
  if (!minorGiven) return { major: major + 1, minor: 0, patch: 0 };
  if (!patchGiven) return { major, minor: minor + 1, patch: 0 };
  return { major, minor, patch: patch + 1 };
}

/**
 * The lowest version an npm semver range allows, e.g. "^7.3.0" is 7.3.0,
 * "~7.3" is 7.3.0, "7.x" is 7.0.0, ">=7.0.0 <8" is 7.0.0, "6 || 7" is 6.0.0.
 *
 * An npm alias ("npm:prisma@7.3.0", "npm:@prisma/client@^7.3.0") resolves to
 * the aliased Prisma package's range; an alias of any other package is unknown.
 *
 * A range with only an upper bound that proves every allowed version predates
 * the per-statement engine ("<7.4.0", "<=7.3.9") resolves to 0.0.0, its lowest
 * allowed version, which is before 7.4.0 whichever version is installed. An
 * upper bound that does not prove it ("<8", "<=7.4") stays unknown, as do tags
 * such as "latest", "workspace:*", "catalog:", "*" and URLs.
 */
export function minimumVersionOfRange(range: string): PrismaVersion | null {
  let trimmed = range.trim();
  if (trimmed.startsWith('npm:')) {
    const at = trimmed.lastIndexOf('@');
    if (at <= 4) return null;
    const aliasTarget = trimmed.slice(4, at);
    if (!(PRISMA_PACKAGES as readonly string[]).includes(aliasTarget)) return null;
    trimmed = trimmed.slice(at + 1).trim();
  }
  if (!trimmed) return null;
  let lowest: PrismaVersion | null = null;
  for (const alternative of trimmed.split('||')) {
    // npm allows whitespace after an operator ("< 7.4.0", ">= 7.0.0"); close it up first.
    const tokens = alternative.trim().replace(/(<=?|>=?|=|\^|~)\s+/g, '$1').split(/\s+/).filter((token) => token !== '');
    // Hyphen ranges ("7.0.0 - 7.3.0") start with the lower bound, so the first token works.
    const first = LOWER_BOUND_PATTERN.exec(tokens[0] ?? '');
    let version: PrismaVersion;
    if (first) {
      version = versionFromLowerBound(first);
    } else {
      // No lower bound first: "<7.4.0", or "<7.4.0 >=7.0.0". A later lower bound is used when
      // present; otherwise accept the range only if an upper bound proves it predates 7.4.0.
      const lowerLater = tokens.slice(1).map((token) => LOWER_BOUND_PATTERN.exec(token)).find((m) => m !== null);
      if (lowerLater) {
        version = versionFromLowerBound(lowerLater);
      } else {
        const bounds = tokens.map(exclusiveUpperBound);
        if (bounds.length === 0 || bounds.some((bound) => bound === null)) return null;
        const proves = bounds.some((bound) => bound !== null && compareVersions(bound, PRISMA_PER_STATEMENT_VERSION) <= 0);
        if (!proves) return null;
        version = { major: 0, minor: 0, patch: 0 };
      }
    }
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
  } catch {
    // Any filesystem failure (ENOENT, EACCES, ELOOP, EPERM, EIO, ...) means this package.json
    // cannot be used: the Prisma version stays unknown, which pgfence treats as "do not assume
    // a transaction". Version detection must never abort the analysis.
    return null;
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
        // The nearest package.json that lists Prisma decides. The `prisma` CLI is what applies
        // migrations, so it comes first, with `@prisma/client` (which moves in lockstep) as the
        // fallback when the CLI version is not resolvable (e.g. `catalog:`). Prefer what is installed.
        for (const entry of declared) {
          const installed = await installedVersion(dir, entry.name);
          const version = installed ?? minimumVersionOfRange(entry.range);
          if (version) {
            result = version;
            break;
          }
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
