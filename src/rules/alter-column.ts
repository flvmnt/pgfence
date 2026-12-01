/**
 * Rule: ALTER COLUMN checks
 *
 * Detects:
 * - ALTER COLUMN TYPE (table rewrite, ACCESS EXCLUSIVE)
 * - ALTER COLUMN SET NOT NULL (ACCESS EXCLUSIVE, full table scan; LOW when a
 *   validated CHECK (col IS NOT NULL) earlier in the analysis proves it, PG12+)
 * - ALTER COLUMN SET EXPRESSION / DROP EXPRESSION (generated columns, PG17+)
 * - ALTER COLUMN SET DEFAULT / DROP DEFAULT (ACCESS EXCLUSIVE, catalog-only)
 * - ALTER COLUMN ADD GENERATED / SET GENERATED / DROP IDENTITY (ACCESS EXCLUSIVE, catalog-only)
 *
 * Lock modes below were checked against AlterTableGetLockLevel in tablecmds.c
 * (REL_17_STABLE and REL_18_STABLE are identical): AT_SetExpression, AT_DropExpression,
 * AT_ColumnDefault, AT_AddIdentity, AT_SetIdentity and AT_DropIdentity all take
 * AccessExclusiveLock.
 *
 * SET NOT NULL citation: PostgreSQL tablecmds.c ATExecSetNotNull() calls
 * NotNullImpliedByRelConstraints() and only sets verify_new_notnull (the phase-3
 * table scan) when no existing constraint proves the column non-null. That
 * proof, ConstraintImpliedByRelConstraint(), skips every CHECK whose ccvalid is
 * false (NOT VALID, never validated). Present since PG12 (REL_17 and REL_18 are
 * the same). DROP CONSTRAINT runs in an earlier ALTER TABLE pass (AT_PASS_DROP)
 * than SET NOT NULL (AT_PASS_COL_ATTRS), and VALIDATE CONSTRAINT in a later one
 * (AT_PASS_MISC), so a CHECK dropped or validated in the SAME statement does not
 * count.
 *
 * Safe type changes require schema context:
 * - varchar(N) -> text or varchar without length, only when the current column is varchar or text
 *   (character(n) is NOT binary coercible to text/varchar: pg_cast.dat uses text(bpchar))
 * - varchar(N) -> varchar(M) where M >= N, only when the current length is known (varchar_support)
 * - numeric(P,S) -> numeric(P2,S) where P2 >= P, only when the current precision is known
 *   (numeric_support in numeric.c: same scale and precision not decreasing)
 * - any USING clause other than a bare reference to the same column forces a rewrite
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
import type { AnalysisContext } from '../analysis-context.js';
import { getProvingChecks } from '../analysis-context.js';

interface TypeNameNode {
  names?: Array<{ String?: { sval: string } }>;
  typmods?: Array<{ A_Const?: { ival?: { ival: number } } }>;
}

interface UsingExprNode {
  ColumnRef?: { fields?: Array<{ String?: { sval: string } }> };
  TypeCast?: { arg?: UsingExprNode; typeName?: TypeNameNode };
}

interface AlterTableCmd {
  AlterTableCmd: {
    subtype: string;
    name?: string;
    behavior: string;
    missing_ok?: boolean;
    def?: {
      ColumnDef?: {
        typeName?: TypeNameNode;
        /** The USING expression of ALTER COLUMN ... TYPE ... USING expr. */
        raw_default?: UsingExprNode;
      };
    };
  };
}

interface TargetType {
  name: string;
  modifier: number | null;
  /** Second type modifier (numeric scale); null when absent. */
  modifier2: number | null;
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
  const secondMod = typmods[1]?.A_Const?.ival?.ival ?? null;

  return { name, modifier: firstMod, modifier2: secondMod };
}

