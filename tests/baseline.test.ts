import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { analyze } from '../src/analyzer.js';
import {
  buildBaselineEntries,
  findStaleBaselineEntries,
  loadBaselineFile,
  writeBaselineFile,
} from '../src/baseline.js';
import { fingerprintFindings, normalizeFindingPath, normalizeStatementText } from '../src/fingerprint.js';
import { buildGovernanceSummary, formatGovernanceLines } from '../src/governance.js';
import { RiskLevel } from '../src/types.js';
import type { AnalysisResult, PgfenceConfig } from '../src/types.js';

const config: PgfenceConfig = {
  format: 'sql',
  output: 'cli',
  minPostgresVersion: 14,
  maxAllowedRisk: RiskLevel.HIGH,
  requireLockTimeout: true,
  requireStatementTimeout: true,
};

const TIMEOUTS = `SET lock_timeout = '2s';
SET statement_timeout = '5min';
SET application_name = 'x';
SET idle_in_transaction_session_timeout = '30s';
`;

describe('fingerprints', () => {
  it('normalizes whitespace, comments, case and the trailing semicolon', () => {
    const a = normalizeStatementText('CREATE  INDEX idx ON Users (Email);');
    const b = normalizeStatementText('-- header\ncreate index idx\n  on users (email) /* tail */ ;\n');
    expect(a).toBe('create index idx on users (email)');
    expect(b).toBe(a);
  });

  it('keeps string literals, quoted identifiers and dollar-quoted bodies verbatim', () => {
    expect(normalizeStatementText(`UPDATE t SET c = 'It''s  --  A';`)).toBe(`update t set c = 'It''s  --  A'`);
    expect(normalizeStatementText('ALTER TABLE "My  Table" DROP COLUMN x')).toBe('alter table "My  Table" drop column x');
    expect(normalizeStatementText('SELECT $fn$ -- not a comment  $fn$')).toBe('select $fn$ -- not a comment  $fn$');
    expect(normalizeStatementText(`SELECT 'a'`)).not.toBe(normalizeStatementText(`SELECT 'A'`));
  });

  it('strips nested block comments', () => {
    expect(normalizeStatementText('SELECT /* a /* b */ c */ 1')).toBe('select 1');
  });

  it('gives the same fingerprint when only comments, whitespace and position change', () => {
    const [before] = fingerprintFindings('m/001.sql', [{ ruleId: 'r', statement: 'DROP TABLE t' }], '/p');
    const [after] = fingerprintFindings('m/001.sql', [{ ruleId: 'r', statement: '-- note\n  drop   table t;' }], '/p');
    expect(after.fingerprint).toBe(before.fingerprint);
  });

  it('changes when the rule, the file, or the statement changes', () => {
    const base = fingerprintFindings('m/001.sql', [{ ruleId: 'r', statement: 'DROP TABLE t' }], '/p')[0].fingerprint;
    expect(fingerprintFindings('m/001.sql', [{ ruleId: 'other', statement: 'DROP TABLE t' }], '/p')[0].fingerprint).not.toBe(base);
    expect(fingerprintFindings('m/002.sql', [{ ruleId: 'r', statement: 'DROP TABLE t' }], '/p')[0].fingerprint).not.toBe(base);
    expect(fingerprintFindings('m/001.sql', [{ ruleId: 'r', statement: 'DROP TABLE u' }], '/p')[0].fingerprint).not.toBe(base);
  });

  it('numbers identical findings in one file so copies stay distinct', () => {
    const twice = fingerprintFindings(
      'a.sql',
      [
        { ruleId: 'r', statement: 'DROP TABLE t' },
        { ruleId: 'r', statement: 'DROP TABLE t' },
        { ruleId: 'r', statement: 'DROP TABLE u' },
      ],
      '/p',
    );
    expect(twice.map((entry) => entry.occurrence)).toEqual([1, 2, 1]);
    expect(new Set(twice.map((entry) => entry.fingerprint)).size).toBe(3);
  });

  it('is independent of the working directory: paths are relative to the base directory', () => {
    expect(normalizeFindingPath('/repo/migrations/001.sql', '/repo')).toBe('migrations/001.sql');
    expect(normalizeFindingPath('/repo/migrations/001.sql', '/repo/migrations')).toBe('001.sql');
  });
});

