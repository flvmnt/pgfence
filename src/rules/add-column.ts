/**
 * Rule: ADD COLUMN checks
 *
 * Detects:
 * - ADD COLUMN ... NOT NULL without DEFAULT (fails on non-empty table)
 * - ADD COLUMN with volatile DEFAULT (potential table rewrite, flagged as HIGH risk)
 * - ADD COLUMN with constant or stable DEFAULT (instant metadata-only on PG11+, LOW risk)
 * - ADD COLUMN with type json instead of jsonb (common mistake)
 * - ADD COLUMN with serial/bigserial instead of IDENTITY (deprecated pseudo-type)
 * - ADD COLUMN with GENERATED ALWAYS AS ... STORED (table rewrite)
 * - ADD COLUMN with an inline CHECK (full-table validation scan under ACCESS EXCLUSIVE)
 *
 * Default detection strategy (see default-volatility.ts):
 * - PG11+ takes the fast default path for any non-volatile default expression
 * - Literals and immutable expressions over literals (ARRAY[], decode(..), 1 + 1)
 *   are constant, known stable functions (now(), CURRENT_USER) are stable
 * - Everything not provably non-volatile is treated as volatile and rewrite-causing
 */

import type { ParsedStatement } from '../parser.js';
import type { CheckResult, PgfenceConfig } from '../types.js';
import { LockMode, RiskLevel, getBlockedOperations } from '../types.js';
import { makePreview } from '../parser.js';
import { constrainedDomainKeys, isBuiltinTypeParts, knownTypeLookupKeys, typeNameParts } from '../created-types.js';
import { concurrentIndexRetryNote } from './create-index.js';
import { classifyDefaultExpression as classifyDefault, isNullConstant } from './default-volatility.js';
import { quoteIdentifier, serialBaseType, sqlIdentifier, sqlRelation, sqlType } from '../sql-names.js';
import type { RelationNode, TypeNameNode } from '../sql-names.js';

type TypeName = TypeNameNode;

interface AlterTableCmd {
  AlterTableCmd: {
    subtype: string;
    def?: {
      ColumnDef?: {
        colname: string;
        typeName?: TypeName;
        constraints?: Array<{
          Constraint: {
            contype: string;
            conname?: string;
            skip_validation?: boolean;
            raw_expr?: Record<string, unknown>;
            generated_when?: string;
            /** PG18+: 's' = STORED, 'v' = VIRTUAL. Absent on PG17 and older parse trees (STORED only). */
            generated_kind?: string;
          };
        }>;
      };
    };
    behavior: string;
    missing_ok?: boolean;
  };
}

interface ForeignKeyConstraint {
  contype: string;
  conname?: string;
  skip_validation?: boolean;
  pktable?: {
    schemaname?: string;
    relname: string;
  };
  fk_attrs?: Array<{ String: { sval: string } }>;
  pk_attrs?: Array<{ String: { sval: string } }>;
}

function formatColumnList(columns: string): string {
  return columns
    .split(',')
    .map((column) => column.trim())
    .filter(Boolean)
    .map((column) => (column.startsWith('<') && column.endsWith('>')) ? column : quoteIdentifier(column))
    .join(', ');
}

function formatQualifiedRelation(relation?: { schemaname?: string; relname?: string }): string {
  if (!relation?.relname) return '<unknown>';
  const qualified = relation.schemaname
    ? [relation.schemaname, relation.relname]
    : [relation.relname];
  return qualified.map(quoteIdentifier).join('.');
}

function formatTypeName(typeName?: TypeName): string {
  const parts = (typeName?.names ?? [])
    .map((part) => part.String?.sval)
    .filter((part): part is string => Boolean(part));
  return parts.join('.') || '<type>';
}

function relationStatsKey(relation?: { schemaname?: string; relname?: string }): string | null {
  if (!relation?.relname) return null;
  return relation.schemaname
    ? `${relation.schemaname}.${relation.relname}`
    : relation.relname;
}

