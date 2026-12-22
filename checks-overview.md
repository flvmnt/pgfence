# Checks Overview

This tracked reference keeps the shipped open-source rule families easy to audit in public CI. It is intentionally narrow: every section below maps to a rule family that exists in `src/rules/` today.

## Lock And Safety Rule Families

### ADD COLUMN checks

`ADD COLUMN checks` cover the common footguns around `NOT NULL`, generated columns (`STORED` rewrites the table, PostgreSQL 18 `VIRTUAL` does not), volatile defaults, and metadata-only cases that are safe on modern PostgreSQL versions.

### ADD CONSTRAINT checks

`ADD CONSTRAINT checks` cover foreign keys, unique constraints, check constraints, exclusion constraints, primary key rewrites, `NOT VALID`, PostgreSQL 18 `NOT NULL ... NOT VALID` and `NOT ENFORCED` constraints, and `VALIDATE CONSTRAINT` rollouts.

### ALTER CONSTRAINT checks

`ALTER CONSTRAINT checks` cover PostgreSQL 18 `ALTER CONSTRAINT ... ENFORCED` (ACCESS EXCLUSIVE plus a full validation scan), `NOT ENFORCED`, deferrability changes, and not-null `INHERIT` changes.

### ALTER COLUMN checks

`ALTER COLUMN checks` cover type changes, `SET NOT NULL`, `DROP NOT NULL`, `SET DEFAULT` and `DROP DEFAULT`, `SET EXPRESSION` and `DROP EXPRESSION` on generated columns, identity changes, and cases where schema snapshots can turn a heuristic warning into a more definitive result.

### ALTER TYPE ... ADD VALUE (enum)

`ALTER TYPE ... ADD VALUE (enum)` covers PostgreSQL enum changes, including transaction restrictions and the safer expectations on PostgreSQL 12 and newer.

### Data type best practices

`Data type best practices` flag choices that are legal SQL but usually a bad default for long-lived production schemas, such as `MONEY`, `SERIAL`, and overly broad `VARCHAR(n)` usage where a more robust type or constraint strategy is clearer.

### CREATE INDEX / DROP INDEX checks

`CREATE INDEX / DROP INDEX checks` cover blocking index builds, concurrent index operations, and transaction constraints around `CONCURRENTLY`.

### Destructive operation checks

`Destructive operation checks` cover `DROP TABLE`, `DROP SCHEMA`, `DROP COLUMN`, `TRUNCATE`, dangerous `DELETE`, `DROP ... CASCADE`, drops of views, sequences, types, domains, extensions and functions, and similar operations where the migration is intentionally destructive or easy to misuse.

### Locks on tables that already exist

`Locks on tables that already exist` covers creating a new table that references another one (`create-table-foreign-key`) or becomes a partition (`create-table-partition-of`). The new table is empty, but the existing one is locked until the transaction ends.

### Catalog-only changes under ACCESS EXCLUSIVE

`Catalog-only changes under ACCESS EXCLUSIVE` covers `OWNER TO`, `SET STORAGE`, `SET COMPRESSION`, `REPLICA IDENTITY`, rules and `CREATE OR REPLACE VIEW` (`brief-access-exclusive`), plus `DROP OWNED BY` (`drop-owned`) and validating domain changes (`alter-domain-validate`).

### Partition operations (ATTACH/DETACH)

`Partition operations (ATTACH/DETACH)` cover attach and detach operations, including the concurrency differences that matter on PostgreSQL 14 and newer.

### Prefer robust DDL statements

`Prefer robust DDL statements` nudges migrations toward more defensive, repeatable statements such as `IF EXISTS`, `IF NOT EXISTS`, and other variants that reduce rollout fragility across environments.

### REFRESH MATERIALIZED VIEW

`REFRESH MATERIALIZED VIEW` covers blocking refreshes, concurrent refresh behavior, and the unique-index prerequisite for `CONCURRENTLY`.

### REINDEX (non-concurrent)

`REINDEX (non-concurrent)` covers the lock impact of table, index, schema, and database reindex operations, along with the safer concurrent alternatives where PostgreSQL supports them.

### RENAME checks

`RENAME checks` cover column, table, and schema rename operations, including version-sensitive guidance where a rename is instant but still disruptive at the application layer. Renames of indexes, views, sequences, types, functions, triggers, policies and constraints, and `SET SCHEMA` moves, are reported as compatibility hazards.

### Trigger operations

`Trigger operations` cover trigger creation, replacement, enable or disable flows, and the lock implications around modifying trigger state on a live table.

### Session and server level statements

`Session and server level statements` cover explicit `LOCK TABLE`, `ALTER SYSTEM`, `ALTER DATABASE` and `ALTER ROLE` setting changes, `ALTER ... ALL IN TABLESPACE`, `DROP TABLESPACE`, and the list of statements PostgreSQL refuses to run inside a transaction block.

### Table durability and storage settings

`Table durability and storage settings` cover `CREATE UNLOGGED TABLE` and disabling autovacuum with `autovacuum_enabled = false`.

### SECURITY DEFINER search_path

`SECURITY DEFINER search_path` covers functions and procedures that run with owner privileges without a pinned `search_path`.

### Identifiers longer than 63 bytes

`Identifiers longer than 63 bytes` covers names that PostgreSQL silently truncates, measured in UTF-8 bytes.

### MERGE statements

`MERGE statements` cover `MERGE ... WHEN MATCHED THEN DELETE` with an always-true `ON` condition, treated like `DELETE` without `WHERE`.

### Repeated ALTER TABLE on one table

`Repeated ALTER TABLE on one table` covers consecutive `ALTER TABLE` statements whose table scans or rewrites PostgreSQL would share if they were one statement.

## Policy Checks

Policy checks live alongside the rule families above and enforce migration guardrails that are easy to forget in review:

- `SET lock_timeout`
- `SET statement_timeout`
- `SET application_name`
- `SET idle_in_transaction_session_timeout`
- `CONCURRENTLY` outside explicit transactions
- ordering checks, like setting `lock_timeout` before dangerous DDL

## Where To Go Next

- Start with [`README.md`](README.md) for installation, usage, and the full risk matrix.
- Use [`examples/pr-review-demo`](examples/pr-review-demo/README.md) for a realistic risky migration, generated review artifacts, and the safer rollout that should merge instead.
