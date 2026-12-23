/**
 * Rule catalog: stable, human-readable metadata for every built-in rule.
 *
 * Feeds the per-finding `docsUrl` in JSON and the SARIF rule metadata (title, full
 * description, helpUri, tags). It deliberately carries no lock mode or risk level:
 * those are decided per statement by the rules themselves (a single rule such as
 * alter-column-type reports different risks for different type changes), and a second
 * copy here would drift. Per-run default severity is derived from the findings.
 *
 * Documentation URLs
 * ------------------
 * pgfence.com has one page per rule CATEGORY, not one page per rule. Every URL built
 * here therefore points at a category page that exists, with the rule id as the URL
 * fragment (`/docs/checks/lock-safety/#add-column-json`). The page always resolves;
 * the fragment scrolls to the rule's row once the website gives each rule row an
 * `id="<ruleId>"` attribute. Never add a path segment per rule: the site serves a 200
 * fallback page for unknown paths, so a wrong URL would look fine and be useless.
 *
 * Rules contributed by plugins (`plugin:` prefix) are not documented on pgfence.com
 * and get no docs URL.
 */

export type DocsPage = 'lock-safety' | 'data-types' | 'policy';

export interface RuleMetadata {
  /** Category page on pgfence.com that lists this rule */
  page: DocsPage;
  /** Short title, used as the SARIF shortDescription */
  title: string;
  /** One or two sentences, used as the SARIF fullDescription */
  description: string;
}

const SITE = 'https://pgfence.com';

/** Pages that list rules. Trailing slash matches how the site serves them without a redirect. */
const PAGE_PATH: Record<DocsPage, string> = {
  'lock-safety': '/docs/checks/lock-safety/',
  'data-types': '/docs/checks/data-types/',
  policy: '/docs/checks/policy/',
};

/** Pages for non-rule findings, each verified to exist. */
export const EXTRACTION_WARNING_DOCS_URL = `${SITE}/docs/usage/orm-migrations/#dynamic-sql`;
export const NO_STATEMENTS_DOCS_URL = `${SITE}/docs/ci-cd/#nothing-analyzed`;
export const COVERAGE_DOCS_URL = `${SITE}/docs/ci-cd/#nothing-analyzed`;

const R = (page: DocsPage, title: string, description: string): RuleMetadata => ({ page, title, description });
const L = (title: string, description: string): RuleMetadata => R('lock-safety', title, description);
const D = (title: string, description: string): RuleMetadata => R('data-types', title, description);
const P = (title: string, description: string): RuleMetadata => R('policy', title, description);

