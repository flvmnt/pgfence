/**
 * Rule: ALTER COLUMN checks
 *
 * Detects:
 * - ALTER COLUMN TYPE (table rewrite, ACCESS EXCLUSIVE)
 * - ALTER COLUMN SET NOT NULL (ACCESS EXCLUSIVE, full table scan)
 *
 * Safe type changes require schema context:
 * - varchar(N) -> text or varchar without length, only when the current column is already text-family
 * - varchar(N) -> varchar(M) where M > N, only when the current length is known
 * - numeric(P,S) -> numeric(P2,S) where P2 > P, only when the current precision is known
 *
 * When source schema is unavailable, we default to HIGH risk rather than
 * understating the chance of a table rewrite.
 */

import type { ParsedStatement } from '../parser.js';
import type { CheckResult, PgfenceConfig } from '../types.js';
import { LockMode, RiskLevel, getBlockedOperations } from '../types.js';
import { makePreview } from '../parser.js';
import type { SchemaLookup } from '../schema-snapshot.js';
import { getRelationKey } from '../table-ref.js';

interface TypeNameNode {
  names?: Array<{ String?: { sval: string } }>;
  typmods?: Array<{ A_Const?: { ival?: { ival: number } } }>;
}

interface AlterTableCmd {
  AlterTableCmd: {
    subtype: string;
    name?: string;
    behavior: string;
    def?: {
      ColumnDef?: {
        typeName?: TypeNameNode;
      };
    };
  };
}

interface TargetType {
  name: string;
  modifier: number | null;
}

/**
 * Extract the target type name and optional length/precision modifier from the AST.
 *
 * libpg-query represents type names as an array of String nodes. Qualified types
 * like varchar come through as ["pg_catalog", "varchar"]; unqualified types like
 * text come through as ["text"]. We always take the last element as the canonical
 * type name.
 */
function extractTargetType(def: AlterTableCmd['AlterTableCmd']['def']): TargetType | null {
  const typeName = def?.ColumnDef?.typeName;
  if (!typeName?.names?.length) return null;

  const names = typeName.names;
  const lastNameNode = names[names.length - 1];
  const name = lastNameNode?.String?.sval ?? null;
  if (!name) return null;

  const typmods = typeName.typmods ?? [];
  const firstMod = typmods[0]?.A_Const?.ival?.ival ?? null;

  return { name, modifier: firstMod };
}

/**
 * Determine the risk level for an ALTER COLUMN TYPE based on the target type.
 *
 * Without the source type (which is not available from the AST), we classify
 * based on what we can determine from the target alone:
 *
 * - Target is `text` or `varchar` without length: LOW (metadata-only when source is a
 *   text-family type. Converting from non-text types still requires a rewrite, but
 *   without schema info we report LOW as a reasonable default)
 * - Target is `varchar(N)` or `numeric(P,S)`: MEDIUM (safe if widening, but
 *   we cannot verify without schema info)
 * - Everything else: HIGH (potential table rewrite)
 */
interface SourceColumn {
  dataType: string;
  udtName: string;
  characterMaximumLength: number | null;
  numericPrecision: number | null;
  numericScale: number | null;
}

interface TypeClassification {
  risk: RiskLevel;
  message: string;
}

const TEXT_FAMILY_TYPES = new Set(['text', 'varchar', 'bpchar']);

function classifyTypeChange(target: TargetType | null, sourceColumn?: SourceColumn | null): TypeClassification | null {
  if (!target) return null;

  const { name, modifier } = target;
  const sourceType = sourceColumn?.udtName.toLowerCase() ?? null;
  const sourceIsTextFamily = sourceType ? TEXT_FAMILY_TYPES.has(sourceType) : false;
  const sourceTypeLabel = sourceColumn?.dataType ?? 'unknown';

  if (name === 'text') {
    if (!sourceColumn) {
      return {
        risk: RiskLevel.HIGH,
        message: 'TYPE text: source type is unknown, this can still require a table rewrite',
      };
    }
    if (sourceColumn && !sourceIsTextFamily) {
      return {
        risk: RiskLevel.HIGH,
        message: `TYPE text: rewrites the table when the current type is ${sourceTypeLabel}`,
      };
    }
    return {
      risk: RiskLevel.LOW,
      message: 'metadata-only type change (target is text, no table rewrite)',
    };
  }

  if (name === 'varchar' && modifier === null) {
    if (!sourceColumn) {
      return {
        risk: RiskLevel.HIGH,
        message: 'TYPE varchar: source type is unknown, this can still require a table rewrite',
      };
    }
    if (sourceColumn && !sourceIsTextFamily) {
      return {
        risk: RiskLevel.HIGH,
        message: `TYPE varchar: rewrites the table when the current type is ${sourceTypeLabel}`,
      };
    }
    return {
      risk: RiskLevel.LOW,
      message: 'metadata-only type change (removing varchar length constraint, no table rewrite)',
    };
  }

  if (name === 'varchar' && modifier !== null) {
    if (!sourceColumn) {
      return {
        risk: RiskLevel.HIGH,
        message: `TYPE varchar(${modifier}): source type is unknown, this may require a table rewrite`,
      };
    }
    if (!sourceIsTextFamily) {
      return {
        risk: RiskLevel.HIGH,
        message: `TYPE varchar(${modifier}): rewrites the table when the current type is ${sourceTypeLabel}`,
      };
    }
    if (sourceColumn.characterMaximumLength !== null && sourceColumn.characterMaximumLength <= modifier) {
      return {
        risk: RiskLevel.MEDIUM,
        message: `TYPE varchar(${modifier}), safe if widening from varchar(${sourceColumn.characterMaximumLength}), but requires schema to verify. Narrowing causes a table rewrite.`,
      };
    }
    return {
      risk: RiskLevel.HIGH,
      message: `TYPE varchar(${modifier}): narrowing from ${sourceTypeLabel} may require a table rewrite`,
    };
  }

  if (name === 'numeric' && modifier !== null) {
    if (!sourceColumn) {
      return {
        risk: RiskLevel.HIGH,
        message: 'TYPE numeric: source type is unknown, this may require a table rewrite',
      };
    }
    if (sourceColumn && sourceType !== 'numeric') {
      return {
        risk: RiskLevel.HIGH,
        message: `TYPE numeric: rewrites the table when the current type is ${sourceTypeLabel}`,
      };
    }
    return {
      risk: RiskLevel.MEDIUM,
      message: `TYPE numeric, safe if widening precision, but requires schema to verify. Narrowing causes a table rewrite.`,
    };
  }

  return null;
}

