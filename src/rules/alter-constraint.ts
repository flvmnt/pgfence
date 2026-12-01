/**
 * Rule: ALTER CONSTRAINT checks
 *
 * Detects:
 * - ALTER CONSTRAINT ... ENFORCED (PG18): re-enables a NOT ENFORCED foreign key,
 *   creating its triggers and validating every existing row under ACCESS EXCLUSIVE
 * - ALTER CONSTRAINT ... NOT ENFORCED (PG18): drops the foreign key triggers,
 *   brief ACCESS EXCLUSIVE on both tables, no scan
 * - ALTER CONSTRAINT ... [NOT] DEFERRABLE / INITIALLY ...: metadata only,
 *   brief ACCESS EXCLUSIVE
 * - ALTER CONSTRAINT ... [NO] INHERIT (PG18, not-null constraints)
 *
 * Source (REL_18_STABLE src/backend/commands/tablecmds.c, same in REL_17_STABLE):
 * - AlterTableGetLockLevel(): AT_AlterConstraint is in the AccessExclusiveLock
 *   group ("affect write operations only. XXX Theoretically, these could be
 *   ShareRowExclusiveLock"). VALIDATE CONSTRAINT (AT_ValidateConstraint) is
 *   ShareUpdateExclusiveLock, which is why it is the safe route.
 * - ATExecAlterConstrEnforceability(): when a constraint flips to ENFORCED it
 *   recreates the RI triggers (createForeignKeyActionTriggers creates triggers
 *   on the referenced table via CreateTrigger, which takes ShareRowExclusiveLock
 *   there; trigger.c) and appends a NewConstraint to the table's work queue, so
 *   Phase 3 (ATRewriteTables) runs validateForeignKeyConstraint over every row
 *   of the table while the ACCESS EXCLUSIVE lock is still held.
 * - Flipping to NOT ENFORCED calls DropForeignKeyConstraintTriggers, and
 *   RemoveTriggerById opens the owning relation with AccessExclusiveLock, so the
 *   referenced table is locked ACCESS EXCLUSIVE too (metadata change, no scan).
 * - ATExecAlterConstraint(): enforceability can only be altered on foreign keys
 *   in PG18 ("cannot alter enforceability of constraint"); CHECK support is PG19.
 *   A statement cannot tell which kind the named constraint is, so ENFORCED is
 *   always reported at the scan-and-lock level.
 * - ATExecValidateConstraint(): "cannot validate NOT ENFORCED constraint", so a
 *   NOT ENFORCED constraint cannot be moved to enforced via VALIDATE; the safe
 *   route is to drop it and re-add it as NOT VALID, then VALIDATE.
 * - The scan only runs when the constraint is currently NOT ENFORCED
 *   (`currcon->conenforced != cmdcon->is_enforced`); pgfence cannot see the
 *   current state from the statement, so it reports the worst case.
 */

import type { ParsedStatement } from '../parser.js';
import type { CheckResult } from '../types.js';
import { LockMode, RiskLevel, getBlockedOperations } from '../types.js';
import { makePreview } from '../parser.js';

interface AlterConstraintDef {
  conname?: string;
  alterEnforceability?: boolean;
  /** Absent when false (NOT ENFORCED): protobuf JSON omits default values. */
  is_enforced?: boolean;
  alterDeferrability?: boolean;
  deferrable?: boolean;
  initdeferred?: boolean;
  alterInheritability?: boolean;
  noinherit?: boolean;
}

interface AlterTableCmd {
  AlterTableCmd: {
    subtype: string;
    def?: {
      ATAlterConstraint?: AlterConstraintDef;
    };
  };
}

function quoteIdentifier(identifier: string): string {
  return `"${identifier.replace(/"/g, '""')}"`;
}

function describeDeferrability(def: AlterConstraintDef): string {
  const parts: string[] = [def.deferrable === true ? 'DEFERRABLE' : 'NOT DEFERRABLE'];
  if (def.initdeferred === true) parts.push('INITIALLY DEFERRED');
  return parts.join(' ');
}

