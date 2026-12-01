import { describe, it, expect } from 'vitest';
import { readFile } from 'node:fs/promises';
import { analyze, applyRules } from '../src/analyzer.js';
import { analyzeText } from '../src/lsp/analyze-text.js';
import { applyFixesToFile } from '../src/fix/index.js';
import { loadSnapshot } from '../src/schema-snapshot.js';
import type { SchemaSnapshot } from '../src/schema-snapshot.js';
import { parseSQL } from '../src/parser.js';
import { createAnalysisContext } from '../src/analysis-context.js';
import { RiskLevel, LockMode } from '../src/types.js';
import { config, HEADER, checksFor, ids, useTempDirs, writeTemp } from './helpers/accuracy.js';

useTempDirs();

describe('create-index-concurrent-if-not-exists (D2)', () => {
  it('fires on CREATE INDEX CONCURRENTLY IF NOT EXISTS', async () => {
    const checks = await checksFor('CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_users_email ON users (email);\n');
    const hit = checks.find((c) => c.ruleId === 'create-index-concurrent-if-not-exists');
    expect(hit).toBeDefined();
    expect(hit!.risk).toBe(RiskLevel.MEDIUM);
    expect(hit!.lockMode).toBe(LockMode.SHARE_UPDATE_EXCLUSIVE);
    expect(hit!.message).toContain('INVALID');
    expect(hit!.safeRewrite!.steps[0]).toBe('DROP INDEX CONCURRENTLY IF EXISTS idx_users_email;');
    expect(hit!.safeRewrite!.steps[1]).toBe('CREATE INDEX CONCURRENTLY idx_users_email ON users (email);');
    // The finding replaces the old "add IF NOT EXISTS" advice.
    expect(ids(checks)).not.toContain('prefer-robust-create-index');
  });

  it('fires on the UNIQUE form and keeps the original quoting in the DROP', async () => {
    const checks = await checksFor('CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS "Uq_Users_Email" ON users (email);\n');
    const hit = checks.find((c) => c.ruleId === 'create-index-concurrent-if-not-exists');
    expect(hit).toBeDefined();
    expect(hit!.safeRewrite!.steps[0]).toBe('DROP INDEX CONCURRENTLY IF EXISTS "Uq_Users_Email";');
    expect(hit!.safeRewrite!.steps[1]).toBe('CREATE UNIQUE INDEX CONCURRENTLY "Uq_Users_Email" ON users (email);');
  });

  it('does not fire without IF NOT EXISTS', async () => {
    const checks = await checksFor('CREATE INDEX CONCURRENTLY idx_users_email ON users (email);\n');
    expect(ids(checks)).not.toContain('create-index-concurrent-if-not-exists');
  });

  it('does not fire for IF NOT EXISTS without CONCURRENTLY (a failed plain build rolls back)', async () => {
    const checks = await checksFor('CREATE INDEX IF NOT EXISTS idx_users_email ON users (email);\n');
    expect(ids(checks)).not.toContain('create-index-concurrent-if-not-exists');
  });

  it('does not fire when the same file drops the leftover first', async () => {
    const checks = await checksFor(
      'DROP INDEX CONCURRENTLY IF EXISTS idx_users_email;\nCREATE INDEX CONCURRENTLY IF NOT EXISTS idx_users_email ON users (email);\n',
    );
    expect(ids(checks)).not.toContain('create-index-concurrent-if-not-exists');
  });

  it('still fires when the DROP was in an earlier migration file (a retry re-runs only the failed file)', async () => {
    const files = await writeTemp([
      HEADER + 'DROP INDEX CONCURRENTLY IF EXISTS idx_users_email;\n',
      HEADER + 'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_users_email ON users (email);\n',
    ]);
    const results = await analyze(files, config);
    expect(ids(results[1].checks)).toContain('create-index-concurrent-if-not-exists');
  });

  it('still fires when the DROP comes AFTER the create', async () => {
    const checks = await checksFor(
      'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_users_email ON users (email);\nDROP INDEX CONCURRENTLY IF EXISTS idx_users_email;\n',
    );
    expect(ids(checks)).toContain('create-index-concurrent-if-not-exists');
  });

  it('prefer-robust-create-index no longer recommends IF NOT EXISTS and points at the DROP', async () => {
    const checks = await checksFor('CREATE INDEX CONCURRENTLY idx_users_email ON users (email);\n');
    const hit = checks.find((c) => c.ruleId === 'prefer-robust-create-index');
    expect(hit).toBeDefined();
    expect(hit!.message).toContain('DROP INDEX CONCURRENTLY IF EXISTS "idx_users_email"');
    expect(hit!.message).not.toMatch(/: add IF NOT EXISTS/i);
  });

  it('prefer-robust-create-index stays quiet after a same-file DROP of that index', async () => {
    const checks = await checksFor(
      'DROP INDEX CONCURRENTLY IF EXISTS idx_users_email;\nCREATE INDEX CONCURRENTLY idx_users_email ON users (email);\n',
    );
    expect(ids(checks)).not.toContain('prefer-robust-create-index');
  });

  it('create-index-not-concurrent safe rewrite never adds IF NOT EXISTS, even if the author wrote it', async () => {
    const checks = await checksFor('CREATE INDEX IF NOT EXISTS idx_users_email ON users (email);\n');
    const hit = checks.find((c) => c.ruleId === 'create-index-not-concurrent');
    expect(hit).toBeDefined();
    expect(hit!.safeRewrite!.steps[0]).toBe('CREATE INDEX CONCURRENTLY idx_users_email ON users (email);');
    expect(hit!.safeRewrite!.steps.join('\n')).not.toMatch(/CONCURRENTLY IF NOT EXISTS/);
  });

  it('--fix does not add IF NOT EXISTS, strips an author-written one, and the result raises no new finding', async () => {
    const [file] = await writeTemp([HEADER + 'CREATE INDEX IF NOT EXISTS idx_users_email ON users (email);\n']);
    const before = await analyze([file], config);
    const report = await applyFixesToFile(file, before[0], config, { split: false });
    const fixed = report.tier1.find((f) => f.ruleId === 'create-index-not-concurrent');
    expect(fixed?.status).toBe('fixed');
    expect(fixed?.caveat).toContain('IF NOT EXISTS was removed');

    const content = await readFile(file, 'utf8');
    expect(content).toContain('CREATE INDEX CONCURRENTLY idx_users_email ON users (email);');
    expect(content).not.toContain('IF NOT EXISTS');

    const after = await analyze([file], config);
    expect(ids(after[0].checks)).not.toContain('create-index-concurrent-if-not-exists');
    expect(ids(after[0].checks)).not.toContain('create-index-not-concurrent');
  });

  it('generated recipes (FK index, inline unique) no longer recommend CONCURRENTLY IF NOT EXISTS', async () => {
    const checks = await checksFor(
      'ALTER TABLE orders ADD CONSTRAINT fk_orders_user FOREIGN KEY (user_id) REFERENCES users (id) NOT VALID;\n' +
        'ALTER TABLE users ADD COLUMN email text UNIQUE;\n',
    );
    const text = checks.map((c) => (c.safeRewrite?.steps ?? []).join('\n')).join('\n');
    expect(text).toContain('CREATE INDEX CONCURRENTLY');
    expect(text).not.toMatch(/CONCURRENTLY IF NOT EXISTS/);
  });
});


