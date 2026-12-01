/**
 * Rule: DROP object checks
 *
 * Detects:
 * - DROP ... CASCADE on any object except tables and schemas (drop-cascade, HIGH; includes DROP INDEX ... CASCADE, which drops constraints)
 * - DROP VIEW / MATERIALIZED VIEW / SEQUENCE / TYPE / DOMAIN / EXTENSION / FUNCTION / PROCEDURE (drop-object, MEDIUM)
 *
 * DROP TABLE, DROP SCHEMA [CASCADE], DROP INDEX, DROP TRIGGER, DROP POLICY and
 * DROP DATABASE keep their own rules (destructive.ts, create-index.ts, trigger.ts,
 * prod-footguns.ts); only their CASCADE forms other than TABLE and SCHEMA are added here.
 *
 * Lock claims, checked against PostgreSQL REL_17_STABLE and REL_18_STABLE
 * (src/backend/catalog/dependency.c, AcquireDeletionLock): every object the drop deletes is
 * locked with AccessExclusiveLock, relations via LockRelationOid and anything else via
 * LockDatabaseObject. DROP VIEW / MATERIALIZED VIEW / SEQUENCE therefore blocks every query
 * on that relation. DROP FUNCTION / TYPE / DOMAIN / EXTENSION without CASCADE locks only the
 * object itself, which queries on tables do not wait for, so the lock is reported but table
 * reads and writes are not claimed as blocked. With CASCADE the dependents are deleted too:
 * "DROP TYPE ... CASCADE" removes "objects that depend on the type (such as table columns,
 * functions, and operators)" (sql-droptype), and a dropped column takes AccessExclusiveLock
 * on its whole table, so reads and writes of those tables block and their column data is
 * destroyed.
 *
 * An object created earlier in the SAME file is migration-local and never reported.
 */

import type { ParsedStatement } from '../parser.js';
import type { BlockedOperations, CheckResult } from '../types.js';
import { LockMode, RiskLevel, getBlockedOperations } from '../types.js';
import { makePreview } from '../parser.js';
import { describeDroppedObject } from '../object-ref.js';

/** Kinds whose CASCADE form is already covered by drop-table / drop-schema-cascade. */
const CASCADE_COVERED_REMOVE_TYPES = new Set(['OBJECT_TABLE', 'OBJECT_SCHEMA']);

/** Kinds reported by drop-object (non-cascade), with the keyword to show. */
const DROP_OBJECT_LABELS: Record<string, string> = {
  OBJECT_VIEW: 'VIEW',
  OBJECT_MATVIEW: 'MATERIALIZED VIEW',
  OBJECT_SEQUENCE: 'SEQUENCE',
  OBJECT_TYPE: 'TYPE',
  OBJECT_DOMAIN: 'DOMAIN',
  OBJECT_EXTENSION: 'EXTENSION',
  OBJECT_FUNCTION: 'FUNCTION',
  OBJECT_PROCEDURE: 'PROCEDURE',
};

/** Relations whose own ACCESS EXCLUSIVE lock blocks queries on them. */
const RELATION_REMOVE_TYPES = new Set(['OBJECT_VIEW', 'OBJECT_MATVIEW', 'OBJECT_SEQUENCE']);

const OBJECT_ONLY_BLOCKS: BlockedOperations = { reads: false, writes: false, otherDdl: true };

function labelFor(removeType: string): string {
  return DROP_OBJECT_LABELS[removeType] ?? removeType.replace(/^OBJECT_/, '').replace(/_/g, ' ');
}

export function checkDropObject(
  stmt: ParsedStatement,
  createdObjects?: ReadonlySet<string>,
): CheckResult[] {
  if (stmt.nodeType !== 'DropStmt') return [];

  const node = stmt.node as {
    objects?: unknown[];
    removeType?: string;
    behavior?: string;
    missing_ok?: boolean;
  };
  const removeType = node.removeType ?? '';
  const isCascade = node.behavior === 'DROP_CASCADE';
  if (isCascade ? CASCADE_COVERED_REMOVE_TYPES.has(removeType) : !(removeType in DROP_OBJECT_LABELS)) return [];

  const label = labelFor(removeType);
  const results: CheckResult[] = [];

  for (const object of node.objects ?? []) {
    const { name, key } = describeDroppedObject(removeType, object);
    if (key !== null && createdObjects?.has(key)) continue;

    if (isCascade) {
      results.push({
        statement: stmt.sql,
        statementPreview: makePreview(stmt.sql),
        tableName: null,
        lockMode: LockMode.ACCESS_EXCLUSIVE,
        blocks: getBlockedOperations(LockMode.ACCESS_EXCLUSIVE),
        risk: RiskLevel.HIGH,
        message: `DROP ${label} "${name}" CASCADE: silently drops every object that depends on it (table columns and their data, views, functions, constraints) and takes ACCESS EXCLUSIVE on each affected table`,
        ruleId: 'drop-cascade',
        safeRewrite: {
          description: 'Never CASCADE in a migration: list the dependents, drop or migrate each one explicitly, then drop the object without CASCADE.',
          steps: [
            `-- 1. Find what depends on "${name}" (pg_depend, or run the DROP without CASCADE in a rolled-back transaction to list them).`,
            `-- 2. Stop the application using it, deploy, and drop each dependent explicitly in its own migration.`,
            `-- 3. Drop the object itself without CASCADE:`,
            `DROP ${label} IF EXISTS ${name};`,
          ],
        },
      });
      continue;
    }

    const blocksQueries = RELATION_REMOVE_TYPES.has(removeType);
    results.push({
      statement: stmt.sql,
      statementPreview: makePreview(stmt.sql),
      tableName: null,
      lockMode: LockMode.ACCESS_EXCLUSIVE,
      blocks: blocksQueries ? getBlockedOperations(LockMode.ACCESS_EXCLUSIVE) : OBJECT_ONLY_BLOCKS,
      risk: RiskLevel.MEDIUM,
      message: blocksQueries
        ? `DROP ${label} "${name}": takes ACCESS EXCLUSIVE on the relation and breaks any running client, view, or deploy that still queries it. Irreversible once committed.`
        : `DROP ${label} "${name}": locks the object (not any table) and breaks any running client, column, or function that still uses it. Irreversible once committed.`,
      ruleId: 'drop-object',
      safeRewrite: {
        description: 'Remove every use of the object from application code and deploy first, then drop it in a later release.',
        steps: [
          `-- 1. Stop referencing "${name}" in application code and other database objects.`,
          `-- 2. Deploy and verify in production.`,
          `-- 3. Drop it in a follow-up migration with a short lock_timeout:`,
          `SET lock_timeout = '2s';`,
          `DROP ${label} IF EXISTS ${name};`,
        ],
      },
    });
  }

  return results;
}
