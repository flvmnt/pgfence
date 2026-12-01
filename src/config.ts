/**
 * Load .pgfence.toml (or .pgfence.json) from the current working directory
 * and merge with CLI options.
 */

import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { realpath } from 'node:fs/promises';
import type { PgfenceConfig } from './types.js';
import { RiskLevel } from './types.js';
import { parseVersionOrRange } from './prisma-version.js';

export interface PgfenceConfigFile {
  format?: string;
  output?: string;
  'db-url'?: string;
  'stats-file'?: string;
  'min-pg-version'?: number;
  'max-risk'?: string;
  'require-lock-timeout'?: boolean;
  'require-statement-timeout'?: boolean;
  'max-lock-timeout'?: number;
  'max-statement-timeout'?: number;
  unknown?: string;
  'unknown-handling'?: string;
  'disable-rules'?: string[];
  'enable-rules'?: string[];
  snapshot?: string;
  'prisma-version'?: string;
  plugins?: string[];
  telemetry?: boolean;
}

const VALID_FORMATS = new Set(['sql', 'typeorm', 'prisma', 'knex', 'drizzle', 'sequelize', 'kysely', 'auto']);
const VALID_OUTPUTS = new Set(['cli', 'json', 'github', 'sarif', 'gitlab']);
const VALID_RISKS = new Set(Object.values(RiskLevel));
const VALID_UNKNOWN_HANDLING = new Set(['warn', 'block']);

function expectString(value: unknown, key: string, configPath: string): string {
  if (typeof value !== 'string') {
    throw new Error(`Invalid config file ${configPath}: "${key}" must be a string`);
  }
  return value;
}

function expectBoolean(value: unknown, key: string, configPath: string): boolean {
  if (typeof value !== 'boolean') {
    throw new Error(`Invalid config file ${configPath}: "${key}" must be a boolean`);
  }
  return value;
}

function expectNumber(value: unknown, key: string, configPath: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`Invalid config file ${configPath}: "${key}" must be a finite number`);
  }
  return value;
}

function expectStringArray(value: unknown, key: string, configPath: string): string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string' || entry.length === 0)) {
    throw new Error(`Invalid config file ${configPath}: "${key}" must be an array of non-empty strings`);
  }
  return value;
}

function validateConfigFile(configPath: string, parsed: PgfenceConfigFile): PgfenceConfigFile {
  if (parsed.format != null) {
    const format = expectString(parsed.format, 'format', configPath);
    if (!VALID_FORMATS.has(format)) {
      throw new Error(
        `Invalid config file ${configPath}: "format" must be one of ${[...VALID_FORMATS].join(', ')}`,
      );
    }
  }

  if (parsed.output != null) {
    const output = expectString(parsed.output, 'output', configPath);
    if (!VALID_OUTPUTS.has(output)) {
      throw new Error(
        `Invalid config file ${configPath}: "output" must be one of ${[...VALID_OUTPUTS].join(', ')}`,
      );
    }
  }

  if (parsed['db-url'] != null) expectString(parsed['db-url'], 'db-url', configPath);
  if (parsed['stats-file'] != null) expectString(parsed['stats-file'], 'stats-file', configPath);
  if (parsed.snapshot != null) expectString(parsed.snapshot, 'snapshot', configPath);
  if (parsed['prisma-version'] != null) {
    const prismaVersion = expectString(parsed['prisma-version'], 'prisma-version', configPath);
    if (parseVersionOrRange(prismaVersion) === null) {
      throw new Error(`Invalid config file ${configPath}: "prisma-version" must be a version or range such as "7.3.0" or "^7.3.0"`);
    }
  }

  if (parsed['min-pg-version'] != null) {
    const minPgVersion = expectNumber(parsed['min-pg-version'], 'min-pg-version', configPath);
    if (!Number.isInteger(minPgVersion) || minPgVersion < 1) {
      throw new Error(`Invalid config file ${configPath}: "min-pg-version" must be a positive integer`);
    }
  }

  if (parsed['max-risk'] != null) {
    const maxRisk = expectString(parsed['max-risk'], 'max-risk', configPath).toUpperCase();
    if (!VALID_RISKS.has(maxRisk as RiskLevel)) {
      throw new Error(
        `Invalid config file ${configPath}: "max-risk" must be one of ${[...VALID_RISKS].join(', ')}`,
      );
    }
  }

  if (parsed['require-lock-timeout'] != null) {
    expectBoolean(parsed['require-lock-timeout'], 'require-lock-timeout', configPath);
  }
  if (parsed['require-statement-timeout'] != null) {
    expectBoolean(parsed['require-statement-timeout'], 'require-statement-timeout', configPath);
  }

  // `!= null`, never truthiness: `telemetry = false` is the whole point of the key, and
  // `if (parsed.telemetry)` would make the opt-out a silent no-op.
  if (parsed.telemetry != null) {
    expectBoolean(parsed.telemetry, 'telemetry', configPath);
  }

  const unknownHandling = parsed.unknown ?? parsed['unknown-handling'];
  if (unknownHandling != null) {
    const value = expectString(unknownHandling, 'unknown', configPath);
    if (!VALID_UNKNOWN_HANDLING.has(value)) {
      throw new Error(`Invalid config file ${configPath}: "unknown" must be one of warn, block`);
    }
  }

  if (parsed['max-lock-timeout'] != null) {
    const maxLockTimeout = expectNumber(parsed['max-lock-timeout'], 'max-lock-timeout', configPath);
    if (maxLockTimeout < 0) {
      throw new Error(`Invalid config file ${configPath}: "max-lock-timeout" must be non-negative`);
    }
  }

  if (parsed['max-statement-timeout'] != null) {
    const maxStatementTimeout = expectNumber(parsed['max-statement-timeout'], 'max-statement-timeout', configPath);
    if (maxStatementTimeout < 0) {
      throw new Error(`Invalid config file ${configPath}: "max-statement-timeout" must be non-negative`);
    }
  }

  if (parsed['disable-rules'] != null) expectStringArray(parsed['disable-rules'], 'disable-rules', configPath);
  if (parsed['enable-rules'] != null) expectStringArray(parsed['enable-rules'], 'enable-rules', configPath);
  if (parsed.plugins != null) expectStringArray(parsed.plugins, 'plugins', configPath);

  return parsed;
}