function sanitizeIdentifierFragment(fragment: string): string {
  const cleaned = fragment.trim().replace(/[^a-zA-Z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
  return cleaned || 'fk';
}

export function checkAddColumn(
  stmt: ParsedStatement,
  config: PgfenceConfig,
): CheckResult[] {
  if (stmt.nodeType !== 'AlterTableStmt') return [];
  const node = stmt.node as {
    relation: RelationNode;
    cmds: AlterTableCmd[];
    objtype: string;
  };

  const results: CheckResult[] = [];
  const tableName = node.relation?.relname ?? null;
  const tableSql = sqlRelation(node.relation);
  const quotedTable = tableName ? formatQualifiedRelation(node.relation) : '<table>';

  for (const cmd of node.cmds ?? []) {
    const c = cmd.AlterTableCmd;
    if (c.subtype !== 'AT_AddColumn') continue;

    const colDef = c.def?.ColumnDef;
    if (!colDef) continue;

    const constraints = colDef.constraints ?? [];
    const hasNotNull = constraints.some(
      (con) => con.Constraint.contype === 'CONSTR_NOTNULL',
    );
    const defaultConstraint = constraints.find(
      (con) => con.Constraint.contype === 'CONSTR_DEFAULT',
    );
    const defaultExpr = defaultConstraint?.Constraint.raw_expr;
    // DEFAULT NULL stores no value for existing rows, exactly like no DEFAULT at all.
    const hasDefault = !!defaultConstraint && !(defaultExpr && isNullConstant(defaultExpr));
    // serial is shorthand for DEFAULT nextval(...) NOT NULL (parse_utilcmd.c,
    // transformColumnDefinition), so it rewrites the table like any volatile DEFAULT.
    const serialBase = serialBaseType(colDef.typeName);
    // Columns whose existing rows get a computed value: NOT NULL cannot fail on them.
    const suppliesValue = hasDefault || serialBase !== null || constraints.some(
      (con) => con.Constraint.contype === 'CONSTR_IDENTITY' || con.Constraint.contype === 'CONSTR_GENERATED',
    );
    const colSql = sqlIdentifier(colDef.colname);
    const typeSql = serialBase ?? sqlType(colDef.typeName);
    const checkSql = sqlIdentifier(`chk_${colDef.colname}_nn`);
    const foreignKeyIndex = constraints.findIndex(
      (con) => con.Constraint.contype === 'CONSTR_FOREIGN',
    );
    const foreignKeyConstraint = foreignKeyIndex >= 0
      ? constraints[foreignKeyIndex].Constraint as ForeignKeyConstraint
      : undefined;
    // PG18 column-level `REFERENCES ... NOT ENFORCED` arrives as a separate
    // CONSTR_ATTR_NOT_ENFORCED entry right after the foreign key (attribute
    // entries apply to the constraint they follow). A NOT ENFORCED foreign key
    // never validates existing rows, same as NOT VALID for scan purposes.
    let foreignKeyNotEnforced = false;
    if (foreignKeyIndex >= 0) {
      for (let i = foreignKeyIndex + 1; i < constraints.length; i++) {
        const attr = constraints[i].Constraint.contype;
        if (!attr.startsWith('CONSTR_ATTR_')) break;
        if (attr === 'CONSTR_ATTR_NOT_ENFORCED') foreignKeyNotEnforced = true;
      }
    }
    const hasIdentity = constraints.some(
      (con) => con.Constraint.contype === 'CONSTR_IDENTITY',
    );

    if (foreignKeyConstraint) {
      const refTable = formatQualifiedRelation(foreignKeyConstraint.pktable);
      const refStatsKey = relationStatsKey(foreignKeyConstraint.pktable);
      const fkCols = (foreignKeyConstraint.fk_attrs ?? [])
        .map((attr) => attr.String?.sval ?? '?')
        .filter((col) => col.length > 0)
        .join(', ');
      const refCols = (foreignKeyConstraint.pk_attrs ?? [])
        .map((attr) => attr.String?.sval ?? '?')
        .filter((col) => col.length > 0)
        .join(', ');
      const columnList = fkCols || colDef.colname;
      const referencedList = refCols || '<referenced_column>';
      const constraintName = foreignKeyConstraint.conname
        ?? `fk_${sanitizeIdentifierFragment(tableName ?? 'tbl')}_${sanitizeIdentifierFragment(colDef.colname)}`;
      const safeTableName = quotedTable;
      const safeColumnName = quoteIdentifier(colDef.colname);
      const safeColumnList = formatColumnList(columnList);
      const safeReferencedList = formatColumnList(referencedList);
      const safeConstraintName = quoteIdentifier(constraintName);
      const safeTypeName = typeSql;

      const skipsValidation = foreignKeyConstraint.skip_validation === true || foreignKeyNotEnforced;

      // With no DEFAULT at all, PostgreSQL marks the new constraint valid without scanning
      // (parse_utilcmd.c, AT_AddColumn). It looks for a DEFAULT clause, not at its value, so
      // DEFAULT NULL validates every row too.
      const validates = !skipsValidation && (suppliesValue || defaultConstraint !== undefined);
      results.push({
        statement: stmt.sql,
        statementPreview: makePreview(stmt.sql),
        tableName,
        affectedTableNames: refStatsKey ? [refStatsKey] : undefined,
        lockMode: LockMode.ACCESS_EXCLUSIVE,
        blocks: getBlockedOperations(LockMode.ACCESS_EXCLUSIVE),
        risk: skipsValidation ? RiskLevel.LOW : validates ? RiskLevel.HIGH : RiskLevel.MEDIUM,
        message: skipsValidation
          ? `ADD COLUMN "${colDef.colname}" with REFERENCES ${refTable}(${referencedList}) ${foreignKeyNotEnforced ? 'NOT ENFORCED' : 'NOT VALID'}: acquires a brief ACCESS EXCLUSIVE lock on "${tableName}" and SHARE ROW EXCLUSIVE on ${refTable}, so writes to the referenced table wait too. No row is scanned${foreignKeyNotEnforced ? ', and PostgreSQL never checks this foreign key, not for new rows either' : ''}`
          : `ADD COLUMN "${colDef.colname}" with REFERENCES ${refTable}(${referencedList}) without NOT VALID: acquires ACCESS EXCLUSIVE lock on "${tableName}" and also takes SHARE ROW EXCLUSIVE lock on ${refTable}${validates
              ? ', and checks every existing row while both are held'
              : '. The new column is NULL in every existing row, so nothing is scanned and both locks are brief, but writes to the referenced table wait too'}`,
        ruleId: skipsValidation
          ? 'add-column-inline-foreign-key-not-valid'
          : 'add-column-inline-foreign-key',
        safeRewrite: {
          description: 'Add the column first, then add the foreign key as NOT VALID and validate separately',
          steps: [
            `ALTER TABLE ${safeTableName} ADD COLUMN IF NOT EXISTS ${safeColumnName} ${safeTypeName};`,
            `CREATE INDEX CONCURRENTLY ${quoteIdentifier(`idx_${sanitizeIdentifierFragment(tableName ?? 'tbl')}_${sanitizeIdentifierFragment(columnList)}`)} ON ${safeTableName} (${safeColumnList});`,
            `ALTER TABLE ${safeTableName} ADD CONSTRAINT ${safeConstraintName} FOREIGN KEY (${safeColumnList}) REFERENCES ${refTable}(${safeReferencedList}) NOT VALID;`,
            `ALTER TABLE ${safeTableName} VALIDATE CONSTRAINT ${safeConstraintName};`,
            concurrentIndexRetryNote(quoteIdentifier(`idx_${sanitizeIdentifierFragment(tableName ?? 'tbl')}_${sanitizeIdentifierFragment(columnList)}`)),
          ],
        },
      });
    }

    if (hasIdentity) {
      results.push({
        statement: stmt.sql,
        statementPreview: makePreview(stmt.sql),
        tableName,
        lockMode: LockMode.ACCESS_EXCLUSIVE,
        blocks: getBlockedOperations(LockMode.ACCESS_EXCLUSIVE),
        risk: RiskLevel.HIGH,
        message: `ADD COLUMN "${colDef.colname}" with IDENTITY: rewrites existing rows to populate the sequence-backed identity value under ACCESS EXCLUSIVE lock`,
        ruleId: 'add-column-identity',
        safeRewrite: {
          description: 'Add the column first, then backfill and attach identity behavior separately',
          steps: [
            `ALTER TABLE ${tableSql} ADD COLUMN IF NOT EXISTS ${colSql} ${typeSql};`,
            `-- Backfill existing rows out-of-band in batches before adding identity semantics.`,
          ],
        },
      });
    }

    // Inline UNIQUE / PRIMARY KEY: builds a unique btree index over every row
    // while the ADD COLUMN holds ACCESS EXCLUSIVE. PRIMARY KEY also implies
    // NOT NULL, so without a DEFAULT it fails on any non-empty table.
    const inlineUnique = constraints.find(
      (con) => con.Constraint.contype === 'CONSTR_UNIQUE' || con.Constraint.contype === 'CONSTR_PRIMARY',
    );
    if (inlineUnique) {
      const isPrimary = inlineUnique.Constraint.contype === 'CONSTR_PRIMARY';
      const kind = isPrimary ? 'PRIMARY KEY' : 'UNIQUE';
      // What the DEFAULT (if any) does to the index build. A constant or stable DEFAULT
      // gives every existing row the same value, so a unique index over more than one row
      // fails with a duplicate key. A volatile DEFAULT gives distinct values (and a rewrite,
      // reported separately). Either way the DEFAULT also satisfies the PRIMARY KEY's
      // implied NOT NULL, so that failure only applies when there is no DEFAULT.
      const uniqueDefaultKind = hasDefault && defaultExpr ? classifyDefault(defaultExpr) : serialBase !== null ? 'volatile' : null;
      const defaultNote = uniqueDefaultKind === 'constant' || uniqueDefaultKind === 'stable'
        ? `; every existing row gets the same DEFAULT value, so the unique index build fails on any table with more than one row`
        : uniqueDefaultKind === 'volatile'
          ? `; the DEFAULT supplies the values, including the implied NOT NULL`
          : '';
      const safeTableName = quotedTable;
      const safeColumnName = quoteIdentifier(colDef.colname);
      const tableFragment = sanitizeIdentifierFragment(tableName ?? 'tbl');
      const columnFragment = sanitizeIdentifierFragment(colDef.colname);
      const indexName = quoteIdentifier(`${isPrimary ? 'pk' : 'uq'}_${tableFragment}_${columnFragment}_idx`);
      const constraintName = quoteIdentifier(`${isPrimary ? 'pk' : 'uq'}_${tableFragment}_${columnFragment}`);
      results.push({
        statement: stmt.sql,
        statementPreview: makePreview(stmt.sql),
        tableName,
        lockMode: LockMode.ACCESS_EXCLUSIVE,
        blocks: getBlockedOperations(LockMode.ACCESS_EXCLUSIVE),
        risk: RiskLevel.HIGH,
        message: isPrimary
          ? `ADD COLUMN "${colDef.colname}" with inline PRIMARY KEY: builds a unique index over the whole table under ACCESS EXCLUSIVE lock${suppliesValue ? defaultNote : ', and the implied NOT NULL fails on non-empty tables'}`
          : `ADD COLUMN "${colDef.colname}" with inline UNIQUE: builds a unique index over the whole table under ACCESS EXCLUSIVE lock${defaultNote}`,
        ruleId: 'add-column-inline-unique',
        safeRewrite: {
          description: `Add the column without the constraint, build the unique index concurrently, then attach the ${kind} constraint using the index`,
          steps: [
            `ALTER TABLE ${safeTableName} ADD COLUMN IF NOT EXISTS ${safeColumnName} ${typeSql};`,
            ...(isPrimary ? [`-- Backfill unique non-null values out-of-band in batches, then enforce NOT NULL via CHECK ... NOT VALID + VALIDATE.`] : []),
            `CREATE UNIQUE INDEX CONCURRENTLY ${indexName} ON ${safeTableName} (${safeColumnName});`,
            `ALTER TABLE ${safeTableName} ADD CONSTRAINT ${constraintName} ${kind} USING INDEX ${indexName};`,
            concurrentIndexRetryNote(indexName),
          ],
        },
      });
    }

    // Inline CHECK: parse_utilcmd.c collects column-level CHECKs into
    // ckconstraints and emits them as AT_AddConstraint; for ALTER TABLE
    // transformCheckConstraints runs with skipValidation = false, and a column
    // constraint cannot be written NOT VALID. tablecmds.c
    // ATAddCheckConstraint() therefore queues each one in tab->constraints and
    // ATRewriteTable() sets needscan for CONSTR_CHECK, so the whole table is
    // scanned while ACCESS EXCLUSIVE is held (REL_17_STABLE). A PG18
    // `CHECK (...) NOT ENFORCED` (a following CONSTR_ATTR_NOT_ENFORCED entry) is
    // never validated, so it is not reported.
    const inlineChecks: string[] = [];
    constraints.forEach((con, index) => {
      if (con.Constraint.contype !== 'CONSTR_CHECK' || con.Constraint.skip_validation === true) return;
      let notEnforced = false;
      for (let i = index + 1; i < constraints.length; i++) {
        const attr = constraints[i].Constraint.contype;
        if (!attr.startsWith('CONSTR_ATTR_')) break;
        if (attr === 'CONSTR_ATTR_NOT_ENFORCED') notEnforced = true;
      }
      if (!notEnforced) {
        inlineChecks.push(con.Constraint.conname ?? `${tableName ?? 'tbl'}_${colDef.colname}_check`);
      }
    });
    if (inlineChecks.length > 0) {
      const safeTableName = quotedTable;
      const safeColumnName = quoteIdentifier(colDef.colname);
      results.push({
        statement: stmt.sql,
        statementPreview: makePreview(stmt.sql),
        tableName,
        lockMode: LockMode.ACCESS_EXCLUSIVE,
        blocks: getBlockedOperations(LockMode.ACCESS_EXCLUSIVE),
        risk: RiskLevel.MEDIUM,
        message: `ADD COLUMN "${colDef.colname}" with inline CHECK ${inlineChecks.map((name) => `"${name}"`).join(', ')} without NOT VALID: acquires ACCESS EXCLUSIVE lock and scans the entire table to validate the constraint, blocking reads and writes`,
        ruleId: 'add-column-inline-check',
        safeRewrite: {
          description: 'Add the column without the CHECK, then add the CHECK as NOT VALID and validate it separately',
          steps: [
            `ALTER TABLE ${safeTableName} ADD COLUMN IF NOT EXISTS ${safeColumnName} ${typeSql};`,
            `ALTER TABLE ${safeTableName} ADD CONSTRAINT ${quoteIdentifier(inlineChecks[0])} CHECK (<expression>) NOT VALID;`,
            `ALTER TABLE ${safeTableName} VALIDATE CONSTRAINT ${quoteIdentifier(inlineChecks[0])};`,
          ],
        },
      });
    }

    const typeParts = typeNameParts(colDef.typeName);
    const isConstrainedDomain = constrainedDomainKeys(typeParts).some((key) => config.constrainedDomains?.has(key));

    // Other findings on this same ADD COLUMN that still build an index or scan the table.
    // A constant or stable DEFAULT is metadata-only by itself, but the statement as a whole
    // is not instant while one of these is present, so that finding must not say it is.
    const scanCompanions: string[] = [];
    if (inlineUnique) scanCompanions.push('add-column-inline-unique');
    if (inlineChecks.length > 0) scanCompanions.push('add-column-inline-check');
    if (isConstrainedDomain) scanCompanions.push('add-column-constrained-domain');

    // Case 1: NOT NULL without DEFAULT → HIGH
    if (hasNotNull && !suppliesValue) {
      results.push({
        statement: stmt.sql,
        statementPreview: makePreview(stmt.sql),
        tableName,
        lockMode: LockMode.ACCESS_EXCLUSIVE,
        blocks: getBlockedOperations(LockMode.ACCESS_EXCLUSIVE),
        risk: RiskLevel.HIGH,
        message: `ADD COLUMN "${colDef.colname}" with NOT NULL but ${defaultConstraint ? 'DEFAULT NULL' : 'no DEFAULT'}: fails on non-empty tables and requires ACCESS EXCLUSIVE lock`,
        ruleId: 'add-column-not-null-no-default',
        safeRewrite: {
          description: 'Add nullable column, backfill, then add NOT NULL constraint',
          steps: [
            `ALTER TABLE ${tableSql} ADD COLUMN IF NOT EXISTS ${colSql} ${typeSql};`,
            `-- Backfill out-of-band in batches (repeat until 0 rows updated):`,
            `-- WITH batch AS (`,
            `--   SELECT ctid FROM ${tableSql} WHERE ${colSql} IS NULL LIMIT 1000 FOR UPDATE SKIP LOCKED`,
            `-- )`,
            `-- UPDATE ${tableSql} t SET ${colSql} = <fill_value> FROM batch WHERE t.ctid = batch.ctid;`,
            `ALTER TABLE ${tableSql} ADD CONSTRAINT ${checkSql} CHECK (${colSql} IS NOT NULL) NOT VALID;`,
            `ALTER TABLE ${tableSql} VALIDATE CONSTRAINT ${checkSql};`,
            `ALTER TABLE ${tableSql} ALTER COLUMN ${colSql} SET NOT NULL;`,
            `ALTER TABLE ${tableSql} DROP CONSTRAINT ${checkSql};`,
          ],
        },
      });
      continue;
    }

    // Case 2: Has DEFAULT - check if fast or rewrite-causing
    if (hasDefault && defaultExpr) {
      const defaultKind = classifyDefault(defaultExpr);
      const isFastDefault = defaultKind === 'constant' || defaultKind === 'stable';

      if (isFastDefault && config.minPostgresVersion >= 11) {
        // Constant and stable defaults on PG11+ use fast default storage.
        const notNullNote = hasNotNull
          ? `. NOT NULL is satisfied: the constant DEFAULT fills all existing rows`
          : '';
        results.push({
          statement: stmt.sql,
          statementPreview: makePreview(stmt.sql),
          tableName,
          lockMode: LockMode.ACCESS_EXCLUSIVE,
          blocks: getBlockedOperations(LockMode.ACCESS_EXCLUSIVE),
          risk: RiskLevel.LOW,
          message: scanCompanions.length > 0
            ? `ADD COLUMN "${colDef.colname}" with ${defaultKind} DEFAULT: the DEFAULT itself is stored as metadata only on PG11+ (no rewrite for the default), but this statement is not instant because it still builds an index or scans the table under ACCESS EXCLUSIVE lock, see ${scanCompanions.join(', ')}${notNullNote}`
            : defaultKind === 'constant'
              ? `ADD COLUMN "${colDef.colname}" with constant DEFAULT: instant metadata-only on PG11+ (ACCESS EXCLUSIVE lock is brief)${notNullNote}`
              : `ADD COLUMN "${colDef.colname}" with stable DEFAULT: instant metadata-only on PG11+ (ACCESS EXCLUSIVE lock is brief)${notNullNote}`,
          ruleId: defaultKind === 'constant' ? 'add-column-constant-default' : 'add-column-stable-default',
          safeRewrite: scanCompanions.length > 0
            ? {
                description: 'The DEFAULT is metadata-only on Postgres 11+; the remaining work is in the other finding(s) on this statement',
                steps: [
                  `-- The DEFAULT itself is stored metadata-only on Postgres 11+.`,
                  `-- Follow the safe rewrite of ${scanCompanions.join(', ')} for the index build or scan that remains.`,
                ],
              }
            : {
                description: 'Safe: instant metadata-only on Postgres 11+',
                steps: [
                  `-- This is safe on Postgres 11+: the DEFAULT is stored metadata-only.`,
                ],
              },
        });
      } else if (defaultKind === 'volatile') {
        // Volatile default causes a table rewrite.
        results.push({
          statement: stmt.sql,
          statementPreview: makePreview(stmt.sql),
          tableName,
          lockMode: LockMode.ACCESS_EXCLUSIVE,
          blocks: getBlockedOperations(LockMode.ACCESS_EXCLUSIVE),
          risk: RiskLevel.HIGH,
          message: `ADD COLUMN "${colDef.colname}" with non-constant DEFAULT: causes table rewrite under ACCESS EXCLUSIVE lock`,
          ruleId: 'add-column-non-constant-default',
          safeRewrite: {
            description: 'Add the column without a default, set the default for new rows, then backfill existing rows in batches',
            steps: [
              `ALTER TABLE ${tableSql} ADD COLUMN IF NOT EXISTS ${colSql} ${typeSql};`,
              `ALTER TABLE ${tableSql} ALTER COLUMN ${colSql} SET DEFAULT <default>;`,
              `-- Backfill out-of-band in batches (repeat until 0 rows updated):`,
              `-- WITH batch AS (`,
              `--   SELECT ctid FROM ${tableSql} WHERE ${colSql} IS NULL LIMIT 1000 FOR UPDATE SKIP LOCKED`,
              `-- )`,
              `-- UPDATE ${tableSql} t SET ${colSql} = <fill_value> FROM batch WHERE t.ctid = batch.ctid;`,
            ],
          },
        });
      }
      // If fast-default eligible but PG < 11, it is still a rewrite.
      if (isFastDefault && config.minPostgresVersion < 11) {
        results.push({
          statement: stmt.sql,
          statementPreview: makePreview(stmt.sql),
          tableName,
          lockMode: LockMode.ACCESS_EXCLUSIVE,
          blocks: getBlockedOperations(LockMode.ACCESS_EXCLUSIVE),
          risk: RiskLevel.HIGH,
          message: `ADD COLUMN "${colDef.colname}" with DEFAULT: causes table rewrite on PG < 11`,
          ruleId: 'add-column-default-pre-pg11',
          safeRewrite: {
            description: 'Add the column without a default, set the default for new rows, then backfill existing rows in batches',
            steps: [
              `ALTER TABLE ${tableSql} ADD COLUMN IF NOT EXISTS ${colSql} ${typeSql};`,
              `ALTER TABLE ${tableSql} ALTER COLUMN ${colSql} SET DEFAULT <default>;`,
              `-- Backfill out-of-band in batches (repeat until 0 rows updated):`,
              `-- WITH batch AS (`,
              `--   SELECT ctid FROM ${tableSql} WHERE ${colSql} IS NULL LIMIT 1000 FOR UPDATE SKIP LOCKED`,
              `-- )`,
              `-- UPDATE ${tableSql} t SET ${colSql} = <fill_value> FROM batch WHERE t.ctid = batch.ctid;`,
            ],
          },
        });
      }
    }

    // NOT NULL + volatile default: patch the recipe to include SET NOT NULL steps
    if (hasNotNull && hasDefault && defaultExpr && classifyDefault(defaultExpr) === 'volatile') {
      const lastResult = results[results.length - 1];
      if (lastResult?.ruleId === 'add-column-non-constant-default' && lastResult.safeRewrite) {
        lastResult.message += '. Column is also NOT NULL, requiring an additional constraint step';
        lastResult.safeRewrite.steps.push(
          `ALTER TABLE ${tableSql} ADD CONSTRAINT ${checkSql} CHECK (${colSql} IS NOT NULL) NOT VALID;`,
          `ALTER TABLE ${tableSql} VALIDATE CONSTRAINT ${checkSql};`,
          `ALTER TABLE ${tableSql} ALTER COLUMN ${colSql} SET NOT NULL;`,
          `ALTER TABLE ${tableSql} DROP CONSTRAINT ${checkSql};`,
        );
      }
    }

    // Type-specific checks on ADD COLUMN
    const typeName = getTypeName(colDef.typeName);

    if (isConstrainedDomain) {
      results.push({
        statement: stmt.sql,
        statementPreview: makePreview(stmt.sql),
        tableName,
        lockMode: LockMode.ACCESS_EXCLUSIVE,
        blocks: getBlockedOperations(LockMode.ACCESS_EXCLUSIVE),
        risk: RiskLevel.HIGH,
        message: `ADD COLUMN "${colDef.colname}" with constrained domain "${typeName}": validates the domain constraint against existing rows and can rewrite the table under ACCESS EXCLUSIVE lock`,
        ruleId: 'add-column-constrained-domain',
        safeRewrite: {
          description: 'Add a base-type column first, backfill, then enforce the domain constraint in a controlled contract step',
          steps: [
            `ALTER TABLE ${tableSql} ADD COLUMN IF NOT EXISTS ${colSql} <base_type>;`,
            `-- Backfill and validate in a follow-up migration before switching to the constrained domain.`,
          ],
        },
      });
    } else if (isPotentialCustomType(colDef.typeName) && !knownTypeLookupKeys(typeParts).some((key) => config.knownCustomTypes?.has(key))) {
      results.push({
        statement: stmt.sql,
        statementPreview: makePreview(stmt.sql),
        tableName,
        lockMode: LockMode.ACCESS_EXCLUSIVE,
        blocks: getBlockedOperations(LockMode.ACCESS_EXCLUSIVE),
        risk: RiskLevel.MEDIUM,
        message: `ADD COLUMN "${colDef.colname}" uses unresolved custom type "${formatTypeName(colDef.typeName)}": pgfence cannot rule out a constrained domain without a schema snapshot`,
        ruleId: 'add-column-unresolved-custom-type',
        safeRewrite: {
          description: 'Provide a schema snapshot or review the custom type before treating this migration as fully analyzed',
          steps: [
            `pgfence snapshot --db-url <readonly-url> --output pgfence-snapshot.json`,
            `pgfence analyze --snapshot pgfence-snapshot.json migrations/*.sql`,
          ],
        },
      });
    }

    // ADD COLUMN with json type - should use jsonb instead
    if (typeName === 'json') {
      results.push({
        statement: stmt.sql,
        statementPreview: makePreview(stmt.sql),
        tableName,
        lockMode: LockMode.ACCESS_EXCLUSIVE,
        blocks: getBlockedOperations(LockMode.ACCESS_EXCLUSIVE),
        risk: RiskLevel.LOW,
        message: `ADD COLUMN "${colDef.colname}" with type json: use jsonb instead. json has no equality operator, cannot be used in GROUP BY, and is generally slower`,
        ruleId: 'add-column-json',
        appliesToNewTables: true,
      });
    }

    // ADD COLUMN with serial/bigserial: a full rewrite on an existing table, and
    // IDENTITY is the better choice on a new one.
    if (serialBase !== null) {
      results.push({
        statement: stmt.sql,
        statementPreview: makePreview(stmt.sql),
        tableName,
        lockMode: LockMode.ACCESS_EXCLUSIVE,
        blocks: getBlockedOperations(LockMode.ACCESS_EXCLUSIVE),
        risk: RiskLevel.HIGH,
        message: `ADD COLUMN "${colDef.colname}" with ${typeName}: expands to DEFAULT nextval(...) NOT NULL, a volatile default, so the whole table is rewritten under ACCESS EXCLUSIVE lock`,
        ruleId: 'add-column-non-constant-default',
        safeRewrite: {
          description: 'Add a plain integer column, attach the sequence for new rows, backfill, then enforce NOT NULL',
          steps: [
            `ALTER TABLE ${tableSql} ADD COLUMN IF NOT EXISTS ${colSql} ${serialBase};`,
            `CREATE SEQUENCE <sequence> OWNED BY ${tableSql}.${colSql};`,
            `ALTER TABLE ${tableSql} ALTER COLUMN ${colSql} SET DEFAULT nextval('<sequence>');`,
            `-- Backfill out-of-band in batches (repeat until 0 rows updated):`,
            `-- WITH batch AS (`,
            `--   SELECT ctid FROM ${tableSql} WHERE ${colSql} IS NULL LIMIT 1000 FOR UPDATE SKIP LOCKED`,
            `-- )`,
            `-- UPDATE ${tableSql} t SET ${colSql} = nextval('<sequence>') FROM batch WHERE t.ctid = batch.ctid;`,
            `ALTER TABLE ${tableSql} ADD CONSTRAINT ${checkSql} CHECK (${colSql} IS NOT NULL) NOT VALID;`,
            `ALTER TABLE ${tableSql} VALIDATE CONSTRAINT ${checkSql};`,
            `ALTER TABLE ${tableSql} ALTER COLUMN ${colSql} SET NOT NULL;`,
            `ALTER TABLE ${tableSql} DROP CONSTRAINT ${checkSql};`,
          ],
        },
      });
      results.push({
        statement: stmt.sql,
        statementPreview: makePreview(stmt.sql),
        tableName,
        lockMode: LockMode.ACCESS_EXCLUSIVE,
        blocks: getBlockedOperations(LockMode.ACCESS_EXCLUSIVE),
        risk: RiskLevel.MEDIUM,
        message: `ADD COLUMN "${colDef.colname}" with ${typeName}: prefer GENERATED ALWAYS AS IDENTITY for new columns. A serial sequence is a separate object with its own ownership and grants`,
        ruleId: 'add-column-serial',
        appliesToNewTables: true,
        safeRewrite: {
          description: 'On a new table, use an IDENTITY column (SQL standard). On a table that already has rows, IDENTITY rewrites the table too: follow the add-column-non-constant-default recipe instead',
          steps: [
            `ALTER TABLE ${tableSql} ADD COLUMN ${colSql} ${serialBase} GENERATED ALWAYS AS IDENTITY;`,
          ],
        },
      });
    }

    // ADD COLUMN with GENERATED ALWAYS AS (expr): the kind decides the cost.
    //
    // STORED rewrites the table to compute and store the value. VIRTUAL
    // (PostgreSQL 18, and the default kind when the keyword is omitted) stores
    // nothing: ATExecAddColumn only sets AT_REWRITE_DEFAULT_VAL when
    // `colDef->generated != ATTRIBUTE_GENERATED_VIRTUAL` (REL_18_STABLE
    // src/backend/commands/tablecmds.c). VIRTUAL is PG18-only syntax, so
    // a VIRTUAL statement can only ever run on a server that does not rewrite.
    // A parse tree without generated_kind (libpg-query 17 and older) can only be
    // STORED, so an absent kind is treated as STORED: never silently pass a
    // potential rewrite.
    const generated = constraints.find(
      (con) => con.Constraint.contype === 'CONSTR_GENERATED',
    );
    if (generated && generated.Constraint.generated_kind !== 'v') {
      const virtualAvailable = config.minPostgresVersion >= 18;
      results.push({
        statement: stmt.sql,
        statementPreview: makePreview(stmt.sql),
        tableName,
        lockMode: LockMode.ACCESS_EXCLUSIVE,
        blocks: getBlockedOperations(LockMode.ACCESS_EXCLUSIVE),
        risk: RiskLevel.HIGH,
        message: `ADD COLUMN "${colDef.colname}" with GENERATED ALWAYS AS ... STORED: causes a full table rewrite under ACCESS EXCLUSIVE lock`,
        ruleId: 'add-column-stored-generated',
        safeRewrite: virtualAvailable
          ? {
              description: 'On PostgreSQL 18+, use a VIRTUAL generated column (no rewrite, computed on read), or add a regular column, compute it with a trigger, and backfill in batches',
              steps: [
                `-- Option A (PG18+, computed at read time, cannot be indexed directly):`,
                `ALTER TABLE ${tableSql} ADD COLUMN ${colSql} ${typeSql} GENERATED ALWAYS AS (<expression>) VIRTUAL;`,
                `-- Option B (value must be stored):`,
                `ALTER TABLE ${tableSql} ADD COLUMN ${colSql} ${typeSql};`,
                `-- Create a trigger to compute the value for new rows, then backfill existing rows out-of-band in batches`,
              ],
            }
          : {
              description: 'Add a regular column, create a trigger to compute the value, backfill in batches',
              steps: [
                `-- 1. Add a regular column:`,
                `ALTER TABLE ${tableSql} ADD COLUMN ${colSql} ${typeSql};`,
                `-- 2. Create a trigger to compute the value for new rows`,
                `-- 3. Backfill existing rows out-of-band in batches`,
              ],
            },
      });
    }
  }

  return results;
}

/**
 * Extract the final type name string from a TypeName AST node.
 * Handles both qualified (pg_catalog.int4) and unqualified (json) forms.
 */
function getTypeName(tn?: TypeName): string {
  if (!tn?.names?.length) return '';
  // Last name entry is the actual type (first may be schema like pg_catalog)
  return tn.names[tn.names.length - 1]?.String?.sval ?? '';
}

function isPotentialCustomType(tn?: TypeName): boolean {
  const parts = typeNameParts(tn);
  if (parts.length === 0) return false;
  return !isBuiltinTypeParts(parts);
}
