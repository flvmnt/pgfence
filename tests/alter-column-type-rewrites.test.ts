import { describe, it, expect } from 'vitest';
import { parseSQL } from '../src/parser.js';
import { checkAlterColumn } from '../src/rules/alter-column.js';
import { loadSnapshot } from '../src/schema-snapshot.js';
import type { SchemaSnapshot } from '../src/schema-snapshot.js';
import { RiskLevel } from '../src/types.js';
import type { PgfenceConfig } from '../src/types.js';

const config: PgfenceConfig = {
  format: 'sql',
  output: 'cli',
  minPostgresVersion: 14,
  maxAllowedRisk: RiskLevel.HIGH,
  requireLockTimeout: false,
  requireStatementTimeout: false,
};

const snapshot: SchemaSnapshot = {
  version: 1,
  generatedAt: '2026-01-01T00:00:00Z',
  tables: [{
    schemaName: 'public',
    tableName: 't',
    columns: [
      { columnName: 'code', dataType: 'character', udtName: 'bpchar', characterMaximumLength: 10, numericPrecision: null, numericScale: null, isNullable: true, columnDefault: null },
      { columnName: 'v', dataType: 'character varying', udtName: 'varchar', characterMaximumLength: 10, numericPrecision: null, numericScale: null, isNullable: true, columnDefault: null },
      { columnName: 'n', dataType: 'numeric', udtName: 'numeric', characterMaximumLength: null, numericPrecision: 10, numericScale: 2, isNullable: true, columnDefault: null },
      { columnName: 'tx', dataType: 'text', udtName: 'text', characterMaximumLength: null, numericPrecision: null, numericScale: null, isNullable: true, columnDefault: null },
      { columnName: 'u', dataType: 'numeric', udtName: 'numeric', characterMaximumLength: null, numericPrecision: null, numericScale: null, isNullable: true, columnDefault: null },
    ],
    constraints: [],
    indexes: [],
  }],
};

async function typeChange(sql: string): Promise<{ risk: RiskLevel; message: string }> {
  const [stmt] = await parseSQL(sql);
  const results = checkAlterColumn(stmt, config, loadSnapshot(snapshot));
  const check = results.find((c) => c.ruleId === 'alter-column-type');
  if (!check) throw new Error('no alter-column-type check');
  return { risk: check.risk, message: check.message };
}

describe('ALTER COLUMN TYPE ... USING', () => {
  // ALTER TABLE docs: a rewrite is skipped only if the USING clause does not change
  // the column contents.
  it('treats a USING expression that changes the contents as a rewrite', async () => {
    for (const using of ['lower(v)', "v || 'x'", 'upper(v)', "coalesce(v, '')"]) {
      const result = await typeChange(`ALTER TABLE t ALTER COLUMN v TYPE text USING ${using};`);
      expect(result.risk, using).toBe(RiskLevel.HIGH);
      expect(result.message, using).toContain('USING');
    }
  });

  it('treats a USING that reads a different column as a rewrite', async () => {
    const result = await typeChange('ALTER TABLE t ALTER COLUMN v TYPE text USING code;');
    expect(result.risk).toBe(RiskLevel.HIGH);
  });

  it('treats a USING cast to a different type than the target as a rewrite', async () => {
    const result = await typeChange('ALTER TABLE t ALTER COLUMN v TYPE text USING v::integer::text;');
    expect(result.risk).toBe(RiskLevel.HIGH);
  });

  it('keeps a bare same-column USING metadata-only', async () => {
    for (const using of ['v', 't.v', 'v::text']) {
      const result = await typeChange(`ALTER TABLE t ALTER COLUMN v TYPE text USING ${using};`);
      expect(result.risk, using).toBe(RiskLevel.LOW);
    }
  });

  it('keeps an unannotated varchar to text change metadata-only', async () => {
    const result = await typeChange('ALTER TABLE t ALTER COLUMN v TYPE text;');
    expect(result.risk).toBe(RiskLevel.LOW);
  });
});

