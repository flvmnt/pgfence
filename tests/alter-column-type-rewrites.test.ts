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
