import { describe, it, expect, afterAll } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { analyze } from '../src/analyzer.js';
import { analyzeText } from '../src/lsp/analyze-text.js';
import { findStatementExtent, normalizeStatementText } from '../src/sql-scan.js';
import { reportJSON, JSON_SCHEMA_VERSION } from '../src/reporters/json.js';
import { reportSARIF } from '../src/reporters/sarif.js';
import { reportGitLab } from '../src/reporters/gitlab.js';
import { RULE_CATALOG, docsUrlForRule } from '../src/rule-catalog.js';
import { RiskLevel } from '../src/types.js';
import type { AnalysisResult, PgfenceConfig } from '../src/types.js';

const config: PgfenceConfig = {
  format: 'auto',
  output: 'cli',
  minPostgresVersion: 14,
  maxAllowedRisk: RiskLevel.HIGH,
  requireLockTimeout: false,
  requireStatementTimeout: false,
};

const dirs: string[] = [];
// One directory for the whole file: fingerprints include the path, so runs that are
// meant to be compared must analyze the same path.
let sharedDir: string | undefined;

async function analyzeSource(fileName: string, content: string): Promise<AnalysisResult[]> {
  if (!sharedDir) {
    sharedDir = await mkdtemp(path.join(tmpdir(), 'pgfence-loc-'));
    dirs.push(sharedDir);
  }
  const dir = sharedDir;
  const file = path.join(dir, fileName);
  await writeFile(file, content, 'utf8');
  return analyze([file], config);
}