/**
 * Does the USING clause of ALTER COLUMN TYPE change the column contents?
 *
 * ALTER TABLE docs: a rewrite is skipped only "if the USING clause does not
 * change the column contents and the old type is either binary coercible to
 * the new type or an unconstrained domain over the new type". tablecmds.c
 * ATColumnChangeRequiresRewrite() walks the transformed USING expression and
 * only accepts a bare Var of the column being altered (looking through
 * RelabelType and the typmod-only coercion functions); any other expression,
 * for example lower(v) or v || 'x', forces a rewrite.
 *
 * Only a bare reference to the same column, optionally cast to the target
 * type itself, is treated as content-preserving. Anything else fails closed.
 */
function usingChangesContents(
  def: AlterTableCmd['AlterTableCmd']['def'],
  colName: string,
  target: TargetType | null,
): boolean {
  const using = def?.ColumnDef?.raw_default;
  if (using === undefined || using === null) return false;

  let expr: UsingExprNode | undefined = using;
  if (expr.TypeCast) {
    const castTarget = extractTargetType({ ColumnDef: { typeName: expr.TypeCast.typeName } });
    if (
      !target ||
      !castTarget ||
      castTarget.name !== target.name ||
      castTarget.modifier !== target.modifier ||
      castTarget.modifier2 !== target.modifier2
    ) {
      return true;
    }
    expr = expr.TypeCast.arg;
  }

  const fields = expr?.ColumnRef?.fields;
  if (!fields || fields.length === 0) return true;
  return fields[fields.length - 1]?.String?.sval !== colName;
}