describe('ALTER COLUMN TYPE binary-coercible pairs (pg_cast.dat)', () => {
  // pg_cast.dat (REL_17_STABLE): bpchar->text and bpchar->varchar use castfunc
  // text(bpchar), which trims the blank padding, so the table is rewritten.
  it('rewrites character(n) to text or varchar', async () => {
    for (const target of ['text', 'varchar', 'varchar(20)']) {
      const result = await typeChange(`ALTER TABLE t ALTER COLUMN code TYPE ${target};`);
      expect(result.risk, target).toBe(RiskLevel.HIGH);
      expect(result.message, target).toContain('character');
    }
  });

  it('keeps varchar to text and text to varchar (unbounded) metadata-only', async () => {
    expect((await typeChange('ALTER TABLE t ALTER COLUMN v TYPE text;')).risk).toBe(RiskLevel.LOW);
    expect((await typeChange('ALTER TABLE t ALTER COLUMN v TYPE varchar;')).risk).toBe(RiskLevel.LOW);
    expect((await typeChange('ALTER TABLE t ALTER COLUMN tx TYPE varchar;')).risk).toBe(RiskLevel.LOW);
  });

  // varchar_support() in varchar.c: the length coercion is dropped only when the
  // source is varchar(M) with M <= N.
  it('reports a verified varchar widening as definitively metadata-only', async () => {
    const result = await typeChange('ALTER TABLE t ALTER COLUMN v TYPE varchar(64);');
    expect(result.risk).toBe(RiskLevel.LOW);
    expect(result.message).not.toContain('requires schema to verify');
  });

  it('rewrites a varchar narrowing and a text to varchar(N) change', async () => {
    expect((await typeChange('ALTER TABLE t ALTER COLUMN v TYPE varchar(5);')).risk).toBe(RiskLevel.HIGH);
    expect((await typeChange('ALTER TABLE t ALTER COLUMN tx TYPE varchar(64);')).risk).toBe(RiskLevel.HIGH);
  });
});

describe('ALTER COLUMN TYPE numeric with a snapshot', () => {
  // numeric_support() in numeric.c: the coercion is dropped only when the source
  // typmod is valid, the scale is unchanged and the precision does not decrease.
  it('is metadata-only when only the precision widens', async () => {
    const result = await typeChange('ALTER TABLE t ALTER COLUMN n TYPE numeric(12,2);');
    expect(result.risk).toBe(RiskLevel.LOW);
    expect(result.message).not.toContain('requires schema to verify');
  });

  it('is metadata-only when nothing changes', async () => {
    expect((await typeChange('ALTER TABLE t ALTER COLUMN n TYPE numeric(10,2);')).risk).toBe(RiskLevel.LOW);
  });

  it('rewrites when the scale changes', async () => {
    const result = await typeChange('ALTER TABLE t ALTER COLUMN n TYPE numeric(12,4);');
    expect(result.risk).toBe(RiskLevel.HIGH);
    expect(result.message).toContain('scale changes from 2 to 4');
    expect(result.message).not.toContain('requires schema to verify');
  });

  it('rewrites when the precision decreases', async () => {
    const result = await typeChange('ALTER TABLE t ALTER COLUMN n TYPE numeric(8,2);');
    expect(result.risk).toBe(RiskLevel.HIGH);
    expect(result.message).toContain('precision decreases from 10 to 8');
  });

  it('treats numeric(p) as scale 0', async () => {
    expect((await typeChange('ALTER TABLE t ALTER COLUMN n TYPE numeric(12);')).risk).toBe(RiskLevel.HIGH);
  });

  it('rewrites when the current column is an unconstrained numeric', async () => {
    const result = await typeChange('ALTER TABLE t ALTER COLUMN u TYPE numeric(12,2);');
    expect(result.risk).toBe(RiskLevel.HIGH);
    expect(result.message).toContain('unconstrained numeric');
  });

  it('rewrites a non-numeric source', async () => {
    expect((await typeChange('ALTER TABLE t ALTER COLUMN v TYPE numeric(12,2);')).risk).toBe(RiskLevel.HIGH);
  });
});
