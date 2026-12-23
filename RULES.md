# pgfence rules reference

A single-file Postgres migration safety catalog, designed for in-editor coding
assistants to ingest as project context. Drop this into your repo (or symlink it
from `docs/`) so your assistant can learn pgfence's conventions and suggest safe
migrations from the first keystroke.

This file is a curated extract of pgfence's runtime checks. The authoritative
analyzer lives in code: `src/rules/*.ts`. Run `pgfence analyze <files>` for the
authoritative verdict on any specific migration.

## Lock mode reference

Each DDL statement acquires a Postgres lock. The lock determines what concurrent
sessions can still do during the statement.

| Lock mode | What it blocks | Severity |
|---|---|---|
| ACCESS SHARE | ACCESS EXCLUSIVE only | Safe |
| ROW SHARE | EXCLUSIVE and ACCESS EXCLUSIVE | Low |
| ROW EXCLUSIVE | Other SHARE+ holders | Low |
| SHARE UPDATE EXCLUSIVE | Concurrent SHARE UPDATE EXCLUSIVE+ | Medium |
| SHARE | Writes blocked, reads allowed | Medium |
| SHARE ROW EXCLUSIVE | Most writes blocked | High |
| EXCLUSIVE | All but ACCESS SHARE | High |
| ACCESS EXCLUSIVE | Everything, including reads | Critical |

## Always do this

Every migration MUST start with:

```sql
SET lock_timeout = '2s';            -- prevent lock-queue death spiral
SET statement_timeout = '5min';     -- cap runtime
SET idle_in_transaction_session_timeout = '30s';  -- prevent orphaned locks
SET application_name = 'migrate:<short-name>';    -- pg_stat_activity visibility
```

## DDL footguns to avoid

### Table rewrites (ACCESS EXCLUSIVE, blocks reads + writes)

- `ALTER COLUMN ... TYPE` (most type changes rewrite the table)
- `ADD COLUMN ... DEFAULT <volatile>` (e.g. `DEFAULT clock_timestamp()`, `DEFAULT uuid_generate_v4()`)
- `ADD COLUMN ... DEFAULT now()` and `DEFAULT CURRENT_TIMESTAMP` are stable fast defaults on PG11+
- `ADD COLUMN ... NOT NULL` without a `DEFAULT` (on a non-empty table)
- `VACUUM FULL`, `CLUSTER` (full rewrite to compact)
- `ALTER TABLE ... SET LOGGED` or `SET UNLOGGED`
- `ADD COLUMN ... GENERATED ALWAYS AS (...) STORED`. On PG18, `VIRTUAL` generated columns (the default kind there) are computed on read and need no rewrite, so pgfence does not flag them

Safe rewrite for column rewrites: split into expand + backfill + contract migrations.
Add the column nullable, backfill in batches with `FOR UPDATE SKIP LOCKED`, then
add the NOT NULL via `CHECK ... NOT VALID` + `VALIDATE CONSTRAINT`.

For maintenance rewrites such as `VACUUM FULL` and `CLUSTER`, use online
maintenance tooling such as `pg_repack` where possible. For `SET LOGGED` or
`SET UNLOGGED`, schedule a maintenance window with a low `lock_timeout`.

Some widening type changes are metadata-only in pgfence when schema context proves
they do not rewrite the table, for example `varchar(50)` to `varchar(255)` or
`varchar` to `text`, or `numeric(10,2)` to `numeric(12,2)` (same scale, precision not
decreasing). `character(n)` to `text` or `varchar` is not one of them: the
cast strips the blank padding, so the table is rewritten. Use `pgfence explain` or a schema snapshot before rewriting
every `ALTER COLUMN ... TYPE` as expand/contract. A `USING` clause that is anything
other than a bare reference to the same column (for example `USING lower(col)`)
changes the column contents, so the table is always rewritten and pgfence reports
HIGH regardless of the types involved.

### Brief but blocking (ACCESS EXCLUSIVE, instant)

- `RENAME COLUMN` (instant on PG14+)
- `RENAME TABLE`
- `ALTER COLUMN DROP NOT NULL`
- Adding constraints `USING INDEX` (brief ACCESS EXCLUSIVE metadata change)
- `OWNER TO`, `SET STORAGE`, `SET COMPRESSION`, `REPLICA IDENTITY`, `ENABLE/DISABLE RULE`,
  `CREATE RULE`, `DROP RULE` and `CREATE OR REPLACE VIEW` (`brief-access-exclusive`)

