/**
 * Rule: ADD CONSTRAINT checks
 *
 * Detects:
 * - FOREIGN KEY without NOT VALID (SHARE ROW EXCLUSIVE on both tables)
 * - CHECK constraint without NOT VALID (ACCESS EXCLUSIVE + scan)
 * - UNIQUE constraint (ACCESS EXCLUSIVE, full table scan)
 * - PRIMARY KEY without USING INDEX (ACCESS EXCLUSIVE, full table scan)
 * - EXCLUDE constraint (ACCESS EXCLUSIVE)
 * - Inline CREATE TABLE EXCLUDE constraint (SHARE ROW EXCLUSIVE during table creation)
 * - UNIQUE/PRIMARY KEY USING INDEX (brief ACCESS EXCLUSIVE, instant metadata change)
 * - ALTER DOMAIN ADD CONSTRAINT (blocks all queries using the domain)
 * - CREATE DOMAIN WITH CONSTRAINT (poor migration support)
 *
 * PostgreSQL's AlterTableGetLockLevel() returns AccessExclusiveLock for
 * CHECK, UNIQUE, PRIMARY, EXCLUDE, and USING INDEX constraint adds.
 * FOREIGN KEY is the exception: ShareRowExclusiveLock on both tables.
 *
 * Detection key from AST probe:
 * - skip_validation === true -> NOT VALID was used (validation deferred)
 * - skip_validation absent -> validated immediately (dangerous)
 *
 * AT_ValidateConstraint -> SHARE UPDATE EXCLUSIVE (non-blocking scan), LOW risk
 */

import type { ParsedStatement } from '../parser.js';
import type { CheckResult } from '../types.js';
import { LockMode, RiskLevel, getBlockedOperations } from '../types.js';
import { makePreview } from '../parser.js';
import { quoteIdentifier, sqlIdentifier, sqlRelation } from '../sql-names.js';
import { concurrentIndexRetryNote } from './create-index.js';

interface ConstraintDef {
  contype: string;
  conname?: string;
  indexname?: string;
  skip_validation?: boolean;
  initially_valid?: boolean;
  /** PG18 parse trees: absent means NOT ENFORCED for CHECK and FOREIGN KEY. */
  is_enforced?: boolean;
  pktable?: { schemaname?: string; relname: string };
  fk_attrs?: Array<{ String: { sval: string } }>;
  pk_attrs?: Array<{ String: { sval: string } }>;
  keys?: Array<{ String: { sval: string } }>;
  fk_matchtype?: string;
  fk_upd_action?: string;
  fk_del_action?: string;
  fk_del_set_cols?: Array<{ String: { sval: string } }>;
  fk_with_period?: boolean;
  pk_with_period?: boolean;
  deferrable?: boolean;
  initdeferred?: boolean;
  nulls_not_distinct?: boolean;
  without_overlaps?: boolean;
  including?: Array<{ String: { sval: string } }>;
  options?: unknown[];
  indexspace?: string;
}

interface CreateTableConstraint {
  Constraint?: ConstraintDef;
}

interface AlterTableCmd {
  AlterTableCmd: {
    subtype: string;
    name?: string;
    def?: {
      Constraint?: ConstraintDef;
    };
    behavior: string;
  };
}

