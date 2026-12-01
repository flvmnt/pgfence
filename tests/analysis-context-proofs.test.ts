import { describe, it, expect } from 'vitest';
import { parseSQL } from '../src/parser.js';
import { createAnalysisContext, getTableKind, recordStatement } from '../src/analysis-context.js';
import { RiskLevel } from '../src/types.js';
import { checksFor, useTempDirs } from './helpers/accuracy.js';

useTempDirs();

async function setNotNullRisk(body: string): Promise<RiskLevel | undefined> {
  const checks = await checksFor(body);
  return checks.filter((c) => c.ruleId === 'alter-column-set-not-null').at(-1)?.risk;
}

describe('CREATE TABLE IF NOT EXISTS establishes nothing about an existing table', () => {
  it('does not record a CHECK proof', async () => {
    const risk = await setNotNullRisk(
      'CREATE TABLE IF NOT EXISTS t (a int, CONSTRAINT t_a_nn CHECK (a IS NOT NULL));\n' +
        'ALTER TABLE t ALTER COLUMN a SET NOT NULL;\n',
    );
    expect(risk).toBe(RiskLevel.MEDIUM);
  });

  it('does not record the partition kind', async () => {
    const ctx = createAnalysisContext();
    const stmts = await parseSQL('CREATE TABLE IF NOT EXISTS t (a int) PARTITION BY RANGE (a);');
    for (const s of stmts) recordStatement(ctx, s);
    expect(getTableKind({ relname: 't' }, ctx)).toBe('unknown');
  });

  it('does not clear proofs recorded for the table by an earlier statement', async () => {
    const risk = await setNotNullRisk(
      'ALTER TABLE t ADD CONSTRAINT t_a_nn CHECK (a IS NOT NULL) NOT VALID;\n' +
        'ALTER TABLE t VALIDATE CONSTRAINT t_a_nn;\n' +
        'CREATE TABLE IF NOT EXISTS t (a int);\n' +
        'ALTER TABLE t ALTER COLUMN a SET NOT NULL;\n',
    );
    expect(risk).toBe(RiskLevel.LOW);
  });
});