async function loadToml(configPath: string): Promise<PgfenceConfigFile> {
  const mod = await import('@iarna/toml');
  const parse = mod.parse ?? (mod.default as { parse?: (s: string) => PgfenceConfigFile })?.parse;
  if (typeof parse !== 'function') {
    throw new Error('Cannot load @iarna/toml, install it: pnpm add @iarna/toml');
  }
  const raw = await readFile(configPath, 'utf8');
  return validateConfigFile(configPath, parse(raw) as PgfenceConfigFile);
}

async function loadJson(configPath: string): Promise<PgfenceConfigFile> {
  const raw = await readFile(configPath, 'utf8');
  const parsed = JSON.parse(raw);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Invalid config file ${configPath}: expected a JSON object`);
  }
  return validateConfigFile(configPath, parsed as PgfenceConfigFile);
}

function isWithinRoot(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

/**
 * Load config from .pgfence.toml or .pgfence.json in cwd only.
 * Returns null if no file found.
 *
 * The one exception is the `telemetry` key, which `resolveProjectTelemetry` below also
 * looks for in parent directories up to the repository root, because it is the only key
 * one person sets on behalf of a whole team.
 */
export async function loadConfigFile(cwd: string): Promise<PgfenceConfigFile | null> {
  const configDir = await realpath(path.resolve(cwd));
  const tomlPath = path.join(configDir, '.pgfence.toml');
  const jsonPath = path.join(configDir, '.pgfence.json');
  if (existsSync(tomlPath)) {
    const realTomlPath = await realpath(tomlPath);
    if (!isWithinRoot(configDir, realTomlPath)) {
      throw new Error(`Config file "${tomlPath}" resolves outside the current directory`);
    }
    return loadToml(tomlPath);
  }
  if (existsSync(jsonPath)) {
    const realJsonPath = await realpath(jsonPath);
    if (!isWithinRoot(configDir, realJsonPath)) {
      throw new Error(`Config file "${jsonPath}" resolves outside the current directory`);
    }
    return loadJson(jsonPath);
  }
  return null;
}

/** Hard stop on the upward walk, so a pathological path can never turn into a long loop. */
const MAX_CONFIG_WALK_DEPTH = 64;

/**
 * Resolve the project-level `telemetry` key for the directory pgfence was run in.
 *
 * `loadConfigFile` reads the current directory only, which is right for rules, formats and
 * thresholds: those describe the migrations you are pointing pgfence at. It is wrong for
 * `telemetry`, which is the one key a team lead sets on behalf of other people. A
 * `telemetry = false` committed at a monorepo root would otherwise do nothing for anyone
 * running pgfence from a package subdirectory, and a privacy control that depends on which
 * directory you happened to be standing in is not a control.
 *
 * So this one key, and only this key, is resolved by walking up from `cwd` to the
 * repository root (the directory holding `.git`), or to the filesystem root when there is
 * none. The nearest config file that actually sets `telemetry` wins. Nothing else about
 * config resolution changes.
 *
 * Pass `cwdConfig` when the caller already loaded the current directory's config, to avoid
 * reading it twice; passing it also means "the current directory has been checked", even
 * when it is null.
 *
 * Never throws. A config anywhere up the tree that cannot be read or is malformed resolves
 * to `false`, because we cannot know whether that repository opted out and telemetry is the
 * side that must fail closed.
 */
export async function resolveProjectTelemetry(
  cwd: string,
  cwdConfig?: PgfenceConfigFile | null,
): Promise<boolean | undefined> {
  try {
    if (cwdConfig?.telemetry != null) return cwdConfig.telemetry;

    let dir = path.resolve(cwd);
    let checked = cwdConfig !== undefined;
    for (let depth = 0; depth < MAX_CONFIG_WALK_DEPTH; depth += 1) {
      if (!checked) {
        const found = await loadConfigFile(dir);
        if (found?.telemetry != null) return found.telemetry;
      }
      checked = false;
      // The repository root is the last directory the promise "this repo, for everyone on
      // it" covers, so the walk stops there rather than reaching into a home directory.
      if (existsSync(path.join(dir, '.git'))) return undefined;
      const parent = path.dirname(dir);
      if (parent === dir) return undefined;
      dir = parent;
    }
    return undefined;
  } catch {
    // A malformed or unreadable config must never change a command's exit code, and an
    // unknown project setting must never be read as consent. Fail closed.
    return false;
  }
}

/**
 * Merge file config into base; CLI opts (passed as overrides) take precedence.
 */
export function mergeConfig(
  fileConfig: PgfenceConfigFile | null,
  overrides: Partial<PgfenceConfig>,
): PgfenceConfig {
  const base: PgfenceConfig = {
    format: 'auto',
    output: 'cli',
    minPostgresVersion: 14,
    maxAllowedRisk: RiskLevel.HIGH,
    requireLockTimeout: true,
    requireStatementTimeout: true,
    unknownHandling: 'warn',
  };

  if (fileConfig) {
    if (fileConfig.format != null) base.format = fileConfig.format as PgfenceConfig['format'];
    if (fileConfig.output != null) base.output = fileConfig.output as PgfenceConfig['output'];
    if (fileConfig['db-url'] != null) base.dbUrl = fileConfig['db-url'];
    if (fileConfig['min-pg-version'] != null) base.minPostgresVersion = fileConfig['min-pg-version'];
    if (fileConfig['max-risk'] != null) {
      const r = fileConfig['max-risk'].toUpperCase() as RiskLevel;
      if (['SAFE', 'LOW', 'MEDIUM', 'HIGH', 'CRITICAL'].includes(r)) base.maxAllowedRisk = r;
    }
    if (fileConfig['require-lock-timeout'] != null) base.requireLockTimeout = fileConfig['require-lock-timeout'];
    if (fileConfig['require-statement-timeout'] != null) base.requireStatementTimeout = fileConfig['require-statement-timeout'];
    // Left undefined when the project did not set it. `base` deliberately has no
    // `telemetry: true` default, so an explicit opt-in stays distinguishable from silence.
    if (fileConfig.telemetry != null) base.telemetry = fileConfig.telemetry;
    if (fileConfig.unknown != null || fileConfig['unknown-handling'] != null) {
      base.unknownHandling = (fileConfig.unknown ?? fileConfig['unknown-handling']) as PgfenceConfig['unknownHandling'];
    }
    if (fileConfig['max-lock-timeout'] != null) base.maxLockTimeoutMs = fileConfig['max-lock-timeout'];
    if (fileConfig['max-statement-timeout'] != null) base.maxStatementTimeoutMs = fileConfig['max-statement-timeout'];
    if (fileConfig['disable-rules'] != null) {
      base.rules = { ...base.rules, disable: fileConfig['disable-rules'] };
    }
    if (fileConfig['enable-rules'] != null) {
      base.rules = { ...base.rules, enable: fileConfig['enable-rules'] };
    }
    if (fileConfig.snapshot != null) base.snapshotFile = fileConfig.snapshot;
    if (fileConfig['prisma-version'] != null) base.prismaVersion = fileConfig['prisma-version'];
    if (fileConfig.plugins != null) {
      // Security: a `plugins` array in a repo-local .pgfence.json/.pgfence.toml
      // would auto-load and EXECUTE code from the checked-out repo whenever
      // `pgfence analyze` runs (arbitrary code execution from an untrusted
      // repository, e.g. via a pre-commit hook on a freshly cloned repo). Plugins
      // are trusted code, so honoring them from project-local config requires an
      // explicit opt-in. Plugins passed with --plugin on the CLI are an
      // interactive choice and arrive via `overrides`, so they still apply.
      if (process.env.PGFENCE_ALLOW_LOCAL_PLUGINS === '1') {
        base.plugins = fileConfig.plugins;
      } else {
        console.warn(
          'pgfence: ignoring "plugins" from project config because plugins execute code. ' +
          'Set PGFENCE_ALLOW_LOCAL_PLUGINS=1 to trust this repo\'s plugins, or pass --plugin explicitly.',
        );
      }
    }
  }

  return { ...base, ...overrides };
}