The lock is brief but ACCESS EXCLUSIVE still queues behind every running
transaction on the table. Always set `lock_timeout` before issuing them.

### Constraint adds

Most `ADD CONSTRAINT` forms take ACCESS EXCLUSIVE on the target table. The main
exception is `FOREIGN KEY`, which takes SHARE ROW EXCLUSIVE on both tables.

- `ADD CONSTRAINT ... FOREIGN KEY` (locks BOTH tables in this mode)
- `CREATE TABLE ... REFERENCES existing` (`create-table-foreign-key`): the new table is empty, but `existing` is locked SHARE ROW EXCLUSIVE until the transaction ends
- `CREATE TABLE ... PARTITION OF parent` (`create-table-partition-of`): ACCESS EXCLUSIVE on the parent. Create the table on its own, then `ATTACH PARTITION`
- `ALTER DOMAIN ... SET NOT NULL` / `VALIDATE CONSTRAINT` (`alter-domain-validate`): SHARE on every table with a column of the domain, for the whole scan
- `ADD CONSTRAINT ... CHECK` without `NOT VALID` (ACCESS EXCLUSIVE during validation scan)
- `ADD COLUMN ... CHECK (...)` (inline CHECK on a new column): the CHECK cannot be `NOT VALID` in column syntax, so it scans the whole table under ACCESS EXCLUSIVE just like `ADD CONSTRAINT ... CHECK`. Add the column first, then the CHECK as `NOT VALID`, then `VALIDATE CONSTRAINT`
- `ADD CONSTRAINT ... UNIQUE` without `USING INDEX` (ACCESS EXCLUSIVE during full scan)
- `ADD CONSTRAINT ... EXCLUDE` (ACCESS EXCLUSIVE)
- `ADD CONSTRAINT ... UNIQUE/PRIMARY KEY USING INDEX` (brief ACCESS EXCLUSIVE metadata change)
- `ADD CONSTRAINT ... NOT NULL col` (PG18) without `NOT VALID` (ACCESS EXCLUSIVE during the validation scan)
- `ALTER CONSTRAINT ... ENFORCED` (PG18): ACCESS EXCLUSIVE on the table (plus SHARE ROW EXCLUSIVE on the referenced table), and when the constraint was `NOT ENFORCED` every existing row is validated while the lock is held. `VALIDATE CONSTRAINT` is rejected on a `NOT ENFORCED` constraint, so the safe route is to drop it and add it back as `NOT VALID`, then validate. pgfence cannot see the current state of the constraint, so it always reports the worst case. PostgreSQL 18 only supports this for foreign keys; `CHECK` support arrives in PG19
- `ALTER CONSTRAINT ... NOT ENFORCED`, `[NOT] DEFERRABLE` and `[NO] INHERIT`: brief ACCESS EXCLUSIVE metadata changes (`NOT ENFORCED` on a foreign key also locks the referenced table, and `INHERIT` on a not-null constraint can scan child tables)
- `ADD CONSTRAINT ... CHECK/FOREIGN KEY ... NOT ENFORCED` (PG18): no scan, but the constraint is not checked on writes until it is enforced

Safe rewrite: add the constraint with `NOT VALID`, then `VALIDATE CONSTRAINT` in a
separate transaction. The `NOT VALID` step takes the brief lock; the validation
scan happens with SHARE UPDATE EXCLUSIVE (does not block writes).

### Indexes

- `CREATE INDEX` without `CONCURRENTLY`: blocks writes for the entire build duration
- `DROP INDEX` without `CONCURRENTLY`: ACCESS EXCLUSIVE
- `REINDEX INDEX`: ACCESS EXCLUSIVE; prefer `REINDEX INDEX CONCURRENTLY` (PG12+)
- `REINDEX TABLE`: SHARE on the table plus ACCESS EXCLUSIVE on each index. Writes wait, and so does nearly every read, because planning a query locks all indexes of the table

Always:

```sql
CREATE INDEX CONCURRENTLY idx_name ON t (col);
```

Do not add `IF NOT EXISTS` to a `CONCURRENTLY` build. A failed concurrent build
leaves an INVALID index behind under the same name, and Postgres only checks that
the name exists (`index_create` in `index.c`), so `CREATE INDEX CONCURRENTLY IF
NOT EXISTS` is skipped with a NOTICE and the migration "succeeds" with no usable
index (`create-index-concurrent-if-not-exists`). To make a migration safe to
retry, drop the leftover first:

