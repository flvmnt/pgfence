import { describe, it, expect } from 'vitest';
import { analyze, applyRules } from '../src/analyzer.js';
import { analyzeText } from '../src/lsp/analyze-text.js';
import { parseSQL } from '../src/parser.js';
import { createAnalysisContext, recordStatement } from '../src/analysis-context.js';
import { RiskLevel } from '../src/types.js';
import { config, HEADER, checksFor, useTempDirs, writeTemp } from './helpers/accuracy.js';

useTempDirs();

describe('SET NOT NULL proven by a validated CHECK (D4)', () => {
  const T = 'SELECT 1;\n';

  it('is LOW (not MEDIUM) after ADD CHECK NOT VALID + VALIDATE', async () => {
    const checks = await checksFor(
      T +
        'ALTER TABLE t ADD CONSTRAINT t_a_nn CHECK (a IS NOT NULL) NOT VALID;\n' +
        'ALTER TABLE t VALIDATE CONSTRAINT t_a_nn;\n' +
        'ALTER TABLE t ALTER COLUMN a SET NOT NULL;\n',
    );
    const hit = checks.find((c) => c.ruleId === 'alter-column-set-not-null');
    expect(hit).toBeDefined();
    expect(hit!.risk).toBe(RiskLevel.LOW);
    expect(hit!.message).toContain('t_a_nn');
  });

  it('works across migration files (the recommended recipe spans three migrations)', async () => {
    const files = await writeTemp([
      HEADER + 'ALTER TABLE t ADD CONSTRAINT t_a_nn CHECK (a IS NOT NULL) NOT VALID;\n',
      HEADER + 'ALTER TABLE t VALIDATE CONSTRAINT t_a_nn;\n',
      HEADER + 'ALTER TABLE t ALTER COLUMN a SET NOT NULL;\nALTER TABLE t DROP CONSTRAINT t_a_nn;\n',
    ]);
    const results = await analyze(files, config);
    const hit = results[2].checks.find((c) => c.ruleId === 'alter-column-set-not-null');
    expect(hit?.risk).toBe(RiskLevel.LOW);
  });

  it('accepts a CHECK that was added already validated, and an AND of IS NOT NULL tests', async () => {
    const checks = await checksFor(
      'ALTER TABLE t ADD CONSTRAINT t_ab_nn CHECK (a IS NOT NULL AND b IS NOT NULL);\n' +
        'ALTER TABLE t ALTER COLUMN b SET NOT NULL;\n',
    );
    expect(checks.find((c) => c.ruleId === 'alter-column-set-not-null')?.risk).toBe(RiskLevel.LOW);
  });

  it('stays MEDIUM when the CHECK exists but was never validated', async () => {
    const checks = await checksFor(
      'ALTER TABLE t ADD CONSTRAINT t_b_nn CHECK (b IS NOT NULL) NOT VALID;\n' +
        'ALTER TABLE t ALTER COLUMN b SET NOT NULL;\n',
    );
    expect(checks.find((c) => c.ruleId === 'alter-column-set-not-null')?.risk).toBe(RiskLevel.MEDIUM);
  });

  it('stays MEDIUM when the CHECK is dropped in the same ALTER TABLE statement', async () => {
    const checks = await checksFor(
      'ALTER TABLE t ADD CONSTRAINT t_a_nn CHECK (a IS NOT NULL) NOT VALID;\n' +
        'ALTER TABLE t VALIDATE CONSTRAINT t_a_nn;\n' +
        'ALTER TABLE t DROP CONSTRAINT t_a_nn, ALTER COLUMN a SET NOT NULL;\n',
    );
    expect(checks.find((c) => c.ruleId === 'alter-column-set-not-null')?.risk).toBe(RiskLevel.MEDIUM);
  });

  it('stays MEDIUM when VALIDATE is in the same ALTER TABLE statement (it runs after SET NOT NULL)', async () => {
    const checks = await checksFor(
      'ALTER TABLE t ADD CONSTRAINT t_a_nn CHECK (a IS NOT NULL) NOT VALID;\n' +
        'ALTER TABLE t VALIDATE CONSTRAINT t_a_nn, ALTER COLUMN a SET NOT NULL;\n',
    );
    expect(checks.find((c) => c.ruleId === 'alter-column-set-not-null')?.risk).toBe(RiskLevel.MEDIUM);
  });

  it('stays MEDIUM when the CHECK was dropped in an earlier statement', async () => {
    const checks = await checksFor(
      'ALTER TABLE t ADD CONSTRAINT t_a_nn CHECK (a IS NOT NULL) NOT VALID;\n' +
        'ALTER TABLE t VALIDATE CONSTRAINT t_a_nn;\n' +
        'ALTER TABLE t DROP CONSTRAINT t_a_nn;\n' +
        'ALTER TABLE t ALTER COLUMN a SET NOT NULL;\n',
    );
    expect(checks.find((c) => c.ruleId === 'alter-column-set-not-null')?.risk).toBe(RiskLevel.MEDIUM);
  });

  it('stays MEDIUM for a different column, a different table, and with no CHECK at all', async () => {
    const checks = await checksFor(
      'ALTER TABLE t ADD CONSTRAINT t_a_nn CHECK (a IS NOT NULL) NOT VALID;\n' +
        'ALTER TABLE t VALIDATE CONSTRAINT t_a_nn;\n' +
        'ALTER TABLE t ALTER COLUMN b SET NOT NULL;\n' +
        'ALTER TABLE u ALTER COLUMN a SET NOT NULL;\n',
    );
    const notNulls = checks.filter((c) => c.ruleId === 'alter-column-set-not-null');
    expect(notNulls).toHaveLength(2);
    expect(notNulls.every((c) => c.risk === RiskLevel.MEDIUM)).toBe(true);
  });

  it('stays MEDIUM when the proving CHECK does not test the column for NULL (a OR b)', async () => {
    const checks = await checksFor(
      'ALTER TABLE t ADD CONSTRAINT t_or CHECK (a IS NOT NULL OR b IS NOT NULL);\n' +
        'ALTER TABLE t ALTER COLUMN a SET NOT NULL;\n',
    );
    expect(checks.find((c) => c.ruleId === 'alter-column-set-not-null')?.risk).toBe(RiskLevel.MEDIUM);
  });

  it('stays MEDIUM on --min-pg-version 11 (the scan skip needs PG12+)', async () => {
    const checks = await checksFor(
      'ALTER TABLE t ADD CONSTRAINT t_a_nn CHECK (a IS NOT NULL) NOT VALID;\n' +
        'ALTER TABLE t VALIDATE CONSTRAINT t_a_nn;\n' +
        'ALTER TABLE t ALTER COLUMN a SET NOT NULL;\n',
      { ...config, minPostgresVersion: 11 },
    );
    expect(checks.find((c) => c.ruleId === 'alter-column-set-not-null')?.risk).toBe(RiskLevel.MEDIUM);
  });

  it('stays MEDIUM after the table or column is dropped and recreated', async () => {
    const checks = await checksFor(
      'ALTER TABLE t ADD CONSTRAINT t_a_nn CHECK (a IS NOT NULL) NOT VALID;\n' +
        'ALTER TABLE t VALIDATE CONSTRAINT t_a_nn;\n' +
        'ALTER TABLE t DROP COLUMN a;\n' +
        'ALTER TABLE t ADD COLUMN a int;\n' +
        'ALTER TABLE t ALTER COLUMN a SET NOT NULL;\n',
    );
    expect(checks.find((c) => c.ruleId === 'alter-column-set-not-null')?.risk).toBe(RiskLevel.MEDIUM);
  });

  it('the LSP analysis path agrees', async () => {
    const lsp = await analyzeText({
      content:
        HEADER +
        'ALTER TABLE t ADD CONSTRAINT t_a_nn CHECK (a IS NOT NULL) NOT VALID;\n' +
        'ALTER TABLE t VALIDATE CONSTRAINT t_a_nn;\n' +
        'ALTER TABLE t ALTER COLUMN a SET NOT NULL;\n',
      filePath: 'm.sql',
      config,
    });
    expect(lsp.checks.find((c) => c.ruleId === 'alter-column-set-not-null')?.risk).toBe(RiskLevel.LOW);
  });

  it('the context records state only after the statement that establishes it', async () => {
    const ctx = createAnalysisContext();
    const stmts = await parseSQL(
      'ALTER TABLE t ADD CONSTRAINT c CHECK (a IS NOT NULL) NOT VALID; ALTER TABLE t ALTER COLUMN a SET NOT NULL;',
    );
    const seen: string[] = [];
    for (const s of stmts) {
      seen.push(...applyRules(s, config, undefined, ctx).map((c) => `${c.ruleId}:${c.risk}`));
      recordStatement(ctx, s);
    }
    expect(seen).toContain('alter-column-set-not-null:MEDIUM');
  });
});