function sanitizeIdentifierFragment(fragment: string): string {
  const cleaned = fragment.trim().replace(/[^a-zA-Z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
  return cleaned || 'fk';
}

function tableKeyOf(table?: { schemaname?: string; relname?: string }): string | null {
  if (!table?.relname) return null;
  return table.schemaname ? `${table.schemaname}.${table.relname}` : table.relname;
}

function presentTableNames(names: Array<string | null | undefined>): string[] {
  return names.filter((name): name is string => Boolean(name && !name.startsWith('<')));
}

function buildIndexColumnsSql(columns: string): string {
  return columns
    .split(',')
    .map((column) => quoteIdentifier(column.trim()))
    .join(', ');
}

const REFERENTIAL_ACTIONS: Readonly<Record<string, string>> = {
  r: 'RESTRICT', c: 'CASCADE', n: 'SET NULL', d: 'SET DEFAULT',
};

function columnList(columns: Array<{ String: { sval: string } }>): string {
  return columns.map((column) => sqlIdentifier(column.String.sval)).join(', ');
}

/** DEFERRABLE and INITIALLY DEFERRED, with a leading space. */
function deferralSql(constraint: ConstraintDef): string {
  return `${constraint.deferrable === true ? ' DEFERRABLE' : ''}${constraint.initdeferred === true ? ' INITIALLY DEFERRED' : ''}`;
}

/**
 * Everything after REFERENCES t (cols), or `...` for a temporal key: a suggestion that silently
 * dropped ON DELETE CASCADE would change what the constraint does.
 */
function foreignKeyOptionsSql(constraint: ConstraintDef): string {
  if (constraint.fk_with_period === true || constraint.pk_with_period === true) return ' ...';
  const match = constraint.fk_matchtype === 'f' ? ' MATCH FULL' : '';
  const onDelete = REFERENTIAL_ACTIONS[constraint.fk_del_action ?? ''];
  const onUpdate = REFERENTIAL_ACTIONS[constraint.fk_upd_action ?? ''];
  const setColumns = constraint.fk_del_set_cols?.length ? ` (${columnList(constraint.fk_del_set_cols)})` : '';
  return `${match}${onDelete ? ` ON DELETE ${onDelete}${setColumns}` : ''}${onUpdate ? ` ON UPDATE ${onUpdate}` : ''}${deferralSql(constraint)}`;
}

/** What follows the key columns in CREATE UNIQUE INDEX, or `...` for a part that is not rendered. */
function indexOptionsSql(constraint: ConstraintDef): string {
  const including = constraint.including?.length ? ` INCLUDE (${columnList(constraint.including)})` : '';
  const nulls = constraint.nulls_not_distinct === true ? ' NULLS NOT DISTINCT' : '';
  const rest = constraint.options?.length || constraint.without_overlaps === true ? ' ...' : '';
  const tablespace = constraint.indexspace ? ` TABLESPACE ${sqlIdentifier(constraint.indexspace)}` : '';
  return `${including}${nulls}${rest}${tablespace}`;
}

const PARTITIONED_USING_INDEX_NOTE =
  '-- Not available on a partitioned table: PostgreSQL rejects USING INDEX there. Build the index per partition instead.';

export function checkAddConstraint(stmt: ParsedStatement): CheckResult[] {
  if (stmt.nodeType !== 'AlterTableStmt') return [];

  const node = stmt.node as {
    relation: { schemaname?: string; relname: string };
    objtype?: string;
    cmds: AlterTableCmd[];
  };

  const results: CheckResult[] = [];
  const tableName = node.relation?.relname ?? null;
  const tableSql = sqlRelation(node.relation);
  const quotedRelation = tableName
    ? (node.relation.schemaname ? `${quoteIdentifier(node.relation.schemaname)}.` : '') + quoteIdentifier(tableName)
    : null;

  for (const cmd of node.cmds ?? []) {
    const c = cmd.AlterTableCmd;

    // VALIDATE CONSTRAINT → safe, non-blocking scan
    if (c.subtype === 'AT_ValidateConstraint') {
      results.push({
        statement: stmt.sql,
        statementPreview: makePreview(stmt.sql),
        tableName,
        lockMode: LockMode.SHARE_UPDATE_EXCLUSIVE,
        blocks: getBlockedOperations(LockMode.SHARE_UPDATE_EXCLUSIVE),
        risk: RiskLevel.LOW,
        message: `VALIDATE CONSTRAINT "${c.name}": non-blocking scan under SHARE UPDATE EXCLUSIVE lock`,
        ruleId: 'validate-constraint',
      });
      continue;
    }

    if (c.subtype !== 'AT_AddConstraint') continue;

    const constraint = c.def?.Constraint;
    if (!constraint) continue;
    const conName = constraint.conname ?? '<unnamed>';
    const conSql = constraint.conname ? sqlIdentifier(constraint.conname) : '<constraint_name>';
    const idxSql = constraint.conname ? sqlIdentifier(`${constraint.conname}_idx`) : '<index_name>';
    const keySql = constraint.keys?.map((key) => sqlIdentifier(key.String.sval)).join(', ') || '...';

    switch (constraint.contype) {
      case 'CONSTR_FOREIGN': {
        const refTable = tableKeyOf(constraint.pktable) ?? '<unknown>';
        const affectedTableNames = presentTableNames([tableName, refTable]);
        const fkCols = (constraint.fk_attrs ?? []).map((a: { String: { sval: string } }) => a.String?.sval ?? '?').join(', ');
        const safeTableName = quotedRelation;
        const fkSql = (constraint.fk_attrs ?? []).map((attr) => sqlIdentifier(attr.String.sval)).join(', ') || '...';
        const refSql = constraint.pk_attrs?.length ? ` (${constraint.pk_attrs.map((attr) => sqlIdentifier(attr.String.sval)).join(', ')})` : '';
        const safeFkCols = fkCols ? buildIndexColumnsSql(fkCols) : null;
        const safeIndexName = `idx_${sanitizeIdentifierFragment(tableName ?? 'tbl')}_${sanitizeIdentifierFragment(fkCols || 'fk_col')}`;

        // Always fire: missing index advisory regardless of NOT VALID.
        // Without an index on the FK columns, deletes/updates on the referenced table
        // cause a full sequential scan of the referencing table.
        results.push({
          statement: stmt.sql,
          statementPreview: makePreview(stmt.sql),
          tableName,
          affectedTableNames,
          lockMode: LockMode.SHARE_ROW_EXCLUSIVE,
          blocks: getBlockedOperations(LockMode.SHARE_ROW_EXCLUSIVE),
          risk: RiskLevel.LOW,
          message: `ADD FOREIGN KEY "${conName}" on (${fkCols || '<columns>'}): consider adding an index on the referencing columns to avoid sequential scans during CASCADE and DELETE operations on "${refTable}"`,
          ruleId: 'fk-missing-index',
          ...(safeTableName && safeFkCols ? {
            safeRewrite: {
              description: 'Create a covering index on the FK columns before adding the constraint',
              steps: [
                `CREATE INDEX CONCURRENTLY ${quoteIdentifier(safeIndexName)} ON ${safeTableName} (${safeFkCols});`,
                `-- Run CONCURRENTLY outside a transaction (cannot be used inside BEGIN/COMMIT).`,
                concurrentIndexRetryNote(quoteIdentifier(safeIndexName)),
              ],
            },
          } : {
            safeRewrite: {
              description: 'Create a covering index on the FK columns before adding the constraint',
              steps: [
                `-- Create an index on the FK columns before adding the constraint.`,
                `-- Run CREATE INDEX CONCURRENTLY outside a transaction.`,
              ],
            },
          }),
        });

        if (constraint.skip_validation === true) break; // NOT VALID: only index advisory fires

        results.push({
          statement: stmt.sql,
          statementPreview: makePreview(stmt.sql),
          tableName,
          affectedTableNames,
          lockMode: LockMode.SHARE_ROW_EXCLUSIVE,
          blocks: getBlockedOperations(LockMode.SHARE_ROW_EXCLUSIVE),
          risk: RiskLevel.HIGH,
          message: `ADD FOREIGN KEY "${conName}" without NOT VALID: acquires SHARE ROW EXCLUSIVE lock on "${tableName}" and "${refTable}", blocks writes on both tables`,
          ruleId: 'add-constraint-fk-no-not-valid',
          safeRewrite: {
            description: 'Add FK with NOT VALID, then validate separately',
            steps: [
              `ALTER TABLE ${tableSql} ADD CONSTRAINT ${conSql} FOREIGN KEY (${fkSql}) REFERENCES ${sqlRelation(constraint.pktable)}${refSql}${foreignKeyOptionsSql(constraint)} NOT VALID;`,
              `ALTER TABLE ${tableSql} VALIDATE CONSTRAINT ${conSql};`,
              `-- On a partitioned table, NOT VALID foreign keys need PostgreSQL 18: before that, add the key to each partition first.`,
              `-- Note: VALIDATE CONSTRAINT may take a long time, but it only requires a SHARE UPDATE EXCLUSIVE lock which allows concurrent reads and writes (SELECT, INSERT, UPDATE, DELETE) but blocks other schema changes.`,
            ],
          },
        });
        break;
      }

      case 'CONSTR_CHECK': {
        if (constraint.skip_validation === true) {
          // PG18 NOT ENFORCED CHECK also skips the scan (it is never checked on
          // write either). VALIDATE CONSTRAINT is not allowed on it.
          const notEnforced = constraint.is_enforced !== true;
          results.push({
            statement: stmt.sql,
            statementPreview: makePreview(stmt.sql),
            tableName,
            lockMode: LockMode.ACCESS_EXCLUSIVE,
            blocks: getBlockedOperations(LockMode.ACCESS_EXCLUSIVE),
            risk: RiskLevel.LOW,
            message: notEnforced
              ? `ADD CHECK "${conName}" NOT ENFORCED: brief ACCESS EXCLUSIVE metadata operation, existing rows are not scanned and new writes are not checked`
              : `ADD CHECK "${conName}" NOT VALID: brief ACCESS EXCLUSIVE metadata operation, validation is deferred`,
            ruleId: 'add-constraint-check-not-valid',
          });
          break;
        }
        results.push({
          statement: stmt.sql,
          statementPreview: makePreview(stmt.sql),
          tableName,
          lockMode: LockMode.ACCESS_EXCLUSIVE,
          blocks: getBlockedOperations(LockMode.ACCESS_EXCLUSIVE),
          risk: RiskLevel.MEDIUM,
          message: `ADD CHECK "${conName}" without NOT VALID: acquires ACCESS EXCLUSIVE lock and scans entire table, blocking reads and writes`,
          ruleId: 'add-constraint-check-no-not-valid',
          safeRewrite: {
            description: 'Add CHECK with NOT VALID, then validate separately',
            steps: [
              `ALTER TABLE ${tableSql} ADD CONSTRAINT ${conSql} CHECK (...) NOT VALID;`,
              `ALTER TABLE ${tableSql} VALIDATE CONSTRAINT ${conSql};`,
            ],
          },
        });
        break;
      }

      // PG18 `ADD CONSTRAINT [name] NOT NULL col [NOT VALID]`. Lock is
      // AccessExclusiveLock (AlterTableGetLockLevel default branch for
      // AT_AddConstraint). ATAddCheckNNConstraint calls set_attnotnull(...,
      // queue_validation = !skip_validation): without NOT VALID the table is
      // scanned under that lock (verify_new_notnull); with NOT VALID only the
      // catalog changes. VALIDATE CONSTRAINT then scans under SHARE UPDATE
      // EXCLUSIVE (QueueNNConstraintValidation). REL_18_STABLE tablecmds.c.
      case 'CONSTR_NOTNULL': {
        const column = constraint.keys?.[0]?.String?.sval ?? '<column>';
        const quotedTable = quotedRelation ?? '<table>';
        const quotedColumn = quoteIdentifier(column);
        if (constraint.skip_validation === true) {
          results.push({
            statement: stmt.sql,
            statementPreview: makePreview(stmt.sql),
            tableName,
            lockMode: LockMode.ACCESS_EXCLUSIVE,
            blocks: getBlockedOperations(LockMode.ACCESS_EXCLUSIVE),
            risk: RiskLevel.LOW,
            message: `ADD NOT NULL "${conName}" on "${column}" NOT VALID: brief ACCESS EXCLUSIVE metadata operation, existing rows are checked later by VALIDATE CONSTRAINT`,
            ruleId: 'add-constraint-not-null-not-valid',
          });
          break;
        }
        const namePart = constraint.conname ? ` ${quoteIdentifier(constraint.conname)}` : '';
        const validateName = constraint.conname ? quoteIdentifier(constraint.conname) : '<constraint_name>';
        results.push({
          statement: stmt.sql,
          statementPreview: makePreview(stmt.sql),
          tableName,
          lockMode: LockMode.ACCESS_EXCLUSIVE,
          blocks: getBlockedOperations(LockMode.ACCESS_EXCLUSIVE),
          risk: RiskLevel.MEDIUM,
          message: `ADD NOT NULL "${conName}" on "${column}" without NOT VALID: scans the entire table under ACCESS EXCLUSIVE lock, blocking reads and writes`,
          ruleId: 'add-constraint-not-null-no-not-valid',
          safeRewrite: {
            description: 'Add the not-null constraint as NOT VALID (PostgreSQL 18), then validate it separately',
            steps: [
              `ALTER TABLE ${quotedTable} ADD CONSTRAINT${namePart || ' <constraint_name>'} NOT NULL ${quotedColumn} NOT VALID;`,
              `ALTER TABLE ${quotedTable} VALIDATE CONSTRAINT ${validateName};`,
            ],
          },
        });
        break;
      }

      case 'CONSTR_UNIQUE': {
        if (constraint.indexname) {
          results.push({
            statement: stmt.sql,
            statementPreview: makePreview(stmt.sql),
            tableName,
            lockMode: LockMode.ACCESS_EXCLUSIVE,
            blocks: getBlockedOperations(LockMode.ACCESS_EXCLUSIVE),
            risk: RiskLevel.LOW,
            message: `ADD UNIQUE "${conName}" USING INDEX "${constraint.indexname}": brief ACCESS EXCLUSIVE metadata operation, index already built`,
            ruleId: 'add-constraint-unique-using-index',
          });
        } else {
          results.push({
            statement: stmt.sql,
            statementPreview: makePreview(stmt.sql),
            tableName,
            lockMode: LockMode.ACCESS_EXCLUSIVE,
            blocks: getBlockedOperations(LockMode.ACCESS_EXCLUSIVE),
            risk: RiskLevel.HIGH,
            message: `ADD UNIQUE "${conName}": acquires ACCESS EXCLUSIVE lock with full table scan, blocking reads and writes`,
            ruleId: 'add-constraint-unique',
            safeRewrite: {
              description: 'Create unique index concurrently, then add constraint using the index',
              steps: [
                `CREATE UNIQUE INDEX CONCURRENTLY ${idxSql} ON ${tableSql} (${keySql})${indexOptionsSql(constraint)};`,
                `ALTER TABLE ${tableSql} ADD CONSTRAINT ${conSql} UNIQUE USING INDEX ${idxSql}${deferralSql(constraint)};`,
                PARTITIONED_USING_INDEX_NOTE,
              ],
            },
          });
        }
        break;
      }

      case 'CONSTR_PRIMARY': {
        if (constraint.indexname) {
          results.push({
            statement: stmt.sql,
            statementPreview: makePreview(stmt.sql),
            tableName,
            lockMode: LockMode.ACCESS_EXCLUSIVE,
            blocks: getBlockedOperations(LockMode.ACCESS_EXCLUSIVE),
            risk: RiskLevel.MEDIUM,
            message: `ADD PRIMARY KEY "${conName}" USING INDEX "${constraint.indexname}": may need to set indexed columns NOT NULL, which can scan the table if nullability is not already proven`,
            ruleId: 'add-pk-using-index',
            safeRewrite: {
              description: 'Prove indexed columns are NOT NULL before attaching the primary key',
              steps: [
                `-- Ensure every indexed column is already NOT NULL or validated by a prior constraint.`,
                `ALTER TABLE ${tableSql} ADD CONSTRAINT ${conSql} PRIMARY KEY USING INDEX ${sqlIdentifier(constraint.indexname)}${deferralSql(constraint)};`,
              ],
            },
          });
        } else {
          results.push({
            statement: stmt.sql,
            statementPreview: makePreview(stmt.sql),
            tableName,
            lockMode: LockMode.ACCESS_EXCLUSIVE,
            blocks: getBlockedOperations(LockMode.ACCESS_EXCLUSIVE),
            risk: RiskLevel.HIGH,
            message: `ADD PRIMARY KEY "${conName}" without USING INDEX: acquires ACCESS EXCLUSIVE lock with full table scan, blocking reads and writes`,
            ruleId: 'add-pk-without-using-index',
            safeRewrite: {
              description: 'Prove the columns NOT NULL, create the unique index concurrently, then add the primary key using the index',
              steps: [
                ...(constraint.keys ?? []).flatMap((key) => {
                  const column = sqlIdentifier(key.String.sval);
                  const check = sqlIdentifier(`chk_${key.String.sval}_nn`);
                  return [
                    `-- Skip the next four statements if ${column} is already NOT NULL (otherwise ADD PRIMARY KEY scans the table for NULLs):`,
                    `ALTER TABLE ${tableSql} ADD CONSTRAINT ${check} CHECK (${column} IS NOT NULL) NOT VALID;`,
                    `ALTER TABLE ${tableSql} VALIDATE CONSTRAINT ${check};`,
                    `ALTER TABLE ${tableSql} ALTER COLUMN ${column} SET NOT NULL;`,
                    `ALTER TABLE ${tableSql} DROP CONSTRAINT ${check};`,
                  ];
                }),
                `CREATE UNIQUE INDEX CONCURRENTLY ${idxSql} ON ${tableSql} (${keySql})${indexOptionsSql(constraint)};`,
                `ALTER TABLE ${tableSql} ADD CONSTRAINT ${conSql} PRIMARY KEY USING INDEX ${idxSql}${deferralSql(constraint)};`,
                PARTITIONED_USING_INDEX_NOTE,
              ],
            },
          });
        }
        break;
      }

      case 'CONSTR_EXCLUSION': {
        results.push({
          statement: stmt.sql,
          statementPreview: makePreview(stmt.sql),
          tableName,
          lockMode: LockMode.ACCESS_EXCLUSIVE,
          blocks: getBlockedOperations(LockMode.ACCESS_EXCLUSIVE),
          risk: RiskLevel.HIGH,
          message: `ADD EXCLUDE "${conName}": acquires ACCESS EXCLUSIVE lock, blocking reads and writes`,
          ruleId: 'add-constraint-exclude',
          safeRewrite: {
            description: 'No concurrent alternative exists for EXCLUDE constraints. Minimize lock duration.',
            steps: [
              `-- EXCLUDE constraints always require ACCESS EXCLUSIVE lock with no safe alternative.`,
              `-- Minimize impact by setting a low lock_timeout:`,
              `SET lock_timeout = '2s';`,
              `ALTER TABLE ${tableSql} ADD CONSTRAINT ${conSql} EXCLUDE USING gist (...);`,
              `-- Retry in a loop if lock_timeout expires.`,
            ],
          },
        });
        break;
      }

      default: {
        results.push({
          statement: stmt.sql,
          statementPreview: makePreview(stmt.sql),
          tableName,
          lockMode: LockMode.ACCESS_EXCLUSIVE,
          blocks: getBlockedOperations(LockMode.ACCESS_EXCLUSIVE),
          risk: RiskLevel.MEDIUM,
          message: `ADD CONSTRAINT "${conName}" with unrecognized type "${constraint.contype}": pgfence cannot determine the exact risk, assuming ACCESS EXCLUSIVE`,
          ruleId: 'add-constraint-unknown-type',
        });
        break;
      }
    }
  }

  return results;
}

export function checkCreateTableConstraints(stmt: ParsedStatement): CheckResult[] {
  if (stmt.nodeType !== 'CreateStmt') return [];

  const node = stmt.node as {
    relation?: { relname?: string };
    tableElts?: Array<CreateTableConstraint | unknown>;
  };

  const tableName = node.relation?.relname ?? null;
  const results: CheckResult[] = [];

  for (const elt of node.tableElts ?? []) {
    if (!elt || typeof elt !== 'object') continue;
    const constraint = (elt as CreateTableConstraint).Constraint;
    if (!constraint || constraint.contype !== 'CONSTR_EXCLUSION') continue;

    const conName = constraint.conname ?? '<unnamed>';
    results.push({
      statement: stmt.sql,
      statementPreview: makePreview(stmt.sql),
      tableName,
      lockMode: LockMode.SHARE_ROW_EXCLUSIVE,
      blocks: getBlockedOperations(LockMode.SHARE_ROW_EXCLUSIVE),
      risk: RiskLevel.LOW,
      message: `CREATE TABLE "${tableName}" with inline EXCLUDE constraint "${conName}": builds the exclusion constraint during table creation`,
      ruleId: 'create-table-exclude-constraint',
      appliesToNewTables: true,
    });
  }

  return results;
}

/**
 * Detect ALTER DOMAIN ADD CONSTRAINT and CREATE DOMAIN with constraints.
 * Domains with constraints have poor support for online migrations.
 */
export function checkDomainConstraint(stmt: ParsedStatement): CheckResult[] {
  const results: CheckResult[] = [];

  if (stmt.nodeType === 'AlterDomainStmt') {
    const node = stmt.node as {
      typeName?: Array<{ String: { sval: string } }>;
      subtype: string;
      def?: { Constraint?: { skip_validation?: boolean } };
    };
    // NOT VALID skips the scan (typecmds.c AlterDomainAddConstraint validates only when !skip_validation).
    if (node.subtype === 'C' && node.def?.Constraint?.skip_validation !== true) {
      // 'C' = ADD CONSTRAINT in AlterDomainStmt subtype enum
      const domainName = node.typeName?.[node.typeName.length - 1]?.String?.sval ?? '<unknown>';
      results.push({
        statement: stmt.sql,
        statementPreview: makePreview(stmt.sql),
        tableName: null,
        lockMode: LockMode.SHARE,
        blocks: getBlockedOperations(LockMode.SHARE),
        risk: RiskLevel.HIGH,
        message: `ALTER DOMAIN "${domainName}" ADD CONSTRAINT: validates against all columns using this domain, blocking writes on those tables. Domains with constraints have poor support for online migrations`,
        ruleId: 'ban-alter-domain-add-constraint',
        appliesToNewTables: true,
      });
    }
  }

  if (stmt.nodeType === 'CreateDomainStmt') {
    const node = stmt.node as {
      domainname?: Array<{ String: { sval: string } }>;
      constraints?: Array<unknown>;
    };
    if (node.constraints && node.constraints.length > 0) {
      const domainName = node.domainname?.[node.domainname.length - 1]?.String?.sval ?? '<unknown>';
      results.push({
        statement: stmt.sql,
        statementPreview: makePreview(stmt.sql),
        tableName: null,
        lockMode: LockMode.ACCESS_SHARE,
        blocks: getBlockedOperations(LockMode.ACCESS_SHARE),
        risk: RiskLevel.LOW,
        message: `CREATE DOMAIN "${domainName}" with constraints: domains with constraints have poor support for online migrations. Use table-level CHECK constraints instead`,
        ruleId: 'ban-create-domain-with-constraint',
        appliesToNewTables: true,
      });
    }
  }

  return results;
}
