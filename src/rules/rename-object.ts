/**
 * Rule: RENAME object and SET SCHEMA checks
 *
 * Detects:
 * - ALTER ... SET SCHEMA on tables, views, sequences, types, functions, extensions (set-schema, HIGH)
 * - ALTER INDEX / VIEW / SEQUENCE / TYPE / FUNCTION / TRIGGER / POLICY ... RENAME and RENAME CONSTRAINT (rename-object, MEDIUM)
 *
 * Renaming a table, a column or a schema keeps its own rules (rename-column.ts).
 *
 * These are compatibility hazards first: every client, ORM mapping, prepared statement,
 * ON CONFLICT ON CONSTRAINT name, search_path entry or rollback target that uses the old
 * name or schema breaks the instant the statement commits. The lock is secondary, and it
 * differs by object (PostgreSQL REL_17_STABLE and REL_18_STABLE):
 * - RenameRelation (tablecmds.c): ALTER TABLE/VIEW/MATERIALIZED VIEW/SEQUENCE/FOREIGN TABLE
 *   RENAME takes AccessExclusiveLock on the relation; ALTER INDEX RENAME takes only
 *   ShareUpdateExclusiveLock on the index ("For indexes, we can use a reduced lock level").
 *   That reduced lock appeared in REL_12; REL_11 took AccessExclusiveLock for indexes too,
 *   so the index rename branches on config.minPostgresVersion.
 * - RenameConstraint (tablecmds.c): AccessExclusiveLock on the table. The same holds for
 *   ALTER TRIGGER ... RENAME (renametrig, trigger.c) and ALTER POLICY ... RENAME
 *   (rename_policy, policy.c).
 * - ExecRenameStmt and ExecAlterObjectSchemaStmt (alter.c): types, domains, functions and the
 *   other non-relation objects are locked with AccessExclusiveLock on the object itself
 *   (get_object_address), which queries on tables do not wait for.
 * - AlterTableNamespace (tablecmds.c): SET SCHEMA on a table, view, materialized view,
 *   sequence or foreign table takes AccessExclusiveLock on the relation.
 */

import type { ParsedStatement } from '../parser.js';
import type { BlockedOperations, CheckResult, PgfenceConfig } from '../types.js';
import { LockMode, RiskLevel, getBlockedOperations } from '../types.js';
import { makePreview } from '../parser.js';

type RangeVar = { schemaname?: string; relname?: string };

const OBJECT_ONLY_BLOCKS: BlockedOperations = { reads: false, writes: false, otherDdl: true };

/** Rename kinds handled here, with the keyword to show and the object the lock lands on. */
const RENAME_KINDS: Record<string, { label: string; lock: 'relation' | 'index' | 'table' | 'object' }> = {
  OBJECT_INDEX: { label: 'INDEX', lock: 'index' },
  OBJECT_VIEW: { label: 'VIEW', lock: 'relation' },
  OBJECT_MATVIEW: { label: 'MATERIALIZED VIEW', lock: 'relation' },
  OBJECT_SEQUENCE: { label: 'SEQUENCE', lock: 'relation' },
  OBJECT_FOREIGN_TABLE: { label: 'FOREIGN TABLE', lock: 'relation' },
  OBJECT_TABCONSTRAINT: { label: 'CONSTRAINT', lock: 'table' },
  OBJECT_TRIGGER: { label: 'TRIGGER', lock: 'table' },
  OBJECT_POLICY: { label: 'POLICY', lock: 'table' },
  OBJECT_DOMCONSTRAINT: { label: 'DOMAIN CONSTRAINT', lock: 'object' },
  OBJECT_TYPE: { label: 'TYPE', lock: 'object' },
  OBJECT_DOMAIN: { label: 'DOMAIN', lock: 'object' },
  OBJECT_FUNCTION: { label: 'FUNCTION', lock: 'object' },
  OBJECT_PROCEDURE: { label: 'PROCEDURE', lock: 'object' },
  OBJECT_ROUTINE: { label: 'ROUTINE', lock: 'object' },
  OBJECT_AGGREGATE: { label: 'AGGREGATE', lock: 'object' },
};

