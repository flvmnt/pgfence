import { describe, it, expect } from 'vitest';
import { parseSQL } from '../src/parser.js';
import { createAnalysisContext, getProvingChecks, getTableKind, recordStatement } from '../src/analysis-context.js';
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

describe('column changes invalidate CHECK proofs', () => {
  const PROVE =
    'ALTER TABLE t ADD CONSTRAINT t_a_nn CHECK (a IS NOT NULL) NOT VALID;\n' +
    'ALTER TABLE t VALIDATE CONSTRAINT t_a_nn;\n';

  it('RENAME COLUMN of the proven column', async () => {
    const risk = await setNotNullRisk(
      PROVE +
        'ALTER TABLE t RENAME COLUMN a TO b;\n' +
        'ALTER TABLE t ADD COLUMN a int;\n' +
        'ALTER TABLE t ALTER COLUMN a SET NOT NULL;\n',
    );
    expect(risk).toBe(RiskLevel.MEDIUM);
  });

  it('ALTER COLUMN TYPE of the proven column', async () => {
    const risk = await setNotNullRisk(
      PROVE +
        'ALTER TABLE t ALTER COLUMN a TYPE bigint;\n' +
        'ALTER TABLE t ALTER COLUMN a SET NOT NULL;\n',
    );
    expect(risk).toBe(RiskLevel.MEDIUM);
  });

  it('DROP COLUMN of the proven column', async () => {
    const risk = await setNotNullRisk(
      PROVE +
        'ALTER TABLE t DROP COLUMN a;\n' +
        'ALTER TABLE t ADD COLUMN a int;\n' +
        'ALTER TABLE t ALTER COLUMN a SET NOT NULL;\n',
    );
    expect(risk).toBe(RiskLevel.MEDIUM);
  });

  it('renaming an unrelated column keeps the proof', async () => {
    const risk = await setNotNullRisk(
      PROVE +
        'ALTER TABLE t RENAME COLUMN c TO d;\n' +
        'ALTER TABLE t ALTER COLUMN a SET NOT NULL;\n',
    );
    expect(risk).toBe(RiskLevel.LOW);
  });
});

describe('identifiers are compared the way Postgres does (case-sensitive once folded)', () => {
  it('a quoted "A" CHECK does not prove the column a', async () => {
    const risk = await setNotNullRisk(
      'ALTER TABLE t ADD CONSTRAINT ck CHECK ("A" IS NOT NULL);\n' +
        'ALTER TABLE t ALTER COLUMN a SET NOT NULL;\n',
    );
    expect(risk).toBe(RiskLevel.MEDIUM);
  });

  it('a quoted "A" CHECK proves the quoted column "A"', async () => {
    const risk = await setNotNullRisk(
      'ALTER TABLE t ADD CONSTRAINT ck CHECK ("A" IS NOT NULL);\n' +
        'ALTER TABLE t ALTER COLUMN "A" SET NOT NULL;\n',
    );
    expect(risk).toBe(RiskLevel.LOW);
  });

  it('a CHECK on table "T" does not prove table t', async () => {
    const risk = await setNotNullRisk(
      'ALTER TABLE "T" ADD CONSTRAINT ck CHECK (a IS NOT NULL);\n' +
        'ALTER TABLE t ALTER COLUMN a SET NOT NULL;\n',
    );
    expect(risk).toBe(RiskLevel.MEDIUM);
  });

  it('VALIDATE CONSTRAINT with a differently-cased quoted name does not validate the CHECK', async () => {
    const risk = await setNotNullRisk(
      'ALTER TABLE t ADD CONSTRAINT ck CHECK (a IS NOT NULL) NOT VALID;\n' +
        'ALTER TABLE t VALIDATE CONSTRAINT "CK";\n' +
        'ALTER TABLE t ALTER COLUMN a SET NOT NULL;\n',
    );
    expect(risk).toBe(RiskLevel.MEDIUM);
  });

  it('getProvingChecks does not fold the column name', async () => {
    const ctx = createAnalysisContext();
    const stmts = await parseSQL('ALTER TABLE t ADD CONSTRAINT ck CHECK ("A" IS NOT NULL);');
    for (const s of stmts) recordStatement(ctx, s);
    expect(getProvingChecks(ctx, { relname: 't' }, 'a')).toEqual([]);
    expect(getProvingChecks(ctx, { relname: 't' }, 'A')).toEqual(['ck']);
  });
});

describe('a CHECK that does not reach inheritance children does not prove SET NOT NULL', () => {
  it('NO INHERIT', async () => {
    const risk = await setNotNullRisk(
      'ALTER TABLE t ADD CONSTRAINT ck CHECK (a IS NOT NULL) NO INHERIT;\n' +
        'ALTER TABLE t ALTER COLUMN a SET NOT NULL;\n',
    );
    expect(risk).toBe(RiskLevel.MEDIUM);
  });

  it('NO INHERIT inside CREATE TABLE', async () => {
    const ctx = createAnalysisContext();
    const stmts = await parseSQL(
      'CREATE TABLE t (a int, CONSTRAINT ck CHECK (a IS NOT NULL) NO INHERIT, CONSTRAINT ok CHECK (a IS NOT NULL));',
    );
    for (const s of stmts) recordStatement(ctx, s);
    expect(getProvingChecks(ctx, { relname: 't' }, 'a')).toEqual(['ok']);
  });

  it('ALTER TABLE ONLY', async () => {
    const risk = await setNotNullRisk(
      'ALTER TABLE ONLY t ADD CONSTRAINT ck CHECK (a IS NOT NULL);\n' +
        'ALTER TABLE t ALTER COLUMN a SET NOT NULL;\n',
    );
    expect(risk).toBe(RiskLevel.MEDIUM);
  });

  it('a normal recursing CHECK still proves it', async () => {
    const risk = await setNotNullRisk(
      'ALTER TABLE t ADD CONSTRAINT ck CHECK (a IS NOT NULL);\n' +
        'ALTER TABLE t ALTER COLUMN a SET NOT NULL;\n',
    );
    expect(risk).toBe(RiskLevel.LOW);
  });
});
