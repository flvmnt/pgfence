import { describe, it, expect } from 'vitest';
import { parseSQL } from '../src/parser.js';
import { checkAddColumn } from '../src/rules/add-column.js';
import { classifyDefaultExpression } from '../src/rules/default-volatility.js';
import { checkPolicies } from '../src/rules/policy.js';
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

async function addColumnRules(defaultExpr: string, notNull = false): Promise<string[]> {
  const sql = `ALTER TABLE "t" ADD COLUMN "c" text[] ${notNull ? 'NOT NULL ' : ''}DEFAULT ${defaultExpr};`;
  const [stmt] = await parseSQL(sql);
  return checkAddColumn(stmt, config).map((c) => c.ruleId);
}

describe('ADD COLUMN default volatility (PG11+ fast default for any non-volatile default)', () => {
  // Real defaults from the OSS migration scan that were wrongly reported as table rewrites.
  const fastDefaults: Array<[string, string]> = [
    ['empty array cast', "ARRAY[]::TEXT[]"],
    ['enum array cast', `ARRAY['USER']::"Role"[]`],
    ['integer array cast', 'ARRAY[100]::INTEGER[]'],
    ['decode of hex literal', "decode('ff00', 'hex')"],
    ['constant arithmetic', '(1 + 1)'],
    ['negative literal', '-1'],
    ['cast of literal', "'{}'::jsonb"],
    ['lower of literal', "lower('ABC')"],
    ['schema-qualified built-in', "pg_catalog.lower('ABC')"],
    ['coalesce of literals', "coalesce('a', 'b')"],
    ['concatenation of literals', "'a' || 'b'"],
    ['jsonb_build_object over literals', "jsonb_build_object('a', 1)"],
    ['array_append over array literal', "array_append(ARRAY[]::int[], 1)"],
  ];
  for (const [name, expr] of fastDefaults) {
    it(`treats ${name} as a fast default: ${expr}`, async () => {
      const rules = await addColumnRules(expr);
      expect(rules).not.toContain('add-column-non-constant-default');
      expect(rules.some((r) => r === 'add-column-constant-default' || r === 'add-column-stable-default')).toBe(true);
    });
  }

  it('keeps NOT NULL + constant array default metadata-only', async () => {
    const rules = await addColumnRules('ARRAY[]::TEXT[]', true);
    expect(rules).toContain('add-column-constant-default');
    expect(rules).not.toContain('add-column-not-null-no-default');
  });

  const stableDefaults = ['now()', 'CURRENT_TIMESTAMP', 'CURRENT_USER', "now() + interval '1 day'", "date_trunc('day', now())"];
  for (const expr of stableDefaults) {
    it(`treats stable ${expr} as a fast default`, async () => {
      const rules = await addColumnRules(expr);
      expect(rules).toContain('add-column-stable-default');
    });
  }

  const volatileDefaults: Array<[string, string]> = [
    ['nextval', "nextval('seq')"],
    ['random', 'random()'],
    ['gen_random_uuid', 'gen_random_uuid()'],
    ['clock_timestamp', 'clock_timestamp()'],
    ['timeofday', 'timeofday()'],
    ['user function', 'my_default()'],
    ['schema-qualified user function', 'app.lower(\'x\')'],
    ['volatile function nested in an immutable one', 'lower(gen_random_uuid()::text)'],
    ['volatile function inside an array', 'ARRAY[random()]'],
    ['volatile function inside arithmetic', '1 + random()'],
    ['volatile function inside coalesce', "coalesce(nextval('s')::text, 'a')"],
    ['unknown operator', "'a' ~~ 'b'"],
    ['extension function', 'uuid_generate_v4()'],
  ];
  for (const [name, expr] of volatileDefaults) {
    it(`still flags ${name} as volatile: ${expr}`, async () => {
      const rules = await addColumnRules(expr);
      expect(rules).toContain('add-column-non-constant-default');
    });
  }

  it('policy fast-default detection agrees with the add-column rule', async () => {
    const lockFirst = "SET lock_timeout = '2s';\n";
    for (const expr of ["ARRAY[]::TEXT[]", "decode('ff', 'hex')"]) {
      const stmts = await parseSQL(`${lockFirst}ALTER TABLE t ADD COLUMN c text[] DEFAULT ${expr};`);
      const violations = checkPolicies(stmts, { ...config, requireLockTimeout: true });
      // lock_timeout comes before the ADD COLUMN, and a fast default is not an
      // ACCESS EXCLUSIVE "dangerous" statement, so no ordering violation either way.
      expect(violations.some((v) => v.ruleId === 'lock-timeout-after-dangerous-statement')).toBe(false);
    }
    const stmts = await parseSQL("ALTER TABLE t ADD COLUMN c int DEFAULT 1;\nSET lock_timeout = '2s';");
    expect(
      checkPolicies(stmts, config).some((v) => v.ruleId === 'lock-timeout-after-dangerous-statement'),
    ).toBe(false);
    const volatile = await parseSQL("ALTER TABLE t ADD COLUMN c int DEFAULT random();\nSET lock_timeout = '2s';");
    expect(
      checkPolicies(volatile, config).some((v) => v.ruleId === 'lock-timeout-after-dangerous-statement'),
    ).toBe(true);
  });

  it('classifies constant, stable and volatile expressions', async () => {
    async function kind(expr: string): Promise<string> {
      const [stmt] = await parseSQL(`ALTER TABLE t ADD COLUMN c int DEFAULT ${expr}`);
      const node = stmt.node as {
        cmds: Array<{ AlterTableCmd: { def: { ColumnDef: { constraints: Array<{ Constraint: { raw_expr: Record<string, unknown> } }> } } } }>;
      };
      return classifyDefaultExpression(node.cmds[0].AlterTableCmd.def.ColumnDef.constraints[0].Constraint.raw_expr);
    }
    expect(await kind('ARRAY[]::text[]')).toBe('constant');
    expect(await kind("decode('ff','hex')")).toBe('constant');
    expect(await kind('now()')).toBe('stable');
    expect(await kind('random()')).toBe('volatile');
  });
});
