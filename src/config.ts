/**
 * Load .pgfence.toml (or .pgfence.json), resolve `extends`, and merge with CLI options.
 *
 * Precedence, highest first:
 *   1. command-line flags
 *   2. the config file, with its `extends` bases already folded in (child over base)
 *   3. built-in defaults
 *
 * Which file is the config file: `--config <path>` if given, otherwise the nearest
 * .pgfence.toml / .pgfence.json found by walking up from the current directory to the
 * repository root (the directory holding `.git`). Without a repository root only the
 * current directory is searched, so a stray file in a parent directory is never picked up.
 * Only one file is the config file: files further up the tree are not merged in. Share
 * settings between files with `extends`.
 */

import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { realpath } from 'node:fs/promises';
import type { PgfenceConfig, RuleSeverityOverride } from './types.js';
import { RiskLevel } from './types.js';
import { describeUnknownRuleId, isBuiltinRuleId, isPluginRuleId } from './rule-ids.js';
import { globToRegExp } from './glob.js';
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
  /** Relative path (or list of paths) to base config files this one builds on. */
  extends?: string | string[];
  /** Glob patterns of migration files to skip, relative to the config file's directory. */
  exclude?: string[];
  /** Per-rule severity overrides: rule ID to `off` or a risk level. */
  rules?: Record<string, string>;
  /** Assume every migration runs inside a transaction opened by the migration runner. */
  'assume-in-transaction'?: boolean;
  /** Path of a baseline file (written by `pgfence analyze --write-baseline`). */
  baseline?: string;
}

const VALID_FORMATS = new Set(['sql', 'typeorm', 'prisma', 'knex', 'drizzle', 'sequelize', 'kysely', 'auto']);
const VALID_OUTPUTS = new Set(['cli', 'json', 'github', 'sarif', 'gitlab']);
const VALID_RISKS = new Set(Object.values(RiskLevel));
const VALID_UNKNOWN_HANDLING = new Set(['warn', 'block']);
/** Hard stop on the upward walk, so a pathological path can never turn into a long loop. */
const MAX_CONFIG_WALK_DEPTH = 64;
const VALID_SEVERITY_OVERRIDES = ['off', 'safe', 'low', 'medium', 'high', 'critical'];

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

  if (parsed.extends != null) {
    const bases = Array.isArray(parsed.extends) ? parsed.extends : [parsed.extends];
    if (bases.length === 0 || bases.some((entry) => typeof entry !== 'string' || entry.length === 0)) {
      throw new Error(
        `Invalid config file ${configPath}: "extends" must be a relative path or a non-empty array of relative paths`,
      );
    }
  }

  if (parsed.exclude != null) {
    expectStringArray(parsed.exclude, 'exclude', configPath);
    for (const pattern of parsed.exclude) {
      try {
        globToRegExp(pattern);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        throw new Error(`Invalid config file ${configPath}: "exclude" pattern "${pattern}" is not valid: ${message}`);
      }
    }
  }

  if (parsed['assume-in-transaction'] != null) {
    expectBoolean(parsed['assume-in-transaction'], 'assume-in-transaction', configPath);
  }
  if (parsed.baseline != null) expectString(parsed.baseline, 'baseline', configPath);

  if (parsed.rules != null) {
    if (typeof parsed.rules !== 'object' || Array.isArray(parsed.rules)) {
      throw new Error(
        `Invalid config file ${configPath}: "rules" must be a table of rule ID to ` +
        `${VALID_SEVERITY_OVERRIDES.map((level) => `"${level}"`).join(', ')}`,
      );
    }
    for (const [ruleId, value] of Object.entries(parsed.rules)) {
      // Exact IDs only. No wildcards or prefixes: an override that can match a family of
      // rules is how a policy check the trust contract depends on gets turned off by accident.
      if (!isBuiltinRuleId(ruleId) && !isPluginRuleId(ruleId)) {
        throw new Error(`Invalid config file ${configPath}: "rules": ${describeUnknownRuleId(ruleId)}`);
      }
      if (typeof value !== 'string' || !VALID_SEVERITY_OVERRIDES.includes(value.toLowerCase())) {
        throw new Error(
          `Invalid config file ${configPath}: "rules" value for "${ruleId}" must be one of ` +
          `${VALID_SEVERITY_OVERRIDES.join(', ')}`,
        );
      }
    }
  }

  return parsed;
}