```sql
DROP INDEX CONCURRENTLY IF EXISTS idx_name;   -- no-op unless a failed build left it
CREATE INDEX CONCURRENTLY idx_name ON t (col);
```

(The drop also removes a valid index of that name, which the create rebuilds. To
inspect first: `SELECT indexrelid::regclass FROM pg_index WHERE NOT indisvalid;`.)

On a partitioned table `CREATE INDEX CONCURRENTLY` on the parent is rejected, and a
plain `CREATE INDEX` on the parent builds on every partition under SHARE
(`create-index-partitioned-parent`). Use `CREATE INDEX ... ON ONLY parent`
(catalog-only), `CREATE INDEX CONCURRENTLY` on each partition, then
`ALTER INDEX parent_idx ATTACH PARTITION part_idx`. `ON ONLY` is catalog-only
solely on a partitioned parent; on an ordinary table Postgres ignores `ONLY` and
builds the index under SHARE. When pgfence cannot tell whether the table is
partitioned (no `CREATE TABLE` in the run, no snapshot flag), it reports
`create-index-not-concurrent` for `ON ONLY` rather than staying silent.

Note: `CREATE INDEX CONCURRENTLY` cannot run inside a transaction. Migration tools
that wrap every migration in `BEGIN/COMMIT` need an opt-out for these statements.

### Production footguns

pgfence flags these. Some are also flagged by other linters (`CLUSTER`: pgrubic US025 and
Squawk `prefer-repack`; `CREATE TYPE AS ENUM`: Eugene W13 and pgrubic GN006; table inheritance:
pgrubic GN001). To our knowledge the RLS, `CREATE POLICY` and `REPLICA IDENTITY FULL` checks are
not on by default elsewhere (Squawk ships its equivalents as opt-in rules). Check each tool's
current rule list before relying on this.

- **`CLUSTER table USING idx`**: full table rewrite under ACCESS EXCLUSIVE. Use `pg_repack` instead.
- **`ALTER TABLE t REPLICA IDENTITY FULL`**: every UPDATE/DELETE now writes the full old row image to WAL. The wider the rows, the more WAL. It can overload Debezium / pglogical. Use the primary key (default) or a unique index on NOT NULL columns (not partial, not deferrable).
- **`ALTER TABLE t ENABLE ROW LEVEL SECURITY`** without prior policies: affected non-owner roles see no rows and writes fail. The application may appear to lose its data.
- **`ALTER TABLE t DISABLE ROW LEVEL SECURITY`**: silently exposes every row that was previously gated by policies.
- **`ALTER TABLE t FORCE ROW LEVEL SECURITY`** / `NO FORCE`: changes whether table owners are subject to policies.
- **`DROP SCHEMA s CASCADE`**: silently drops every table, view, function, type, and sequence in the schema. CRITICAL, irreversible.
- **`ALTER TABLE t ALTER COLUMN c SET EXPRESSION AS (...)`** (PG17+): rewrites the whole table and rebuilds its indexes under ACCESS EXCLUSIVE when `c` is a STORED generated column. A PG18 VIRTUAL column does not rewrite, but pgfence cannot tell the kind from the SQL and reports the worst case. `DROP EXPRESSION` is metadata-only (LOW).
- **`ALTER COLUMN ... SET DEFAULT` / `DROP DEFAULT`**: catalog-only but ACCESS EXCLUSIVE (LOW). `DROP DEFAULT` on a NOT NULL column breaks inserts that omit it (MEDIUM when a schema snapshot proves NOT NULL).
- **`ALTER COLUMN ... ADD GENERATED` / `SET GENERATED` / `DROP IDENTITY`**: catalog-only ACCESS EXCLUSIVE. `ADD GENERATED` requires an existing NOT NULL column, does not rewrite, and starts the new sequence at 1 regardless of existing values.
- **`DROP ... CASCADE`** (types, domains, extensions, functions, views, indexes, ...): silently drops dependents, including table columns and their data for types and domains, and locks every affected table ACCESS EXCLUSIVE. `DROP INDEX ... CASCADE` drops dependent foreign keys and attached partition indexes rather than columns, and `DROP INDEX CONCURRENTLY ... CASCADE` is rejected by PostgreSQL ("DROP INDEX CONCURRENTLY does not support CASCADE"), so pgfence reports it as a statement that will fail. Never CASCADE in a migration.
- **`DROP VIEW` / `MATERIALIZED VIEW` / `SEQUENCE` / `TYPE` / `DOMAIN` / `EXTENSION` / `FUNCTION`**: breaks running clients. Objects created earlier in the same file are not reported.
- **`ALTER ... SET SCHEMA`** and **`ALTER INDEX` / `VIEW` / `SEQUENCE` / `TYPE` / `FUNCTION` / `TRIGGER` / `POLICY ... RENAME`, `RENAME CONSTRAINT`**: compatibility hazards. Every client that uses the old name or schema breaks when the statement commits. `ALTER INDEX ... RENAME` takes only SHARE UPDATE EXCLUSIVE on PG12+ (ACCESS EXCLUSIVE on the index before PG12, which applies when `--min-pg-version` is below 12); renames of functions and types lock the object, not any table.
- **`ALTER TABLE t REPLICA IDENTITY NOTHING`**: UPDATE and DELETE fail on a table that a publication publishes updates or deletes for. Use the primary key or a unique index on NOT NULL columns (not partial, not deferrable).
- **`CREATE TABLE` without a primary key** (LOW): no replica identity for logical replication, CDC and online repack tools. Not reported for temp, unlogged, partition and `LIKE` tables, or when the same file adds a key afterwards.
- **`DROP OWNED BY role`** (`drop-owned`): drops every object the role owns, tables and data included. Use `REASSIGN OWNED BY` first.
- **`DROP DATABASE`**: irreversible. Move this to a separate ops procedure, never put it in a migration file.
- **`ALTER TABLE child INHERIT parent`**: ACCESS EXCLUSIVE on the child, SHARE UPDATE EXCLUSIVE on the parent. Queries on the parent start returning the child's rows.
- **`ALTER TABLE child NO INHERIT parent`**: ACCESS EXCLUSIVE on the child, ACCESS SHARE on the parent. Queries on the parent stop returning the child's rows.
- **`CREATE TYPE x AS ENUM (...)`**: Postgres has no `ALTER TYPE x DROP VALUE`. If you may ever need to remove a value, prefer a lookup table or a `CHECK` constraint.

