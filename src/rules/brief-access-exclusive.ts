/**
 * Rule: Catalog-only changes under ACCESS EXCLUSIVE
 *
 * None of these scan or rewrite the table, so the lock is short once granted. It still has to wait for
 * every running query, and every later query waits behind it, which is why lock_timeout matters.
 *
 * Detects (brief-access-exclusive, LOW), with the PostgreSQL source checked on REL_14 to REL_19:
 * - ALTER TABLE ... OWNER TO, SET STORAGE, SET COMPRESSION, OF, NOT OF, ENABLE/DISABLE RULE,
 *   REPLICA IDENTITY DEFAULT/USING INDEX, SET (user_catalog_table), and any other subcommand no rule
 *   reports (AlterTableGetLockLevel in tablecmds.c; an unknown one is assumed to be the strongest lock)
 * - CREATE RULE and DROP RULE (rewriteDefine.c DefineQueryRewrite, rewriteRemove.c RemoveRewriteRuleById)
 * - CREATE OR REPLACE VIEW (view.c DefineVirtualRelation) and ALTER VIEW SET, on the view
 *
 * Also detects drop-owned (CRITICAL) and alter-domain-validate (HIGH).
 */

import type { ParsedStatement } from '../parser.js';
import { makePreview } from '../parser.js';
import type { CheckResult } from '../types.js';
import { LockMode, RiskLevel, getBlockedOperations } from '../types.js';
import { terminateStatement } from '../sql-pieces.js';

/** Subcommands another rule already reports. */
const COVERED_SUBTYPES: ReadonlySet<string> = new Set([
  'AT_AddColumn', 'AT_DropColumn', 'AT_AlterColumnType', 'AT_ColumnDefault', 'AT_CookedColumnDefault',
  'AT_SetNotNull', 'AT_DropNotNull', 'AT_SetExpression', 'AT_DropExpression',
  'AT_AddIdentity', 'AT_SetIdentity', 'AT_DropIdentity',
  'AT_AddConstraint', 'AT_AddIndexConstraint', 'AT_AlterConstraint', 'AT_ValidateConstraint', 'AT_DropConstraint',
  'AT_SetLogged', 'AT_SetUnLogged', 'AT_SetTableSpace', 'AT_SetAccessMethod',
  'AT_AttachPartition', 'AT_DetachPartition', 'AT_AddInherit', 'AT_DropInherit',
  'AT_EnableTrig', 'AT_EnableAlwaysTrig', 'AT_EnableReplicaTrig', 'AT_EnableTrigAll', 'AT_EnableTrigUser',
  'AT_DisableTrig', 'AT_DisableTrigAll', 'AT_DisableTrigUser',
  'AT_EnableRowSecurity', 'AT_DisableRowSecurity', 'AT_ForceRowSecurity', 'AT_NoForceRowSecurity',
]);

/**
 * Subcommands that take SHARE UPDATE EXCLUSIVE or less, so reads and writes continue. Storage
 * parameters are listed here and checked by name below.
 */
const WEAK_SUBTYPES: ReadonlySet<string> = new Set([
  'AT_SetStatistics', 'AT_SetOptions', 'AT_ResetOptions', 'AT_ClusterOn', 'AT_DropCluster',
  'AT_SetRelOptions', 'AT_ResetRelOptions', 'AT_DetachPartitionFinalize',
]);

const SUBTYPE_LABELS: Readonly<Record<string, string>> = {
  AT_ChangeOwner: 'OWNER TO', AT_SetStorage: 'SET STORAGE', AT_SetCompression: 'SET COMPRESSION',
  AT_AddOf: 'OF', AT_DropOf: 'NOT OF', AT_ReplicaIdentity: 'REPLICA IDENTITY',
  AT_DropOids: 'SET WITHOUT OIDS', AT_EnableRule: 'ENABLE RULE', AT_EnableAlwaysRule: 'ENABLE ALWAYS RULE',
  AT_EnableReplicaRule: 'ENABLE REPLICA RULE', AT_DisableRule: 'DISABLE RULE',
};

interface AlterNode {
  objtype?: string;
  relation?: { relname?: string; schemaname?: string };
  cmds?: Array<{ AlterTableCmd?: { subtype?: string; def?: unknown } }>;
}

function briefFinding(stmt: ParsedStatement, tableName: string | null, action: string, target: string): CheckResult {
  return {
    statement: stmt.sql,
    statementPreview: makePreview(stmt.sql),
    tableName,
    lockMode: LockMode.ACCESS_EXCLUSIVE,
    blocks: getBlockedOperations(LockMode.ACCESS_EXCLUSIVE),
    risk: RiskLevel.LOW,
    message: `${action} on ${target}: changes only the catalog, but takes ACCESS EXCLUSIVE, so it waits for every running query and blocks the ones that arrive after it`,
    ruleId: 'brief-access-exclusive',
    safeRewrite: {
      description: 'There is no weaker form. Bound the wait with lock_timeout and retry',
      steps: [`SET lock_timeout = '2s';`, terminateStatement(stmt.sql), `-- Retry if lock_timeout expires.`],
    },
  };
}