export function checkAlterConstraint(stmt: ParsedStatement): CheckResult[] {
  if (stmt.nodeType !== 'AlterTableStmt') return [];

  const node = stmt.node as {
    relation?: { relname: string };
    cmds?: AlterTableCmd[];
  };
  const tableName = node.relation?.relname ?? null;
  const results: CheckResult[] = [];

  for (const cmd of node.cmds ?? []) {
    const c = cmd.AlterTableCmd;
    if (c.subtype !== 'AT_AlterConstraint') continue;
    const def = c.def?.ATAlterConstraint;
    if (!def) continue;

    const conName = def.conname ?? '<unnamed>';
    const quotedName = quoteIdentifier(conName);
    const quotedTable = tableName ? quoteIdentifier(tableName) : '<table>';

    if (def.alterEnforceability === true && def.is_enforced === true) {
      results.push({
        statement: stmt.sql,
        statementPreview: makePreview(stmt.sql),
        tableName,
        lockMode: LockMode.ACCESS_EXCLUSIVE,
        blocks: getBlockedOperations(LockMode.ACCESS_EXCLUSIVE),
        risk: RiskLevel.HIGH,
        message: `ALTER CONSTRAINT "${conName}" ENFORCED: when the constraint is currently NOT ENFORCED, PostgreSQL creates the constraint triggers and validates every existing row while holding ACCESS EXCLUSIVE on "${tableName}" (and SHARE ROW EXCLUSIVE on the referenced table), blocking reads and writes for the whole scan. VALIDATE CONSTRAINT cannot be used on a NOT ENFORCED constraint`,
        ruleId: 'alter-constraint-enforced',
        safeRewrite: {
          description: 'Re-create the constraint as enforced but NOT VALID, then validate it separately (SHARE UPDATE EXCLUSIVE, does not block reads or writes)',
          steps: [
            `-- Run the DROP and the ADD ... NOT VALID in one transaction so the constraint is never absent:`,
            `ALTER TABLE ${quotedTable} DROP CONSTRAINT ${quotedName};`,
            `ALTER TABLE ${quotedTable} ADD CONSTRAINT ${quotedName} FOREIGN KEY (...) REFERENCES ...(...) NOT VALID;`,
            `COMMIT;`,
            `-- Then, in a separate transaction:`,
            `ALTER TABLE ${quotedTable} VALIDATE CONSTRAINT ${quotedName};`,
          ],
        },
      });
    }

    if (def.alterEnforceability === true && def.is_enforced !== true) {
      results.push({
        statement: stmt.sql,
        statementPreview: makePreview(stmt.sql),
        tableName,
        lockMode: LockMode.ACCESS_EXCLUSIVE,
        blocks: getBlockedOperations(LockMode.ACCESS_EXCLUSIVE),
        risk: RiskLevel.LOW,
        message: `ALTER CONSTRAINT "${conName}" NOT ENFORCED: drops the foreign key triggers under a brief ACCESS EXCLUSIVE lock on "${tableName}" and on the referenced table, no table scan. Rows are no longer checked on write, and re-enabling with ENFORCED later validates every row under ACCESS EXCLUSIVE`,
        ruleId: 'alter-constraint',
      });
    }

    if (def.alterDeferrability === true) {
      results.push({
        statement: stmt.sql,
        statementPreview: makePreview(stmt.sql),
        tableName,
        lockMode: LockMode.ACCESS_EXCLUSIVE,
        blocks: getBlockedOperations(LockMode.ACCESS_EXCLUSIVE),
        risk: RiskLevel.LOW,
        message: `ALTER CONSTRAINT "${conName}" ${describeDeferrability(def)}: metadata-only change, but it takes ACCESS EXCLUSIVE on "${tableName}" while it runs`,
        ruleId: 'alter-constraint',
      });
    }

    if (def.alterInheritability === true) {
      const noInherit = def.noinherit === true;
      results.push({
        statement: stmt.sql,
        statementPreview: makePreview(stmt.sql),
        tableName,
        lockMode: LockMode.ACCESS_EXCLUSIVE,
        blocks: getBlockedOperations(LockMode.ACCESS_EXCLUSIVE),
        risk: noInherit ? RiskLevel.LOW : RiskLevel.MEDIUM,
        message: noInherit
          ? `ALTER CONSTRAINT "${conName}" NO INHERIT: catalog-only change under ACCESS EXCLUSIVE on "${tableName}"`
          : `ALTER CONSTRAINT "${conName}" INHERIT: sets the not-null constraint on every child table under ACCESS EXCLUSIVE, which scans each child table that does not already have a validated NOT NULL`,
        ruleId: 'alter-constraint',
      });
    }
  }

  return results;
}
