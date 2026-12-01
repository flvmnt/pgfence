import { afterEach } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { analyze } from '../../src/analyzer.js';
import { RiskLevel } from '../../src/types.js';
import type { CheckResult, PgfenceConfig } from '../../src/types.js';

/** Shared setup for the 0.9 accuracy tests: temp migration files plus a one-call analysis helper. */

export const config: PgfenceConfig = {
  format: 'sql',
  output: 'cli',
  minPostgresVersion: 14,
  maxAllowedRisk: RiskLevel.HIGH,
  requireLockTimeout: true,
  requireStatementTimeout: true,
};

/** All four policy SET statements, so only the statement under test fires. */
export const HEADER = [
  "SET lock_timeout = '2s';",
  "SET statement_timeout = '5min';",
  "SET application_name = 'migrate:test';",
  "SET idle_in_transaction_session_timeout = '30s';",
  '',
].join('\n');

const tempDirs: string[] = [];

/** Call once at the top of a test file to delete the temp directories after each test. */
export function useTempDirs(): void {
  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  });
}

/** Write each SQL string to its own numbered migration file, in order. */
export async function writeTemp(files: string[]): Promise<string[]> {
  const dir = await mkdtemp(path.join(tmpdir(), 'pgfence-accuracy-'));
  tempDirs.push(dir);
  const paths: string[] = [];
  for (const [i, sql] of files.entries()) {
    const filePath = path.join(dir, `00${i + 1}_migration.sql`);
    await writeFile(filePath, sql, 'utf8');
    paths.push(filePath);
  }
  return paths;
}

/** Analyze one SQL body (with the policy header) and return its checks. */
export async function checksFor(body: string, cfg: PgfenceConfig = config): Promise<CheckResult[]> {
  const [file] = await writeTemp([HEADER + body]);
  const results = await analyze([file], cfg);
  return results[0].checks;
}

export function ids(checks: CheckResult[]): string[] {
  return checks.map((c) => c.ruleId);
}
