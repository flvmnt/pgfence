import { describe, it, expect } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { analyze } from '../src/analyzer.js';
import { applyFixesToFile } from '../src/fix/index.js';
import { splitLeadingTrivia } from '../src/sql-scan.js';
import { RiskLevel } from '../src/types.js';
import type { PgfenceConfig } from '../src/types.js';

// Prisma writes a comment such as `-- CreateIndex` before every statement. The CREATE
// INDEX and DROP INDEX rewrites anchor on the leading keyword, so a preceding comment
// used to make them return the original statement unchanged: the recipe said to run the
// same blocking SQL, and --fix reported "fixed" while changing nothing.

const config: PgfenceConfig = {
  format: 'sql',
  output: 'cli',
  minPostgresVersion: 14,
  maxAllowedRisk: RiskLevel.HIGH,
  requireLockTimeout: false,
  requireStatementTimeout: false,
};

const SQL = `-- CreateIndex
CREATE INDEX "Link_x_idx" ON "Link"("x");

/* drop the old one */
-- DropIndex
DROP INDEX "Old_idx";

-- CreateIndex
CREATE UNIQUE INDEX IF NOT EXISTS "Link_y_key" ON "Link"("y");
`;

async function withFile<T>(sql: string, fn: (file: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(tmpdir(), 'pgfence-leading-comment-'));
  const file = path.join(dir, 'migration.sql');
  try {
    await writeFile(file, sql, 'utf8');
    return await fn(file);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

describe('rewrites of statements that follow a comment', () => {
  it('splitLeadingTrivia separates comments and whitespace from the first token', () => {
    expect(splitLeadingTrivia('-- c\n/* d */  CREATE INDEX i ON t (a)')).toEqual({
      prefix: '-- c\n/* d */  ',
      body: 'CREATE INDEX i ON t (a)',
    });
    expect(splitLeadingTrivia('CREATE INDEX i ON t (a)').prefix).toBe('');
  });

  it('adds CONCURRENTLY to the recipe and keeps the comment', async () => {
    await withFile(SQL, async (file) => {
      const [result] = await analyze([file], config);
      const steps = result.checks
        .filter((c) => c.ruleId === 'create-index-not-concurrent' || c.ruleId === 'drop-index-not-concurrent')
        .map((c) => c.safeRewrite!.steps[0]);
      expect(steps).toEqual([
        '-- CreateIndex\nCREATE INDEX CONCURRENTLY "Link_x_idx" ON "Link"("x");',
        '/* drop the old one */\n-- DropIndex\nDROP INDEX CONCURRENTLY IF EXISTS "Old_idx";',
        '-- CreateIndex\nCREATE UNIQUE INDEX CONCURRENTLY "Link_y_key" ON "Link"("y");',
      ]);
    });
  });

  it('--fix rewrites the statements and keeps every comment', async () => {
    await withFile(SQL, async (file) => {
      const [before] = await analyze([file], config);
      await applyFixesToFile(file, before, config, { split: false });
      const text = await readFile(file, 'utf8');
      expect(text).toContain('-- CreateIndex\nCREATE INDEX CONCURRENTLY "Link_x_idx"');
      expect(text).toContain('/* drop the old one */\n-- DropIndex\nDROP INDEX CONCURRENTLY IF EXISTS "Old_idx";');
      expect(text).toContain('-- CreateIndex\nCREATE UNIQUE INDEX CONCURRENTLY "Link_y_key"');
      expect(text).not.toMatch(/IF NOT EXISTS/);
      const [after] = await analyze([file], config);
      expect(after.checks.map((c) => c.ruleId)).not.toContain('create-index-not-concurrent');
      expect(after.checks.map((c) => c.ruleId)).not.toContain('drop-index-not-concurrent');
    });
  });
});
