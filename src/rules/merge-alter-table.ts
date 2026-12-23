/**
 * Rule: Repeated ALTER TABLE on one table
 *
 * Detects:
 * - Two or more consecutive ALTER TABLE statements on the same table that each need a table scan
 *   or rewrite that PostgreSQL would share if they were one statement (LOW). Reported on the
 *   second and later statements as merge-alter-table.
 *
 * "Share" is the precise condition, taken from tablecmds.c ATRewriteTables (phase 3): a table is
 * scanned or rewritten at most once per ALTER TABLE statement, and that one pass verifies every
 * pending NOT NULL (verify_new_notnull) and CHECK constraint (tab->constraints) and applies every
 * pending rewrite (column type change, rewriting ADD COLUMN, SET LOGGED / UNLOGGED, SET TABLESPACE,
 * SET ACCESS METHOD). So these actions cost one scan or rewrite per statement instead of one in
 * total. These do NOT share a pass and are not counted: ADD FOREIGN KEY (validated separately per
 * constraint), ADD UNIQUE / PRIMARY KEY / EXCLUDE (each builds its own index), VALIDATE CONSTRAINT
 * and NOT VALID adds (meant to be separate statements), and metadata-only actions.
 * See https://www.postgresql.org/docs/current/sql-altertable.html (several actions may be listed
 * in one ALTER TABLE).
 *
 * Only an uninterrupted run of ALTER TABLE statements is considered: any other statement between
 * them (an UPDATE backfill, a SET, a COMMIT) ends the run, because they may be separate on purpose.
 *
 * The reported lock mode is the strongest one the merged statements take (ACCESS EXCLUSIVE for
 * SET NOT NULL, type changes, CHECK and rewrites).
 */

import type { ParsedStatement } from '../parser.js';
import type { CheckResult } from '../types.js';
import { LockMode, RiskLevel, getBlockedOperations } from '../types.js';
import { makePreview } from '../parser.js';
import { sqlRelation } from '../sql-names.js';
import { getStatementTableKey } from '../table-ref.js';
import { isAddColumnRewriteRisk } from './policy.js';

interface AlterCmdNode {
  AlterTableCmd?: {
    subtype?: string;
    def?: {
      Constraint?: { contype?: string; skip_validation?: boolean };
    };
  };
}

interface AlterTableNode {
  relation?: { relname?: string };
  objtype?: string;
  cmds?: AlterCmdNode[];
}

/** True when the command is a scan or rewrite that shares one pass with sibling commands. */
function sharesScanOrRewrite(cmd: AlterCmdNode): boolean {
  const alter = cmd.AlterTableCmd;
  if (!alter) return false;
  switch (alter.subtype) {
    case 'AT_SetNotNull':
    case 'AT_AlterColumnType':
    case 'AT_SetLogged':
    case 'AT_SetUnLogged':
    case 'AT_SetTableSpace':
    case 'AT_SetAccessMethod':
      return true;
    case 'AT_AddColumn':
      return isAddColumnRewriteRisk(alter as Parameters<typeof isAddColumnRewriteRisk>[0]);
    case 'AT_AddConstraint': {
      const constraint = alter.def?.Constraint;
      // Only a validated CHECK is verified in the shared scan.
      return constraint?.contype === 'CONSTR_CHECK' && constraint.skip_validation !== true;
    }
    default:
      return false;
  }
}

export function checkMergeAlterTable(stmts: ParsedStatement[]): Map<ParsedStatement, CheckResult[]> {
  const results = new Map<ParsedStatement, CheckResult[]>();
  // Table key -> first statement of the current run that needs a shared scan or rewrite.
  let firstByTable = new Map<string, ParsedStatement>();

  for (const stmt of stmts) {
    const node = stmt.node as AlterTableNode;
    if (stmt.nodeType !== 'AlterTableStmt' || node.objtype !== 'OBJECT_TABLE') {
      firstByTable = new Map();
      continue;
    }
    if (!(node.cmds ?? []).some(sharesScanOrRewrite)) continue;

    const key = getStatementTableKey(stmt);
    if (key === null) continue;

    const first = firstByTable.get(key);
    if (first === undefined) {
      firstByTable.set(key, stmt);
      continue;
    }

    const tableName = node.relation?.relname ?? null;
    // SET NOT NULL scans only when no validated CHECK (col IS NOT NULL) proves the column
    // non-null (tablecmds.c ATExecSetNotNull, PG12+). This rule has no view of that proof, so
    // the wording must not state a scan as certain when SET NOT NULL is the reason it fired.
    const sharing = (node.cmds ?? []).filter(sharesScanOrRewrite);
    const hasSetNotNull = sharing.some((cmd) => cmd.AlterTableCmd?.subtype === 'AT_SetNotNull');
    const onlySetNotNull = sharing.every((cmd) => cmd.AlterTableCmd?.subtype === 'AT_SetNotNull');
    const setNotNullNote = hasSetNotNull
      ? ' (SET NOT NULL scans unless a validated CHECK (col IS NOT NULL) already proves the column non-null, PG12+)'
      : '';
    const verb = onlySetNotNull ? 'may scan' : 'scans or rewrites';
    results.set(stmt, [{
      statement: stmt.sql,
      statementPreview: makePreview(stmt.sql),
      tableName,
      lockMode: LockMode.ACCESS_EXCLUSIVE,
      blocks: getBlockedOperations(LockMode.ACCESS_EXCLUSIVE),
      risk: RiskLevel.LOW,
      message: `ALTER TABLE "${tableName}" again: this statement ${verb} the table separately from "${makePreview(first.sql, 60)}"${setNotNullNote}. Actions listed in one ALTER TABLE share a single scan or rewrite, so merging them costs one pass and one lock acquisition instead of several`,
      ruleId: 'merge-alter-table',
      safeRewrite: {
        description: 'Combine the actions into one ALTER TABLE statement',
        steps: [
          `ALTER TABLE ${sqlRelation(node.relation)} <action 1>, <action 2>;`,
          `-- Keep ADD CONSTRAINT ... NOT VALID and VALIDATE CONSTRAINT as separate statements.`,
        ],
      },
    }]);
  }

  return results;
}