describe('baseline workflow', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'pgfence-baseline-'));
    await mkdir(path.join(dir, 'migrations'));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const file = (name: string) => path.join(dir, 'migrations', name);
  const baselinePath = () => path.join(dir, 'pgfence-baseline.json');

  async function recordBaseline(files: string[]): Promise<number> {
    const results = await analyze(files, config);
    return writeBaselineFile(baselinePath(), results);
  }

  async function analyzeWithBaseline(files: string[]): Promise<AnalysisResult[]> {
    const baseline = await loadBaselineFile(baselinePath(), dir);
    return analyze(files, { ...config, baseline });
  }

  it('suppresses recorded findings and reports new ones', async () => {
    await writeFile(file('001.sql'), `${TIMEOUTS}CREATE INDEX i ON t (c);\n`, 'utf8');
    expect(await recordBaseline([file('001.sql')])).toBeGreaterThan(0);

    const unchanged = await analyzeWithBaseline([file('001.sql')]);
    expect(unchanged[0].checks).toHaveLength(0);
    expect(unchanged[0].maxRisk).toBe(RiskLevel.SAFE);
    expect(unchanged[0].suppressed?.every((s) => s.source === 'baseline' && s.fingerprint)).toBe(true);

    await writeFile(file('001.sql'), `${TIMEOUTS}CREATE INDEX i ON t (c);\nDROP TABLE old;\n`, 'utf8');
    const changed = await analyzeWithBaseline([file('001.sql')]);
    expect(changed[0].checks.map((c) => c.ruleId)).toContain('drop-table');
    expect(changed[0].checks.map((c) => c.ruleId)).not.toContain('create-index-not-concurrent');
  });

  it('survives lines moving, comment edits and reformatting', async () => {
    await writeFile(file('001.sql'), `${TIMEOUTS}CREATE INDEX i ON t (c);\nDROP TABLE old;\n`, 'utf8');
    await recordBaseline([file('001.sql')]);

    await writeFile(
      file('001.sql'),
      `-- reviewed 2026\n\n${TIMEOUTS}\n\n-- the index\ncreate   index i on t (c);\n\n\nDROP TABLE   old;\n`,
      'utf8',
    );
    const [result] = await analyzeWithBaseline([file('001.sql')]);
    expect(result.checks).toHaveLength(0);
    expect(result.policyViolations).toHaveLength(0);
  });

  it('treats an edited statement as a new finding', async () => {
    await writeFile(file('001.sql'), `${TIMEOUTS}DROP TABLE old;\n`, 'utf8');
    await recordBaseline([file('001.sql')]);
    await writeFile(file('001.sql'), `${TIMEOUTS}DROP TABLE older;\n`, 'utf8');
    const [result] = await analyzeWithBaseline([file('001.sql')]);
    expect(result.checks.some((c) => c.ruleId === 'drop-table')).toBe(true);
  });

  it('treats a second identical statement as new (occurrence index)', async () => {
    await writeFile(file('001.sql'), `${TIMEOUTS}DROP TABLE old;\n`, 'utf8');
    await recordBaseline([file('001.sql')]);
    await writeFile(file('001.sql'), `${TIMEOUTS}DROP TABLE old;\nDROP TABLE old;\n`, 'utf8');
    const [result] = await analyzeWithBaseline([file('001.sql')]);
    expect(result.checks.filter((c) => c.ruleId === 'drop-table')).toHaveLength(1);
  });

  it('does not suppress the same statement in a different file', async () => {
    await writeFile(file('001.sql'), `${TIMEOUTS}DROP TABLE old;\n`, 'utf8');
    await writeFile(file('002.sql'), `${TIMEOUTS}DROP TABLE old;\n`, 'utf8');
    await recordBaseline([file('001.sql')]);
    const results = await analyzeWithBaseline([file('001.sql'), file('002.sql')]);
    expect(results[0].checks.some((c) => c.ruleId === 'drop-table')).toBe(false);
    expect(results[1].checks.some((c) => c.ruleId === 'drop-table')).toBe(true);
  });

  it('baselines policy violations, so a legacy file with no timeouts can be adopted', async () => {
    await writeFile(file('001.sql'), 'SELECT 1;\n', 'utf8');
    await recordBaseline([file('001.sql')]);
    const [result] = await analyzeWithBaseline([file('001.sql')]);
    expect(result.policyViolations).toHaveLength(0);
    expect(result.suppressed?.some((s) => s.kind === 'policy' && s.ruleId === 'missing-lock-timeout')).toBe(true);

    await writeFile(file('002.sql'), 'SELECT 2;\n', 'utf8');
    const results = await analyzeWithBaseline([file('001.sql'), file('002.sql')]);
    expect(results[1].policyViolations.some((v) => v.ruleId === 'missing-lock-timeout')).toBe(true);
  });

  it('lists entries that no longer match, only for files that were analyzed', async () => {
    await writeFile(file('001.sql'), `${TIMEOUTS}DROP TABLE old;\n`, 'utf8');
    await writeFile(file('002.sql'), `${TIMEOUTS}DROP TABLE older;\n`, 'utf8');
    await recordBaseline([file('001.sql'), file('002.sql')]);

    // 001 is fixed; 002 is not part of this run at all.
    await writeFile(file('001.sql'), `${TIMEOUTS}SELECT 1;\n`, 'utf8');
    const baseline = await loadBaselineFile(baselinePath(), dir);
    const results = await analyze([file('001.sql')], { ...config, baseline });
    const stale = findStaleBaselineEntries(baseline, results);
    expect(stale.map((entry) => `${entry.ruleId} ${entry.file}`)).toEqual(expect.arrayContaining(['drop-table migrations/001.sql']));
    expect(stale.every((entry) => entry.file === 'migrations/001.sql')).toBe(true);

    const summary = buildGovernanceSummary(results, { ...config, baseline });
    expect(summary.baseline?.stale.length).toBe(stale.length);
    expect(formatGovernanceLines(summary).join('\n')).toContain('no longer match');
  });

  it('writes deterministic output and records no timestamps', async () => {
    await writeFile(file('001.sql'), `${TIMEOUTS}DROP TABLE old;\nCREATE INDEX i ON t (c);\n`, 'utf8');
    await recordBaseline([file('001.sql')]);
    const first = await readFile(baselinePath(), 'utf8');
    await recordBaseline([file('001.sql')]);
    expect(await readFile(baselinePath(), 'utf8')).toBe(first);
    const parsed = JSON.parse(first) as { version: number; entries: Array<{ file: string }> };
    expect(parsed.version).toBe(1);
    expect(parsed.entries.every((entry) => entry.file === 'migrations/001.sql')).toBe(true);
    expect(first).not.toMatch(/generated|timestamp|\d{4}-\d{2}-\d{2}T/);
  });

  it('never suppresses a statement that could not be analyzed', async () => {
    await writeFile(
      file('001.sql'),
      `${TIMEOUTS}DO $$ BEGIN EXECUTE 'DROP TABLE x'; END $$;\n`,
      'utf8',
    );
    await recordBaseline([file('001.sql')]);
    const [result] = await analyzeWithBaseline([file('001.sql')]);
    expect(result.extractionWarnings?.some((w) => w.unanalyzable)).toBe(true);
  });

  it('rejects a missing, unparseable or wrong-version baseline with a fix in the message', async () => {
    await expect(loadBaselineFile(path.join(dir, 'nope.json'), dir)).rejects.toThrow('--write-baseline');
    await writeFile(baselinePath(), 'not json', 'utf8');
    await expect(loadBaselineFile(baselinePath(), dir)).rejects.toThrow('not valid JSON');
    await writeFile(baselinePath(), JSON.stringify({ version: 99, entries: [] }), 'utf8');
    await expect(loadBaselineFile(baselinePath(), dir)).rejects.toThrow('unsupported format');
    await writeFile(baselinePath(), JSON.stringify({ version: 1, entries: [{ nope: true }] }), 'utf8');
    await expect(loadBaselineFile(baselinePath(), dir)).rejects.toThrow('malformed');
  });

  it('builds entries sorted by file and rule', async () => {
    await writeFile(file('002.sql'), `${TIMEOUTS}DROP TABLE b;\n`, 'utf8');
    await writeFile(file('001.sql'), `${TIMEOUTS}DROP TABLE a;\n`, 'utf8');
    const results = await analyze([file('002.sql'), file('001.sql')], config);
    const files = buildBaselineEntries(results, dir).map((entry) => entry.file);
    expect(files).toEqual([...files].sort());
  });
});