async function parseTomlFile(configPath: string): Promise<PgfenceConfigFile> {
  const mod = await import('@iarna/toml');
  const parse = mod.parse ?? (mod.default as { parse?: (s: string) => PgfenceConfigFile })?.parse;
  if (typeof parse !== 'function') {
    throw new Error('Cannot load @iarna/toml, install it: pnpm add @iarna/toml');
  }
  const raw = await readFile(configPath, 'utf8');
  return validateConfigFile(configPath, parse(raw) as PgfenceConfigFile);
}

async function parseJsonFile(configPath: string): Promise<PgfenceConfigFile> {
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

/** Nearest ancestor of `startDir` (inclusive) holding a `.git` entry, or null. */
export function findRepoRoot(startDir: string): string | null {
  let dir = path.resolve(startDir);
  for (let depth = 0; depth < MAX_CONFIG_WALK_DEPTH; depth += 1) {
    if (existsSync(path.join(dir, '.git'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
  return null;
}

/** Maximum length of an `extends` chain, so a pathological chain can never become a long loop. */
const MAX_EXTENDS_DEPTH = 8;

const PATH_VALUED_KEYS = ['snapshot', 'stats-file', 'baseline'] as const;

/**
 * Merge a base config under a child config.
 *
 * Merge semantics, which are the same for every `extends` link:
 *   - A scalar key set in the child replaces the base's value.
 *   - An array key (`exclude`, `disable-rules`, `enable-rules`, `plugins`) set in the child
 *     REPLACES the base's array. It is not concatenated, so what a file says is what it
 *     gets; a child that wants the base's entries repeats them.
 *   - The `rules` severity table is merged per rule ID, child entry winning, so a child can
 *     override or switch off a single rule without restating the base's table.
 *   - `extends` itself is consumed, never merged.
 */
export function mergeConfigFiles(base: PgfenceConfigFile, child: PgfenceConfigFile): PgfenceConfigFile {
  const merged: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(child)) {
    if (key === 'extends' || value === undefined) continue;
    if (key === 'rules' && base.rules != null && value != null) {
      merged.rules = { ...base.rules, ...(value as Record<string, string>) };
    } else {
      merged[key] = value;
    }
  }
  delete merged.extends;
  return merged as PgfenceConfigFile;
}

interface ExtendsContext {
  /** Directory pgfence was started in; path-valued keys are rewritten to be relative to it. */
  cwd: string;
  /** Directory no `extends` target may resolve outside of. */
  boundary: string;
}

async function readConfigAt(
  configPath: string,
  context: ExtendsContext,
  chain: readonly string[],
): Promise<PgfenceConfigFile> {
  const realConfigPath = await realpath(configPath);
  if (chain.includes(realConfigPath)) {
    throw new Error(
      `Invalid config file ${configPath}: "extends" forms a cycle (${[...chain, realConfigPath].join(' -> ')})`,
    );
  }
  if (chain.length >= MAX_EXTENDS_DEPTH) {
    throw new Error(`Invalid config file ${configPath}: "extends" chain is deeper than ${MAX_EXTENDS_DEPTH} files`);
  }

  const own = configPath.endsWith('.toml') ? await parseTomlFile(configPath) : await parseJsonFile(configPath);
  const configDir = path.dirname(path.resolve(configPath));

  // Path-valued keys are written relative to the file that declares them. Rewrite them to be
  // relative to the working directory, which is how the rest of the CLI reads them. When the
  // config file sits in the working directory (the long-standing layout) this is a no-op.
  if (path.resolve(configDir) !== path.resolve(context.cwd)) {
    for (const key of PATH_VALUED_KEYS) {
      const value = own[key];
      if (typeof value === 'string' && !path.isAbsolute(value)) {
        own[key] = path.relative(context.cwd, path.resolve(configDir, value)) || '.';
      }
    }
  }

  if (own.extends == null) return own;

  const bases = Array.isArray(own.extends) ? own.extends : [own.extends];
  let merged: PgfenceConfigFile = {};
  for (const entry of bases) {
    if (path.isAbsolute(entry) || /^[a-z][a-z0-9+.-]*:/i.test(entry)) {
      throw new Error(
        `Invalid config file ${configPath}: "extends" entry "${entry}" must be a relative path ` +
        `(absolute paths, URLs and package names are not supported)`,
      );
    }
    const target = path.resolve(configDir, entry);
    if (!existsSync(target)) {
      throw new Error(`Invalid config file ${configPath}: "extends" target "${entry}" does not exist`);
    }
    const realTarget = await realpath(target);
    if (!isWithinRoot(context.boundary, realTarget)) {
      throw new Error(
        `Invalid config file ${configPath}: "extends" target "${entry}" resolves outside ` +
        `${context.boundary} (the repository root, or the config file's directory when there is none)`,
      );
    }
    const base = await readConfigAt(target, context, [...chain, realConfigPath]);
    // Later entries override earlier ones.
    merged = mergeConfigFiles(merged, base);
  }
  return mergeConfigFiles(merged, own);
}

/** Config file in `dir` (toml before json), after the symlink containment check. */
async function findConfigInDir(dir: string): Promise<string | null> {
  const configDir = await realpath(path.resolve(dir));
  for (const name of ['.pgfence.toml', '.pgfence.json']) {
    const candidate = path.join(configDir, name);
    if (!existsSync(candidate)) continue;
    const realCandidate = await realpath(candidate);
    if (!isWithinRoot(configDir, realCandidate)) {
      throw new Error(`Config file "${candidate}" resolves outside the current directory`);
    }
    return candidate;
  }
  return null;
}

async function boundaryFor(configPath: string): Promise<string> {
  const configDir = await realpath(path.dirname(path.resolve(configPath)));
  return findRepoRoot(configDir) ?? configDir;
}

/**
 * Load config from .pgfence.toml or .pgfence.json in `cwd` only (no walking up), with
 * `extends` resolved. Returns null if no file found.
 *
 * The CLI uses `loadProjectConfig` below, which also walks up to the repository root and
 * honors `--config`. This directory-only form stays because `resolveProjectTelemetry`
 * walks directories itself and must look at exactly one directory per step.
 */
export async function loadConfigFile(cwd: string): Promise<PgfenceConfigFile | null> {
  const found = await findConfigInDir(cwd);
  if (!found) return null;
  return readConfigAt(found, { cwd: path.resolve(cwd), boundary: await boundaryFor(found) }, []);
}

export interface ProjectConfig {
  /** The config file's content with `extends` bases folded in. */
  config: PgfenceConfigFile;
  /** Path of the config file that was loaded. */
  path: string;
  /** Directory of that file: `exclude` patterns are relative to it. */
  dir: string;
}

/**
 * Locate and load the config for a run started in `cwd`.
 *
 * With `explicitPath` (from `--config`) that file is loaded and nothing is discovered;
 * a missing file is an error, never a silent fall back to defaults. Otherwise the nearest
 * config file from `cwd` up to the repository root is used. Returns null if there is none.
 */
export async function loadProjectConfig(
  cwd: string,
  explicitPath?: string,
): Promise<ProjectConfig | null> {
  const start = path.resolve(cwd);
  let configPath: string | null = null;

  if (explicitPath != null) {
    configPath = path.resolve(start, explicitPath);
    if (!existsSync(configPath)) {
      throw new Error(`Config file "${explicitPath}" (from --config) does not exist`);
    }
    if (!configPath.endsWith('.toml') && !configPath.endsWith('.json')) {
      throw new Error(`Config file "${explicitPath}" must be a .toml or .json file`);
    }
  } else {
    const repoRoot = findRepoRoot(start);
    let dir = start;
    for (let depth = 0; depth < MAX_CONFIG_WALK_DEPTH; depth += 1) {
      configPath = await findConfigInDir(dir);
      // Walking up is only safe when a repository root bounds it. Without one, only the
      // starting directory is searched: a config in an unrelated parent directory (a home
      // directory, /tmp) is not this project's config.
      if (configPath || repoRoot === null || dir === repoRoot) break;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }

  if (!configPath) return null;
  const config = await readConfigAt(configPath, { cwd: start, boundary: await boundaryFor(configPath) }, []);
  return { config, path: configPath, dir: path.dirname(path.resolve(configPath)) };
}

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
  projectRoot?: string,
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
    if (fileConfig.exclude != null) {
      base.exclude = fileConfig.exclude;
      base.projectRoot = projectRoot ?? process.cwd();
    }
    if (fileConfig['assume-in-transaction'] != null) {
      base.assumeInTransaction = fileConfig['assume-in-transaction'];
    }
    if (fileConfig.rules != null) {
      const severityOverrides: Record<string, RuleSeverityOverride> = {};
      for (const [ruleId, value] of Object.entries(fileConfig.rules)) {
        const level = value.toLowerCase();
        severityOverrides[ruleId] = level === 'off' ? 'off' : (level.toUpperCase() as RiskLevel);
      }
      base.severityOverrides = severityOverrides;
    }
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