/** SET SCHEMA kinds: relations lock the relation, everything else locks the object. */
const SET_SCHEMA_KINDS: Record<string, { label: string; relation: boolean }> = {
  OBJECT_TABLE: { label: 'TABLE', relation: true },
  OBJECT_VIEW: { label: 'VIEW', relation: true },
  OBJECT_MATVIEW: { label: 'MATERIALIZED VIEW', relation: true },
  OBJECT_SEQUENCE: { label: 'SEQUENCE', relation: true },
  OBJECT_FOREIGN_TABLE: { label: 'FOREIGN TABLE', relation: true },
  OBJECT_TYPE: { label: 'TYPE', relation: false },
  OBJECT_DOMAIN: { label: 'DOMAIN', relation: false },
  OBJECT_FUNCTION: { label: 'FUNCTION', relation: false },
  OBJECT_PROCEDURE: { label: 'PROCEDURE', relation: false },
  OBJECT_ROUTINE: { label: 'ROUTINE', relation: false },
  OBJECT_AGGREGATE: { label: 'AGGREGATE', relation: false },
  OBJECT_EXTENSION: { label: 'EXTENSION', relation: false },
};

function qualified(rel: RangeVar | undefined): string | null {
  if (!rel?.relname) return null;
  return rel.schemaname ? `${rel.schemaname}.${rel.relname}` : rel.relname;
}

interface NameNode {
  String?: { sval?: string };
  List?: { items?: NameNode[] };
  TypeName?: { names?: NameNode[] };
  ObjectWithArgs?: { objname?: NameNode[] };
}

/** Name of a non-relation object in a RenameStmt / AlterObjectSchemaStmt `object` field. */
function objectName(object: NameNode | undefined): string | null {
  if (!object) return null;
  const items = object.List?.items ?? object.TypeName?.names ?? object.ObjectWithArgs?.objname;
  if (items) {
    const names = items
      .map((item) => item.String?.sval)
      .filter((name): name is string => typeof name === 'string');
    return names.length > 0 ? names.join('.') : null;
  }
  return object.String?.sval ?? null;
}

