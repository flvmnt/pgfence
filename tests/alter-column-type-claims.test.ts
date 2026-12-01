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

async function typeChange(sql: string, snapshot?: SchemaSnapshot): Promise<{ risk: RiskLevel; message: string }> {
  const [stmt] = await parseSQL(sql);
  const results = checkAlterColumn(stmt, config, snapshot ? loadSnapshot(snapshot) : undefined);
  const check = results.find((c) => c.ruleId === 'alter-column-type');
  if (!check) throw new Error('no alter-column-type check');
  return { risk: check.risk, message: check.message };
}

describe('ALTER COLUMN TYPE does not overclaim a rewrite when the source type is unknown', () => {
  // Outline: changeColumn("oauth_clients", "createdById", { type: UUID, allowNull: true })
  // re-emits TYPE uuid for a column that is already uuid.
  it('hedges an unchanged-type re-declaration (uuid)', async () => {
    const result = await typeChange('ALTER TABLE "oauth_clients" ALTER COLUMN "createdById" TYPE uuid;');
    expect(result.risk).toBe(RiskLevel.HIGH);
    expect(result.message).toContain('source type is unknown');
    expect(result.message).toContain('likely rewrites');
    expect(result.message).toContain('binary-coercible');
    expect(result.message).not.toMatch(/: rewrites the entire table/);
  });

  // Rallly: text to citext is binary coercible.
  it('lists the binary-compatible conversions, including citext and varchar widening', async () => {
    const result = await typeChange('ALTER TABLE users ALTER COLUMN email TYPE citext;');
    expect(result.risk).toBe(RiskLevel.HIGH);
    expect(result.message).toContain('text to citext');
    expect(result.message).toContain('varchar(n) widened');
    expect(result.message).toContain('varchar to text');
    expect(result.message).toContain('timestamp to/from timestamptz');
    expect(result.message).toContain('Dependent indexes are rebuilt');
  });

  it('names the target type, including its length modifier', async () => {
    const result = await typeChange('ALTER TABLE t ALTER COLUMN c TYPE char(8);');
    expect(result.message).toContain('TYPE bpchar(8)');
  });

  it('keeps the risk HIGH when the source type is unknown', async () => {
    for (const target of ['integer', 'bigint', 'jsonb', 'timestamptz', 'uuid']) {
      const result = await typeChange(`ALTER TABLE t ALTER COLUMN c TYPE ${target};`);
      expect(result.risk).toBe(RiskLevel.HIGH);
    }
  });

  it('still states the rewrite definitively when a snapshot proves the source type', async () => {
    const snapshot: SchemaSnapshot = {
      version: 1,
      generatedAt: '2026-01-01T00:00:00Z',
      tables: [{
        schemaName: 'public',
        tableName: 't',
        columns: [{
          columnName: 'c',
          dataType: 'text',
          udtName: 'text',
          characterMaximumLength: null,
          numericPrecision: null,
          numericScale: null,
          isNullable: true,
          columnDefault: null,
        }],
        constraints: [],
        indexes: [],
      }],
    };
    const result = await typeChange('ALTER TABLE public.t ALTER COLUMN c TYPE integer;', snapshot);
    expect(result.risk).toBe(RiskLevel.HIGH);
    expect(result.message).toContain('rewrites the entire table');
    expect(result.message).toContain('the current type is text');
    expect(result.message).not.toContain('source type is unknown');
  });
});
