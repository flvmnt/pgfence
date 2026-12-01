import { describe, it, expect } from 'vitest';
import { parseSQL } from '../src/parser.js';
import { checkDestructive } from '../src/rules/destructive.js';
import { createAnalysisContext, recordStatement } from '../src/analysis-context.js';
import { LockMode, RiskLevel } from '../src/types.js';
import type { CheckResult } from '../src/types.js';

/** Run checkDestructive on the last statement, with the earlier ones recorded in the context. */
async function dropChecks(sql: string, withContext = true): Promise<CheckResult[]> {
  const stmts = await parseSQL(sql);
  const ctx = createAnalysisContext();
  for (const stmt of stmts.slice(0, -1)) recordStatement(ctx, stmt);
  const last = stmts[stmts.length - 1];
  return checkDestructive(last, withContext ? ctx : undefined).filter((c) => c.ruleId === 'drop-constraint');
}

const RECIPE = `
ALTER TABLE t ADD CONSTRAINT chk_c_nn CHECK (c IS NOT NULL) NOT VALID;
ALTER TABLE t VALIDATE CONSTRAINT chk_c_nn;
ALTER TABLE t ALTER COLUMN c SET NOT NULL;
`;

// ATExecDropConstraint (tablecmds.c) only deletes the pg_constraint row for a CHECK: no
// table scan and no rewrite. The lock is still ACCESS EXCLUSIVE (AlterTableGetLockLevel,
// "AT_DropConstraint: as DROP INDEX"), but it is held only for the catalog change.
describe('drop-constraint on a CHECK that an earlier statement added', () => {
  it('is LOW when it drops the helper CHECK from the NOT NULL recipe', async () => {
    const [check] = await dropChecks(`${RECIPE}ALTER TABLE t DROP CONSTRAINT chk_c_nn;`);
    expect(check.risk).toBe(RiskLevel.LOW);
    expect(check.lockMode).toBe(LockMode.ACCESS_EXCLUSIVE);
    expect(check.message).toContain('CHECK');
    expect(check.message).toContain('no table scan');
  });

  it('is LOW for a named CHECK added by CREATE TABLE', async () => {
    const [check] = await dropChecks(
      'CREATE TABLE t (c int, CONSTRAINT chk_c_nn CHECK (c IS NOT NULL));\nALTER TABLE t DROP CONSTRAINT chk_c_nn;',
    );
    expect(check.risk).toBe(RiskLevel.LOW);
  });

  it('stays MEDIUM for a constraint pgfence cannot show to be a CHECK', async () => {
    const [check] = await dropChecks('ALTER TABLE t DROP CONSTRAINT some_other;');
    expect(check.risk).toBe(RiskLevel.MEDIUM);
  });

  it('stays MEDIUM when the name belongs to a different table', async () => {
    const [check] = await dropChecks(`${RECIPE}ALTER TABLE other DROP CONSTRAINT chk_c_nn;`);
    expect(check.risk).toBe(RiskLevel.MEDIUM);
  });

  it('stays MEDIUM without analysis context', async () => {
    const [check] = await dropChecks(`${RECIPE}ALTER TABLE t DROP CONSTRAINT chk_c_nn;`, false);
    expect(check.risk).toBe(RiskLevel.MEDIUM);
  });
});