afterAll(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('sql-scan', () => {
  it('finds the first and last real token, skipping comments and the semicolon', () => {
    const sql = '\n-- note\n/* block */  SELECT 1 ; -- trailing\n';
    const extent = findStatementExtent(sql);
    expect(extent).not.toBeNull();
    expect(sql.slice(extent!.start, extent!.end)).toBe('SELECT 1');
  });

  it('does not treat comment markers inside strings or dollar quotes as comments', () => {
    const sql = "SELECT '-- not a comment', $$ /* nor this */ $$;";
    const extent = findStatementExtent(sql);
    expect(sql.slice(extent!.start, extent!.end)).toBe("SELECT '-- not a comment', $$ /* nor this */ $$");
  });

  it('returns null for comment-only input', () => {
    expect(findStatementExtent('-- nothing here\n/* or here */')).toBeNull();
  });

  it('normalises whitespace and comments but not string contents', () => {
    expect(normalizeStatementText('ALTER  TABLE\n  t -- c\n ADD COLUMN x int;')).toBe('alter table t add column x int');
    expect(normalizeStatementText("SELECT   'a   b'")).toBe("select 'a   b'");
  });
});

describe('statement locations', () => {
  it('points at the first token of each statement, not at the previous statement', async () => {
    const sql = [
      '-- header comment',                     // 1
      '',                                      // 2
      'CREATE INDEX idx_a ON t (a);',          // 3
      '',                                      // 4
      '-- explain the next one',               // 5
      '/* block */',                           // 6
      'CREATE INDEX idx_b ON t (b);',          // 7
      '',
    ].join('\n');
    const [result] = await analyzeSource('001.sql', sql);
    const lines = result.checks
      .filter((c) => c.ruleId === 'create-index-not-concurrent')
      .map((c) => c.location?.startLine);
    expect(lines).toEqual([3, 7]);
    const second = result.checks.filter((c) => c.ruleId === 'create-index-not-concurrent')[1];
    expect(second.location).toEqual({ startLine: 7, startColumn: 1, endLine: 7, endColumn: 28 });
  });

  it('reports a multi-line statement with its end line', async () => {
    const sql = 'SELECT 1;\n\nCREATE INDEX idx\n  ON t (a);\n';
    const [result] = await analyzeSource('002.sql', sql);
    const check = result.checks.find((c) => c.ruleId === 'create-index-not-concurrent');
    expect(check?.location).toMatchObject({ startLine: 3, startColumn: 1, endLine: 4 });
  });

  it('reports an unanalyzable DO block on its own first line (coverage lines)', async () => {
    const sql = [
      'SELECT 1;',                             // 1
      '',                                      // 2
      '-- run the backfill',                   // 3
      "DO $$ BEGIN PERFORM 1; END $$;",        // 4
      '',
      'SELECT 2;',
    ].join('\n');
    const [result] = await analyzeSource('003.sql', sql);
    const warning = result.extractionWarnings?.find((w) => w.unanalyzable);
    expect(warning?.line).toBe(4);
    expect(warning?.column).toBe(0);
  });

  it('does not let a trailing comment on the previous line leak into the next statement', async () => {
    // The comment trails statement 1 on its own line, so it must not suppress
    // statement 2 (parser.ts), and statement 2 must be located on its own line.
    const sql = [
      'CREATE INDEX idx_a ON t (a); -- pgfence-ignore',
      'CREATE INDEX idx_b ON t (b);',
    ].join('\n');
    const [result] = await analyzeSource('004.sql', sql);
    const flagged = result.checks.filter((c) => c.ruleId === 'create-index-not-concurrent');
    expect(flagged.map((c) => c.location?.startLine)).toEqual([1, 2]);
  });

  it('still honours an ignore directive on the line above a statement', async () => {
    const sql = [
      'SELECT 1;',
      '-- pgfence-ignore: create-index-not-concurrent',
      'CREATE INDEX idx_a ON t (a);',
      'CREATE INDEX idx_b ON t (b);',
    ].join('\n');
    const [result] = await analyzeSource('004b.sql', sql);
    const flagged = result.checks.filter((c) => c.ruleId === 'create-index-not-concurrent');
    expect(flagged.map((c) => c.location?.startLine)).toEqual([4]);
  });

  it('locates statement-level policy violations', async () => {
    const sql = 'BEGIN;\nCREATE INDEX CONCURRENTLY idx ON t (a);\nCOMMIT;\n';
    const [result] = await analyzeSource('005.sql', sql);
    const violation = result.policyViolations.find((v) => v.ruleId === 'concurrent-in-transaction');
    expect(violation?.location?.startLine).toBe(2);
    expect(violation?.statement).toContain('CREATE INDEX CONCURRENTLY');
  });

  it('maps TypeORM queries to the line of the query call in the original file', async () => {
    const source = [
      "import { MigrationInterface, QueryRunner } from 'typeorm';",   // 1
      '',                                                              // 2
      'export class AddIdx1 implements MigrationInterface {',          // 3
      '  public async up(queryRunner: QueryRunner): Promise<void> {',  // 4
      "    await queryRunner.query('SELECT 1');",                      // 5
      '    await queryRunner.query(`',                                 // 6
      '      CREATE INDEX idx_a ON t (a)',                             // 7
      '    `);',                                                       // 8
      '  }',
      '  public async down(queryRunner: QueryRunner): Promise<void> {}',
      '}',
      '',
    ].join('\n');
    const [result] = await analyzeSource('1700000000000-AddIdx.ts', source);
    const check = result.checks.find((c) => c.ruleId === 'create-index-not-concurrent');
    // The template literal is a plain string, so the position is exact: line 7, not 6.
    expect(check?.location).toMatchObject({ startLine: 7, startColumn: 7, endLine: 7 });
  });

  it('agrees with the editor: LSP ranges and CLI locations come from one mapping', async () => {
    const sql = 'SELECT 1;\n\n-- c\nCREATE INDEX idx_a ON t (a);\n';
    const analysis = await analyzeText({ content: sql, filePath: 'x.sql', config });
    const check = analysis.checks.find((c) => c.ruleId === 'create-index-not-concurrent');
    expect(check?.location?.startLine).toBe(4);
    expect(analysis.sourceRanges).toHaveLength(analysis.checks.length);
  });
});

describe('fingerprints', () => {
  const base = 'CREATE INDEX idx_a ON t (a);\nALTER TABLE t DROP COLUMN c;\n';

  async function fingerprintsFor(fileName: string, sql: string): Promise<Record<string, string[]>> {
    const results = await analyzeSource(fileName, sql);
    const parsed = JSON.parse(reportJSON(results)) as {
      results: Array<{ checks: Array<{ ruleId: string; fingerprint: string }> }>;
    };
    const byRule: Record<string, string[]> = {};
    for (const check of parsed.results[0].checks) {
      (byRule[check.ruleId] ??= []).push(check.fingerprint);
    }
    return byRule;
  }

  it('is stable when unrelated lines move, re-indent or are re-commented', async () => {
    const before = await fingerprintsFor('m.sql', base);
    const after = await fingerprintsFor(
      'm.sql',
      `-- a new header\n\nSELECT 1;\n\n  CREATE   INDEX idx_a\n    ON t (a); -- why\nALTER TABLE t DROP COLUMN c;\n`,
    );
    expect(after['create-index-not-concurrent']).toEqual(before['create-index-not-concurrent']);
    expect(after['drop-column']).toEqual(before['drop-column']);
  });

  it('changes when the statement or the file changes', async () => {
    const before = await fingerprintsFor('m.sql', base);
    const edited = await fingerprintsFor('m.sql', 'CREATE INDEX idx_b ON t (a);\n');
    expect(edited['create-index-not-concurrent']).not.toEqual(before['create-index-not-concurrent']);
    const otherFile = await fingerprintsFor('other.sql', base);
    expect(otherFile['drop-column']).not.toEqual(before['drop-column']);
  });

  it('keeps identical repeated statements distinct', async () => {
    const twice = await fingerprintsFor('m.sql', 'CREATE INDEX idx_a ON t (a);\nCREATE INDEX idx_a ON t (a);\n');
    const fps = twice['create-index-not-concurrent'];
    expect(fps).toHaveLength(2);
    expect(new Set(fps).size).toBe(2);
  });

  it('agrees across JSON, SARIF and GitLab for the same finding', async () => {
    const results = await analyzeSource('m.sql', base);
    const json = JSON.parse(reportJSON(results)) as { results: Array<{ checks: Array<{ ruleId: string; fingerprint: string }> }> };
    const sarif = JSON.parse(reportSARIF(results)) as {
      runs: Array<{ results: Array<{ ruleId: string; partialFingerprints: Record<string, string> }> }>;
    };
    const gitlab = JSON.parse(reportGitLab(results)) as Array<{ check_name: string; fingerprint: string }>;

    const jsonFp = json.results[0].checks.find((c) => c.ruleId === 'drop-column')!.fingerprint;
    const sarifFp = sarif.runs[0].results.find((r) => r.ruleId === 'drop-column')!.partialFingerprints['pgfence/v1'];
    const gitlabFp = gitlab.find((v) => v.check_name === 'drop-column')!.fingerprint;
    expect(sarifFp).toBe(jsonFp);
    expect(gitlabFp).toBe(jsonFp);
  });
});

describe('machine output enrichment', () => {
  it('bumps the JSON schema version and adds docsUrl, fingerprint and location', async () => {
    const results = await analyzeSource('m.sql', '\nCREATE INDEX idx_a ON t (a);\n');
    const parsed = JSON.parse(reportJSON(results)) as {
      version: string;
      results: Array<{ checks: Array<Record<string, unknown>> }>;
    };
    expect(parsed.version).toBe(JSON_SCHEMA_VERSION);
    expect(JSON_SCHEMA_VERSION).toBe('1.2');
    const check = parsed.results[0].checks[0];
    expect(check.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(check.docsUrl).toBe('https://pgfence.com/docs/checks/lock-safety/#create-index-not-concurrent');
    expect(check.location).toMatchObject({ startLine: 2, startColumn: 1 });
    // Existing fields are untouched.
    expect(check.ruleId).toBe('create-index-not-concurrent');
    expect(check.statement).toBeDefined();
  });

  it('emits SARIF regions and full rule metadata', async () => {
    const results = await analyzeSource('m.sql', '\n\nCREATE INDEX idx_a ON t (a);\n');
    const sarif = JSON.parse(reportSARIF(results)) as {
      runs: Array<{
        columnKind: string;
        tool: { driver: { rules: Array<Record<string, unknown>> } };
        results: Array<{ ruleId: string; locations: Array<{ physicalLocation: { region?: Record<string, number> } }> }>;
      }>;
    };
    const run = sarif.runs[0];
    expect(run.columnKind).toBe('utf16CodeUnits');
    const finding = run.results.find((r) => r.ruleId === 'create-index-not-concurrent')!;
    expect(finding.locations[0].physicalLocation.region).toEqual({
      startLine: 3,
      startColumn: 1,
      endLine: 3,
      endColumn: 28,
    });
    const rule = run.tool.driver.rules.find((r) => r.id === 'create-index-not-concurrent')!;
    expect(rule.helpUri).toBe('https://pgfence.com/docs/checks/lock-safety/#create-index-not-concurrent');
    expect(rule.shortDescription).toEqual({ text: 'CREATE INDEX without CONCURRENTLY' });
    expect((rule.fullDescription as { text: string }).text.length).toBeGreaterThan(20);
    expect(rule.defaultConfiguration).toEqual({ level: 'warning' });
    expect(rule.properties).toEqual({ tags: ['postgres', 'migration', 'lock-safety'] });
  });

  it('uses the policy page for policy rules and never links extraction warnings to a missing page', async () => {
    const results = await analyzeSource('m.sql', 'CREATE INDEX idx_a ON t (a);\n');
    const sarif = JSON.parse(reportSARIF(results)) as {
      runs: Array<{ tool: { driver: { rules: Array<{ id: string; helpUri?: string }> } } }>;
    };
    const policy = sarif.runs[0].tool.driver.rules.find((r) => r.id === 'policy-missing-lock-timeout');
    if (policy) expect(policy.helpUri).toBe('https://pgfence.com/docs/checks/policy/#missing-lock-timeout');
    for (const rule of sarif.runs[0].tool.driver.rules) {
      expect(rule.helpUri ?? '').not.toContain('/docs/checks/unknowns');
    }
  });

  it('reports GitLab lines from the statement location', async () => {
    const results = await analyzeSource('m.sql', '\n\nCREATE INDEX idx_a ON t (a);\n');
    const gitlab = JSON.parse(reportGitLab(results)) as Array<{ check_name: string; location: { lines: { begin: number } } }>;
    const entry = gitlab.find((v) => v.check_name === 'create-index-not-concurrent');
    expect(entry?.location.lines.begin).toBe(3);
  });
});

describe('rule catalog', () => {
  it('only points at the three category pages that exist on pgfence.com', () => {
    for (const id of Object.keys(RULE_CATALOG)) {
      const url = docsUrlForRule(id);
      expect(url).toMatch(
        /^https:\/\/pgfence\.com\/docs\/checks\/(lock-safety|data-types|policy)\/#[a-z0-9-]+$/,
      );
    }
  });

  it('gives plugin rules no pgfence.com URL and unknown built-ins a page without a fragment', () => {
    expect(docsUrlForRule('plugin:acme/no-foo')).toBeUndefined();
    expect(docsUrlForRule('some-future-rule')).toBe('https://pgfence.com/docs/checks/lock-safety/');
  });

  it('has no em dashes and no empty text', () => {
    for (const [id, meta] of Object.entries(RULE_CATALOG)) {
      expect(meta.title.length, id).toBeGreaterThan(0);
      expect(meta.description.length, id).toBeGreaterThan(0);
      expect(meta.title + meta.description, id).not.toContain(String.fromCharCode(0x2014));
    }
  });
});