/**
 * Determine the risk level for an ALTER COLUMN TYPE from the target type, the
 * USING clause and, when a schema snapshot is available, the current column type.
 * Without the source type the answer is always HIGH (potential table rewrite);
 * with it, the rewrite-skipping conversions are LOW and everything else is HIGH.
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

// Source types whose cast to text / varchar is binary coercible (pg_cast.dat,
// REL_17_STABLE: text->varchar and varchar->text have castfunc 0, castmethod 'b').
// bpchar (character(n)) is deliberately NOT here: bpchar->text and
// bpchar->varchar use castfunc text(bpchar), which strips the blank padding, so
// ATColumnChangeRequiresRewrite() sees a function call and rewrites the table.
// (The reverse, text/varchar -> bpchar, is binary coercible, but bpchar targets
// are not special-cased here and stay HIGH.)
const TEXT_FAMILY_TYPES = new Set(['text', 'varchar']);

function classifyTypeChange(
  target: TargetType | null,
  sourceColumn?: SourceColumn | null,
  usingChanges = false,
): TypeClassification | null {
  if (!target) return null;

  const { name, modifier } = target;
  const sourceType = sourceColumn?.udtName.toLowerCase() ?? null;
  const sourceIsTextFamily = sourceType ? TEXT_FAMILY_TYPES.has(sourceType) : false;
  const sourceTypeLabel = sourceColumn?.dataType ?? 'unknown';

  if (usingChanges) {
    return {
      risk: RiskLevel.HIGH,
      message: `TYPE ${formatTargetType(target)} USING <expression>: the USING clause changes the column contents, so the entire table is rewritten (a rewrite is skipped only when USING leaves the contents unchanged)`,
    };
  }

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
    // varchar_support() (varchar.c) drops the length-coercion call only when
    // the source is varchar(M) with M <= N; text and bpchar sources do not qualify.
    if (sourceType === 'varchar' && sourceColumn.characterMaximumLength !== null && sourceColumn.characterMaximumLength <= modifier) {
      return {
        risk: RiskLevel.LOW,
        message: `metadata-only type change (varchar(${sourceColumn.characterMaximumLength}) widened to varchar(${modifier}), no table rewrite)`,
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
    // numeric_support() (numeric.c, REL_17_STABLE) drops the typmod coercion only
    // when the source typmod is valid, the scale is unchanged and the precision
    // does not decrease. An unconstrained source numeric always rewrites.
    const sourcePrecision = sourceColumn.numericPrecision;
    const sourceScale = sourceColumn.numericScale ?? 0;
    const targetPrecision = modifier;
    const targetScale = target.modifier2 ?? 0;
    const targetLabel = `numeric(${targetPrecision}${target.modifier2 === null ? '' : `,${targetScale}`})`;
    if (sourcePrecision === null) {
      return {
        risk: RiskLevel.HIGH,
        message: `TYPE ${targetLabel}: rewrites the table because the current column is an unconstrained numeric`,
      };
    }
    if (targetScale === sourceScale && targetPrecision >= sourcePrecision) {
      return {
        risk: RiskLevel.LOW,
        message: `metadata-only type change (numeric(${sourcePrecision},${sourceScale}) to ${targetLabel}: same scale, precision not decreased, no table rewrite)`,
      };
    }
    const why = targetScale !== sourceScale
      ? `the scale changes from ${sourceScale} to ${targetScale}`
      : `the precision decreases from ${sourcePrecision} to ${targetPrecision}`;
    return {
      risk: RiskLevel.HIGH,
      message: `TYPE ${targetLabel}: rewrites the table because ${why} (the current type is numeric(${sourcePrecision},${sourceScale}))`,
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
  config: PgfenceConfig,
  schemaLookup?: SchemaLookup,
  ctx?: AnalysisContext,
): CheckResult[] {
  if (stmt.nodeType !== 'AlterTableStmt') return [];

  const node = stmt.node as {
    relation: { schemaname?: string; relname: string };
    cmds: AlterTableCmd[];
    objtype?: string;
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
      } : null, usingChangesContents(c.def, colName, target));

      if (classification) {
        let safeRewrite;
        if (classification.risk === RiskLevel.HIGH) {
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

      // A validated CHECK (col IS NOT NULL) established earlier proves the column
      // non-null, so PG12+ skips the scan. CHECKs dropped in this same statement
      // are gone by the time SET NOT NULL runs (earlier ALTER TABLE pass).
      const droppedHere = new Set(
        (node.cmds ?? [])
          .filter((other) => other.AlterTableCmd?.subtype === 'AT_DropConstraint' && other.AlterTableCmd.name)
          .map((other) => (other.AlterTableCmd.name as string).toLowerCase()),
      );
      const provingChecks = config.minPostgresVersion >= 12
        ? getProvingChecks(ctx, node.relation, colName).filter((name) => !droppedHere.has(name))
        : [];
      if (provingChecks.length > 0) {
        results.push({
          statement: stmt.sql,
          statementPreview: makePreview(stmt.sql),
          tableName,
          lockMode: LockMode.ACCESS_EXCLUSIVE,
          blocks: getBlockedOperations(LockMode.ACCESS_EXCLUSIVE),
          risk: RiskLevel.LOW,
          message: `ALTER COLUMN "${colName}" SET NOT NULL: the table scan is skipped because validated CHECK constraint "${provingChecks[0]}" already proves no NULLs exist (PG12+); ACCESS EXCLUSIVE is held only for the catalog update`,
          ruleId: 'alter-column-set-not-null',
        });
        continue;
      }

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

    // ALTER VIEW ... ALTER COLUMN ... SET/DROP DEFAULT shares these subtypes but is a
    // view-definition change, not a table lock hazard.
    if (node.objtype === 'OBJECT_VIEW') continue;

    // PG17+: ALTER COLUMN SET EXPRESSION AS (...). ATExecSetExpression schedules a table
    // rewrite for a STORED generated column (PG17: `tab->rewrite |= AT_REWRITE_DEFAULT_VAL`;
    // PG18: `rewrite = (attgenerated == ATTRIBUTE_GENERATED_STORED)`), recomputing every row
    // and rebuilding every index while ACCESS EXCLUSIVE is held (tablecmds.c, AT_SetExpression
    // is AccessExclusiveLock in AlterTableGetLockLevel). A PG18 VIRTUAL column does not
    // rewrite, but the SQL alone does not say which kind the column is, so the worst case
    // is reported.
    if (c.subtype === 'AT_SetExpression') {
      const colName = c.name ?? '<unknown>';
      results.push({
        statement: stmt.sql,
        statementPreview: makePreview(stmt.sql),
        tableName,
        lockMode: LockMode.ACCESS_EXCLUSIVE,
        blocks: getBlockedOperations(LockMode.ACCESS_EXCLUSIVE),
        risk: RiskLevel.HIGH,
        message: `ALTER COLUMN "${colName}" SET EXPRESSION: on a STORED generated column this rewrites the entire table and rebuilds its indexes under ACCESS EXCLUSIVE (PG17+). A PG18 VIRTUAL generated column does not rewrite, but pgfence cannot tell the column kind from the SQL, so the worst case is reported.`,
        ruleId: 'alter-column-set-expression',
        safeRewrite: {
          description: 'Avoid rewriting under ACCESS EXCLUSIVE: introduce the new expression as a separate column, backfill it in batches, then switch readers and drop the old column.',
          steps: [
            `-- 1. Add a plain nullable column (metadata only; a STORED generated column would rewrite again).`,
            `ALTER TABLE ${tableName} ADD COLUMN ${colName}_v2 <type>;`,
            `-- 2. Keep it in sync for new writes (trigger or application code), then backfill existing rows out-of-band in batches.`,
            `-- 3. Switch application reads to ${colName}_v2, deploy, and verify.`,
            `-- 4. Drop the old column in a later migration.`,
            `-- On PG18+, a VIRTUAL generated column avoids the stored rewrite entirely.`,
            `-- If the rewrite is acceptable, run it in a maintenance window with: SET lock_timeout = '2s';`,
          ],
        },
      });
    }

    // ALTER COLUMN DROP EXPRESSION: ATExecDropExpression only clears attgenerated; there
    // is no rewrite (tablecmds.c). Stored values stay as ordinary data, and inserts that
    // omitted the column no longer get a computed value. PG18 rejects it on VIRTUAL columns.
    if (c.subtype === 'AT_DropExpression') {
      const colName = c.name ?? '<unknown>';
      results.push({
        statement: stmt.sql,
        statementPreview: makePreview(stmt.sql),
        tableName,
        lockMode: LockMode.ACCESS_EXCLUSIVE,
        blocks: getBlockedOperations(LockMode.ACCESS_EXCLUSIVE),
        risk: RiskLevel.LOW,
        message: `ALTER COLUMN "${colName}" DROP EXPRESSION: metadata-only (no rewrite), but ACCESS EXCLUSIVE queues behind every running transaction. Existing values are kept as plain data and inserts that omit the column stop getting a computed value.`,
        ruleId: 'alter-column-drop-expression',
        safeRewrite: {
          description: 'Set lock_timeout so the brief ACCESS EXCLUSIVE lock cannot stall traffic, and make writers supply the value first.',
          steps: [
            `-- Deploy writers that set "${colName}" explicitly first.`,
            `SET lock_timeout = '2s';`,
            `ALTER TABLE ${tableName} ALTER COLUMN ${colName} DROP EXPRESSION;`,
          ],
        },
      });
    }

    // ALTER COLUMN SET DEFAULT / DROP DEFAULT: AT_ColumnDefault is AccessExclusiveLock in
    // AlterTableGetLockLevel (tablecmds.c). Metadata only, no rewrite or scan.
    // DROP DEFAULT is MEDIUM only when a snapshot proves the column is NOT NULL: inserts
    // that omit it then start failing with 23502.
    if (c.subtype === 'AT_ColumnDefault') {
      const colName = c.name ?? '<unknown>';
      const isDrop = c.def === undefined;
      const snapshotColumn = isDrop && schemaLookup && tableKey
        ? schemaLookup.getColumn(tableKey, colName)
        : null;
      const breaksInserts = snapshotColumn !== null && !snapshotColumn.isNullable;
      results.push({
        statement: stmt.sql,
        statementPreview: makePreview(stmt.sql),
        tableName,
        lockMode: LockMode.ACCESS_EXCLUSIVE,
        blocks: getBlockedOperations(LockMode.ACCESS_EXCLUSIVE),
        risk: breaksInserts ? RiskLevel.MEDIUM : RiskLevel.LOW,
        message: !isDrop
          ? `ALTER COLUMN "${colName}" SET DEFAULT: metadata-only (no rewrite, existing rows are unchanged), but ACCESS EXCLUSIVE queues behind every running transaction. Clients that relied on the previous default now get the new one.`
          : breaksInserts
            ? `ALTER COLUMN "${colName}" DROP DEFAULT: the snapshot says this column is NOT NULL, so inserts that omit it will start failing with a not-null violation (23502). Metadata-only, but ACCESS EXCLUSIVE queues behind every running transaction.`
            : `ALTER COLUMN "${colName}" DROP DEFAULT: metadata-only, but ACCESS EXCLUSIVE queues behind every running transaction. If the column is NOT NULL, inserts that omit it will start failing (23502): provide a schema snapshot to check.`,
        ruleId: 'alter-column-default',
        safeRewrite: {
          description: isDrop
            ? 'Deploy writers that always supply the column first, then drop the default with a short lock_timeout.'
            : 'Set lock_timeout so the brief ACCESS EXCLUSIVE lock cannot stall traffic. Deploy application writes that tolerate both defaults first.',
          steps: [
            `SET lock_timeout = '2s';`,
            isDrop
              ? `ALTER TABLE ${tableName} ALTER COLUMN ${colName} DROP DEFAULT;`
              : `ALTER TABLE ${tableName} ALTER COLUMN ${colName} SET DEFAULT <new_default>;`,
            `-- Retry in a loop if lock_timeout expires.`,
          ],
        },
      });
    }

    // Identity changes on an existing column: AT_AddIdentity, AT_SetIdentity and
    // AT_DropIdentity are AccessExclusiveLock in AlterTableGetLockLevel (tablecmds.c).
    // ATExecAddIdentity requires the column to be NOT NULL already and does not rewrite
    // or scan the table, but the new sequence starts at 1 regardless of existing values.
    if (c.subtype === 'AT_AddIdentity' || c.subtype === 'AT_SetIdentity' || c.subtype === 'AT_DropIdentity') {
      const colName = c.name ?? '<unknown>';
      const isAdd = c.subtype === 'AT_AddIdentity';
      const isDrop = c.subtype === 'AT_DropIdentity';
      const action = isAdd ? 'ADD GENERATED AS IDENTITY' : isDrop ? 'DROP IDENTITY' : 'SET GENERATED / identity option';
      results.push({
        statement: stmt.sql,
        statementPreview: makePreview(stmt.sql),
        tableName,
        lockMode: LockMode.ACCESS_EXCLUSIVE,
        blocks: getBlockedOperations(LockMode.ACCESS_EXCLUSIVE),
        risk: isDrop ? RiskLevel.MEDIUM : RiskLevel.LOW,
        message: isAdd
          ? `ALTER COLUMN "${colName}" ${action}: no rewrite or scan (the column must already be NOT NULL), but ACCESS EXCLUSIVE queues behind every running transaction, and the new identity sequence starts at 1 regardless of existing values, so move it past the current maximum.`
          : isDrop
            ? `ALTER COLUMN "${colName}" ${action}: metadata-only, but ACCESS EXCLUSIVE queues behind every running transaction, and inserts that rely on the generator will start failing because the column stays NOT NULL with no default.`
            : `ALTER COLUMN "${colName}" ${action}: metadata-only, but ACCESS EXCLUSIVE queues behind every running transaction.`,
        ruleId: 'alter-column-identity',
        safeRewrite: {
          description: 'Identity changes are catalog-only. Set lock_timeout, and for ADD GENERATED enforce NOT NULL and align the sequence with existing data first.',
          steps: [
            ...(isAdd
              ? [
                  `-- The column must already be NOT NULL (use the CHECK ... NOT VALID + VALIDATE recipe if it is not).`,
                  `-- After adding the identity, move its sequence past existing values:`,
                  `--   SELECT setval(pg_get_serial_sequence('${tableName}', '${colName}'), (SELECT max(${colName}) FROM ${tableName}));`,
                ]
              : []),
            `SET lock_timeout = '2s';`,
            `-- Retry in a loop if lock_timeout expires.`,
          ],
        },
      });
    }
  }

  return results;
}
