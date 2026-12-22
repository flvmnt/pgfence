<table><tr>
  <td>
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/flvmnt/pgfence/main/.github/logo-dark.svg">
      <img src="https://raw.githubusercontent.com/flvmnt/pgfence/main/.github/logo.svg" width="120" alt="pgfence logo" />
    </picture>
  </td>
  <td>
    <h1>pgfence</h1>
    <p>Postgres migration safety CLI. Know your lock modes, risk levels, and safe rewrite recipes before you merge.</p>
    <p><strong>ORM-aware migration safety for TypeORM, Prisma, Knex, Kysely, Drizzle, and Sequelize.</strong></p>
    <p>
      <a href="https://github.com/flvmnt/pgfence/actions/workflows/ci.yml"><img src="https://github.com/flvmnt/pgfence/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
      <a href="https://www.npmjs.com/package/@flvmnt/pgfence"><img src="https://img.shields.io/npm/v/@flvmnt/pgfence" alt="npm" /></a>
      <a href="https://www.npmjs.com/package/@flvmnt/pgfence"><img src="https://img.shields.io/npm/dw/@flvmnt/pgfence" alt="npm downloads" /></a>
      <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="License: MIT" /></a>
      <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg" alt="Node.js" /></a>
      <a href="https://marketplace.visualstudio.com/items?itemName=flvmnt.pgfence"><img src="https://img.shields.io/badge/VS%20Code-Marketplace-007ACC?logo=visualstudiocode&logoColor=white" alt="VS Code Marketplace" /></a>
      <a href="https://pgfence.com"><img src="https://img.shields.io/badge/website-pgfence.com-blue" alt="Website" /></a>
    </p>
  </td>
</tr></table>

---

## Enforce it on pull requests

