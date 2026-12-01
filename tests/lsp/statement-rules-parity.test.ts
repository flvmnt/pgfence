import { describe, it, expect } from 'vitest';
import { analyzeText } from '../../src/lsp/analyze-text.js';
import { RiskLevel, LockMode } from '../../src/types.js';
import type { PgfenceConfig } from '../../src/types.js';

const defaultConfig: PgfenceConfig = {
  format: 'auto',
  output: 'cli',
  minPostgresVersion: 14,
  maxAllowedRisk: RiskLevel.HIGH,
  requireLockTimeout: true,
  requireStatementTimeout: true,
};

describe('analyzeText: statement-level rules match the CLI', () => {
  it('reports SECURITY DEFINER without search_path on a function and keeps the unanalyzable warning', async () => {
    const result = await analyzeText({
      content: "CREATE FUNCTION f() RETURNS text LANGUAGE sql SECURITY DEFINER AS $$ SELECT 'x' $$;",
      filePath: 'migrations/002.sql',
      config: defaultConfig,
    });
    expect(result.checks.find((c) => c.ruleId === 'security-definer-search-path')).toBeDefined();
    expect(result.sourceRanges.length).toBe(result.checks.length);
    expect(result.extractionWarnings.some((w) => w.unanalyzable)).toBe(true);
  });

  it('reports merge-alter-table on the second statement and lock-table with its mode', async () => {
    const result = await analyzeText({
      content: [
        'ALTER TABLE users ALTER COLUMN a SET NOT NULL;',
        'ALTER TABLE users ALTER COLUMN b SET NOT NULL;',
        'LOCK TABLE users IN SHARE MODE;',
      ].join('\n'),
      filePath: 'migrations/003.sql',
      config: defaultConfig,
    });
    expect(result.checks.filter((c) => c.ruleId === 'merge-alter-table')).toHaveLength(1);
    const lock = result.checks.find((c) => c.ruleId === 'lock-table');
    expect(lock?.lockMode).toBe(LockMode.SHARE);
  });

  it('reports non-transactional statements inside a transaction', async () => {
    const result = await analyzeText({
      content: 'BEGIN;\nVACUUM users;\nCOMMIT;',
      filePath: 'migrations/004.sql',
      config: defaultConfig,
    });
    expect(result.policyViolations.some((v) => v.ruleId === 'non-transactional-in-transaction')).toBe(true);
  });
});
