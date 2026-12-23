/**
 * Rule: Production footguns (several are also flagged by other linters; see README).
 *
 * - CLUSTER: rewrites entire table holding ACCESS EXCLUSIVE; same blast radius as VACUUM FULL.
 * - ALTER TABLE ... REPLICA IDENTITY FULL: 10-100x amplifies logical-replication WAL volume.
 * - ALTER TABLE ... REPLICA IDENTITY NOTHING: UPDATE and DELETE fail on a table whose publication publishes them.
 * - CREATE TABLE without a primary key or usable unique key: no replica identity for logical replication, CDC and online repack tools (LOW).
 * - CREATE POLICY / ALTER POLICY / DROP POLICY / ALTER TABLE ENABLE | DISABLE | FORCE | NO FORCE ROW LEVEL SECURITY: toggling RLS without a
 *   policy locks users out of their own data; disabling silently exposes data.
 * - ALTER TABLE ... INHERIT | NO INHERIT: ACCESS EXCLUSIVE on the child; it changes what queries on the parent return.
 * - CREATE TYPE AS ENUM: future ALTER TYPE DROP VALUE is impossible in Postgres, warn early.
 *
 * Every assignment here is justified against the PostgreSQL source (tablecmds.c, cluster.c,
 * policy.c, pg_enum.c) and the documented lock modes in explicit-locking.html.
 */

import type { ParsedStatement } from '../parser.js';
import type { CheckResult } from '../types.js';
import { LockMode, RiskLevel, getBlockedOperations } from '../types.js';
import { makePreview } from '../parser.js';
import { sqlRelation } from '../sql-names.js';

type TableRef = { relname?: string; schemaname?: string };

function tableNameOf(rel: TableRef | undefined | null): string | null {
  if (!rel?.relname) return null;
  return rel.schemaname ? `${rel.schemaname}.${rel.relname}` : rel.relname;
}

function extractPolicyTableName(objects: unknown[] | undefined): string | null {
  const first = objects?.[0] as { List?: { items?: Array<{ String?: { sval?: string } }> } } | undefined;
  const items = first?.List?.items ?? [];
  const names = items.map((item) => item.String?.sval).filter((name): name is string => Boolean(name));
  if (names.length < 2) return null;
  return names.slice(1).join('.');
}

interface ElementConstraint {
  Constraint?: { contype?: string; keys?: Array<{ String?: { sval?: string } }> };
}

interface ElementColumn {
  ColumnDef?: { colname?: string; constraints?: ElementConstraint[] };
  TableLikeClause?: unknown;
}

/**
 * True when CREATE TABLE elements declare a primary key, a unique key whose columns are
 * all NOT NULL (usable as a replica identity), or copy keys with LIKE (unknowable, so
 * treated as keyed). Any identity column is NOT NULL.
 */
function createTableHasUsableKey(elements: unknown[]): boolean {
  const columns = elements as Array<ElementColumn & ElementConstraint>;
  const notNullColumns = new Set<string>();

  for (const element of columns) {
    if (element.TableLikeClause !== undefined) return true;
    const def = element.ColumnDef;
    if (!def?.colname) continue;
    for (const constraint of def.constraints ?? []) {
      const type = constraint.Constraint?.contype;
      if (type === 'CONSTR_PRIMARY') return true;
      if (type === 'CONSTR_NOTNULL' || type === 'CONSTR_IDENTITY') notNullColumns.add(def.colname);
    }
  }

  for (const element of columns) {
    const def = element.ColumnDef;
    if (def?.colname) {
      // Column-level UNIQUE on a column that is also NOT NULL.
      const unique = (def.constraints ?? []).some((c) => c.Constraint?.contype === 'CONSTR_UNIQUE');
      if (unique && notNullColumns.has(def.colname)) return true;
      continue;
    }
    const constraint = element.Constraint;
    if (!constraint) continue;
    if (constraint.contype === 'CONSTR_PRIMARY') return true;
    if (constraint.contype === 'CONSTR_UNIQUE') {
      const keys = (constraint.keys ?? []).map((k) => k.String?.sval);
      if (keys.length > 0 && keys.every((k) => typeof k === 'string' && notNullColumns.has(k))) return true;
    }
  }
  return false;
}