export function checkRenameObject(stmt: ParsedStatement, config?: PgfenceConfig): CheckResult[] {
  if (stmt.nodeType === 'RenameStmt') {
    const node = stmt.node as {
      renameType?: string;
      relation?: RangeVar;
      object?: NameNode;
      subname?: string;
      newname?: string;
    };
    const kind = RENAME_KINDS[node.renameType ?? ''];
    if (!kind) return [];

    const relationName = qualified(node.relation);
    const target = relationName ?? objectName(node.object) ?? '<unknown>';
    // For constraint, trigger and policy renames the renamed thing is `subname`, on `target`.
    const isSub = kind.lock === 'table';
    const oldName = isSub ? node.subname ?? '<unknown>' : target;
    const newName = node.newname ?? '<unknown>';
    const where = isSub ? ` on "${target}"` : '';

    let lockMode: LockMode;
    let blocks: BlockedOperations;
    let lockNote: string;
    // The reduced index lock exists only from REL_12: RenameRelation() there has
    // `lockmode = is_index_stmt ? ShareUpdateExclusiveLock : AccessExclusiveLock`,
    // while REL_11 always took AccessExclusiveLock. A migration that may still run on
    // PG < 12 therefore has to assume the stronger lock.
    const indexRenameIsReduced = config === undefined || config.minPostgresVersion >= 12;
    if (kind.lock === 'index' && !indexRenameIsReduced) {
      lockMode = LockMode.ACCESS_EXCLUSIVE;
      blocks = getBlockedOperations(LockMode.ACCESS_EXCLUSIVE);
      lockNote = 'takes ACCESS EXCLUSIVE on the index before PG12 (the reduced SHARE UPDATE EXCLUSIVE lock needs PG12+), so queries that use the index wait behind it';
    } else if (kind.lock === 'index') {
      lockMode = LockMode.SHARE_UPDATE_EXCLUSIVE;
      blocks = getBlockedOperations(LockMode.SHARE_UPDATE_EXCLUSIVE);
      lockNote = 'takes only SHARE UPDATE EXCLUSIVE on the index, so queries keep running';
    } else if (kind.lock === 'object') {
      lockMode = LockMode.ACCESS_EXCLUSIVE;
      blocks = OBJECT_ONLY_BLOCKS;
      lockNote = 'locks the object itself (not any table)';
    } else {
      lockMode = LockMode.ACCESS_EXCLUSIVE;
      blocks = getBlockedOperations(LockMode.ACCESS_EXCLUSIVE);
      lockNote = kind.lock === 'table'
        ? 'takes ACCESS EXCLUSIVE on the table'
        : 'takes ACCESS EXCLUSIVE on the relation';
    }

    return [{
      statement: stmt.sql,
      statementPreview: makePreview(stmt.sql),
      tableName: node.relation?.relname ?? null,
      lockMode,
      blocks,
      risk: RiskLevel.MEDIUM,
      message: `RENAME ${kind.label} "${oldName}"${where} TO "${newName}": ${lockNote}, and breaks every client, query, ON CONFLICT ON CONSTRAINT reference or rollback that still uses the old name`,
      ruleId: 'rename-object',
      safeRewrite: {
        description: 'Expand and contract: introduce the new name, keep the old one working, migrate callers, then retire the old name.',
        steps: [
          `-- 1. Create the object under the new name (or rename it and keep the old name available as a view, wrapper function or alias).`,
          `-- 2. Deploy application code that uses "${newName}" and confirm nothing still refers to "${oldName}".`,
          `-- 3. Remove the old name in a later migration.`,
          `-- If the rename must happen, set a short lock_timeout first: SET lock_timeout = '2s';`,
        ],
      },
    }];
  }

  if (stmt.nodeType === 'AlterObjectSchemaStmt') {
    const node = stmt.node as {
      objectType?: string;
      relation?: RangeVar;
      object?: NameNode;
      newschema?: string;
    };
    const kind = SET_SCHEMA_KINDS[node.objectType ?? ''];
    if (!kind) return [];

    const name = qualified(node.relation) ?? objectName(node.object) ?? '<unknown>';
    const newSchema = node.newschema ?? '<unknown>';
    return [{
      statement: stmt.sql,
      statementPreview: makePreview(stmt.sql),
      tableName: node.relation?.relname ?? null,
      lockMode: LockMode.ACCESS_EXCLUSIVE,
      blocks: kind.relation ? getBlockedOperations(LockMode.ACCESS_EXCLUSIVE) : OBJECT_ONLY_BLOCKS,
      risk: RiskLevel.HIGH,
      message: `SET SCHEMA on ${kind.label} "${name}" to "${newSchema}": ${kind.relation ? 'takes ACCESS EXCLUSIVE on the relation' : 'locks the object itself (not any table)'}, and every query, ORM mapping, grant and search_path lookup that uses the old schema breaks the moment it commits`,
      ruleId: 'set-schema',
      safeRewrite: {
        description: 'Move objects between schemas as an expand and contract change: keep the old location working until all callers have moved.',
        steps: [
          `-- 1. Move the object in a maintenance window, or create the new schema location first.`,
          `-- 2. Keep the old path working: a view in the old schema that selects from the new one covers reads and simple writes.`,
          `-- 3. Update application code, ORM configs and search_path, deploy, then remove the old path later.`,
          `SET lock_timeout = '2s';`,
        ],
      },
    }];
  }

  return [];
}