export const RULE_CATALOG: Readonly<Record<string, RuleMetadata>> = {
  // ADD COLUMN
  'add-column-not-null-no-default': L('ADD COLUMN NOT NULL without a default', 'Adding a NOT NULL column with no DEFAULT fails on a table that already has rows, and takes an ACCESS EXCLUSIVE lock while it does. Add the column nullable, backfill, then enforce NOT NULL with a validated CHECK constraint.'),
  'add-column-non-constant-default': L('ADD COLUMN with a volatile default', 'A volatile DEFAULT (for example clock_timestamp() or random()) forces a full table rewrite under an ACCESS EXCLUSIVE lock. Add the column without a default and backfill in batches.'),
  'add-column-default-pre-pg11': L('ADD COLUMN with a default on Postgres before 11', 'Before PostgreSQL 11, adding a column with any DEFAULT rewrites the table under an ACCESS EXCLUSIVE lock.'),
  'add-column-constant-default': L('ADD COLUMN with a constant default', 'On PostgreSQL 11 and later a constant default is stored as metadata only, so the column is added without a table rewrite.'),
  'add-column-stable-default': L('ADD COLUMN with a stable default', 'On PostgreSQL 11 and later a stable default (for example now()) is evaluated once and stored as metadata, so the column is added without a table rewrite.'),
  'add-column-stored-generated': L('ADD COLUMN GENERATED ALWAYS AS ... STORED', 'A stored generated column is computed for every existing row, which rewrites the table under an ACCESS EXCLUSIVE lock.'),
  'add-column-identity': L('ADD COLUMN with an identity', 'Adding an identity column populates every existing row from a sequence, which rewrites the table under an ACCESS EXCLUSIVE lock.'),
  'add-column-inline-unique': L('ADD COLUMN with inline UNIQUE', 'An inline UNIQUE constraint builds a unique index while holding an ACCESS EXCLUSIVE lock. Create the index concurrently and attach it with USING INDEX.'),
  'add-column-inline-check': L('ADD COLUMN with an inline CHECK', 'An inline CHECK on a new column is validated against every existing row while the ALTER holds an ACCESS EXCLUSIVE lock. Add the column, then add the CHECK as NOT VALID and validate it separately.'),
  'add-column-inline-foreign-key': L('ADD COLUMN with an inline foreign key', 'An inline REFERENCES validates against the referenced table while locks are held. Add the column, then add the foreign key as NOT VALID and validate it separately.'),
  'add-column-inline-foreign-key-not-valid': L('ADD COLUMN with an inline foreign key that is not checked (NOT ENFORCED)', 'The foreign key skips validation, but the ALTER still takes an ACCESS EXCLUSIVE lock on the table.'),
  'add-column-constrained-domain': L('ADD COLUMN using a domain with constraints', 'Adding a column of a constrained domain validates the domain constraint against existing rows and can rewrite the table under an ACCESS EXCLUSIVE lock.'),
  'add-column-unresolved-custom-type': L('ADD COLUMN with an unresolved custom type', 'pgfence cannot tell whether the custom type carries constraints, so it cannot prove the ADD COLUMN is cheap. Provide a schema snapshot to resolve it.'),
  'add-column-json': D('Prefer jsonb over json', 'The json type has no equality operator and is generally slower than jsonb.'),
  'add-column-serial': D('Prefer identity over serial', 'serial creates an implicit sequence with ownership and permission quirks. GENERATED BY DEFAULT AS IDENTITY is the standard replacement.'),

  // Constraints and keys
  'add-constraint-fk-no-not-valid': L('ADD FOREIGN KEY without NOT VALID', 'Adding a foreign key validates every row while holding a SHARE ROW EXCLUSIVE lock. Add it NOT VALID, then run VALIDATE CONSTRAINT separately.'),
  'add-constraint-check-no-not-valid': L('ADD CHECK without NOT VALID', 'Adding a CHECK constraint scans the whole table while holding an ACCESS EXCLUSIVE lock. Add it NOT VALID, then run VALIDATE CONSTRAINT separately.'),
  'add-constraint-check-not-valid': L('ADD CHECK marked NOT VALID', 'The constraint is added without scanning the table. Run VALIDATE CONSTRAINT afterwards, in a separate transaction.'),
  'add-constraint-unique': L('ADD UNIQUE constraint', 'Adding a UNIQUE constraint builds an index while holding an ACCESS EXCLUSIVE lock. Build a unique index concurrently first, then attach it with USING INDEX.'),
  'add-constraint-unique-using-index': L('ADD UNIQUE USING INDEX', 'Attaches a pre-built unique index. This is the safe form and only needs a brief lock.'),
  'add-constraint-exclude': L('ADD EXCLUDE constraint', 'Adding an exclusion constraint builds its index while holding an ACCESS EXCLUSIVE lock, and there is no concurrent alternative. Bound the wait with lock_timeout.'),
  'add-constraint-unknown-type': L('ADD CONSTRAINT of an unrecognized type', 'pgfence does not recognize this constraint type, so it assumes the most restrictive lock.'),
  'add-pk-without-using-index': L('ADD PRIMARY KEY without a pre-built index', 'Adding a primary key builds a unique index while holding an ACCESS EXCLUSIVE lock. Build the index concurrently first, then attach it with USING INDEX.'),
  'add-pk-using-index': L('ADD PRIMARY KEY USING INDEX', 'Attaches a pre-built unique index as the primary key. The attach is quick but still needs an ACCESS EXCLUSIVE lock.'),
  'create-table-exclude-constraint': L('CREATE TABLE with an EXCLUDE constraint', 'The exclusion constraint is built while the table is created, so there are no existing rows to scan. Review it as table creation.'),
  'create-table-foreign-key': L('CREATE TABLE with a foreign key to an existing table', 'The new table is empty, so nothing is scanned, but the referenced table is locked with SHARE ROW EXCLUSIVE and its writes wait until the transaction ends. Keep the transaction short.'),
  'fk-missing-index': L('Foreign key without a supporting index', 'Without an index on the referencing columns, CASCADE actions and DELETEs on the referenced table fall back to sequential scans of the referencing table.'),
  'validate-constraint': L('VALIDATE CONSTRAINT', 'Validation scans the table without blocking reads or writes. It is the safe second step after adding a NOT VALID constraint.'),
  'drop-constraint': L('DROP CONSTRAINT', 'Dropping a constraint takes an ACCESS EXCLUSIVE lock and removes a guarantee the application may rely on.'),
  'ban-alter-domain-add-constraint': L('ALTER DOMAIN ADD CONSTRAINT', 'Validates the constraint against every column that uses the domain, blocking writes on those tables.'),
  'ban-create-domain-with-constraint': L('CREATE DOMAIN with constraints', 'Domains with constraints have poor migration support. Prefer table-level CHECK constraints.'),
  'alter-domain-validate': L('ALTER DOMAIN SET NOT NULL / VALIDATE CONSTRAINT', 'Scans every table with a column of the domain while holding a SHARE lock on it, so writes to all of them wait.'),

  // Column changes
  'alter-column-type': L('ALTER COLUMN TYPE', 'Most type changes rewrite the table under an ACCESS EXCLUSIVE lock. Some widening changes are metadata-only. Use expand and contract for the rest.'),
  'alter-column-set-not-null': L('ALTER COLUMN SET NOT NULL', 'Setting NOT NULL scans the table while holding an ACCESS EXCLUSIVE lock. Add a validated CHECK (col IS NOT NULL) constraint first so the scan is skipped.'),
  'drop-not-null': L('ALTER COLUMN DROP NOT NULL', 'Takes an ACCESS EXCLUSIVE lock and removes a guarantee the application may rely on.'),
  'drop-column': L('DROP COLUMN', 'Takes an ACCESS EXCLUSIVE lock and is not reversible. Remove application references first, in an earlier release.'),
  'rename-column': L('RENAME COLUMN', 'Takes an ACCESS EXCLUSIVE lock briefly, and breaks any application code still using the old name.'),
  'rename-table': L('RENAME TABLE', 'Takes an ACCESS EXCLUSIVE lock and breaks any application code still using the old name. Rename and add a compatibility view.'),
  'rename-schema': L('RENAME SCHEMA', 'Breaks every query that qualifies objects with the old schema name.'),

  // Enums
  'alter-enum-add-value': L('ALTER TYPE ADD VALUE', 'The statement takes an EXCLUSIVE lock on the type object, not on any table. On PostgreSQL 12 and later the new value is added instantly but cannot be used in the same transaction. Before PostgreSQL 12 the statement cannot run inside a transaction block.'),
  'alter-enum-no-ordering': L('ALTER TYPE ADD VALUE without explicit ordering', 'Without BEFORE or AFTER the new value is appended at the end of the enum ordering. Enum value positions are permanent.'),
  'create-enum-type': L('CREATE TYPE AS ENUM', 'Enum values cannot be removed once added. Consider a lookup table if the set of values will change.'),

  // Indexes
  'create-index-not-concurrent': L('CREATE INDEX without CONCURRENTLY', 'A regular index build blocks writes to the table for its whole duration. Use CREATE INDEX CONCURRENTLY, outside a transaction.'),
  'drop-index-not-concurrent': L('DROP INDEX without CONCURRENTLY', 'A regular DROP INDEX takes an ACCESS EXCLUSIVE lock on the table. Use DROP INDEX CONCURRENTLY, outside a transaction.'),
  'reindex-non-concurrent': L('REINDEX without CONCURRENTLY', 'A non-concurrent REINDEX blocks writes to the table, and reads that use the index, while it rebuilds. Use REINDEX CONCURRENTLY on PostgreSQL 12 and later.'),

  // Destructive and rewriting operations
  'drop-table': L('DROP TABLE', 'Takes an ACCESS EXCLUSIVE lock and destroys data. Drop in a separate release after removing application references.'),
  'drop-schema': L('DROP SCHEMA', 'Destroys every object in the schema. Remove application references first, in a separate release.'),
  'drop-schema-cascade': L('DROP SCHEMA CASCADE', 'Irreversibly drops every object in the schema and everything that depends on them. Drop objects explicitly instead.'),
  'drop-database': L('DROP DATABASE', 'Irreversibly destroys the entire database.'),
  'drop-owned': L('DROP OWNED BY', 'Drops every object the role owns in the database, tables and their data included. Reassign ownership first.'),
  'truncate': L('TRUNCATE', 'Takes an ACCESS EXCLUSIVE lock and removes all rows. Use batched DELETE where the table must stay available.'),
  'truncate-cascade': L('TRUNCATE CASCADE', 'Also truncates every table with a foreign key to the target, which is rarely the full set the author intended. Truncate tables explicitly.'),
  'delete-without-where': L('DELETE without WHERE', 'Deletes every row in one transaction, holding row locks and generating bloat. Delete in batches.'),
  'vacuum-full': L('VACUUM FULL', 'Rewrites the whole table under an ACCESS EXCLUSIVE lock. Use pg_repack for an online rewrite.'),
  'cluster': L('CLUSTER', 'Rewrites the whole table under an ACCESS EXCLUSIVE lock. Use pg_repack for an online rewrite.'),
  'set-logged-unlogged': L('SET LOGGED / SET UNLOGGED', 'Rewrites the whole table under an ACCESS EXCLUSIVE lock.'),
  'set-tablespace': L('SET TABLESPACE', 'Copies the relation to the new tablespace while holding an ACCESS EXCLUSIVE lock.'),
  'set-access-method': L('SET ACCESS METHOD', 'Rewrites the whole table under an ACCESS EXCLUSIVE lock.'),
  'replica-identity-full': L('REPLICA IDENTITY FULL', 'Logs every column of old rows on update and delete, which increases WAL volume and can slow logical replication.'),
  'inherit': L('ALTER TABLE INHERIT', 'Changes the table hierarchy and affects what queries on the parent return.'),
  'no-inherit': L('ALTER TABLE NO INHERIT', 'Changes the table hierarchy and affects what queries on the parent return.'),
  'brief-access-exclusive': L('Catalog-only change under ACCESS EXCLUSIVE', 'OWNER TO, SET STORAGE, REPLICA IDENTITY, rules and CREATE OR REPLACE VIEW change only the catalog, but still wait for running queries and block later ones. Set a lock_timeout.'),

  // Row level security
  'enable-rls': L('ENABLE ROW LEVEL SECURITY', 'Changes which rows every non-owner role can see, taking effect immediately. With no policies, those roles see no rows.'),
  'disable-rls': L('DISABLE ROW LEVEL SECURITY', 'Stops enforcing row policies, exposing every row to roles that could previously see only some.'),
  'force-rls': L('FORCE ROW LEVEL SECURITY', 'Applies row policies to the table owner as well, which can lock out migrations and maintenance roles.'),
  'no-force-rls': L('NO FORCE ROW LEVEL SECURITY', 'Exempts the table owner from row policies.'),
  'create-policy': L('CREATE POLICY', 'Changes which rows roles can access, taking effect immediately.'),
  'alter-policy': L('ALTER POLICY', 'Changes which rows roles can access, taking effect immediately.'),
  'drop-policy': L('DROP POLICY', 'Removing a policy can expose rows, or hide all of them if it was the only permissive policy.'),

  // Partitions
  'attach-partition': L('ATTACH PARTITION', 'Validates the partition constraint by scanning the partition unless a matching CHECK constraint already exists. Add the CHECK constraint first.'),
  'detach-partition': L('DETACH PARTITION', 'Takes an ACCESS EXCLUSIVE lock on the parent table. Use DETACH PARTITION CONCURRENTLY on PostgreSQL 14 and later.'),
  'detach-partition-concurrent': L('DETACH PARTITION CONCURRENTLY', 'The safe form on PostgreSQL 14 and later. It cannot run inside a transaction block.'),
  'create-table-partition-of': L('CREATE TABLE ... PARTITION OF', 'Takes an ACCESS EXCLUSIVE lock on the parent, and scans the default partition if there is one. Create the table on its own and ATTACH it instead.'),

  // Triggers
  'create-trigger': L('CREATE TRIGGER', 'Takes a SHARE ROW EXCLUSIVE lock on the table, and the trigger then runs on every matching write.'),
  'drop-trigger': L('DROP TRIGGER', 'Takes an ACCESS EXCLUSIVE lock on the table.'),
  'enable-disable-trigger': L('ENABLE / DISABLE TRIGGER', 'Takes a SHARE ROW EXCLUSIVE lock, and disabling a trigger silently stops whatever it enforced.'),

  // Materialized views
  'refresh-matview-blocking': L('REFRESH MATERIALIZED VIEW without CONCURRENTLY', 'Blocks reads of the materialized view while it refreshes. Use REFRESH MATERIALIZED VIEW CONCURRENTLY, which needs a unique index.'),
  'refresh-matview-concurrent': L('REFRESH MATERIALIZED VIEW CONCURRENTLY', 'Allows reads during the refresh. It needs a unique index on the view.'),

  // Idempotency
  'prefer-robust-create-index': L('CREATE INDEX without IF NOT EXISTS', 'Add IF NOT EXISTS so the migration can be safely re-run.'),
  'prefer-robust-create-table': L('CREATE TABLE without IF NOT EXISTS', 'Add IF NOT EXISTS so the migration can be safely re-run.'),
  'prefer-robust-drop-index': L('DROP INDEX without IF EXISTS', 'Add IF EXISTS so the migration can be safely re-run.'),
  'prefer-robust-drop-table': L('DROP TABLE without IF EXISTS', 'Add IF EXISTS so the migration can be safely re-run.'),

  // Data types
  'prefer-bigint-over-int': D('Prefer bigint over integer', 'Changing an integer column to bigint later rewrites the table under an ACCESS EXCLUSIVE lock.'),
  'prefer-text-field': D('Prefer text over varchar(n)', 'text has no length limit to outgrow, and changing a varchar length can need a table rewrite on older Postgres versions.'),
  'prefer-timestamptz': D('Prefer timestamptz over timestamp', 'timestamp without time zone discards the offset and invites timezone bugs.'),
  'ban-char-field': D('Avoid char(n)', 'char(n) pads values with spaces and wastes storage. Use text.'),
  'prefer-identity': D('Prefer identity over serial', 'GENERATED BY DEFAULT AS IDENTITY is the standard replacement for serial columns.'),

  // Policy and transaction checks (reported as `policy-<id>` in SARIF and GitLab output)
  'missing-lock-timeout': P('Missing SET lock_timeout', 'Without a lock_timeout a migration can queue behind a long transaction and block all traffic to the table behind it.'),
  'missing-statement-timeout': P('Missing SET statement_timeout', 'Without a statement_timeout a long operation can hold its locks indefinitely.'),
  'missing-application-name': P('Missing SET application_name', 'Setting application_name makes migration sessions identifiable in pg_stat_activity.'),
  'missing-idle-timeout': P('Missing SET idle_in_transaction_session_timeout', 'Without it, a stalled migration session can hold locks indefinitely.'),
  'lock-timeout-zero': P('lock_timeout set to 0', 'A lock_timeout of 0 disables the timeout.'),
  'invalid-timeout-value': P('Timeout value PostgreSQL rejects', 'The units are us, ms, s, min, h and d, in lower case. Any other value makes the SET statement fail.'),
  'lock-timeout-too-long': P('lock_timeout above the configured maximum', 'A long lock_timeout lets a blocked migration hold up every query queued behind it.'),
  'statement-timeout-too-long': P('statement_timeout above the configured maximum', 'A long statement_timeout lets a runaway statement hold its locks for a long time.'),
  'lock-timeout-after-dangerous-statement': P('lock_timeout set after a dangerous statement', 'The timeout must be set before any statement that acquires a dangerous lock, or it does not protect that statement.'),
  'concurrent-in-transaction': P('CONCURRENTLY inside a transaction', 'CREATE INDEX CONCURRENTLY and similar commands fail inside a transaction block. Run them outside a transaction.'),
  'not-valid-validate-same-tx': P('NOT VALID and VALIDATE CONSTRAINT in one transaction', 'Validating in the same transaction that added the constraint keeps the strong lock for the whole scan and defeats the purpose of NOT VALID.'),
  'statement-after-access-exclusive': P('Statement after ACCESS EXCLUSIVE in the same transaction', 'Every further statement in the transaction runs while the ACCESS EXCLUSIVE lock is still held, which lengthens the window in which reads and writes are blocked.'),
  'wide-lock-window': P('ACCESS EXCLUSIVE locks on several tables in one transaction', 'Locks are held until commit, so every table locked earlier stays blocked while later statements run.'),
  'update-in-migration': P('Bulk UPDATE in a migration', 'A large UPDATE holds row locks for the whole transaction. Backfill out of band, in batches.'),
  'unclosed-transaction': P('Transaction left open', 'A BEGIN without a matching COMMIT or ROLLBACK leaves the transaction open at the end of the migration file.'),

  // Added in 0.9: PostgreSQL 18 constraints
  'add-constraint-not-null-no-not-valid': L('ADD CONSTRAINT NOT NULL without NOT VALID', 'On PostgreSQL 18, ADD CONSTRAINT ... NOT NULL scans the whole table under an ACCESS EXCLUSIVE lock. Add it NOT VALID, then VALIDATE CONSTRAINT separately.'),
  'add-constraint-not-null-not-valid': L('ADD CONSTRAINT NOT NULL NOT VALID', 'A brief ACCESS EXCLUSIVE metadata change with no scan (PostgreSQL 18). Validate it later with VALIDATE CONSTRAINT, which takes only SHARE UPDATE EXCLUSIVE.'),
  'alter-constraint-enforced': L('ALTER CONSTRAINT ... ENFORCED', 'Making a NOT ENFORCED foreign key ENFORCED takes ACCESS EXCLUSIVE, recreates its triggers and scans every row while the lock is held. Drop it and re-add it NOT VALID, then VALIDATE separately.'),
  'alter-constraint': L('ALTER CONSTRAINT', 'Changing a constraint (NOT ENFORCED, DEFERRABLE, NO INHERIT) takes an ACCESS EXCLUSIVE lock. Usually brief; NOT ENFORCED on a foreign key also locks the referenced table.'),

  // Added in 0.9: columns, generated columns and identity
  'alter-column-set-expression': L('ALTER COLUMN SET EXPRESSION', 'Changing the expression of a STORED generated column rewrites the table under an ACCESS EXCLUSIVE lock (PostgreSQL 17+). Add a new column, backfill, and swap instead.'),
  'alter-column-drop-expression': L('ALTER COLUMN DROP EXPRESSION', 'Turns a generated column into a plain column without a rewrite, under a brief ACCESS EXCLUSIVE lock. Writers must supply the value from then on.'),
  'alter-column-default': L('ALTER COLUMN SET or DROP DEFAULT', 'A catalog-only change under a brief ACCESS EXCLUSIVE lock. Dropping the default of a NOT NULL column breaks inserts that relied on it.'),
  'alter-column-identity': L('ALTER COLUMN identity change', 'Adding, changing or dropping an identity takes a brief ACCESS EXCLUSIVE lock without a rewrite. A newly added identity starts at 1, which can collide with existing values unless restarted above the current maximum.'),

  // Added in 0.9: drops, renames and schema moves
  'drop-cascade': L('DROP ... CASCADE', 'CASCADE silently drops every dependent object, each under an ACCESS EXCLUSIVE lock. Drop dependents explicitly so the migration shows what it removes.'),
  'drop-object': L('DROP VIEW, SEQUENCE, TYPE, FUNCTION or similar', 'Dropping a view, sequence, type, domain, extension or function breaks any application code still using it. Remove all uses first and drop in a later release.'),
  'set-schema': L('ALTER ... SET SCHEMA', 'Moving an object to another schema breaks every query that names it with the old schema. Keep the old path working until callers have moved.'),
  'rename-object': L('RENAME of an index, view, sequence, type, function, constraint, trigger or policy', 'Renaming breaks code that uses the old name. Index renames take SHARE UPDATE EXCLUSIVE on PG12 and later (ACCESS EXCLUSIVE on the index before that); constraint, trigger and policy renames take ACCESS EXCLUSIVE on the table.'),

  // Added in 0.9: replication and table shape
  'replica-identity-nothing': L('REPLICA IDENTITY NOTHING', 'With no replica identity, UPDATE and DELETE fail on a table that is part of a publication. Use the primary key (DEFAULT) or a unique index on NOT NULL columns, not partial.'),
  'create-table-no-primary-key': L('CREATE TABLE without a primary key', 'A table without a primary key or unique NOT NULL key cannot replicate UPDATE and DELETE logically and is hard to deduplicate. Declare a key.'),
  'create-unlogged-table': L('CREATE UNLOGGED TABLE', 'Unlogged tables are truncated after a crash and are not replicated to standbys. Use a logged table unless the data is disposable.'),
  'autovacuum-disabled': L('autovacuum_enabled = false', 'Disabling autovacuum lets dead rows and transaction ID age build up until a forced anti-wraparound vacuum. Tune the scale factors instead.'),

  // Added in 0.9: tablespaces, explicit locks and server settings
  'set-tablespace-all': L('ALTER ... ALL IN TABLESPACE SET TABLESPACE', 'Moves every matching relation at once, copying each under an ACCESS EXCLUSIVE lock. Move relations one at a time in a maintenance window.'),
  'drop-tablespace': L('DROP TABLESPACE', 'A cluster-level operation that fails unless the tablespace is empty. Handle it as a separate operations procedure, not a migration.'),
  'lock-table': L('LOCK TABLE', 'An explicit lock is held until the transaction ends. ACCESS EXCLUSIVE, the default mode, blocks reads and writes for the rest of the migration.'),
  'alter-system': L('ALTER SYSTEM', 'Changes a cluster-wide setting in postgresql.auto.conf, outside the migration transaction. Manage server settings in infrastructure configuration.'),
  'alter-database-role-set': L('ALTER DATABASE or ROLE ... SET', 'Changes defaults for every new session of that database or role. Prefer SET LOCAL in the migration, or manage defaults in provisioning.'),
  'non-transactional-in-transaction': P('Command that cannot run inside a transaction', 'VACUUM, ALTER SYSTEM, CREATE or DROP DATABASE and TABLESPACE, database-wide CLUSTER and REINDEX SCHEMA, DATABASE or SYSTEM fail inside a transaction block. Run them outside the migration transaction.'),

  // Added in 0.9: functions, identifiers and statement shape
  'security-definer-search-path': L('SECURITY DEFINER without a fixed search_path', 'A SECURITY DEFINER function without SET search_path can be hijacked by objects in schemas the caller controls. Pin search_path and end it with pg_temp.'),
  'identifier-too-long': L('Identifier longer than 63 bytes', 'PostgreSQL silently truncates identifiers to 63 bytes, so two long names can collide and the stored name differs from the one in the migration. Shorten the name.'),
  'merge-alter-table': L('Repeated ALTER TABLE that each scan or rewrite', 'Several ALTER TABLE statements on one table that each scan or rewrite it do that work several times. Combine them into one ALTER TABLE so PostgreSQL makes one pass.'),

  // Added in 0.9: held locks
  'lock-held-across-long-operation': L('Strong lock held across a long operation', 'A strong lock (ACCESS EXCLUSIVE or SHARE ROW EXCLUSIVE) taken early in a transaction is held until it commits, so a later backfill, index build or VALIDATE keeps the table blocked for its whole duration. Commit the DDL in its own migration before the long statement.'),

  // Added in 0.9: accuracy fixes
  'alter-enum-rename-value': L('ALTER TYPE ... RENAME VALUE', 'Renaming an enum label takes a brief EXCLUSIVE lock on the type and breaks code or data that still uses the old label.'),
  'create-index-concurrent-if-not-exists': L('CREATE INDEX CONCURRENTLY IF NOT EXISTS', 'If an earlier concurrent build failed, IF NOT EXISTS silently skips the INVALID index it left behind. Drop it first with DROP INDEX CONCURRENTLY IF EXISTS, then create the index.'),
  'create-index-partitioned-parent': L('CREATE INDEX on a partitioned table', 'An index on a partitioned parent cannot be built CONCURRENTLY and locks every partition with SHARE. Create it ON ONLY the parent, build each partition index concurrently, then attach them.'),
};

/** Metadata for a built-in rule, or undefined for unknown ids and plugin rules. */
export function getRuleMetadata(ruleId: string): RuleMetadata | undefined {
  return Object.prototype.hasOwnProperty.call(RULE_CATALOG, ruleId) ? RULE_CATALOG[ruleId] : undefined;
}

/**
 * Documentation URL for a rule id, or undefined when pgfence.com does not document it
 * (plugin rules). Rules missing from the catalog, such as ones added after this file was
 * last updated, resolve to the lock-safety page without a fragment, which always exists.
 */
export function docsUrlForRule(ruleId: string): string | undefined {
  if (ruleId.startsWith('plugin:')) return undefined;
  const meta = getRuleMetadata(ruleId);
  if (!meta) return `${SITE}${PAGE_PATH['lock-safety']}`;
  return `${SITE}${PAGE_PATH[meta.page]}#${ruleId}`;
}

/** Category tag for a rule, used in SARIF tags. */
export function categoryForRule(ruleId: string): string {
  return getRuleMetadata(ruleId)?.page ?? 'lock-safety';
}
