/**
 * Rule: ALTER TYPE ... ADD VALUE / RENAME VALUE (enum)
 *
 * Detects:
 * - ALTER TYPE ... RENAME VALUE 'a' TO 'b': MEDIUM risk, EXCLUSIVE lock on the type object only
 *   (catalog update, no table scan or rewrite; the risk is application compatibility)
 * - ALTER TYPE ... ADD VALUE on PG < 12: MEDIUM risk. EXCLUSIVE lock on the type object (not on any table),
 *   same as PG12+: AddEnumLabel() in pg_enum.c takes LockDatabaseObject(..., ExclusiveLock) on
 *   REL9_6 through REL_18. The PG < 12 hazard is that ADD VALUE cannot run inside a transaction
 *   block, which most migration runners use (the policy check reports that separately).
 * - ALTER TYPE ... ADD VALUE on PG12+: LOW risk (instant, but can't use in same tx)
 */

import type { ParsedStatement } from '../parser.js';
import type { CheckResult, PgfenceConfig } from '../types.js';
import { LockMode, RiskLevel, getBlockedOperations } from '../types.js';
import { makePreview } from '../parser.js';
import { sqlIdentifier } from '../sql-names.js';

const quoteLiteral = (value: string): string => `'${value.replace(/'/g, "''")}'`;

export function checkAlterEnum(
  stmt: ParsedStatement,
  config: PgfenceConfig,
): CheckResult[] {
  if (stmt.nodeType !== 'AlterEnumStmt') return [];

  const node = stmt.node as {
    typeName: Array<{ String: { sval: string } }>;
    /** Set only for RENAME VALUE (the label being renamed). Absent for ADD VALUE. */
    oldVal?: string;
    newVal: string;
    newValNeighbor?: string;
    newValIsAfter?: boolean;
    skipIfNewValExists?: boolean;
  };

  const typeParts = (node.typeName ?? []).map((part) => part.String?.sval).filter((part) => part !== undefined);
  const typeName = typeParts[typeParts.length - 1] ?? '<unknown>';
  const typeSql = typeParts.length > 0 ? typeParts.map(sqlIdentifier).join('.') : '<type>';
  const newVal = node.newVal ?? '<unknown>';

  const results: CheckResult[] = [];

  // ALTER TYPE ... RENAME VALUE 'old' TO 'new' parses to the same AlterEnumStmt
  // node as ADD VALUE, distinguished only by a non-empty oldVal (typecmds.c
  // AlterEnum: `if (stmt->oldVal) RenameEnumLabel(...)`). It must never be
  // reported as an ADD VALUE.
  //
  // Lock: RenameEnumLabel (pg_enum.c) takes LockDatabaseObject(TypeRelationId,
  // enumTypeOid, 0, ExclusiveLock) on the type object and updates one pg_enum
  // row. No table is locked, scanned or rewritten, and stored values are
  // unaffected (enum values are stored by OID, not label). The real hazard is
  // compatibility: every query, constraint expression, default, function body
  // and application literal that names the old label breaks the moment this
  // commits, and rolling the application back no longer matches the label.
  if (node.oldVal !== undefined && node.oldVal !== '') {
    results.push({
      statement: stmt.sql,
      statementPreview: makePreview(stmt.sql),
      tableName: null,
      lockMode: LockMode.EXCLUSIVE,
      blocks: getBlockedOperations(LockMode.EXCLUSIVE),
      risk: RiskLevel.MEDIUM,
      message: `ALTER TYPE "${typeName}" RENAME VALUE '${node.oldVal}' TO '${newVal}': metadata-only (EXCLUSIVE lock on the type object, no table rewrite), but any query, default, constraint, function or application code that still uses '${node.oldVal}' breaks as soon as this commits`,
      ruleId: 'alter-enum-rename-value',
      safeRewrite: {
        description: 'Make the rename backward compatible: ship code that tolerates both labels, rename, then remove the old label from code',
        steps: [
          `-- 1. Deploy application code that accepts both '${node.oldVal}' and '${newVal}'.`,
          `-- 2. Search functions, views, defaults, CHECK constraints and partial indexes for the literal '${node.oldVal}' and update them in the same migration.`,
          `ALTER TYPE ${typeSql} RENAME VALUE ${quoteLiteral(node.oldVal)} TO ${quoteLiteral(newVal)};`,
          `-- 3. Deploy application code that only uses '${newVal}'.`,
        ],
      },
    });
    return results;
  }

  if (config.minPostgresVersion >= 12) {
    results.push({
      statement: stmt.sql,
      statementPreview: makePreview(stmt.sql),
      tableName: null,
      lockMode: LockMode.EXCLUSIVE,
      blocks: getBlockedOperations(LockMode.EXCLUSIVE),
      risk: RiskLevel.LOW,
      message: `ALTER TYPE "${typeName}" ADD VALUE '${newVal}': instant on PG12+, but the new value cannot be used in the same transaction. Lock is on the type object, not on any table.`,
      ruleId: 'alter-enum-add-value',
      safeRewrite: {
        description: 'Safe on PG12+, but the new enum value is not usable in the same transaction',
        steps: [
          `-- COMMIT after ADD VALUE before inserting rows that use the new value.`,
          `-- Using the new value in the same transaction causes: "unsafe use of new value"`,
        ],
      },
    });
  } else {
    results.push({
      statement: stmt.sql,
      statementPreview: makePreview(stmt.sql),
      tableName: null,
      lockMode: LockMode.EXCLUSIVE,
      blocks: getBlockedOperations(LockMode.EXCLUSIVE),
      risk: RiskLevel.MEDIUM,
      message: `ALTER TYPE "${typeName}" ADD VALUE '${newVal}': on PG < 12 this cannot run inside a transaction block, and most migration runners wrap each migration in one. The lock is EXCLUSIVE on the type object only, not on any table.`,
      ruleId: 'alter-enum-add-value',
      safeRewrite: {
        description: 'On PG < 12, run ALTER TYPE ... ADD VALUE outside a transaction block',
        steps: [
          '-- On PG < 12: put ADD VALUE in its own migration that runs outside a transaction (disable the runner transaction for that migration).',
          '-- On PG12+: ADD VALUE may run inside a transaction, but the new value is not usable until that transaction commits.',
        ],
      },
    });
  }

  // Ordering advisory: when no BEFORE/AFTER is given, the value is appended at the END.
  // Enum value positions are permanent - cannot be reordered without recreating the type.
  if (!node.newValNeighbor) {
    const lockMode = LockMode.EXCLUSIVE;
    results.push({
      statement: stmt.sql,
      statementPreview: makePreview(stmt.sql),
      tableName: null,
      lockMode,
      blocks: getBlockedOperations(lockMode),
      risk: RiskLevel.LOW,
      message: `ALTER TYPE "${typeName}" ADD VALUE '${newVal}': no BEFORE/AFTER position specified, value will be appended at the END of the enum ordering. Enum value positions are permanent - cannot be reordered without recreating the type.`,
      ruleId: 'alter-enum-no-ordering',
      safeRewrite: {
        description: 'Choose an enum anchor value before adding the new label, then run ALTER TYPE with BEFORE or AFTER.',
        steps: [
          `-- Identify the existing enum label that should come before or after the new value.`,
          `-- Re-run ALTER TYPE ${typeSql} ADD VALUE ${quoteLiteral(newVal)} with BEFORE or AFTER once the anchor label is known.`,
          `-- Enum value positions are permanent, choose carefully before deploying.`,
        ],
      },
    });
  }

  return results;
}
