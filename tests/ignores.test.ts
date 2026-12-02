import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { analyze } from '../src/analyzer.js';
import { activeRules, scanFileIgnores, scanStatementIgnores } from '../src/ignores.js';
import { parseSQL } from '../src/parser.js';
import { RiskLevel } from '../src/types.js';
import type { PgfenceConfig } from '../src/types.js';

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

function scan(comment: string, today = '2026-12-01') {
  return scanStatementIgnores(comment, 0, comment, today);
}

describe('ignore comment syntax', () => {
  it('keeps the existing forms working', () => {
    expect(scan('-- pgfence-ignore')[0].rules).toEqual(['*']);
    expect(scan('-- pgfence-ignore:')[0].rules).toEqual(['*']);
    expect(scan('-- pgfence-ignore: create-index-not-concurrent')[0].rules).toEqual(['create-index-not-concurrent']);
    expect(scan('-- pgfence-ignore: a, b ,c')[0].rules).toEqual(['a', 'b', 'c']);
    expect(scan('-- pgfence: ignore a, b')[0].rules).toEqual(['a', 'b']);
  });

  it('parses a reason and an expiry after the rule list', () => {
    const [directive] = scan('-- pgfence-ignore: drop-column -- reason: backfilled already, expires: 2027-01-31');
    expect(directive.rules).toEqual(['drop-column']);
    expect(directive.reason).toBe('backfilled already');
    expect(directive.expires).toBe('2027-01-31');
    expect(directive.status).toBe('active');
  });

  it('accepts the keys without the leading double dash, in either order, and a bare reason', () => {
    expect(scan('-- pgfence-ignore: a reason: tiny table')[0].reason).toBe('tiny table');
    const swapped = scan('-- pgfence-ignore: a -- expires: 2027-01-31, reason: ok then')[0];
    expect(swapped.rules).toEqual(['a']);
    expect(swapped.expires).toBe('2027-01-31');
    expect(swapped.reason).toBe('ok then');
    expect(scan('-- pgfence-ignore: a -- legacy table')[0].reason).toBe('legacy table');
  });

  it('works for a bare ignore with a reason', () => {
    const [directive] = scan('-- pgfence-ignore -- reason: generated, expires: 2027-01-31');
    expect(directive.rules).toEqual(['*']);
    expect(directive.reason).toBe('generated');
    expect(directive.expires).toBe('2027-01-31');
  });

  it('does not mistake pgfence-ignore-file for a statement ignore', () => {
    expect(scan('-- pgfence-ignore-file')).toEqual([]);
    expect(scan('-- pgfence-ignore-file: drop-table')).toEqual([]);
  });

  it('treats an ignore as active through its expiry date and expired the day after', () => {
    const comment = '-- pgfence-ignore: a -- expires: 2027-01-31';
    expect(scan(comment, '2027-01-30')[0].status).toBe('active');
    expect(scan(comment, '2027-01-31')[0].status).toBe('active');
    expect(scan(comment, '2027-02-01')[0].status).toBe('expired');
    expect(activeRules(scan(comment, '2027-02-01'))).toEqual([]);
  });

  it('refuses to read an unusable expiry as "never expires"', () => {
    for (const bad of ['soon', '2027-13-01', '2027-02-30', '31-01-2027', '2027-1-5']) {
      const [directive] = scan(`-- pgfence-ignore: a -- expires: ${bad}`);
      expect(directive.status).toBe('invalid-expiry');
      expect(activeRules([directive])).toEqual([]);
    }
  });

  it('records the line of the comment', () => {
    const sql = 'SELECT 1;\n\n-- pgfence-ignore: a\nSELECT 2;';
    const directives = scanStatementIgnores(sql.slice(11), 11, sql, '2026-12-01');
    expect(directives[0].line).toBe(3);
  });

  it('parses file-level comments in SQL, line-comment and block-comment forms', () => {
    const text = [
      '// pgfence-ignore-file: drop-table -- reason: generated, expires: 2027-01-31',
      '-- pgfence-ignore-file',
      '/* pgfence-ignore-file */',
      'SELECT 1;',
    ].join('\n');
    const directives = scanFileIgnores(text, '2026-12-01');
    expect(directives.map((d) => d.rules)).toEqual([['drop-table'], ['*'], ['*']]);
    expect(directives[0].reason).toBe('generated');
    expect(directives[0].expires).toBe('2027-01-31');
    expect(directives.every((d) => d.scope === 'file')).toBe(true);
  });

  it('attaches parsed directives to statements and exposes only live rules as ignoredRules', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2027-03-01T12:00:00Z'));
      const stmts = await parseSQL(
        '-- pgfence-ignore: a -- expires: 2027-01-31\n-- pgfence-ignore: b\nCREATE INDEX i ON t (c);',
      );
      expect(stmts[0].ignoreDirectives?.map((d) => d.status)).toEqual(['expired', 'active']);
      expect(stmts[0].ignoredRules).toEqual(['b']);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('ignore comments in analysis', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'pgfence-ignore-'));
  });

  afterEach(async () => {
    vi.useRealTimers();
    await rm(dir, { recursive: true, force: true });
  });

  async function run(sql: string, overrides: Partial<PgfenceConfig> = {}) {
    const file = path.join(dir, 'm.sql');
    await writeFile(file, sql, 'utf8');
    const [result] = await analyze([file], { ...config, ...overrides });
    return result;
  }

  it('suppresses and counts a finding covered by an ignore with a reason', async () => {
    const result = await run(
      `${TIMEOUTS}-- pgfence-ignore: create-index-not-concurrent -- reason: tiny table, expires: 2099-01-01\nCREATE INDEX i ON t (c);\n`,
    );
    expect(result.checks.find((c) => c.ruleId === 'create-index-not-concurrent')).toBeUndefined();
    expect(result.suppressed).toHaveLength(1);
    expect(result.suppressed?.[0]).toMatchObject({
      ruleId: 'create-index-not-concurrent',
      source: 'inline-ignore',
      kind: 'check',
      reason: 'tiny table',
      expires: '2099-01-01',
    });
    expect(result.ignoreDiagnostics).toBeUndefined();
  });

  it('reports an ignore that suppresses nothing, with its line', async () => {
    const result = await run(`${TIMEOUTS}-- pgfence-ignore: drop-column\nSELECT 1;\n`);
    expect(result.ignoreDiagnostics).toHaveLength(1);
    expect(result.ignoreDiagnostics?.[0]).toMatchObject({ kind: 'unused', line: 5, rules: ['drop-column'] });
    expect(result.ignoreDiagnostics?.[0].message).toContain('Unused ignore');
  });

  it('reports a misspelled rule ID as unused instead of failing silently', async () => {
    const result = await run(`${TIMEOUTS}-- pgfence-ignore: create-index-not-concurent\nCREATE INDEX i ON t (c);\n`);
    expect(result.checks.some((c) => c.ruleId === 'create-index-not-concurrent')).toBe(true);
    expect(result.ignoreDiagnostics?.[0].kind).toBe('unused');
  });

  it('does not call an ignore unused when its rule is switched off for this run', async () => {
    const sql = `${TIMEOUTS}-- pgfence-ignore: create-index-not-concurrent\nCREATE INDEX i ON t (c);\n`;
    expect((await run(sql, { rules: { disable: ['create-index-not-concurrent'] } })).ignoreDiagnostics).toBeUndefined();
    expect(
      (await run(sql, { severityOverrides: { 'create-index-not-concurrent': 'off' } })).ignoreDiagnostics,
    ).toBeUndefined();
  });

  it('stops suppressing an expired ignore, reports the finding again, and says so', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2027-02-01T00:00:00Z'));
    const result = await run(
      `${TIMEOUTS}-- pgfence-ignore: create-index-not-concurrent -- reason: tiny, expires: 2027-01-31\nCREATE INDEX i ON t (c);\n`,
    );
    expect(result.checks.some((c) => c.ruleId === 'create-index-not-concurrent')).toBe(true);
    expect(result.suppressed).toBeUndefined();
    expect(result.ignoreDiagnostics).toHaveLength(1);
    expect(result.ignoreDiagnostics?.[0].kind).toBe('expired');
    expect(result.ignoreDiagnostics?.[0].message).toContain('expired on 2027-01-31');
    expect(result.ignoreDiagnostics?.[0].message).toContain('1 finding is reported again');
  });

  it('the same ignore still works on its last day', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2027-01-31T23:59:00Z'));
    const result = await run(
      `${TIMEOUTS}-- pgfence-ignore: create-index-not-concurrent -- expires: 2027-01-31\nCREATE INDEX i ON t (c);\n`,
    );
    expect(result.checks.some((c) => c.ruleId === 'create-index-not-concurrent')).toBe(false);
    expect(result.suppressed).toHaveLength(1);
  });

  it('does not apply an ignore with an unusable expiry and says why', async () => {
    const result = await run(
      `${TIMEOUTS}-- pgfence-ignore: create-index-not-concurrent -- expires: next-quarter\nCREATE INDEX i ON t (c);\n`,
    );
    expect(result.checks.some((c) => c.ruleId === 'create-index-not-concurrent')).toBe(true);
    expect(result.ignoreDiagnostics?.[0].kind).toBe('invalid-expiry');
    expect(result.ignoreDiagnostics?.[0].message).toContain('NOT applied');
  });

  it('counts a suppressed policy violation and marks its ignore as used', async () => {
    const result = await run(
      `-- pgfence-ignore: missing-lock-timeout -- reason: runner sets it\nSET statement_timeout = '5min';\nSET application_name = 'x';\nSET idle_in_transaction_session_timeout = '30s';\nSELECT 1;\n`,
    );
    expect(result.policyViolations.some((v) => v.ruleId === 'missing-lock-timeout')).toBe(false);
    expect(result.suppressed).toMatchObject([{ ruleId: 'missing-lock-timeout', kind: 'policy', source: 'inline-ignore', reason: 'runner sets it' }]);
    expect(result.ignoreDiagnostics).toBeUndefined();
  });

  it('reports an ignore for a file-level policy that is not actually missing', async () => {
    const result = await run(`-- pgfence-ignore: missing-lock-timeout\n${TIMEOUTS}SELECT 1;\n`);
    expect(result.ignoreDiagnostics?.[0].kind).toBe('unused');
  });

  it('does not count an ignore as used when the table is new and the finding was never reported', async () => {
    const result = await run(
      `${TIMEOUTS}CREATE TABLE t (id int);\n-- pgfence-ignore: create-index-not-concurrent\nCREATE INDEX i ON t (id);\n`,
    );
    expect(result.suppressed).toBeUndefined();
    expect(result.ignoreDiagnostics?.[0].kind).toBe('unused');
  });

  describe('file-level ignore', () => {
    const sql = (header: string) =>
      `${header}\n${TIMEOUTS}CREATE INDEX i ON t (c);\nDROP TABLE old;\n`;

    it('suppresses everything for the file when bare, and counts it', async () => {
      const result = await run(sql('-- pgfence-ignore-file -- reason: generated by the ORM'));
      expect(result.checks).toHaveLength(0);
      expect(result.suppressed?.length).toBeGreaterThan(0);
      expect(result.suppressed?.every((s) => s.source === 'file-ignore')).toBe(true);
      expect(result.suppressed?.[0].reason).toBe('generated by the ORM');
      expect(result.ignoreDiagnostics).toBeUndefined();
    });

    it('suppresses only the named rules', async () => {
      const result = await run(sql('-- pgfence-ignore-file: create-index-not-concurrent'));
      expect(result.checks.some((c) => c.ruleId === 'create-index-not-concurrent')).toBe(false);
      expect(result.checks.some((c) => c.ruleId === 'drop-table')).toBe(true);
    });

    it('also suppresses file-level policy violations by name', async () => {
      const result = await run('-- pgfence-ignore-file: missing-lock-timeout\nSELECT 1;\n');
      expect(result.policyViolations.some((v) => v.ruleId === 'missing-lock-timeout')).toBe(false);
      expect(result.policyViolations.some((v) => v.ruleId === 'missing-statement-timeout')).toBe(true);
    });

    it('stops applying when expired and reports it', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2027-02-01T00:00:00Z'));
      const result = await run(sql('-- pgfence-ignore-file -- expires: 2027-01-31'));
      expect(result.checks.length).toBeGreaterThan(0);
      expect(result.suppressed).toBeUndefined();
      expect(result.ignoreDiagnostics?.[0]).toMatchObject({ kind: 'expired', scope: 'file' });
    });

    it('reports a file-level ignore that suppressed nothing', async () => {
      const result = await run('-- pgfence-ignore-file: drop-column\nSELECT 1;\n');
      expect(result.ignoreDiagnostics?.[0]).toMatchObject({ kind: 'unused', scope: 'file' });
    });

    it('never hides statements that could not be analyzed', async () => {
      const result = await run(
        `-- pgfence-ignore-file\n${TIMEOUTS}DO $$ BEGIN EXECUTE 'DROP TABLE x'; END $$;\n`,
      );
      expect(result.extractionWarnings?.some((w) => w.unanalyzable)).toBe(true);
    });
  });
});