describe('ON ONLY and partitioned parents (D3, G11)', () => {
  const PARTITIONED = 'CREATE TABLE events (id bigint, at timestamptz) PARTITION BY RANGE (at);\n';

  it('does not flag CREATE INDEX ... ON ONLY a partitioned parent known from the same file', async () => {
    const checks = await checksFor(PARTITIONED + 'CREATE INDEX idx_events_at3 ON ONLY events (at);\n');
    // Only index findings matter here; the PK-less CREATE TABLE in the fixture is reported
    // separately by create-table-no-primary-key.
    expect(ids(checks).filter((id) => id.startsWith('create-index'))).toEqual([]);
  });

  it('flags ON ONLY when partitioning is not known (ONLY is ignored on an ordinary table: a full SHARE build)', async () => {
    const checks = await checksFor('CREATE INDEX idx_events_at3 ON ONLY events (at);\n');
    const hit = checks.find((c) => c.ruleId === 'create-index-not-concurrent');
    expect(hit).toBeDefined();
    expect(hit!.risk).toBe(RiskLevel.MEDIUM);
    expect(hit!.message).toContain('only if "events" is a partitioned parent');
  });

  it('still flags ON ONLY on a table KNOWN to be ordinary (ONLY changes nothing there)', async () => {
    const checks = await checksFor(
      'CREATE TABLE plain_t (id bigint, at timestamptz);\nINSERT INTO plain_t VALUES (1, now());\nCREATE INDEX idx_plain ON ONLY plain_t (at);\n',
    );
    expect(ids(checks)).toContain('create-index-not-concurrent');
  });

  it('fires CONCURRENTLY-on-partitioned in the same file as the CREATE TABLE (it errors even on an empty table)', async () => {
    const checks = await checksFor(PARTITIONED + 'CREATE INDEX CONCURRENTLY idx_events_at2 ON events (at);\n');
    const hit = checks.find((c) => c.ruleId === 'create-index-partitioned-parent');
    expect(hit).toBeDefined();
    expect(hit!.risk).toBe(RiskLevel.HIGH);
  });

  it('fires for a plain CREATE INDEX on a known partitioned table that already holds data', async () => {
    const checks = await checksFor(
      PARTITIONED + 'INSERT INTO events VALUES (1, now());\nCREATE INDEX idx_events_at ON events (at);\n',
    );
    expect(ids(checks)).toContain('create-index-partitioned-parent');
    expect(ids(checks)).not.toContain('create-index-not-concurrent');
  });

  it('fires across migration files: partitioned in file 1, plain CREATE INDEX in file 2', async () => {
    // The table must hold data: findings on a table created and never written to in the
    // batch are suppressed by the existing new-table visibility logic.
    const files = await writeTemp([
      HEADER + PARTITIONED + 'INSERT INTO events VALUES (1, now());\n',
      HEADER + 'CREATE INDEX idx_events_at ON events (at);\n',
    ]);
    const results = await analyze(files, config);
    const checks = results[1].checks;
    const hit = checks.find((c) => c.ruleId === 'create-index-partitioned-parent');
    expect(hit).toBeDefined();
    expect(hit!.risk).toBe(RiskLevel.HIGH);
    expect(hit!.lockMode).toBe(LockMode.SHARE);
    expect(hit!.safeRewrite!.steps.join('\n')).toContain('ON ONLY');
    expect(hit!.safeRewrite!.steps.join('\n')).toContain('ATTACH PARTITION');
    // Never suggest CONCURRENTLY on the parent.
    expect(ids(checks)).not.toContain('create-index-not-concurrent');
  });

  it('fires for CONCURRENTLY on a known partitioned parent (Postgres rejects it)', async () => {
    const files = await writeTemp([
      HEADER + PARTITIONED,
      HEADER + 'CREATE INDEX CONCURRENTLY idx_events_at2 ON events (at);\n',
    ]);
    const results = await analyze(files, config);
    const hit = results[1].checks.find((c) => c.ruleId === 'create-index-partitioned-parent');
    expect(hit).toBeDefined();
    expect(hit!.message).toContain('will reject');
  });

  it('does not fire for a partition leaf or for an unknown table', async () => {
    const files = await writeTemp([
      HEADER + PARTITIONED + 'CREATE TABLE events_2026 PARTITION OF events FOR VALUES FROM (\'2026-01-01\') TO (\'2027-01-01\');\n',
      HEADER +
        'CREATE INDEX CONCURRENTLY idx_events_2026 ON events_2026 (at);\n' +
        'CREATE INDEX CONCURRENTLY idx_users_email ON users (email);\n',
    ]);
    const results = await analyze(files, config);
    expect(ids(results[1].checks)).not.toContain('create-index-partitioned-parent');
  });

  it('uses the schema snapshot when the partitioned table is not created in the run', async () => {
    const snapshot: SchemaSnapshot = {
      version: 1,
      generatedAt: new Date().toISOString(),
      tables: [
        { schemaName: 'public', tableName: 'events', columns: [], constraints: [], indexes: [], isPartitioned: true },
        { schemaName: 'public', tableName: 'orders', columns: [], constraints: [], indexes: [], isPartitioned: false },
        { schemaName: 'public', tableName: 'legacy', columns: [], constraints: [], indexes: [] },
      ],
    };
    const [file] = await writeTemp([HEADER + 'SELECT 1;\n']);
    const lookup = loadSnapshot(snapshot);
    const run = async (sql: string): Promise<string[]> => {
      const stmts = await parseSQL(sql);
      return stmts.flatMap((s) => applyRules(s, config, lookup, createAnalysisContext()).map((c) => c.ruleId));
    };
    expect(file).toBeTruthy();
    expect(await run('CREATE INDEX i ON events (at);')).toContain('create-index-partitioned-parent');
    expect(await run('CREATE INDEX i ON events (at);')).not.toContain('create-index-not-concurrent');
    expect(await run('CREATE INDEX i ON ONLY events (at);')).toEqual([]);
    expect(await run('CREATE INDEX i ON orders (at);')).toContain('create-index-not-concurrent');
    // snapshot without the flag means unknown: the normal finding stays
    expect(await run('CREATE INDEX i ON legacy (at);')).toContain('create-index-not-concurrent');
    expect(await run('CREATE INDEX i ON ONLY orders (at);')).toContain('create-index-not-concurrent');
    expect(await run('CREATE INDEX i ON ONLY legacy (at);')).toContain('create-index-not-concurrent');
  });

  it('the not-concurrent recipe carries the partitioned-parent warning when partitioning is unknown', async () => {
    const checks = await checksFor('CREATE INDEX idx_users_email ON users (email);\n');
    const hit = checks.find((c) => c.ruleId === 'create-index-not-concurrent');
    expect(hit!.safeRewrite!.steps.join('\n')).toContain('ON ONLY parent');
  });

  it('--fix output carries a partitioned caveat and the LSP path sees the same context', async () => {
    const [file] = await writeTemp([HEADER + 'CREATE INDEX idx_users_email ON users (email);\n']);
    const before = await analyze([file], config);
    const report = await applyFixesToFile(file, before[0], config, { split: false });
    expect(report.tier1.find((f) => f.ruleId === 'create-index-not-concurrent')?.caveat).toContain('partitioned');

    const lsp = await analyzeText({
      content: HEADER + PARTITIONED + 'INSERT INTO events VALUES (1, now());\nCREATE INDEX idx_events_at ON events (at);\n',
      filePath: 'm.sql',
      config,
    });
    expect(lsp.checks.map((c) => c.ruleId)).toContain('create-index-partitioned-parent');
    expect(lsp.checks.map((c) => c.ruleId)).not.toContain('create-index-not-concurrent');
  });
});
