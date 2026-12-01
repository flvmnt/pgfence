import { describe, it, expect } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { analyze } from '../../src/analyzer.js';
import { analyzeText } from '../../src/lsp/analyze-text.js';
import { RiskLevel } from '../../src/types.js';
import type { PgfenceConfig } from '../../src/types.js';

const RULE = 'lock-held-across-long-operation';

const config: PgfenceConfig = {
  format: 'sql',
  output: 'cli',
  minPostgresVersion: 14,
  maxAllowedRisk: RiskLevel.HIGH,
  requireLockTimeout: false,
  requireStatementTimeout: false,
};

// ACCESS EXCLUSIVE lock first, then a long statement, all in one transaction.
const SQL = `BEGIN;
ALTER TABLE users ADD COLUMN a integer DEFAULT 0;

UPDATE users SET a = 1;
COMMIT;
`;

describe('lock-held-across-long-operation location in the editor', () => {
  it('carries the same check.location as the CLI', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'pgfence-lock-held-loc-'));
    try {
      const file = path.join(dir, '001.sql');
      await writeFile(file, SQL, 'utf8');
      const [cli] = await analyze([file], config);
      const cliCheck = cli.checks.find((c) => c.ruleId === RULE);
      const lsp = await analyzeText({ content: SQL, filePath: file, config });
      const lspCheck = lsp.checks.find((c) => c.ruleId === RULE);
      expect(cliCheck?.location).toBeDefined();
      expect(lspCheck).toBeDefined();
      expect(lspCheck?.location).toEqual(cliCheck?.location);
      expect(lspCheck?.location?.startLine).toBe(4);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