The CLI stays free and works locally or in your existing CI. [pgfence Cloud](https://pgfence.com) runs the same analyzer as a required GitHub check, with hosted history and explicit, expiring exemptions, so a migration author cannot bypass the gate with a local suppression.

## The Problem

Your ORM migration just took down production for 47 seconds.

A seemingly innocent `ALTER TABLE users ADD COLUMN last_seen_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()` grabbed an `ACCESS EXCLUSIVE` lock on your 12M-row users table. Every query queued behind it. Your healthchecks failed. Pods restarted. Customers noticed.

This happens because ORMs hide the Postgres lock semantics from you. You can't fix what you can't see.

## What pgfence Does

pgfence analyzes your SQL migration files **before they hit production** and tells you:

1. **What lock mode** each DDL statement acquires and **what it blocks** (reads, writes, or both)
2. **Risk level** for each operation, optionally adjusted by actual table size from your database
3. **Safe rewrite recipes**, the exact expand/contract sequence to run instead

Works with **raw SQL**, **TypeORM**, **Prisma**, **Knex**, **Kysely**, **Drizzle**, and **Sequelize** migrations. No Ruby, no Rust, no Go. Just TypeScript.

## Shipped Surfaces

- Prisma support is real, not aspirational, with a dedicated extractor and tests in the repo.
- TypeORM, Knex, Kysely, Drizzle, and Sequelize support are also shipped with dedicated extractors and extractor coverage in the repo.
- GitLab Code Quality output is shipped in the repo, with reporter tests covering repeated findings, extraction warnings, and coverage visibility.
- The public changelog records major shipped surfaces such as GitHub PR comments, SARIF, LSP, and trace mode.
- The tracked rule-family reference lives in [checks-overview.md](checks-overview.md), and the concrete risky-migration walkthrough lives in [examples/pr-review-demo](examples/pr-review-demo/README.md).
- [RULES.md](RULES.md) is a curated single-file rule catalog. Drop it into your repo so your in-editor coding assistant learns pgfence conventions and suggests safe migrations from the first keystroke.
- `pgfence explain "<statement>"` returns the lock mode, what it blocks, and the safe rewrite for a single SQL statement (handy in Slack/Discord threads).
- pgfence sends an anonymous usage count so we can tell how many people actually use it. No SQL, file names, paths, table or column names, or rule ids, ever. Turn it off with `PGFENCE_TELEMETRY=0`, `DO_NOT_TRACK=1`, or `pgfence telemetry disable`. Every field it does send is documented in [docs/telemetry.md](docs/telemetry.md).

## External Mentions

- Prisma documents pgfence as a pre-deploy migration safety check before `prisma migrate deploy`: [Prisma deployment docs](https://www.prisma.io/docs/orm/prisma-client/deployment/deploy-database-changes-with-prisma-migrate#pre-deploy-migration-safety-checks).
- Prisma also maintains a dedicated pgfence setup page: [Prisma integration guide](https://www.prisma.io/docs/guides/integrations/pgfence).
- pgfence is listed in the public [pglt Related Work](https://github.com/supabase-community/postgres-language-server/blob/main/docs/reference/related_work.md) page.

## Quick Demo

```
$ pgfence analyze migrations/add-email-verified.sql

pgfence - Migration Safety Report

┌─────────────────────────────────────────────────┬──────────────────┬──────────┬────────┐
│ Statement                                       │ Lock Mode        │ Blocks   │ Risk   │
├─────────────────────────────────────────────────┼──────────────────┼──────────┼────────┤
│ ALTER TABLE users ADD COLUMN last_seen_at       │ ACCESS EXCLUSIVE │ R + W    │ HIGH   │
│ TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()  │                  │          │        │
├─────────────────────────────────────────────────┼──────────────────┼──────────┼────────┤
│ CREATE INDEX idx_users_email ON users(email)    │ SHARE            │ W        │ MEDIUM │
└─────────────────────────────────────────────────┴──────────────────┴──────────┴────────┘

Policy Violations:
  ✗ Missing SET lock_timeout: add SET lock_timeout = '2s' at the start

Safe Rewrites:
  1. ADD COLUMN with NOT NULL + volatile DEFAULT → split into expand/backfill/contract:
     • ALTER TABLE users ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ;
     • Backfill in batches: WITH batch AS (SELECT ctid FROM users WHERE email_verified IS NULL LIMIT 1000 FOR UPDATE SKIP LOCKED) UPDATE users t SET email_verified = <fill_value> FROM batch WHERE t.ctid = batch.ctid;
     • ALTER TABLE users ADD CONSTRAINT ... CHECK (email_verified IS NOT NULL) NOT VALID;
     • ALTER TABLE users VALIDATE CONSTRAINT ...;

  2. CREATE INDEX → use CONCURRENTLY:
     • CREATE INDEX CONCURRENTLY idx_users_email ON users(email);
     • -- retrying after a failed build: DROP INDEX CONCURRENTLY IF EXISTS idx_users_email; first

=== Coverage ===
Analyzed 2 SQL statements. 0 dynamic statements not analyzable. Coverage: 100%
```

## Try pgfence in 30 seconds

Clone the repo and run pgfence on a real-feeling migration that hides four production-grade footguns:

```bash
git clone https://github.com/flvmnt/pgfence.git
cd pgfence
npx @flvmnt/pgfence analyze examples/try-this/dangerous-migration.sql
```

You will see eight findings on three statements: lock modes, risk levels, the safe rewrite for each one, and four policy violations. See [`examples/try-this/`](examples/try-this/README.md) for the walkthrough.

Want to try it on your own migrations?

```bash
npm install -g @flvmnt/pgfence
pgfence analyze path/to/your/migrations/*.sql
```

If pgfence missed something dangerous, or flagged something safe, [open an issue](https://github.com/flvmnt/pgfence/issues/new/choose) with the SQL. Templates exist for false negatives, false positives, and unsupported ORM patterns. Every dangerous-migration pattern in the rules table below started as someone's incident, and we want yours.

## Postgres Version Support

pgfence defaults to **PostgreSQL 14+** assumptions, and several rules are version-aware for older and newer releases where PostgreSQL behavior differs. Use `--min-pg-version` to override if needed:

```bash
pgfence analyze --min-pg-version 12 migrations/*.sql
```

Version-sensitive behavior:
- `ADD COLUMN ... DEFAULT <constant or stable expression>` is instant (metadata-only) on PG 11+
- `ALTER TYPE ADD VALUE` is instant on PG 12+
- `REINDEX CONCURRENTLY` available on PG 12+
- `RENAME COLUMN` is instant on PG 14+
- `DETACH PARTITION CONCURRENTLY` available on PG 14+
- `ADD COLUMN ... GENERATED ALWAYS AS (...) VIRTUAL` (PG 18, and the default generated-column kind there) never rewrites the table; `STORED` always does
- `ADD CONSTRAINT ... NOT NULL ... NOT VALID`, `NOT ENFORCED` constraints and `ALTER CONSTRAINT ... [NOT] ENFORCED` are PG 18 syntax

### SQL parser

pgfence parses SQL with [libpg-query](https://github.com/pganalyze/libpg-query-node) 18, which embeds the PostgreSQL 18 grammar. Migrations written for older servers parse as before. Syntax that is newer than PostgreSQL 18 (for example the PG19 `REPACK` command) is reported as unanalyzable rather than skipped silently, and `--min-pg-version` controls which lock and rewrite behaviors are assumed, not which syntax is accepted.

## Known Limitations

pgfence performs static analysis. The following are not supported:

- **Dynamic SQL**: template literals, string concatenation, runtime-computed table or column names
- **PL/pgSQL and stored procedures**: DDL inside `DO $$ ... $$` blocks is not analyzed
- **DDL inside functions**: `CREATE FUNCTION` bodies are not parsed for migration safety
- **Non-migration SQL**: arbitrary application queries, not just DDL

When dynamic SQL is detected, pgfence surfaces warnings on the supported extractor paths. Some ORM builder chains can still only be partially reconstructed, so treat the coverage line as a lower bound on what was analyzed.

To explicitly acknowledge a statement pgfence cannot analyze, add `-- pgfence-ignore` before it, see [Suppressing warnings](#suppressing-warnings).

## Telemetry

pgfence sends an anonymous usage count, because npm download numbers cannot answer the one question that matters to a solo-maintained tool: how many real people use it, as opposed to CI runners and registry mirrors. An event is 25 fields, every one a number, a boolean, or a value from a closed list. A random install id, the command, the pgfence/Node/OS versions, whether the run was in CI, how long it took, and counts of findings by severity.

SQL, file names, paths, table names, column names, rule ids, repository names, hostnames, usernames, environment variable values and database URLs are never collected. No IP address, and nothing derived from one, is ever put in a payload, read by the receiver or stored: the endpoint is served through Cloudflare, which sees the connection's source address as any HTTPS server does, and the receiver reads no header beyond `content-length` and has no column that could hold one. The first run on a machine prints a notice and sends nothing at all. The language server never sends anything.

```bash
PGFENCE_TELEMETRY=0 pgfence analyze migrations/*.sql  # one run, or one shell
export DO_NOT_TRACK=1                                 # machine wide, cross vendor
pgfence telemetry disable                             # this machine, persisted
echo 'telemetry = false' >> .pgfence.toml             # this repo, for everyone on it
```

Any one of those four is sufficient on its own. The config key is read from the directory you run pgfence in and from every parent up to the repository root, so committing it once at the root of a monorepo covers every package in it. `rm -rf ~/.config/pgfence`, like `pgfence telemetry reset`, erases the install id and anything queued, but it is a reset and not an opt-out: the next interactive run mints a new id, prints the notice again and carries on.

`pgfence telemetry status` prints the current state, and `PGFENCE_TELEMETRY_DEBUG=1` prints the exact payload to stderr without sending it. Every field, real sample payloads, the state file path per platform, and the honest limits of the resulting numbers are in [docs/telemetry.md](docs/telemetry.md) and at [pgfence.com/telemetry](https://pgfence.com/telemetry).

## Alternatives

Other tools in this space worth knowing about:

| Tool | Language | Best fit | Focus |
|------|----------|----------|-------|
| [Squawk](https://github.com/sbdchd/squawk) | Rust | Raw SQL teams | SQL linting and SQL authoring tooling |
| [Eugene](https://github.com/kaaveland/eugene) | Rust | Raw SQL teams that want trace-style verification | DDL linting and trace-based verification |
| [strong_migrations](https://github.com/ankane/strong_migrations) | Ruby | Rails / ActiveRecord teams | Runtime migration safety checks |
| [pgroll](https://github.com/xataio/pgroll) | Go | Teams that need a migration executor | Migration **execution** with rollback support |
| **pgfence** | **TypeScript** | **Node.js and TypeScript teams using SQL or ORMs** | **Multi-ORM migration safety, risk scoring, and safe rewrite guidance** |

pgfence analyzes ORM migration files (TypeORM, Prisma, Knex, Kysely, Drizzle, Sequelize) directly, which is the wedge over SQL-only linters. It also provides DB-size-aware risk scoring and safe rewrite guidance for common migration patterns.

pgroll is not a competitor: it is a runtime executor (runs migrations with automatic rollback). pgfence analyzes before you run; pgroll handles how you run. They are complementary.

## VS Code Extension

Get real-time migration safety analysis directly in your editor:

- **Inline diagnostics**: lock modes, risk levels, and policy violations as you type
- **Quick fixes**: one-click fixes for supported safe rewrites
- **Hover info**: lock mode, blocked operations, and safe alternatives

**[Install from the VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=flvmnt.pgfence)** or search "pgfence" in the Extensions panel. Requires `@flvmnt/pgfence` installed in your project or globally. See the [extension docs](https://pgfence.com/docs/editor) for configuration and commands.

If you want to launch the standalone language server directly, use the `pgfence-lsp` binary.

## Installation

```bash
npm install -g @flvmnt/pgfence
```

Or with pnpm:

```bash
pnpm add -g @flvmnt/pgfence
```

## Usage

### Install pre-commit or pre-push hook

Prevent footguns locally before committing or pushing by installing a git hook.

To install a **pre-commit** hook:
```bash
pgfence init
```
*(Automatically detects `.husky/` or `.git/hooks/` and creates a pre-commit hook.)*

If you prefer to run checks only when pushing to remote, simply rename the generated file:
```bash
# Standard Git
mv .git/hooks/pre-commit .git/hooks/pre-push

# Husky
mv .husky/pre-commit .husky/pre-push
```

### Add Prisma migration safety to GitHub Actions

For Prisma projects, generate a ready workflow that runs pgfence before production migrations are deployed:

```bash
pgfence init --prisma-github-action
```

This writes `.github/workflows/pgfence-prisma.yml`. The workflow runs on pull requests that touch `prisma/migrations/**/migration.sql`, finds every Prisma `migration.sql` file, and checks them with:

```bash
npx --yes @flvmnt/pgfence@0.8.0 analyze --format prisma --ci --max-risk medium
```

The generated workflow pins the version of pgfence that wrote it, so the number above is whatever `pgfence init` you ran, not a fixed value.

The command refuses to overwrite an existing `pgfence-prisma.yml`, so you can review or rename your current workflow first.

### Analyze SQL migrations

```bash
pgfence analyze migrations/*.sql
```

### Analyze TypeORM migrations

```bash
pgfence analyze --format typeorm src/migrations/*.ts
```

### Analyze Prisma migrations

```bash
pgfence analyze --format prisma prisma/migrations/**/migration.sql
```

### Analyze Knex migrations

```bash
pgfence analyze --format knex migrations/*.ts
```

### Auto-detect format

```bash
pgfence analyze migrations/*  # detects format from file content
```

### DB-size-aware risk scoring

You can provide table stats in two ways:

- **Live connection**: pgfence connects to your database and queries `pg_stat_user_tables`:

```bash
pgfence analyze --db-url postgres://readonly@replica:5432/mydb migrations/*.sql
```

- **Stats snapshot file**: use a pre-generated JSON file (e.g. from your CI) so pgfence never needs DB credentials:

```bash
pgfence analyze --stats-file pgfence-stats.json migrations/*.sql
```

If both `--db-url` and `--stats-file` are provided, `--db-url` is used and the stats file is ignored.

When stats are available (from either source), pgfence adjusts risk levels as follows:

| Table Size | Risk Adjustment |
|-----------|----------------|
| < 10K rows | No change |
| 10K - 1M rows | +1 level |
| 1M - 10M rows | +2 levels |
| > 10M rows | CRITICAL |

### Output formats

```bash
# Terminal table (default)
pgfence analyze migrations/*.sql

# Machine-readable JSON
pgfence analyze --output json migrations/*.sql

# GitHub PR comment markdown
pgfence analyze --output github migrations/*.sql
```

### CI mode

```bash
# Exit 1 when risk exceeds MEDIUM, a policy error is present, or --unknown block sees unanalyzable SQL
pgfence analyze --ci --max-risk medium migrations/*.sql
```

When CI blocks, pgfence prints one line about the hosted required check to stderr. Suppress it with `--no-cloud-hint` or `PGFENCE_CLOUD_HINT=0`.

### Configuration file

pgfence reads `.pgfence.toml` or `.pgfence.json` (TOML wins if both exist). Every key is optional, and unknown keys are ignored so a shared config keeps working across versions.

**Where it looks.** `--config <path>` loads exactly that file (a missing file is an error, never a fallback to defaults). Without it, pgfence walks up from the current directory to the repository root (the directory holding `.git`) and uses the nearest config file. Without a repository root only the current directory is searched, so a stray file in a home or temp directory is never picked up. Only one file is the config file: parents are not merged in, use `extends` for that.

**Precedence, highest first:**

1. Command-line flags (`--max-risk`, `--disable-rules`, ...).
2. The config file, with its `extends` bases already folded in.
3. Built-in defaults.

Path-valued keys (`snapshot`, `stats-file`, `baseline`) are relative to the file that declares them. `exclude` patterns are relative to the config file you loaded. `plugins` paths stay relative to the current directory.

**`extends`** builds one config on another, so an organization can keep a shared base and let each repository tighten or relax it:

```toml
# services/api/.pgfence.toml
extends = "../../pgfence.base.toml"   # or a list: ["../../a.toml", "../../b.toml"]
max-risk = "medium"
```

- Only relative paths are accepted, and each target must resolve inside the repository root (or, with no repository, the config file's directory). Absolute paths, URLs and package names are rejected, and cycles are an error.
- Merge rules, the same at every level: a scalar set in the child replaces the base's value; an array (`exclude`, `disable-rules`, `enable-rules`, `plugins`) set in the child **replaces** the base's array, it is not concatenated; the `rules` severity table is merged per rule ID with the child winning. With a list, later entries override earlier ones, and the file doing the extending overrides all of them.

**`assume-in-transaction`** (also `--assume-in-transaction`): set this when your migration runner wraps each migration in a transaction (most ORMs do by default). The transaction-aware checks then treat every statement as running inside one: `CREATE INDEX CONCURRENTLY` and other statements that cannot run in a transaction become `concurrent-in-transaction` errors, `NOT VALID` plus `VALIDATE CONSTRAINT` in one file is flagged as `not-valid-validate-same-tx`, and `--fix` will not add `CONCURRENTLY`. A file that declares itself non-transactional (for example TypeORM `transaction = false`) still wins over this setting.

```toml
assume-in-transaction = true
```

### Per-rule severity

The `rules` table sets the severity of individual rules by exact ID, or switches a rule off:

```toml
[rules]   # keep this table last in a TOML file
create-index-not-concurrent = "off"
prefer-timestamptz = "low"
missing-statement-timeout = "high"
```

```json
{ "rules": { "create-index-not-concurrent": "off", "prefer-timestamptz": "low" } }
```

Valid values are `off`, `safe`, `low`, `medium`, `high` and `critical`.

- For a statement rule the level replaces the rule's base risk. Size-aware scoring (`--db-url`, `--stats-file`) still applies on top of the level you set.
- Policy rules (`missing-lock-timeout`, `wide-lock-window`, ...) only have `error` and `warning`: `safe`, `low` and `medium` make them a warning, `high` and `critical` make them an error. Errors are what fail `--ci`.
- Unknown rule IDs are an error that lists every valid ID and suggests the closest one. Wildcards and prefixes are rejected, so a rule is only ever lowered or turned off when it is named. Plugin rules are named with their `plugin:` ID.
- Every active override is echoed in the report ("Rules switched off by config: ...", "Rule severities changed by config: ..."), so a rule that was turned down is visible in the output, not just in the config. CLI flags such as `--disable-rules` do not discard the table.

### Excluding files

`exclude` skips migration files by glob, relative to the config file:

```toml
exclude = ["migrations/legacy/", "**/generated/**", "seed.sql"]
```

`*` matches within one path segment, `**` across directories, `?` one character, `[abc]` a class, `{a,b}` alternation. A pattern with no `/` matches at any depth, and a trailing `/` (or naming a directory) excludes everything below it. Patterns are matched in linear time (no pattern can stall a run), and a pattern longer than 512 characters or with braces that expand to more than 64 alternatives is rejected as a config error. Excluded files are listed in the report. If every file you passed is excluded, pgfence says so and exits 0: that is a deliberate, visible outcome, unlike a run that reads files and finds no SQL, which still fails.

### Suppressing warnings

Add an inline comment immediately before a statement to suppress checks for it:

```sql
-- pgfence-ignore
DROP TABLE old_sessions;  -- all checks suppressed for this statement

-- pgfence-ignore: drop-table
DROP TABLE old_logs;  -- only the drop-table check suppressed; others still fire

-- pgfence-ignore: drop-table, prefer-robust-drop-table
DROP TABLE old_queue;  -- multiple rules suppressed, comma-separated
```

The directive applies to the single statement immediately following the comment.

| Syntax | Effect |
|--------|--------|
| `-- pgfence-ignore` | Suppress all checks for the next statement |
| `-- pgfence-ignore: <ruleId>` | Suppress one specific rule |
| `-- pgfence-ignore: <ruleId>, <ruleId>` | Suppress multiple specific rules |
| `-- pgfence: ignore <ruleId>` | Legacy syntax, still supported |
| `-- pgfence-ignore-file` | Suppress every rule for the whole file |
| `-- pgfence-ignore-file: <ruleId>, <ruleId>` | Suppress the named rules for the whole file |

Use `--output json` to see `ruleId` values for any check you want to suppress.

**Reasons and expiry.** Any ignore can end with a reason and an expiry date:

```sql
-- pgfence-ignore: drop-column -- reason: backfilled already, expires: 2027-01-31
ALTER TABLE users DROP COLUMN legacy_flag;
```

- `reason: ...` is free text and is carried into the JSON report next to the suppressed finding. Text after a bare `--` with no key is also taken as the reason.
- `expires: YYYY-MM-DD` keeps the ignore active through the end of that day (UTC). The next day it **stops suppressing**, the finding is reported again, and the report says which ignore expired. An expiry that is not a real `YYYY-MM-DD` date is treated the same way: the ignore is not applied and the report says why. An ignore the tool cannot understand never becomes a permanent exemption.

**File-level ignore.** `-- pgfence-ignore-file` (also accepted as `// pgfence-ignore-file` or `/* pgfence-ignore-file */`, so it works at the top of an ORM migration's source) covers the whole file, takes the same optional rule list, reason and expiry, and can sit anywhere in the file (put it at the top). It suppresses statement findings and file-level policy findings such as `missing-lock-timeout`. It never hides a statement pgfence could not analyze: that stays UNKNOWN, in the report and in the coverage line.

**Unused and expired ignores are reported.** An ignore that suppressed nothing (a typo in the rule ID, a statement that no longer triggers the rule, an ignore left behind after a fix) is listed as a warning with its line, so ignores do not rot into silent holes. It does not fail the run. An ignore for a rule that is switched off in this run (`disable-rules`, `--enable-rules`, or `off` in the `rules` table) is not reported, because the comment is not wrong.

**Suppressed findings are always counted.** Whatever was suppressed by an inline ignore, a file-level ignore or a baseline, the report says so with a line such as `7 findings suppressed (3 by inline ignore, 1 by pgfence-ignore-file, 3 by baseline pgfence-baseline.json).`, and `--output json` carries the details under `governance` and `results[].suppressed`. The coverage line is unchanged.

### Adopting pgfence on an existing codebase: baselines

A baseline records the findings you already have, so CI only fails on new ones:

```bash
# 1. Record every current finding (exit 0, no CI gating on this run)
pgfence analyze --write-baseline pgfence-baseline.json migrations/*.sql

# 2. Commit pgfence-baseline.json, then gate on everything that is not in it
pgfence analyze --ci --baseline pgfence-baseline.json migrations/*.sql
```

You can also set `baseline = "pgfence-baseline.json"` in the config file.

- A finding is identified by its rule ID, the file path, the normalized statement text (comments and whitespace removed, case-insensitive outside quotes) and its occurrence number within the file. Inserting lines above a statement, reformatting it or editing comments does not change its identity, so the baseline does not churn. Editing the statement itself, moving it to another file, or adding a second identical copy makes it a new finding.
- Each baseline entry's `fingerprint` is the same value that `--output json`, SARIF and GitLab report as the finding's `fingerprint`, so an entry can be matched to a report line directly. (The path is hashed relative to the directory the baseline file sits in, which is the directory you run pgfence from in the usual setup.) The baseline file format is versioned: a file written by an older pre-release build is rejected with a message telling you to regenerate it.
- File paths in the baseline are relative to the baseline file, so it works from any working directory and on any OS. The file has no timestamps and is sorted, so diffs are clean.
- Findings in the baseline are suppressed and counted. Findings that are not in it are reported as usual.
- Baseline entries that no longer match anything (the statement was fixed or changed) are listed so you can regenerate the file. Only entries for files analyzed in this run are considered, so a partial run does not call the rest stale.
- A baseline never covers statements pgfence could not analyze (dynamic SQL, parse failures). Those stay UNKNOWN and keep counting against coverage.
- Policy violations such as `missing-lock-timeout` are baselined like any other finding.

### Analyzing only changed files

```bash
pgfence analyze --ci --changed-since origin/main migrations/*.sql
```

From the files you pass, `--changed-since <ref>` keeps only those that differ from the merge base of `<ref>` and `HEAD`: committed branch changes, staged and unstaged edits, and untracked files that are not ignored (deleted files are skipped). Using the merge base means commits that landed on the base branch after you branched are not counted as your changes. The report says how many files were analyzed out of how many were considered, and if none changed pgfence says so and exits 0.

A file is skipped only when git can vouch for it: it must exist, be tracked, and be identical to the merge base. Gitignored files, files outside the repository and paths that do not exist are always analyzed (a missing path then fails exactly as it does without the flag).

`--write-baseline` cannot be combined with `--changed-since` (exit 2): the baseline would cover only the changed files, so write it from a full run.

It fails loudly instead of analyzing nothing: if git is missing, the directory is not a repository, or the ref does not resolve, pgfence exits 2 with the reason. In CI, check out full history (for example `actions/checkout` with `fetch-depth: 0`), because a shallow clone cannot be diffed against a base branch.

## What It Catches

pgfence checks a broad set of DDL patterns against Postgres's lock mode semantics:

### Lock & Safety Checks

| # | Pattern | Lock Mode | Risk | Safe Alternative |
|---|---------|-----------|------|------------------|
| 1 | `ADD COLUMN ... NOT NULL` (no DEFAULT) | ACCESS EXCLUSIVE | HIGH | Add nullable, backfill, SET NOT NULL |
| 2 | `ADD COLUMN ... DEFAULT <volatile>` | ACCESS EXCLUSIVE | HIGH | Add without default, backfill in batches |
| 3 | `ADD COLUMN ... DEFAULT <constant or stable expression>` | ACCESS EXCLUSIVE (instant) | LOW | Safe on PG11+ (metadata-only) |
| 4 | `ADD COLUMN ... GENERATED STORED` | ACCESS EXCLUSIVE | HIGH | Add regular column + trigger + backfill (on PG18+, a `VIRTUAL` column needs no rewrite) |
| | `ADD COLUMN ... GENERATED ... VIRTUAL` (PG18, also the default kind) | ACCESS EXCLUSIVE (instant) | none | Metadata-only, no table rewrite |
| 5 | `CREATE INDEX` (non-concurrent) | SHARE | MEDIUM | `CREATE INDEX CONCURRENTLY` |
| | `CREATE INDEX CONCURRENTLY IF NOT EXISTS` | SHARE UPDATE EXCLUSIVE | MEDIUM | `DROP INDEX CONCURRENTLY IF EXISTS` first: a failed build leaves an INVALID index and `IF NOT EXISTS` silently skips it |
| | `CREATE INDEX` on a known partitioned table (non-`ONLY`, or `CONCURRENTLY`; `ON ONLY` on a table of unknown partitioning is reported as `create-index-not-concurrent`) | SHARE on the parent and every partition | HIGH | `CREATE INDEX ... ON ONLY parent`, `CONCURRENTLY` per partition, then `ALTER INDEX ... ATTACH PARTITION` |
| 6 | `DROP INDEX` (non-concurrent) | ACCESS EXCLUSIVE | MEDIUM | `DROP INDEX CONCURRENTLY` |
| 7 | `ALTER COLUMN TYPE` (text/varchar widening, schema verified) | ACCESS EXCLUSIVE | LOW | Metadata-only, no table rewrite |
| | `ALTER COLUMN TYPE numeric(P2,S)` from `numeric(P,S)`, P2 >= P (schema verified) | ACCESS EXCLUSIVE | LOW | Metadata-only; a scale change or a precision decrease is HIGH (rewrite) |
| | `ALTER COLUMN TYPE text/varchar` from `character(n)` | ACCESS EXCLUSIVE | HIGH | The bpchar cast strips padding, so the table is rewritten: expand/contract |
| | `ALTER COLUMN TYPE varchar(N)` (schema unknown) | ACCESS EXCLUSIVE | HIGH | Provide a schema snapshot to prove widening |
| | `ALTER COLUMN TYPE` (cross-family) | ACCESS EXCLUSIVE | HIGH | Expand/contract pattern |
| | `ALTER COLUMN TYPE ... USING <expr>` (anything but the bare column) | ACCESS EXCLUSIVE | HIGH | USING changes the contents, so the table is always rewritten: expand/contract |
| 8 | `ALTER COLUMN SET NOT NULL` | ACCESS EXCLUSIVE | MEDIUM | CHECK constraint NOT VALID + validate |
| | `ALTER COLUMN SET NOT NULL` after a validated `CHECK (col IS NOT NULL)` earlier in the run (PG12+) | ACCESS EXCLUSIVE (brief) | LOW | Scan is skipped: this is the recommended recipe's last step |
| 9 | `ADD CONSTRAINT ... FOREIGN KEY` | SHARE ROW EXCLUSIVE | HIGH | NOT VALID + VALIDATE CONSTRAINT |
| 10 | `ADD CONSTRAINT ... CHECK` | ACCESS EXCLUSIVE | MEDIUM | NOT VALID + VALIDATE CONSTRAINT |
| | `ADD COLUMN ... CHECK (...)` (inline CHECK on a new column) | ACCESS EXCLUSIVE | MEDIUM | Add the column, then `ADD CONSTRAINT ... CHECK ... NOT VALID` + `VALIDATE CONSTRAINT` |
| | `ADD CONSTRAINT ... CHECK / FOREIGN KEY ... NOT ENFORCED` (PG18) | ACCESS EXCLUSIVE (brief) / SHARE ROW EXCLUSIVE | LOW | No scan; rows are not checked until enforced |
| | `ADD CONSTRAINT ... NOT NULL col` (PG18) | ACCESS EXCLUSIVE | MEDIUM | `NOT NULL col NOT VALID` + `VALIDATE CONSTRAINT` |
| | `ADD CONSTRAINT ... NOT NULL col NOT VALID` (PG18) | ACCESS EXCLUSIVE (brief) | LOW | Validate later with `VALIDATE CONSTRAINT` |
| | `ALTER CONSTRAINT ... ENFORCED` (PG18) | ACCESS EXCLUSIVE (+ SHARE ROW EXCLUSIVE on the referenced table), scans every row | HIGH | Drop and re-add as `NOT VALID`, then `VALIDATE CONSTRAINT` |
| | `ALTER CONSTRAINT ... NOT ENFORCED / [NOT] DEFERRABLE / [NO] INHERIT` | ACCESS EXCLUSIVE (brief) | LOW | Metadata-only; use `lock_timeout` |
| 11 | `ADD CONSTRAINT ... UNIQUE` | ACCESS EXCLUSIVE | HIGH | CONCURRENTLY unique index + USING INDEX |
| | `ADD CONSTRAINT ... UNIQUE USING INDEX` | ACCESS EXCLUSIVE | LOW | Brief metadata operation, attaches pre-built index |
| 12 | `ADD CONSTRAINT ... EXCLUDE` | ACCESS EXCLUSIVE | HIGH | No concurrent alternative; use lock_timeout |
| | `CREATE TABLE ... EXCLUDE` | SHARE ROW EXCLUSIVE | LOW | New table only; safe to review as table creation |
| 13 | `DROP TABLE` | ACCESS EXCLUSIVE | CRITICAL | Separate release |
| 14 | `DROP COLUMN` | ACCESS EXCLUSIVE | HIGH | Remove app references first, then drop |
| 15 | `TRUNCATE` | ACCESS EXCLUSIVE | CRITICAL | Batched DELETE |
| 16 | `TRUNCATE ... CASCADE` | ACCESS EXCLUSIVE | CRITICAL | Explicit per-table truncate or batched DELETE |
| 17 | `RENAME COLUMN` | ACCESS EXCLUSIVE | LOW | Instant on PG14+ |
| 18 | `RENAME TABLE` | ACCESS EXCLUSIVE | HIGH | Rename + create view for backwards compat |
| 19 | `VACUUM FULL` | ACCESS EXCLUSIVE | HIGH | Use pg_repack |
| 20 | `ALTER TYPE ... ADD VALUE` (PG < 12) | EXCLUSIVE (type object only) | MEDIUM | Cannot run inside a transaction block on PG < 12: run it in its own non-transactional migration |
| | `ALTER TYPE ... ADD VALUE` (PG12+) | EXCLUSIVE (instant) | LOW | Safe; the new value cannot be used until the transaction commits |
| | `ALTER TYPE ... RENAME VALUE` | EXCLUSIVE on the type object (metadata-only) | MEDIUM | Ship code that accepts both labels, rename, then drop the old label from code |
| 21 | `ATTACH PARTITION` (PG < 12) | ACCESS EXCLUSIVE | HIGH | Create matching CHECK constraint first |
| | `ATTACH PARTITION` (PG12+) | SHARE UPDATE EXCLUSIVE on parent, ACCESS EXCLUSIVE on partition | HIGH | CHECK constraint helps skip validation scan |
| 22 | `DETACH PARTITION` (non-concurrent) | ACCESS EXCLUSIVE | HIGH | `DETACH PARTITION CONCURRENTLY` (PG14+) |
| 23 | `REFRESH MATERIALIZED VIEW` | ACCESS EXCLUSIVE | HIGH | `REFRESH MATERIALIZED VIEW CONCURRENTLY` |
| | `REFRESH MATERIALIZED VIEW CONCURRENTLY` | EXCLUSIVE | LOW | Blocks writes and DDL; requires unique index |
| 24a | `REINDEX TABLE` (non-concurrent) | SHARE | HIGH | `REINDEX TABLE CONCURRENTLY` (PG12+) |
| 24b | `REINDEX INDEX` (non-concurrent) | ACCESS EXCLUSIVE | HIGH | `REINDEX INDEX CONCURRENTLY` (PG12+) |
| 24c | `REINDEX SCHEMA/DATABASE` (non-concurrent) | ACCESS EXCLUSIVE | CRITICAL | `REINDEX CONCURRENTLY` (PG12+) |
| 25 | `CREATE TRIGGER` | SHARE ROW EXCLUSIVE | MEDIUM | Use `lock_timeout` to bound lock wait |
| 26 | `DROP TRIGGER` | ACCESS EXCLUSIVE | MEDIUM | Use `lock_timeout` to bound lock wait |
| 27 | `ENABLE/DISABLE TRIGGER` (including `ENABLE REPLICA TRIGGER` and `ENABLE ALWAYS TRIGGER`) | SHARE ROW EXCLUSIVE | LOW | Blocks writes and concurrent DDL on the table |
| 28 | `SET LOGGED/UNLOGGED` | ACCESS EXCLUSIVE | HIGH | Full table rewrite; no non-blocking alternative |

### Data Type Best Practices

| # | Pattern | Risk | Suggestion |
|---|---------|------|------------|
| 29 | `ADD COLUMN ... json` | LOW | Use `jsonb`, json has no equality operator |
| 30 | `ADD COLUMN ... serial` | MEDIUM | Use `GENERATED ALWAYS AS IDENTITY` |
| 31 | `integer` / `int` columns | LOW | Use `bigint` to avoid future overflow + rewrite |
| 32 | `varchar(N)` columns | LOW | Use `text`, changing varchar length requires ACCESS EXCLUSIVE |
| 33 | `timestamp` without time zone | LOW | Use `timestamptz` to avoid timezone bugs |
| 34 | `char(N)` / `character(N)` columns | LOW | Use `text`, char pads with spaces and length changes require rewrite |
| 35 | `serial` / `bigserial` / `smallserial` | LOW | Use `IDENTITY` columns, cleaner semantics |

### Destructive & Domain Checks

| # | Pattern | Lock Mode | Risk | Safe Alternative |
|---|---------|-----------|------|------------------|
| 36 | `DROP DATABASE` | ACCESS EXCLUSIVE | CRITICAL | Irreversible, requires separate process |
| 37 | `ALTER DOMAIN ADD CONSTRAINT` | SHARE | HIGH | Validates against all tables using domain |
| 38 | `CREATE DOMAIN` with constraint | ACCESS SHARE | LOW | Use table-level CHECK constraints instead |

### Production footguns

These ship in v0.6. Some overlap with other linters: `CLUSTER` is also flagged by pgrubic (US025) and Squawk (`prefer-repack`), `CREATE TYPE ... AS ENUM` by Eugene (W13) and pgrubic (GN006), and table inheritance by pgrubic (GN001). To our knowledge the RLS, `CREATE POLICY` and `REPLICA IDENTITY FULL` checks are not on by default in Eugene, Squawk (its `ban-*` equivalents are opt-in), pgrubic or strong_migrations. Check each tool's current rule list before relying on this.

| # | Pattern | Lock Mode | Risk | Safe Alternative |
|---|---------|-----------|------|------------------|
| 43 | `CLUSTER table USING idx` | ACCESS EXCLUSIVE | HIGH | Use `pg_repack` for online reclustering |
| 44 | `REPLICA IDENTITY FULL` | ACCESS EXCLUSIVE (brief) | HIGH | Use primary key (default) or unique non-null index; FULL amplifies WAL 10x-100x |
| 45 | `ENABLE ROW LEVEL SECURITY` | ACCESS EXCLUSIVE | HIGH | Create policies BEFORE enabling RLS or affected non-owner roles lose access |
| 46 | `DISABLE ROW LEVEL SECURITY` | ACCESS EXCLUSIVE | HIGH | Audit which rows were gated by policies before disabling |
| 47 | `ALTER TABLE ... INHERIT/NO INHERIT` | ACCESS EXCLUSIVE (both tables) | HIGH | Catalog-bound change; schedule in maintenance window with lock_timeout |
| 48 | `CREATE POLICY` | ACCESS EXCLUSIVE (brief) | MEDIUM | Inert until RLS is enabled; verify ordering with `ALTER TABLE ENABLE ROW LEVEL SECURITY` |
| 49 | `CREATE TYPE ... AS ENUM` | n/a | LOW | Postgres has no `ALTER TYPE ... DROP VALUE`; prefer lookup table or CHECK constraint for evolving sets |

### Generated columns, defaults, identity, drops, renames and replication

| # | Pattern | Lock Mode | Risk | Safe Alternative |
|---|---------|-----------|------|------------------|
| 60 | `ALTER COLUMN ... SET EXPRESSION AS (...)` (PG17+, `alter-column-set-expression`) | ACCESS EXCLUSIVE | HIGH | Rewrites the table for a STORED generated column; add a new column, backfill, swap (a PG18 VIRTUAL column does not rewrite) |
| 61 | `ALTER COLUMN ... DROP EXPRESSION` (`alter-column-drop-expression`) | ACCESS EXCLUSIVE (brief) | LOW | No rewrite; set `lock_timeout`, make writers supply the value first |
| 62 | `ALTER COLUMN ... SET DEFAULT` / `DROP DEFAULT` (`alter-column-default`) | ACCESS EXCLUSIVE (brief) | LOW (MEDIUM for DROP DEFAULT on a NOT NULL column proven by `--snapshot`) | Catalog-only; set `lock_timeout`, deploy writers first |
| 63 | `ALTER COLUMN ... ADD GENERATED` / `SET GENERATED` / `DROP IDENTITY` (`alter-column-identity`) | ACCESS EXCLUSIVE (brief) | LOW (MEDIUM for DROP IDENTITY) | No rewrite (column must already be NOT NULL); the new sequence starts at 1, so align it with existing data |
| 64 | `DROP ... CASCADE` on views, types, domains, extensions, functions, indexes and more (`drop-cascade`) | ACCESS EXCLUSIVE on every dependent | HIGH | Never CASCADE in a migration; drop dependents explicitly, then the object. `DROP INDEX CONCURRENTLY ... CASCADE` is rejected by PostgreSQL and reported as a failing statement |
| 65 | `DROP VIEW` / `MATERIALIZED VIEW` / `SEQUENCE` / `TYPE` / `DOMAIN` / `EXTENSION` / `FUNCTION` (`drop-object`) | ACCESS EXCLUSIVE on the object | MEDIUM | Remove all uses first, drop in a later release; objects created earlier in the same file are not reported |
| 66 | `ALTER ... SET SCHEMA` (`set-schema`) | ACCESS EXCLUSIVE | HIGH | Expand and contract: keep the old path working until callers have moved |
| 67 | `ALTER INDEX` / `VIEW` / `SEQUENCE` / `TYPE` / `FUNCTION` / `TRIGGER` / `POLICY ... RENAME`, `RENAME CONSTRAINT` (`rename-object`) | ACCESS EXCLUSIVE (SHARE UPDATE EXCLUSIVE for `ALTER INDEX` on PG12+, ACCESS EXCLUSIVE on the index before PG12) | MEDIUM | Compatibility hazard: introduce the new name, migrate callers, retire the old name |
| 68 | `REPLICA IDENTITY NOTHING` (`replica-identity-nothing`) | ACCESS EXCLUSIVE (brief) | MEDIUM | Use the primary key (`DEFAULT`) or `USING INDEX` on a unique NOT NULL index |
| 69 | `CREATE TABLE` without a primary key or unique NOT NULL key (`create-table-no-primary-key`) | none | LOW | Declare a key; not reported for temp, unlogged, partition and `LIKE` tables or when the same file adds a key later |

### Session, server, storage and statement-shape checks

Added in 0.9. Several of these are not table-lock hazards (server settings, durability, naming, security); they report the least restrictive lock mode and block nothing, and say so in the message.

| Rule | Pattern | Lock Mode | Risk | Safe Alternative |
|------|---------|-----------|------|------------------|
| `lock-table` | `LOCK TABLE t [IN mode MODE] [NOWAIT]` | Mode from the statement (ACCESS EXCLUSIVE when none is given) | HIGH for ACCESS EXCLUSIVE, EXCLUSIVE, SHARE ROW EXCLUSIVE; MEDIUM for SHARE or any mode with NOWAIT; LOW for weaker modes | Remove it (DDL takes the lock it needs), or the weakest self-conflicting mode with `lock_timeout` and `NOWAIT` |
| `alter-system` | `ALTER SYSTEM SET / RESET` | none (cluster-wide setting) | HIGH | Set parameters in infrastructure config or with `SET LOCAL` |
| `alter-database-role-set` | `ALTER DATABASE / ROLE / USER ... SET / RESET` | none (new-session defaults) | MEDIUM | Per-session `SET LOCAL`, or manage defaults in provisioning |
| `create-unlogged-table` | `CREATE UNLOGGED TABLE`, `CREATE UNLOGGED MATERIALIZED VIEW`, `SELECT ... INTO UNLOGGED` | none | MEDIUM | Use a logged table unless the data is disposable |
| `set-tablespace-all` | `ALTER TABLE / INDEX / MATERIALIZED VIEW ALL IN TABLESPACE ... SET TABLESPACE` | ACCESS EXCLUSIVE on every matching relation at once | CRITICAL | Move relations one at a time, or `pg_repack --tablespace` |
| `drop-tablespace` | `DROP TABLESPACE` | none on tables | MEDIUM | Separate ops procedure |
| `autovacuum-disabled` | `SET (autovacuum_enabled = false)`, `toast.autovacuum_enabled`, `CREATE TABLE ... WITH (autovacuum_enabled = false)` | SHARE UPDATE EXCLUSIVE (ALTER) | MEDIUM | Tune scale factors and thresholds instead of disabling |
| `security-definer-search-path` | `CREATE FUNCTION / PROCEDURE ... SECURITY DEFINER` without `SET search_path` (MEDIUM), or a `search_path` that does not end in `pg_temp`, including an empty one (LOW) | none | MEDIUM / LOW | `SET search_path = pg_catalog, public, pg_temp`, schema-qualify, revoke `PUBLIC` execute |
| `identifier-too-long` | Identifiers longer than 63 bytes (UTF-8 bytes, not characters), which PostgreSQL silently truncates | none | LOW | Shorten the name |
| `merge-alter-table` | Repeated ALTER TABLE on one table: consecutive `ALTER TABLE` statements that each scan or rewrite (`SET NOT NULL`, type change, validated `CHECK`, rewriting `ADD COLUMN`, `SET LOGGED`) | ACCESS EXCLUSIVE | LOW | One `ALTER TABLE t action1, action2;` |

`MERGE ... WHEN MATCHED THEN DELETE` with an always-true `ON` condition and no `AND` condition is reported as `delete-without-where`, and the matching unconditional `UPDATE` as `update-in-migration`, the same as `DELETE` and `UPDATE` without `WHERE`. A `MERGE` that joins on real columns is not flagged.

### Transaction & Policy Checks

| # | Pattern | Severity |
|---|---------|----------|
| 39 | NOT VALID + VALIDATE CONSTRAINT in same transaction | error |
| 40 | Multiple ACCESS EXCLUSIVE statements compounding | warning |
| 41 | `CREATE INDEX CONCURRENTLY` inside transaction | error |
| 42 | Bulk `UPDATE` without `WHERE` in migration | warning |
| | `non-transactional-in-transaction`: `VACUUM`, `ALTER SYSTEM`, `CREATE/DROP DATABASE`, `CREATE/DROP TABLESPACE`, `ALTER DATABASE ... SET TABLESPACE`, `CLUSTER` without a table, `REINDEX SCHEMA/DATABASE/SYSTEM` inside a transaction | error |
| | `lock-held-across-long-operation`: lock held across long operation: ACCESS EXCLUSIVE / SHARE ROW EXCLUSIVE lock followed by a backfill, index build or VALIDATE in the same transaction | HIGH |

## Policy Checks

Beyond DDL analysis, pgfence enforces operational best practices:

- **Missing `SET lock_timeout`**: prevents lock queue death spirals
- **Missing `SET statement_timeout`**: aborts statements that run past the threshold instead of holding locks indefinitely
- **Missing `SET application_name`**: enables `pg_stat_activity` visibility
- **Missing `SET idle_in_transaction_session_timeout`**: prevents orphaned locks
- **`CREATE INDEX CONCURRENTLY` inside transaction**: will fail at runtime
- **Other non-transactional statements inside a transaction** (`VACUUM`, `ALTER SYSTEM`, `CREATE/DROP DATABASE`, `CREATE/DROP TABLESPACE`, `CLUSTER` without a table, `REINDEX SCHEMA/DATABASE/SYSTEM`): will fail at runtime (`non-transactional-in-transaction`)
- **NOT VALID + VALIDATE in same transaction**: defeats the purpose of NOT VALID
- **Multiple ACCESS EXCLUSIVE statements**: compounding lock duration
- **Lock held across long operation** (`lock-held-across-long-operation`): a table lock, even from a metadata-only `ADD COLUMN`, stays held until the transaction ends, so a following backfill, `CREATE INDEX` or `VALIDATE CONSTRAINT` in the same transaction blocks the table for its whole duration. Applies to explicit `BEGIN`/`COMMIT` and to runners that wrap each migration in one transaction (TypeORM, Knex, Drizzle, Kysely, goose, dbmate, sql-migrate, and Prisma before 7.4; the Prisma version is read from the nearest `package.json` or set with `--prisma-version` / `prisma-version` in config, and an unknown version is not assumed transactional)
- **Bulk `UPDATE` without `WHERE`**: should run out-of-band in batches
- **Inline ignore**: `-- pgfence: ignore <ruleId>` to suppress specific checks
- **Visibility logic**: skips warnings for tables created in the same migration

## Safe Rewrite Recipes

When pgfence detects a dangerous pattern, it outputs the exact safe alternative:

### ADD COLUMN with NOT NULL + volatile DEFAULT

**Dangerous:**
```sql
ALTER TABLE users ADD COLUMN last_seen_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp();
-- ACCESS EXCLUSIVE lock on entire table for duration of rewrite
```

**Safe (expand/contract):**
```sql
-- Migration 1: Add nullable column (instant, no lock)
ALTER TABLE users ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ;

-- Migration 2: Create index (non-blocking)
CREATE INDEX CONCURRENTLY idx_users_last_seen_at ON users(last_seen_at);

-- Out-of-band backfill job (not in migration, repeat until 0 rows updated):
-- WITH batch AS (
--   SELECT ctid FROM users WHERE last_seen_at IS NULL LIMIT 1000 FOR UPDATE SKIP LOCKED
-- )
-- UPDATE users t SET last_seen_at = now() FROM batch WHERE t.ctid = batch.ctid;

-- Migration 3: Add NOT NULL constraint
ALTER TABLE users ADD CONSTRAINT chk_last_seen_at CHECK (last_seen_at IS NOT NULL) NOT VALID;
ALTER TABLE users VALIDATE CONSTRAINT chk_last_seen_at;
ALTER TABLE users ALTER COLUMN last_seen_at SET NOT NULL;
ALTER TABLE users DROP CONSTRAINT chk_last_seen_at;
```

## CI/CD Integration

### GitHub Actions

Use a concrete migration path or a glob here. The composite action expands `path` itself, so both `migrations/add-users.sql` and `migrations/*.sql` work.

```yaml
- name: Check migration safety
  uses: flvmnt/pgfence@v1
  with:
    path: migrations/add-users.sql
    max-risk: medium
```

`v1` is a moving major tag, so it picks up fixes to the action itself. Pin a release such as `@v0.9.0` if you want it frozen. Do not pin any tag older than `v0.8.0`: every earlier tag runs the CLI through an npx symlink, and CLI versions 0.5.0 through 0.7.0 skipped analysis entirely when launched that way, so the gate reported success without checking anything.

### GitHub PR Comments

```yaml
- name: Analyze migrations
  run: |
    npx @flvmnt/pgfence analyze --output github migrations/*.sql > pgfence-report.md
- name: Comment on PR
  uses: marocchino/sticky-pull-request-comment@v2
  with:
    path: pgfence-report.md
```

### GitHub Code Scanning (SARIF)

Upload pgfence findings to GitHub Code Scanning for inline PR annotations:

```yaml
- name: Analyze migrations
  run: npx @flvmnt/pgfence analyze --output sarif migrations/*.sql > pgfence.sarif
- name: Upload to GitHub Code Scanning
  uses: github/codeql-action/upload-sarif@v3
  with:
    sarif_file: pgfence.sarif
```

The SARIF run carries the coverage summary in `runs[0].properties.coverageSummary`, and, when anything was suppressed, baselined, excluded, skipped by `--changed-since` or overridden by the `rules` severity table, the same summary that `--output json` reports under `governance` in `runs[0].properties.governance`. The key is absent when none of those features is in use.

### GitLab Code Quality

Upload pgfence findings to GitLab's Code Quality widget:

The GitLab reporter emits finding entries, extraction warnings, and a coverage summary entry so unanalyzable SQL still stays visible in CI.

The GitLab Code Quality format is a bare array with no run-level field, so the governance notes (suppressions, baselines, excludes, severity overrides) are written to stderr, not into the artifact. Capture stderr in the job log, or use `--output json` or `--output sarif` when the artifact itself must record them.

```yaml
# .gitlab-ci.yml
pgfence:
  script:
    - npx @flvmnt/pgfence analyze --output gitlab migrations/*.sql > gl-code-quality-report.json
  artifacts:
    reports:
      codequality: gl-code-quality-report.json
```

### Locations, fingerprints, and rule links in machine output

JSON, SARIF, and GitLab output share the same finding identity:

- **Location**: each statement finding carries the 1-based line and column of the statement in the original migration file. For TypeORM, Knex, Kysely, and Sequelize migrations that is the position inside the query string (exact for plain string and template literals, otherwise the query call). JSON exposes it as `location`, SARIF as `region`, GitLab as `lines.begin` and `lines.end`.
- **Fingerprint**: a SHA-256 hash of the rule id, the file path, the normalized statement text (comments and whitespace removed, keywords and unquoted identifiers lower-cased), and an occurrence index. It does not include the line number, so adding lines above a finding does not turn it into a "new" finding. JSON `fingerprint`, SARIF `partialFingerprints["pgfence/v1"]`, and GitLab `fingerprint` carry the same value, and so do baseline entries.
- **Rule links**: JSON findings carry `docsUrl`, and SARIF rules carry `helpUri`, a title, a full description, a default level, and tags.

The JSON `version` field is `1.2`. Changes since `1.1` are additive: `fingerprint`, `docsUrl`, `location`, and, on policy violations, `statement`; the top-level `governance` object (present only when something was suppressed, excluded, skipped by `--changed-since` or overridden by the `rules` table; `trace` adds `notApplied` for config keys it does not apply); and `results[].suppressed`, the findings hidden by an inline ignore, a file-level ignore or a baseline.

## Trace Mode (Verified Analysis)

Run migrations against a real Postgres instance to verify pgfence's static analysis:

```bash
pgfence trace migrations/*.sql
```

Trace mode spins up a disposable Docker Postgres container, executes each statement, and compares actual lock behavior against pgfence's predictions. No credentials needed, no risk to real data.

```bash
# Specific PG version
pgfence trace --pg-version 14 migrations/*.sql

# Custom Docker image (for PostGIS, pgvector, etc.)
pgfence trace --docker-image postgis/postgis:17 migrations/*.sql

# CI mode (also fails on mismatches between static and traced locks)
pgfence trace --ci --max-risk medium migrations/*.sql
```

Each statement gets a verification status:
- **Confirmed**: static prediction matches actual Postgres behavior
- **Mismatch**: static prediction was wrong (trace result takes precedence)
- **Trace-only**: trace found something static analysis missed (e.g., table rewrite)
- **Static-only**: policy/best-practice check that trace cannot verify

Trace prints the same suppressed-and-skipped notes as `analyze` (severity overrides from the `rules` table, inline ignores, `assume-in-transaction`), on stdout for `cli` and `github`, as a `governance` key for `json`, and on stderr for `sarif` and `gitlab`. Trace does not apply the config `exclude` list or the `baseline` file: it traces every file you pass and reports every finding, and if either is set in the config the notes say so.

Requires Docker. Use `pgfence analyze` for static-only analysis without Docker.

## Exploring pgfence Cloud

The OSS analyzer is the product. We are also exploring a hosted control plane on top of it with a small group of design partners, production teams with painful migration review who need approvals, audit history, and shared policy. There is no public price, no self-serve signup, no waitlist UI. It is a conversation, not a product yet.

If migration review is painful for your team and you want to help shape what governance should look like, [contact@pgfence.com](mailto:contact@pgfence.com).

The OSS CLI works on its own today, with no account, login, or API key. Anything in Cloud will be additive.

## Plugins

pgfence supports custom rules via a plugin system. Create a module that exports rule or policy functions, then reference it in your config:

```bash
pgfence analyze --plugin ./my-rules.js migrations/*.sql
```

Plugin rule IDs are namespaced with `plugin:` to avoid collisions with built-in checks.

## Schema Snapshots

For rules that need to know your actual column types (e.g., distinguishing safe varchar widenings from cross-type rewrites), pgfence can load a schema snapshot:

```bash
pgfence analyze --snapshot pgfence-snapshot.json migrations/*.sql
```

This replaces heuristic guesses with definitive type classification from your database. Generate the snapshot with:

```bash
pgfence snapshot --db-url postgres://readonly@replica:5432/mydb --output pgfence-snapshot.json
```

## Contributing

### Adding a new rule

1. Create `src/rules/your-rule.ts` implementing the check function
2. Add it to the rule pipeline in `src/analyzer.ts`
3. Add test fixtures in `tests/fixtures/`
4. Add tests in `tests/analyzer.test.ts`

### Running locally

```bash
pnpm install
pnpm test        # Run tests
pnpm typecheck   # Type checking
pnpm lint        # Lint
pnpm build       # Compile
```

## License

[MIT](LICENSE) © Munteanu Flavius-Ioan

## Contact

[contact@pgfence.com](mailto:contact@pgfence.com)