### Lock held across a long operation

Table locks are held until the end of the transaction, not the end of the statement
(PostgreSQL docs, explicit-locking.html). A brief ACCESS EXCLUSIVE `ADD COLUMN` followed
by a backfill in the same transaction therefore blocks every read and write on the table
for the whole backfill.

- `lock-held-across-long-operation` (HIGH): an ACCESS EXCLUSIVE or SHARE ROW EXCLUSIVE lock
  (any `ALTER TABLE` that takes one, including a fast-default `ADD COLUMN`) followed in the
  same transaction by `UPDATE`/`DELETE`/`MERGE`, `INSERT ... SELECT`, `CREATE INDEX`,
  `REINDEX`, `REFRESH MATERIALIZED VIEW`, `CREATE TABLE AS`, `VALIDATE CONSTRAINT`, or a DO
  block that modifies data. Fix: commit the lock-taking statement first, by splitting the
  backfill or index build into a separate migration or an out-of-band job.
- The transaction is an explicit `BEGIN ... COMMIT`, or a runner that wraps the whole file:
  TypeORM, Knex, Drizzle, Kysely, goose, dbmate and sql-migrate (unless
  `NO TRANSACTION` / `transaction = false`). Plain `.sql` files without `BEGIN` are not
  assumed to be transactional.