/**
 * Conversions that skip the table rewrite. Source: ATColumnChangeRequiresRewrite()
 * and ATPrepAlterColumnType() in src/backend/commands/tablecmds.c (REL_17_STABLE),
 * and the ALTER TABLE docs ("As an exception, when changing the type of an
 * existing column, if the USING clause does not change the column contents and
 * the old type is either binary coercible to the new type or an unconstrained
 * domain over the new type, a table rewrite is not needed"):
 * - old type is binary coercible to the new type (pg_cast castmethod 'b'):
 *   varchar to text, text/varchar to citext (extension casts WITHOUT FUNCTION)
 * - length/precision changes that the type's planner support function folds
 *   away: varchar(n) to varchar(m) with m >= n or no limit, numeric(p,s) to
 *   numeric(p2,s) with p2 >= p
 * - timestamp to/from timestamptz when TimeZone is UTC (PG12+)
 * Dependent indexes are still rebuilt unless the new index is provably equivalent.
 */
const BINARY_COMPATIBLE_NOTE =
  'A rewrite is skipped only when the old type is binary-coercible to the new one: an unchanged type, ' +
  'varchar(n) widened or unbounded, varchar to text, text to citext, numeric precision increased at the same scale, ' +
  'or timestamp to/from timestamptz with TimeZone=UTC on PG12+. Dependent indexes are rebuilt unless equivalent. ' +
  'Provide a schema snapshot (--snapshot) so pgfence can check the current type.';

function formatTargetType(target: TargetType | null): string {
  if (!target) return '<type>';
  return target.modifier === null ? target.name : `${target.name}(${target.modifier})`;
}

