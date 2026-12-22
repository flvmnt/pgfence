import type { ParsedStatement } from './parser.js';

interface RelationRef {
  schemaname?: string;
  relname?: string;
}

interface RelationLike {
  relation?: RelationRef;
}

function relationKey(relation?: RelationRef | null): string | null {
  if (!relation?.relname) return null;
  const table = relation.relname.toLowerCase();
  const schema = relation.schemaname?.toLowerCase();
  return schema ? `${schema}.${table}` : table;
}

export function getStatementTableKey(stmt: ParsedStatement): string | null {
  switch (stmt.nodeType) {
    case 'CreateStmt':
    case 'IndexStmt':
    case 'AlterTableStmt':
    case 'DeleteStmt':
    case 'UpdateStmt':
    case 'InsertStmt':
    case 'CopyStmt':
    case 'RuleStmt':
    case 'MergeStmt': {
      const node = stmt.node as RelationLike;
      return relationKey(node.relation);
    }
    case 'RenameStmt':
    case 'AlterObjectSchemaStmt': {
      const node = stmt.node as RelationLike;
      return relationKey(node.relation);
    }
    case 'TruncateStmt': {
      const node = stmt.node as {
        relations?: Array<{ RangeVar?: RelationRef }>;
      };
      return relationKey(node.relations?.[0]?.RangeVar ?? null);
    }
    default:
      return null;
  }
}

export function getRelationKey(relation?: RelationRef | null): string | null {
  return relationKey(relation);
}

/**
 * Case-preserving relation key used for "table created in this migration"
 * visibility suppression. libpg-query already folds unquoted identifiers to
 * lowercase and keeps quoted ones verbatim, so `"Users"` and `users` are
 * different relations and must not share a key.
 */
function visibilityKey(relation?: RelationRef | null): string | null {
  if (!relation?.relname) return null;
  return relation.schemaname ? `${relation.schemaname}.${relation.relname}` : relation.relname;
}

/**
 * Every relation a statement targets, as case-preserving visibility keys.
 * Multi-relation statements (TRUNCATE a, b) return one key per relation.
 */
export function getVisibilityTableKeys(stmt: ParsedStatement): string[] {
  if (stmt.nodeType === 'TruncateStmt') {
    const node = stmt.node as { relations?: Array<{ RangeVar?: RelationRef }> };
    return (node.relations ?? [])
      .map((rel) => visibilityKey(rel.RangeVar ?? null))
      .filter((key): key is string => key !== null);
  }
  if (stmt.nodeType === 'AlterTableStmt') {
    // The strong lock and the scan of ATTACH PARTITION are on the table being attached, not the parent.
    const node = stmt.node as {
      objtype?: string;
      cmds?: Array<{ AlterTableCmd?: { subtype?: string; def?: { PartitionCmd?: { name?: RelationRef } } } }>;
    };
    const cmd = node.objtype === 'OBJECT_TABLE' ? node.cmds?.[0]?.AlterTableCmd : undefined;
    if (cmd?.subtype === 'AT_AttachPartition') {
      const key = visibilityKey(cmd.def?.PartitionCmd?.name);
      return key ? [key] : [];
    }
  }
  if (getStatementTableKey(stmt) === null) return [];
  const key = visibilityKey((stmt.node as RelationLike).relation);
  return key ? [key] : [];
}

/**
 * Visibility key for one check. For a multi-relation TRUNCATE each check is
 * tied to its own table, so a freshly created table in the list must not hide
 * the checks of the other, pre-existing tables.
 */
export function getCheckVisibilityKey(
  stmt: ParsedStatement,
  checkTableName: string | null | undefined,
): string | null {
  if (stmt.nodeType === 'TruncateStmt') {
    const node = stmt.node as { relations?: Array<{ RangeVar?: RelationRef }> };
    const matches = (node.relations ?? [])
      .map((rel) => rel.RangeVar)
      .filter((rv) => rv?.relname !== undefined && rv.relname === checkTableName);
    return matches.length === 1 ? visibilityKey(matches[0]) : null;
  }
  const keys = getVisibilityTableKeys(stmt);
  return keys.length === 1 ? keys[0] : null;
}