export function checkProdFootguns(stmt: ParsedStatement): CheckResult[] {
  const results: CheckResult[] = [];

  switch (stmt.nodeType) {
    case 'ClusterStmt': {
      const node = stmt.node as { relation?: TableRef; indexname?: string };
      const tableName = tableNameOf(node.relation);
      // CLUSTER without a table = recluster everything in DB; still ACCESS EXCLUSIVE per table.
      const target = tableName ?? '<all clustered tables>';
      const indexName = node.indexname ? ` ON ${node.indexname}` : '';
      results.push({
        statement: stmt.sql,
        statementPreview: makePreview(stmt.sql),
        tableName,
        lockMode: LockMode.ACCESS_EXCLUSIVE,
        blocks: getBlockedOperations(LockMode.ACCESS_EXCLUSIVE),
        risk: RiskLevel.HIGH,
        message: `CLUSTER ${target}${indexName}: rewrites the entire table while holding ACCESS EXCLUSIVE. Reads and writes are blocked for the full duration of the rewrite. Same blast radius as VACUUM FULL.`,
        ruleId: 'cluster',
        safeRewrite: {
          description: 'CLUSTER cannot be made online. Use pg_repack (or pg_squeeze) for an online reclustering with minimal locking. If you only need physical ordering for a one-time backfill, do it in maintenance window with explicit lock_timeout.',
          steps: [
            `-- Option A (recommended): use pg_repack instead`,
            `--   pg_repack --table=${tableName ?? '<table>'} --order-by=<index_cols>`,
            `-- Option B: schedule CLUSTER in a maintenance window`,
            `SET lock_timeout = '5s';`,
            `${stmt.sql.trim().replace(/;\s*$/, '')};`,
          ],
        },
      });
      break;
    }

    case 'AlterTableStmt': {
      const node = stmt.node as {
        relation?: TableRef;
        cmds?: Array<{ AlterTableCmd: { subtype: string; name?: string; def?: unknown } }>;
      };
      const tableName = tableNameOf(node.relation);
      const tableSql = sqlRelation(node.relation);
      const cmds = node.cmds ?? [];
      for (const c of cmds) {
        const sub = c.AlterTableCmd?.subtype;

        // REPLICA IDENTITY: FULL amplifies WAL and NOTHING breaks published UPDATE/DELETE.
        // DEFAULT and USING INDEX are fine.
        if (sub === 'AT_ReplicaIdentity') {
          const def = c.AlterTableCmd?.def as { ReplicaIdentityStmt?: { identity_type?: string } } | undefined;
          // identity_type values: 'd' (default), 'n' (nothing), 'f' (full), 'i' (index)
          // NOTHING: CheckCmdReplicaIdentity (execReplication.c) raises "cannot update/delete from
          // table ... because it does not have a replica identity and publishes updates/deletes"
          // when a publication covers the table. AT_ReplicaIdentity is AccessExclusiveLock in
          // AlterTableGetLockLevel (tablecmds.c, REL_17_STABLE and REL_18_STABLE).
          if (def?.ReplicaIdentityStmt?.identity_type === 'n') {
            results.push({
              statement: stmt.sql,
              statementPreview: makePreview(stmt.sql),
              tableName,
              lockMode: LockMode.ACCESS_EXCLUSIVE,
              blocks: getBlockedOperations(LockMode.ACCESS_EXCLUSIVE),
              risk: RiskLevel.MEDIUM,
              message: `ALTER TABLE "${tableName}" REPLICA IDENTITY NOTHING: if this table is in a publication that publishes updates or deletes, every UPDATE and DELETE on it fails, and CDC consumers (Debezium, pglogical) receive no row key. Brief ACCESS EXCLUSIVE.`,
              ruleId: 'replica-identity-nothing',
              safeRewrite: {
                description: 'Give the table a real replica identity: its primary key (the default) or a unique index on NOT NULL columns (not partial, not deferrable).',
                steps: [
                  `-- Prefer the primary key (the default if one exists)`,
                  `ALTER TABLE ${tableSql} REPLICA IDENTITY DEFAULT;`,
                  `-- Or a unique index on NOT NULL columns. It cannot be partial or deferrable`,
                  `ALTER TABLE ${tableSql} REPLICA IDENTITY USING INDEX <unique_not_null_index>;`,
                ],
              },
            });
          }
          if (def?.ReplicaIdentityStmt?.identity_type === 'f') {
            results.push({
              statement: stmt.sql,
              statementPreview: makePreview(stmt.sql),
              tableName,
              lockMode: LockMode.ACCESS_EXCLUSIVE,
              blocks: getBlockedOperations(LockMode.ACCESS_EXCLUSIVE),
              risk: RiskLevel.HIGH,
              message: `ALTER TABLE "${tableName}" REPLICA IDENTITY FULL: every UPDATE and DELETE now writes the entire old row image to WAL. The wider the rows, the more WAL this adds, and it can overload logical replication consumers (Debezium, pglogical). Almost always a misconfiguration.`,
              ruleId: 'replica-identity-full',
              safeRewrite: {
                description: 'REPLICA IDENTITY FULL is rarely the right answer. Use the table primary key (default) or a unique index on NOT NULL columns (not partial, not deferrable). Only use FULL on tables without any unique key, and only if you understand the WAL cost.',
                steps: [
                  `-- Prefer the primary key (the default if one exists)`,
                  `ALTER TABLE ${tableSql} REPLICA IDENTITY DEFAULT;`,
                  `-- Or a unique index on NOT NULL columns. It cannot be partial or deferrable`,
                  `ALTER TABLE ${tableSql} REPLICA IDENTITY USING INDEX <unique_not_null_index>;`,
                ],
              },
            });
          }
          continue;
        }

        // RLS toggle on the table itself.
        if (
          sub === 'AT_EnableRowSecurity' ||
          sub === 'AT_DisableRowSecurity' ||
          sub === 'AT_ForceRowSecurity' ||
          sub === 'AT_NoForceRowSecurity'
        ) {
          const enabling = sub === 'AT_EnableRowSecurity';
          const forcing = sub === 'AT_ForceRowSecurity';
          const noForcing = sub === 'AT_NoForceRowSecurity';
          results.push({
            statement: stmt.sql,
            statementPreview: makePreview(stmt.sql),
            tableName,
            lockMode: LockMode.ACCESS_EXCLUSIVE,
            blocks: getBlockedOperations(LockMode.ACCESS_EXCLUSIVE),
            risk: RiskLevel.HIGH,
            message: forcing
              ? `ALTER TABLE "${tableSql}" FORCE ROW LEVEL SECURITY: table owners are now subject to policies too. If no applicable policy exists for the owner path, owner-backed maintenance and application flows can stop seeing or changing rows.`
              : noForcing
                ? `ALTER TABLE "${tableSql}" NO FORCE ROW LEVEL SECURITY: table owners bypass policies again. Verify owner-backed application connections are not relying on policy enforcement.`
                : enabling
                  ? `ALTER TABLE "${tableSql}" ENABLE ROW LEVEL SECURITY: affected non-owner roles need matching policies. Without an applicable policy, reads return no rows and writes fail.`
                  : `ALTER TABLE "${tableSql}" DISABLE ROW LEVEL SECURITY: silently exposes every row that was previously gated by policies. Any role with table-level SELECT can see rows a policy was hiding.`,
            ruleId: forcing ? 'force-rls' : noForcing ? 'no-force-rls' : enabling ? 'enable-rls' : 'disable-rls',
            safeRewrite: {
              description: forcing
                ? 'Audit all owner-backed access before forcing RLS, then test as the owner and target roles.'
                : noForcing
                  ? 'Verify owner bypass is intended before removing forced RLS.'
                  : enabling
                    ? 'Define policies before enabling RLS. The order matters: with RLS on and no matching policy, affected roles are denied.'
                    : 'Verify no policy on this table is hiding data that should remain hidden. If RLS is being removed because the policies are wrong, fix the policies instead.',
              steps: forcing
                ? [
                    `-- Audit policies and owner-backed access first`,
                    `SELECT polname, polcmd, polqual FROM pg_policy WHERE polrelid = '${tableSql}'::regclass;`,
                    `ALTER TABLE ${tableSql} FORCE ROW LEVEL SECURITY;`,
                    `SET ROLE <owner_or_app_role>; SELECT count(*) FROM ${tableSql};`,
                  ]
                : noForcing
                  ? [
                      `-- Confirm owner bypass is intended`,
                      `ALTER TABLE ${tableSql} NO FORCE ROW LEVEL SECURITY;`,
                    ]
                  : enabling
                ? [
                    `-- 1. Create the policies first`,
                    `CREATE POLICY <name> ON ${tableSql} FOR SELECT USING (<condition>);`,
                    `-- 2. Then enable RLS`,
                    `ALTER TABLE ${tableSql} ENABLE ROW LEVEL SECURITY;`,
                    `-- 3. Test as the target role`,
                    `SET ROLE <app_role>; SELECT count(*) FROM ${tableSql};`,
                    ]
                  : [
                      `-- Audit before disabling`,
                      `SELECT polname, polcmd, polqual FROM pg_policy WHERE polrelid = '${tableSql}'::regclass;`,
                      `-- Only then`,
                      `ALTER TABLE ${tableSql} DISABLE ROW LEVEL SECURITY;`,
                    ],
            },
          });
          continue;
        }

        // INHERIT / NO INHERIT: catalog-bound ACCESS EXCLUSIVE changes on inherited tables.
        if (sub === 'AT_AddInherit' || sub === 'AT_DropInherit') {
          const adding = sub === 'AT_AddInherit';
          results.push({
            statement: stmt.sql,
            statementPreview: makePreview(stmt.sql),
            tableName,
            lockMode: LockMode.ACCESS_EXCLUSIVE,
            blocks: getBlockedOperations(LockMode.ACCESS_EXCLUSIVE),
            risk: RiskLevel.HIGH,
            message: adding
              ? `ALTER TABLE "${tableSql}" INHERIT: takes ACCESS EXCLUSIVE on this table (the child) and SHARE UPDATE EXCLUSIVE on the parent. Queries on the parent start returning this table's rows.`
              : `ALTER TABLE "${tableSql}" NO INHERIT: takes a brief ACCESS EXCLUSIVE on this table (the child) and only ACCESS SHARE on the parent. Queries on the parent stop returning this table's rows.`,
            ruleId: adding ? 'inherit' : 'no-inherit',
            safeRewrite: {
              description: 'The lock is brief. Set lock_timeout so it cannot queue behind a long query.',
              steps: [
                `SET lock_timeout = '2s';`,
                `${stmt.sql.trim().replace(/;\s*$/, '')};`,
              ],
            },
          });
        }
      }
      break;
    }

    // CREATE TABLE with no primary key and no usable unique key: the table has no replica
    // identity, so a publication that publishes updates or deletes rejects UPDATE/DELETE, CDC
    // consumers get no row key, and pg_repack needs a PK or unique index. LOW because it is
    // sometimes intentional. Not reported for temp and unlogged tables (never replicated),
    // partitions (the key lives on the parent), CREATE TABLE ... (LIKE ...) (the copied keys
    // are unknown), or when a later statement in the same file adds a key (handled by the
    // analyzer, which sees the whole file).
    case 'CreateStmt': {
      const node = stmt.node as {
        relation?: TableRef & { relpersistence?: string };
        tableElts?: unknown[];
        partbound?: unknown;
      };
      if (node.partbound !== undefined) break;
      const persistence = node.relation?.relpersistence;
      if (persistence === 't' || persistence === 'u') break;
      if (createTableHasUsableKey(node.tableElts ?? [])) break;
      const tableName = tableNameOf(node.relation);
      results.push({
        statement: stmt.sql,
        statementPreview: makePreview(stmt.sql),
        tableName,
        lockMode: LockMode.ACCESS_SHARE,
        blocks: getBlockedOperations(LockMode.ACCESS_SHARE),
        risk: RiskLevel.LOW,
        message: `CREATE TABLE "${tableName}" has no PRIMARY KEY or unique NOT NULL key: logical replication of UPDATE and DELETE, CDC tools and online repack tools need a replica identity.`,
        ruleId: 'create-table-no-primary-key',
        appliesToNewTables: true,
        safeRewrite: {
          description: 'Add a primary key, or a unique index on NOT NULL columns usable as the replica identity.',
          steps: [
            `-- Declare the key when creating the table:`,
            `--   CREATE TABLE ${tableName} (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, ...);`,
            `-- Or, if the table is intentionally keyless, add: -- pgfence-ignore: create-table-no-primary-key`,
          ],
        },
      });
      break;
    }

    case 'AlterPolicyStmt': {
      const node = stmt.node as { table?: TableRef; policy_name?: string };
      const tableName = tableNameOf(node.table);
      results.push({
        statement: stmt.sql,
        statementPreview: makePreview(stmt.sql),
        tableName,
        lockMode: LockMode.ACCESS_EXCLUSIVE,
        blocks: getBlockedOperations(LockMode.ACCESS_EXCLUSIVE),
        risk: RiskLevel.MEDIUM,
        message: `ALTER POLICY "${node.policy_name ?? '<unnamed>'}" on "${tableName}": changes who can see or modify rows under RLS. Test as every affected role before shipping.`,
        ruleId: 'alter-policy',
      });
      break;
    }

    case 'CreatePolicyStmt': {
      // CREATE POLICY itself is informational. The HIGH-risk pairing is "policy + enable RLS"
      // which we already flag on AT_EnableRowSecurity. Surface a MEDIUM note so reviewers
      // see the full picture.
      const node = stmt.node as { table?: TableRef; policy_name?: string };
      const tableName = tableNameOf(node.table);
      results.push({
        statement: stmt.sql,
        statementPreview: makePreview(stmt.sql),
        tableName,
        lockMode: LockMode.ACCESS_EXCLUSIVE,
        blocks: getBlockedOperations(LockMode.ACCESS_EXCLUSIVE),
        risk: RiskLevel.MEDIUM,
        message: `CREATE POLICY "${node.policy_name ?? '<unnamed>'}" on "${tableName}": brief ACCESS EXCLUSIVE catalog change. It has no effect until ROW LEVEL SECURITY is enabled on the table. Verify the corresponding ALTER TABLE ... ENABLE ROW LEVEL SECURITY exists and runs after all policies are created.`,
        ruleId: 'create-policy',
      });
      break;
    }

    case 'DropStmt': {
      const node = stmt.node as { removeType?: string; objects?: unknown[] };
      if (node.removeType !== 'OBJECT_POLICY') break;
      const tableName = extractPolicyTableName(node.objects);
      results.push({
        statement: stmt.sql,
        statementPreview: makePreview(stmt.sql),
        tableName,
        lockMode: LockMode.ACCESS_EXCLUSIVE,
        blocks: getBlockedOperations(LockMode.ACCESS_EXCLUSIVE),
        risk: RiskLevel.HIGH,
        message: `DROP POLICY on "${tableName ?? '<unknown>'}": removes an RLS rule and can immediately expose or deny rows for affected roles.`,
        ruleId: 'drop-policy',
      });
      break;
    }

    // CREATE TYPE AS ENUM emits a CreateEnumStmt directly (not a generic DefineStmt).
    case 'CreateEnumStmt': {
      const node = stmt.node as { typeName?: Array<{ String?: { sval?: string } }> };
      const typeName = node.typeName?.map((n) => n.String?.sval).filter(Boolean).join('.') ?? '<enum>';
      results.push({
        statement: stmt.sql,
        statementPreview: makePreview(stmt.sql),
        tableName: null,
        lockMode: LockMode.ACCESS_SHARE,
        blocks: getBlockedOperations(LockMode.ACCESS_SHARE),
        risk: RiskLevel.LOW,
        message: `CREATE TYPE "${typeName}" AS ENUM: Postgres enums cannot have values removed once added. ALTER TYPE ... DROP VALUE does not exist. If you may ever need to remove a value, prefer a lookup table or a CHECK constraint instead.`,
        ruleId: 'create-enum-type',
        safeRewrite: {
          description: 'Prefer a lookup table for evolving categorical data; the table can be edited (DELETE, UPDATE) while enums are append-only.',
          steps: [
            `-- Option A: lookup table (recommended for evolving sets)`,
            `CREATE TABLE ${typeName}_kinds (kind text PRIMARY KEY);`,
            `INSERT INTO ${typeName}_kinds (kind) VALUES (...);`,
            `-- Option B: CHECK constraint (works for small, stable sets)`,
            `ALTER TABLE <t> ADD CONSTRAINT <t>_kind_check CHECK (kind IN ('a','b','c'));`,
            `-- Option C: keep the enum, but document the trade-off`,
          ],
        },
      });
      break;
    }
  }

  return results;
}