function uncoveredAction(subtype: string, def: unknown): string | null {
  if (COVERED_SUBTYPES.has(subtype)) return null;
  if (subtype === 'AT_SetRelOptions' || subtype === 'AT_ResetRelOptions') {
    // reloptions.c: user_catalog_table is the only heap parameter that needs AccessExclusiveLock.
    const items = (def as { List?: { items?: Array<{ DefElem?: { defname?: string } }> } } | undefined)?.List?.items;
    const strong = items?.some((item) => item.DefElem?.defname === 'user_catalog_table');
    return strong ? 'SET (user_catalog_table)' : null;
  }
  if (WEAK_SUBTYPES.has(subtype)) return null;
  if (subtype === 'AT_ReplicaIdentity') {
    const type = (def as { ReplicaIdentityStmt?: { identity_type?: string } } | undefined)?.ReplicaIdentityStmt?.identity_type;
    // FULL and NOTHING have their own rules.
    return type === 'f' || type === 'n' ? null : 'REPLICA IDENTITY';
  }
  return SUBTYPE_LABELS[subtype] ?? subtype.replace(/^AT_/, '').replace(/([a-z])([A-Z])/g, '$1 $2').toUpperCase();
}

export function checkBriefAccessExclusive(stmt: ParsedStatement): CheckResult[] {
  switch (stmt.nodeType) {
    case 'AlterTableStmt': {
      const node = stmt.node as AlterNode;
      const objtype = node.objtype ?? 'OBJECT_TABLE';
      if (objtype === 'OBJECT_VIEW' && node.cmds?.some((cmd) => /^AT_(?:Re)?[sS]etRelOptions$/.test(cmd.AlterTableCmd?.subtype ?? ''))) {
        // On a view every option takes the strong lock (reloptions.c, security_barrier and the others).
        return [briefFinding(stmt, node.relation?.relname ?? null, 'ALTER VIEW SET', `view "${node.relation?.relname}"`)];
      }
      if (objtype !== 'OBJECT_TABLE' && objtype !== 'OBJECT_MATVIEW' && objtype !== 'OBJECT_FOREIGN_TABLE') return [];
      const tableName = node.relation?.relname ?? null;
      const actions = new Set<string>();
      for (const cmd of node.cmds ?? []) {
        const action = cmd.AlterTableCmd?.subtype
          ? uncoveredAction(cmd.AlterTableCmd.subtype, cmd.AlterTableCmd.def)
          : null;
        if (action) actions.add(action);
      }
      return [...actions].map((action) => briefFinding(stmt, tableName, `ALTER TABLE ${action}`, `"${tableName}"`));
    }
    case 'RuleStmt': {
      const node = stmt.node as { relation?: { relname?: string }; rulename?: string };
      const tableName = node.relation?.relname ?? null;
      return [briefFinding(stmt, tableName, `CREATE RULE "${node.rulename}"`, `"${tableName}"`)];
    }
    case 'DropStmt': {
      const node = stmt.node as { removeType?: string; objects?: Array<{ List?: { items?: Array<{ String?: { sval?: string } }> } }> };
      if (node.removeType !== 'OBJECT_RULE') return [];
      const names = (node.objects?.[0]?.List?.items ?? []).map((item) => item.String?.sval ?? '');
      const tableName = names[names.length - 2] ?? null;
      return [briefFinding(stmt, tableName, `DROP RULE "${names[names.length - 1]}"`, `"${tableName}"`)];
    }
    case 'ViewStmt': {
      const node = stmt.node as { replace?: boolean; view?: { relname?: string } };
      if (node.replace !== true) return [];
      return [briefFinding(stmt, node.view?.relname ?? null, 'CREATE OR REPLACE VIEW', `view "${node.view?.relname}"`)];
    }
    case 'DropOwnedStmt': {
      const roles = ((stmt.node as { roles?: Array<{ RoleSpec?: { rolename?: string } }> }).roles ?? [])
        .map((role) => role.RoleSpec?.rolename ?? 'the current role').join(', ');
      return [{
        statement: stmt.sql,
        statementPreview: makePreview(stmt.sql),
        tableName: null,
        lockMode: LockMode.ACCESS_EXCLUSIVE,
        blocks: getBlockedOperations(LockMode.ACCESS_EXCLUSIVE),
        risk: RiskLevel.CRITICAL,
        message: `DROP OWNED BY ${roles}: drops every object the role owns in this database, tables and their data included, and revokes its privileges`,
        ruleId: 'drop-owned',
        safeRewrite: {
          description: 'Move ownership first, then remove the remaining privileges',
          steps: [
            `REASSIGN OWNED BY <role> TO <new_owner>;`,
            `-- Check that the role owns nothing any more, then:`,
            `DROP OWNED BY <role>;`,
          ],
        },
      }];
    }
    case 'AlterDomainStmt': {
      const node = stmt.node as { subtype?: string; typeName?: Array<{ String?: { sval?: string } }>; name?: string };
      // 'O' = SET NOT NULL, 'V' = VALIDATE CONSTRAINT (AlterDomainStmt.subtype in parsenodes.h).
      if (node.subtype !== 'O' && node.subtype !== 'V') return [];
      const domain = node.typeName?.[node.typeName.length - 1]?.String?.sval ?? '<unknown>';
      const action = node.subtype === 'O' ? 'SET NOT NULL' : `VALIDATE CONSTRAINT "${node.name}"`;
      return [{
        statement: stmt.sql,
        statementPreview: makePreview(stmt.sql),
        tableName: null,
        lockMode: LockMode.SHARE,
        blocks: getBlockedOperations(LockMode.SHARE),
        risk: RiskLevel.HIGH,
        message: `ALTER DOMAIN "${domain}" ${action}: scans every table that has a column of this domain under SHARE lock, so writes to all of them wait`,
        ruleId: 'alter-domain-validate',
        appliesToNewTables: true,
      }];
    }
    default:
      return [];
  }
}