export function checkAlterColumn(
  stmt: ParsedStatement,
  _config: PgfenceConfig,
  schemaLookup?: SchemaLookup,
): CheckResult[] {
  if (stmt.nodeType !== 'AlterTableStmt') return [];

  const node = stmt.node as {
    relation: { relname: string };
    cmds: AlterTableCmd[];
  };

  const results: CheckResult[] = [];
  const tableName = node.relation?.relname ?? null;
  const tableKey = getRelationKey(node.relation ?? null);

  for (const cmd of node.cmds ?? []) {
    const c = cmd.AlterTableCmd;

    if (c.subtype === 'AT_AlterColumnType') {
      const colName = c.name ?? '<unknown>';
      const target = extractTargetType(c.def);
      const sourceColumn = schemaLookup && tableKey
        ? schemaLookup.getColumn(tableKey, colName)
        : null;
      const classification = classifyTypeChange(target, sourceColumn ? {
        dataType: sourceColumn.dataType,
        udtName: sourceColumn.udtName,
        characterMaximumLength: sourceColumn.characterMaximumLength,
        numericPrecision: sourceColumn.numericPrecision,
        numericScale: sourceColumn.numericScale,
      } : null);

      if (classification) {
        let safeRewrite;
        if (classification.risk === RiskLevel.MEDIUM) {
          safeRewrite = {
            description: 'Verify this is a widening change (increasing length/precision). Narrowing requires expand/contract.',
            steps: [
              `-- Confirm the current type of "${colName}" is narrower than the target.`,
              `-- If widening: this ALTER is metadata-only and safe.`,
              `-- If narrowing: use the expand/contract pattern instead.`,
            ],
          };
        } else if (classification.risk === RiskLevel.HIGH) {
          safeRewrite = {
            description: 'Use expand/contract pattern: add new column, backfill, swap',
            steps: [
              `-- 1. Add a new column with the target type.`,
              `-- 2. Backfill it out-of-band in batches until no rows remain.`,
              `-- 3. Switch application reads and writes to the new column.`,
              `-- 4. Drop the old column after verification.`,
            ],
          };
        }

        results.push({
          statement: stmt.sql,
          statementPreview: makePreview(stmt.sql),
          tableName,
          lockMode: LockMode.ACCESS_EXCLUSIVE,
          blocks: getBlockedOperations(LockMode.ACCESS_EXCLUSIVE),
          risk: classification.risk,
          message: `ALTER COLUMN "${colName}" ${classification.message}`,
          ruleId: 'alter-column-type',
          ...(safeRewrite ? { safeRewrite } : {}),
        });
      } else {
        results.push({
          statement: stmt.sql,
          statementPreview: makePreview(stmt.sql),
          tableName,
          lockMode: LockMode.ACCESS_EXCLUSIVE,
          blocks: getBlockedOperations(LockMode.ACCESS_EXCLUSIVE),
          risk: RiskLevel.HIGH,
          message: sourceColumn
            ? `ALTER COLUMN "${colName}" TYPE ${formatTargetType(target)}: rewrites the entire table under ACCESS EXCLUSIVE lock (the current type is ${sourceColumn.dataType})`
            : `ALTER COLUMN "${colName}" TYPE ${formatTargetType(target)}: source type is unknown, so this likely rewrites the entire table under ACCESS EXCLUSIVE lock. ${BINARY_COMPATIBLE_NOTE}`,
          ruleId: 'alter-column-type',
          safeRewrite: {
            description: 'Use expand/contract pattern: add new column, backfill, swap',
            steps: [
              `-- 1. Add a new column with the target type.`,
              `-- 2. Backfill it out-of-band in batches until no rows remain.`,
              `-- 3. Switch application reads and writes to the new column.`,
              `-- 4. Drop the old column after verification.`,
            ],
          },
        });
      }
    }

    if (c.subtype === 'AT_SetNotNull') {
      const colName = c.name ?? '<unknown>';
      results.push({
        statement: stmt.sql,
        statementPreview: makePreview(stmt.sql),
        tableName,
        lockMode: LockMode.ACCESS_EXCLUSIVE,
        blocks: getBlockedOperations(LockMode.ACCESS_EXCLUSIVE),
        risk: RiskLevel.MEDIUM,
        message: `ALTER COLUMN "${colName}" SET NOT NULL: scans entire table under ACCESS EXCLUSIVE lock`,
        ruleId: 'alter-column-set-not-null',
        safeRewrite: {
          description: 'Use CHECK constraint NOT VALID + VALIDATE to avoid full table lock',
          steps: [
            `-- Migration 1: add constraint without validating (brief ACCESS EXCLUSIVE lock)`,
            `ALTER TABLE ${tableName} ADD CONSTRAINT chk_${colName}_nn CHECK (${colName} IS NOT NULL) NOT VALID;`,
            `-- Migration 2: validate (SHARE UPDATE EXCLUSIVE, allows reads and writes)`,
            `ALTER TABLE ${tableName} VALIDATE CONSTRAINT chk_${colName}_nn;`,
            `-- Migration 3: the validated CHECK allows PostgreSQL to skip the full table scan`,
            `ALTER TABLE ${tableName} ALTER COLUMN ${colName} SET NOT NULL;`,
            `ALTER TABLE ${tableName} DROP CONSTRAINT chk_${colName}_nn;`,
          ],
        },
      });
    }

    if (c.subtype === 'AT_DropNotNull') {
      const colName = c.name ?? '<unknown>';
      results.push({
        statement: stmt.sql,
        statementPreview: makePreview(stmt.sql),
        tableName,
        lockMode: LockMode.ACCESS_EXCLUSIVE,
        blocks: getBlockedOperations(LockMode.ACCESS_EXCLUSIVE),
        risk: RiskLevel.MEDIUM,
        message: `ALTER COLUMN "${colName}" DROP NOT NULL: instant (metadata-only on Postgres 9+, no table scan or rewrite) but takes ACCESS EXCLUSIVE briefly. Set lock_timeout to avoid lock-queue death-spiral if a long-running transaction holds any lock on the table.`,
        ruleId: 'drop-not-null',
        safeRewrite: {
          description: 'Instant on Postgres 9+. The ACCESS EXCLUSIVE lock is brief (metadata-only). No table rewrite occurs. Lock queue risk remains.',
          steps: [
            `-- Set lock_timeout to bound worst-case wait time and avoid blocking concurrent traffic behind a stalled DDL.`,
            `SET lock_timeout = '2s';`,
            `ALTER TABLE ${tableName} ALTER COLUMN ${colName} DROP NOT NULL;`,
          ],
        },
      });
    }
  }

  return results;
}
