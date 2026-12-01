import { describe, it, expect } from 'vitest';
import { parseSQL } from '../src/parser.js';
import { checkRenameObject } from '../src/rules/rename-object.js';
import { LockMode, RiskLevel } from '../src/types.js';
import type { PgfenceConfig } from '../src/types.js';

function configFor(minPostgresVersion: number): PgfenceConfig {
  return {
    format: 'sql',
    output: 'cli',
    minPostgresVersion,
    maxAllowedRisk: RiskLevel.HIGH,
    requireLockTimeout: false,
    requireStatementTimeout: false,
  };
}

async function renameIndex(version: number) {
  const [stmt] = await parseSQL('ALTER INDEX idx_a RENAME TO idx_b;');
  const [check] = checkRenameObject(stmt, configFor(version));
  return check;
}

// PostgreSQL REL_12 introduced `lockmode = is_index_stmt ? ShareUpdateExclusiveLock :
// AccessExclusiveLock` in RenameRelation() (tablecmds.c). REL_11 always used
// AccessExclusiveLock.
describe('ALTER INDEX ... RENAME lock mode by Postgres version', () => {
  it('is SHARE UPDATE EXCLUSIVE on PG12 and later', async () => {
    for (const version of [12, 14, 17]) {
      const check = await renameIndex(version);
      expect(check.lockMode, `PG${version}`).toBe(LockMode.SHARE_UPDATE_EXCLUSIVE);
    }
  });

  it('is ACCESS EXCLUSIVE on the index before PG12', async () => {
    for (const version of [9, 10, 11]) {
      const check = await renameIndex(version);
      expect(check.lockMode, `PG${version}`).toBe(LockMode.ACCESS_EXCLUSIVE);
      expect(check.message, `PG${version}`).toContain('before PG12');
    }
  });

  it('does not change the lock mode of other renames', async () => {
    const [stmt] = await parseSQL('ALTER TABLE t RENAME CONSTRAINT a TO b;');
    expect(checkRenameObject(stmt, configFor(11))[0].lockMode).toBe(LockMode.ACCESS_EXCLUSIVE);
  });
});
