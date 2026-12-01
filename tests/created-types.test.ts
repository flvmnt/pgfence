import { describe, it, expect } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { analyze } from '../src/analyzer.js';
import { analyzeText } from '../src/lsp/analyze-text.js';
import { RiskLevel } from '../src/types.js';
import type { PgfenceConfig } from '../src/types.js';

const config: PgfenceConfig = {
  format: 'sql',
  output: 'cli',
  minPostgresVersion: 14,
  maxAllowedRisk: RiskLevel.HIGH,
  requireLockTimeout: false,
  requireStatementTimeout: false,
};

async function analyzeFiles(contents: string[]): Promise<Awaited<ReturnType<typeof analyze>>> {
  const dir = await mkdtemp(path.join(tmpdir(), 'pgfence-created-types-'));
  try {
    const files: string[] = [];
    for (const [index, content] of contents.entries()) {
      const file = path.join(dir, `00${index + 1}_migration.sql`);
      await writeFile(file, content, 'utf8');
      files.push(file);
    }
    return await analyze(files, config);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const unresolved = (rules: string[]): boolean => rules.includes('add-column-unresolved-custom-type');

describe('custom types created in the same migration resolve', () => {
  // Reduced from papermark 20260707000000_add_root_item_access_defaults.
  it('enum created earlier in the same file is not an unresolved custom type', async () => {
    const [result] = await analyzeFiles([`
CREATE TYPE "ItemAccess" AS ENUM ('NONE', 'VIEW');
ALTER TABLE "Link" ADD COLUMN "rootAccess" "ItemAccess" NOT NULL DEFAULT 'VIEW';
`]);
    expect(unresolved(result.checks.map((c) => c.ruleId))).toBe(false);
  });

  it('schema-qualified enum resolves for qualified and bare references', async () => {
    const [result] = await analyzeFiles([`
CREATE TYPE public.mood AS ENUM ('sad', 'ok');
ALTER TABLE a ADD COLUMN m public.mood;
ALTER TABLE b ADD COLUMN m mood;
`]);
    expect(unresolved(result.checks.map((c) => c.ruleId))).toBe(false);
  });

  it('composite, range and unconstrained domain types resolve', async () => {
    const [result] = await analyzeFiles([`
CREATE TYPE pair AS (a int, b int);
CREATE TYPE floatrange AS RANGE (subtype = float8);
CREATE DOMAIN positive_int AS integer;
ALTER TABLE t ADD COLUMN p pair;
ALTER TABLE t ADD COLUMN r floatrange;
ALTER TABLE t ADD COLUMN d positive_int;
`]);
    expect(unresolved(result.checks.map((c) => c.ruleId))).toBe(false);
  });

  it('a type created in an earlier file of the batch resolves in a later file', async () => {
    const results = await analyzeFiles([
      "CREATE TYPE status AS ENUM ('a', 'b');\n",
      'ALTER TABLE t ADD COLUMN s status;\n',
    ]);
    expect(unresolved(results[1].checks.map((c) => c.ruleId))).toBe(false);
  });

  it('still reports a type that is not created anywhere', async () => {
    const [result] = await analyzeFiles([`
CREATE TYPE status AS ENUM ('a', 'b');
ALTER TABLE t ADD COLUMN s other_type;
`]);
    expect(unresolved(result.checks.map((c) => c.ruleId))).toBe(true);
  });

  it('does not let a same-named type in a different schema count as resolved only by accident', async () => {
    const [result] = await analyzeFiles([`
CREATE TYPE one.status AS ENUM ('a');
ALTER TABLE t ADD COLUMN s two.unknown_status;
`]);
    expect(unresolved(result.checks.map((c) => c.ruleId))).toBe(true);
  });

  it('a constrained domain created in the same file is still flagged HIGH, not downgraded', async () => {
    const [result] = await analyzeFiles([`
CREATE DOMAIN positive_int AS integer CHECK (VALUE > 0);
ALTER TABLE t ADD COLUMN d positive_int;
`]);
    const rules = result.checks.map((c) => c.ruleId);
    expect(rules).toContain('add-column-constrained-domain');
    expect(unresolved(rules)).toBe(false);
  });

  it('a constrained domain from an earlier file of the batch is still flagged in a later file', async () => {
    const results = await analyzeFiles([
      'CREATE DOMAIN positive_int AS integer CHECK (VALUE > 0);\n',
      'ALTER TABLE t ADD COLUMN d positive_int;\n',
    ]);
    expect(results[1].checks.map((c) => c.ruleId)).toContain('add-column-constrained-domain');
  });

  it('the editor (LSP) analysis resolves same-file enums too', async () => {
    const result = await analyzeText({
      content: `CREATE TYPE "ItemAccess" AS ENUM ('NONE', 'VIEW');\nALTER TABLE "Link" ADD COLUMN "a" "ItemAccess";\n`,
      filePath: 'migrations/001.sql',
      config,
    });
    expect(unresolved(result.checks.map((c) => c.ruleId))).toBe(false);
  });
});

describe('created types are schema-aware', () => {
  it('a type created in one schema does not resolve the same bare name in another', async () => {
    const [result] = await analyzeFiles([`
CREATE TYPE app.status AS ENUM ('a', 'b');
ALTER TABLE billing.invoices ADD COLUMN s billing.status;
ALTER TABLE t ADD COLUMN s2 status;
`]);
    const unresolvedCount = result.checks.filter((c) => c.ruleId === 'add-column-unresolved-custom-type').length;
    expect(unresolvedCount).toBe(2);
  });

  it('a qualified creation resolves the same qualified name', async () => {
    const [result] = await analyzeFiles([`
CREATE TYPE app.status AS ENUM ('a', 'b');
ALTER TABLE t ADD COLUMN s app.status;
`]);
    expect(unresolved(result.checks.map((c) => c.ruleId))).toBe(false);
  });

  it('an unqualified creation resolves unqualified and public-qualified references', async () => {
    const [result] = await analyzeFiles([`
CREATE TYPE status AS ENUM ('a', 'b');
ALTER TABLE t ADD COLUMN s status;
ALTER TABLE t ADD COLUMN s2 public.status;
`]);
    expect(unresolved(result.checks.map((c) => c.ruleId))).toBe(false);
  });

  it('a public-qualified creation resolves an unqualified reference', async () => {
    const [result] = await analyzeFiles([`
CREATE TYPE public.status AS ENUM ('a', 'b');
ALTER TABLE t ADD COLUMN s status;
`]);
    expect(unresolved(result.checks.map((c) => c.ruleId))).toBe(false);
  });

  it('applies across files and in the editor', async () => {
    const results = await analyzeFiles([
      "CREATE TYPE app.status AS ENUM ('a', 'b');\n",
      'ALTER TABLE t ADD COLUMN s billing.status;\n',
    ]);
    expect(unresolved(results[1].checks.map((c) => c.ruleId))).toBe(true);
    const lsp = await analyzeText({
      content: "CREATE TYPE app.status AS ENUM ('a');\nALTER TABLE t ADD COLUMN s status;\n",
      filePath: 'migrations/001.sql',
      config,
    });
    expect(unresolved(lsp.checks.map((c) => c.ruleId))).toBe(true);
  });
});