- Prisma runs the whole `migration.sql` in one implicit transaction only before 7.4.0; from
  7.4.0 each statement autocommits (prisma-engines PR #5767). pgfence reads the Prisma version
  from the nearest `package.json` that lists `prisma` or `@prisma/client` (preferring the
  installed `node_modules/prisma` version, and the lowest version the range allows), or from
  `--prisma-version` / `prisma-version` in the config file for monorepos. An unknown version is
  not assumed to be transactional. A lock on a table created earlier in the same file is not reported.

### Enum changes

- `ALTER TYPE ... ADD VALUE` on PG12+: instant; EXCLUSIVE lock on the type object only (not the table). Safe.
- `ALTER TYPE ... ADD VALUE` on PG<12: EXCLUSIVE lock on the type object only (same as PG12+), but it cannot run inside a transaction block, so put it in its own non-transactional migration.
- `ALTER TYPE ... RENAME VALUE 'old' TO 'new'`: metadata-only (EXCLUSIVE lock on the type object, no table rewrite, stored values are unaffected). The hazard is compatibility: queries, defaults, constraints, functions and application code that still use the old label break on commit. Ship code that accepts both labels first.
- `ALTER TYPE ... DROP VALUE`: does not exist in Postgres. Plan accordingly.

### Partitioning

- `ATTACH PARTITION` on PG12+: SHARE UPDATE EXCLUSIVE on the parent and ACCESS EXCLUSIVE on the partition. PG<12: ACCESS EXCLUSIVE on parent.
- `DETACH PARTITION CONCURRENTLY` (PG14+): SHARE UPDATE EXCLUSIVE. Safe.
- `DETACH PARTITION` (blocking): ACCESS EXCLUSIVE.

### Refresh materialized view

- `REFRESH MATERIALIZED VIEW CONCURRENTLY`: EXCLUSIVE lock on the matview. Allows reads, blocks writes. Requires a unique index on the matview.
- `REFRESH MATERIALIZED VIEW` (non-concurrent): ACCESS EXCLUSIVE. Blocks reads and writes.

### Destructive

- `DROP TABLE`, `TRUNCATE`: CRITICAL, ACCESS EXCLUSIVE. Schedule a separate release.
- `DELETE ... WHERE TRUE` (or no WHERE): writes a row version for every row, ROW EXCLUSIVE, but generates massive WAL. Batch instead.
- `DROP COLUMN`: ACCESS EXCLUSIVE. The column data is not actually removed; the column is just hidden. Reads and writes block while metadata updates.

### Explicit locks

- `LOCK TABLE t` with no mode takes ACCESS EXCLUSIVE, the most restrictive mode (`sql-lock`). The lock is held until the transaction ends, so it also extends the lock window of every later statement. DDL already takes the lock it needs: delete the `LOCK TABLE`, or use the weakest self-conflicting mode with `lock_timeout` and `NOWAIT`. `LOCK TABLE` is an error outside a transaction block.

### Statements that cannot run in a transaction block

`VACUUM` (not `ANALYZE`), `ALTER SYSTEM`, `CREATE/DROP DATABASE`, `CREATE/DROP TABLESPACE`, `ALTER DATABASE ... SET TABLESPACE`, `CLUSTER` without a table name and `REINDEX SCHEMA/DATABASE/SYSTEM` call `PreventInTransactionBlock` and fail at runtime inside `BEGIN ... COMMIT` or inside a runner that wraps migrations (`non-transactional-in-transaction`). Run them as their own non-transactional step.

### Server, database and role settings

- `ALTER SYSTEM`: writes `postgresql.auto.conf` for the whole cluster, is typically unavailable on managed Postgres, and does not belong in a schema migration. HIGH.
- `ALTER DATABASE ... SET` and `ALTER ROLE ... SET`: change the session default of every new session (for example `search_path`, `lock_timeout`). MEDIUM.
- `DROP TABLESPACE`: fails unless the tablespace is empty, cannot run in a transaction block. MEDIUM.
- `ALTER TABLE | INDEX | MATERIALIZED VIEW ALL IN TABLESPACE a SET TABLESPACE b`: locks every matching relation ACCESS EXCLUSIVE first, then moves each (`sql-altertable`, `AlterTableMoveAll`). CRITICAL. Move relations one at a time instead; the single-relation `SET TABLESPACE` is reported separately as `set-tablespace`.

### Durability, storage and naming

- `CREATE UNLOGGED TABLE`: truncated after a crash and not replicated to standbys (`sql-createtable`). MEDIUM. `ALTER TABLE ... SET LOGGED / UNLOGGED` is the separate `set-logged-unlogged` rewrite.
- `autovacuum_enabled = false` (via `ALTER TABLE SET` or `CREATE TABLE WITH`): the lock is SHARE UPDATE EXCLUSIVE, the hazard is bloat and stale statistics. MEDIUM. Tune thresholds instead.
- `SECURITY DEFINER` functions without `SET search_path`: privilege escalation through objects that shadow the ones the function uses (`sql-createfunction`, "Writing SECURITY DEFINER Functions Safely"). MEDIUM; LOW advisory when `search_path` does not end in `pg_temp`, including an empty `search_path = ''` (PostgreSQL searches the temporary schema first for relations and types unless `pg_temp` is listed). A security finding, not a lock finding.
- Identifiers longer than 63 bytes are silently truncated (`NAMEDATALEN - 1`, bytes not characters). LOW. Two long names sharing a 63-byte prefix collide.

### Statement shape

- `MERGE ... WHEN MATCHED THEN DELETE` with an always-true `ON` condition: same as `DELETE` without `WHERE` (`delete-without-where`); the unconditional `UPDATE` form is `update-in-migration`.
- Repeated `ALTER TABLE` on one table (`merge-alter-table`): actions in one statement share a single scan or rewrite (`SET NOT NULL`, `CHECK`, column type changes), so combine consecutive ones. Keep `NOT VALID` adds and `VALIDATE CONSTRAINT` separate on purpose.

## Safe rewrite patterns

### Add a NOT NULL column with a default

```sql
-- Migration 1: nullable, no table rewrite. The default covers rows inserted from now on
ALTER TABLE t ADD COLUMN IF NOT EXISTS col text;
ALTER TABLE t ALTER COLUMN col SET DEFAULT '<default>';

-- Migration 2: batched backfill (separate file, no transaction wrapper)
DO $$
DECLARE updated int := 1;
BEGIN
  WHILE updated > 0 LOOP
    WITH batch AS (
      SELECT ctid FROM t
      WHERE col IS NULL
      LIMIT 1000
      FOR UPDATE SKIP LOCKED
    )
    UPDATE t SET col = '<default>'
    FROM batch
    WHERE t.ctid = batch.ctid;
    GET DIAGNOSTICS updated = ROW_COUNT;
    COMMIT;  -- without this every batch stays locked until the last one is done
  END LOOP;
END $$;

-- Migration 3: validated NOT NULL
ALTER TABLE t ADD CONSTRAINT t_col_nn CHECK (col IS NOT NULL) NOT VALID;
ALTER TABLE t VALIDATE CONSTRAINT t_col_nn;
ALTER TABLE t ALTER COLUMN col SET NOT NULL;   -- PG12+: scan skipped because the CHECK is validated
ALTER TABLE t DROP CONSTRAINT t_col_nn;
```

pgfence reports `SET NOT NULL` as LOW (not MEDIUM) when a validated
`CHECK (col IS NOT NULL)` added earlier in the same run proves it. A CHECK that is
still `NOT VALID`, or that is dropped in the same `ALTER TABLE` statement, does not
count, and `--min-pg-version` below 12 keeps the MEDIUM finding.

The recipe's last step, `DROP CONSTRAINT` on the helper CHECK, is reported as LOW when the
CHECK was added earlier in the same run: dropping a CHECK is a catalog-only change with no
scan or rewrite (it still takes ACCESS EXCLUSIVE, briefly). A `DROP CONSTRAINT` whose
constraint pgfence cannot show to be a CHECK (it could be a foreign key, unique or primary
key) stays MEDIUM.

### Add a foreign key

```sql
ALTER TABLE child ADD CONSTRAINT fk_child_parent
  FOREIGN KEY (parent_id) REFERENCES parent (id) NOT VALID;
ALTER TABLE child VALIDATE CONSTRAINT fk_child_parent;
```

### Add a unique constraint

```sql
CREATE UNIQUE INDEX CONCURRENTLY uq_t_col ON t (col);   -- retry after a failed build: DROP INDEX CONCURRENTLY IF EXISTS uq_t_col; first
ALTER TABLE t ADD CONSTRAINT uq_t_col UNIQUE USING INDEX uq_t_col;
```

### Change a column type (when narrowing)

```sql
-- Not actually safe to do in one step. The shape:
-- 1. Add new column of the target type
-- 2. Backfill: UPDATE t SET new_col = cast(old_col AS new_type) WHERE new_col IS NULL
-- 3. Make new column NOT NULL via the safe pattern above
-- 4. Update application reads to use new_col, writes to write both
-- 5. Stop writing old_col, then DROP it
```

### Create an index

```sql
CREATE INDEX CONCURRENTLY idx_t_col ON t (col);
```

Run outside any transaction wrapper. To make it retry-safe, precede it with
`DROP INDEX CONCURRENTLY IF EXISTS idx_t_col;` (never use `IF NOT EXISTS` with
`CONCURRENTLY`, see Indexes above).

## Tools

- CLI: `pgfence analyze migrations/*.sql`
- Explainer: `pgfence explain "ALTER TABLE t ADD COLUMN x int NOT NULL"`
- GitHub Action: see https://github.com/flvmnt/pgfence
- VS Code extension: `flvmnt.pgfence` on the Marketplace
- LSP server: `pgfence lsp` (stdio)
- Required GitHub check with hosted history and expiring exemptions: https://pgfence.com

## When in doubt

`pgfence explain "<your statement>"` returns the lock mode, what it blocks, and
the safe rewrite recipe.
