import { describe, it, expect } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { analyze } from '../src/analyzer.js';
import { analyzeText } from '../src/lsp/analyze-text.js';
import { RiskLevel, LockMode } from '../src/types.js';
import type { PgfenceConfig } from '../src/types.js';

const RULE = 'lock-held-across-long-operation';

const baseConfig: PgfenceConfig = {
  format: 'sql',
  output: 'cli',
  minPostgresVersion: 14,
  maxAllowedRisk: RiskLevel.HIGH,
  requireLockTimeout: false,
  requireStatementTimeout: false,
};

async function run(
  content: string,
  options: {
    fileName?: string;
    format?: PgfenceConfig['format'];
    config?: Partial<PgfenceConfig>;
    /** Extra files to create, relative to the temp directory. */
    files?: Record<string, string>;
  } = {},
): Promise<Awaited<ReturnType<typeof analyze>>[number]> {
  const dir = await mkdtemp(path.join(tmpdir(), 'pgfence-lock-held-'));
  const file = path.join(dir, options.fileName ?? 'migration.sql');
  for (const [relative, text] of Object.entries(options.files ?? {})) {
    const target = path.join(dir, relative);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, text, 'utf8');
  }
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, content, 'utf8');
  try {
    const [result] = await analyze([file], { ...baseConfig, format: options.format ?? 'sql', ...options.config });
    return result;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function prismaPackage(range: string, field = 'devDependencies', name = 'prisma'): Record<string, string> {
  return { 'package.json': JSON.stringify({ name: 'app', [field]: { [name]: range } }) };
}

const findings = (result: Awaited<ReturnType<typeof run>>) => result.checks.filter((c) => c.ruleId === RULE);

// Reduced from linkwarden 20261012205352_add_collection_order_to_link/migration.sql:
// a fast-default ADD COLUMN (reported LOW "lock is brief"), then a DO-block backfill and
// a CREATE INDEX, all inside the single implicit transaction Prisma runs the file in.
const LINKWARDEN = `-- AlterTable
ALTER TABLE "Link" ADD COLUMN "collectionOrder" INTEGER NOT NULL DEFAULT 0;

DO $$
BEGIN
  UPDATE "Link" SET "collectionOrder" = sub.rn
  FROM (SELECT id, ROW_NUMBER() OVER (PARTITION BY "collectionId" ORDER BY id) AS rn FROM "Link") sub
  WHERE "Link".id = sub.id;
END $$;

-- CreateIndex
CREATE INDEX "Link_collectionId_collectionOrder_idx" ON "Link"("collectionId", "collectionOrder");
`;

describe('lock-held-across-long-operation', () => {
  describe('fires', () => {
    it('Prisma: fast-default ADD COLUMN followed by a DO-block backfill and CREATE INDEX (linkwarden)', async () => {
      const result = await run(LINKWARDEN, { format: 'prisma', files: prismaPackage('^6.19.0') });
      const hits = findings(result);
      expect(hits).toHaveLength(1);
      expect(hits[0].risk).toBe(RiskLevel.HIGH);
      expect(hits[0].lockMode).toBe(LockMode.ACCESS_EXCLUSIVE);
      expect(hits[0].tableName).toBe('Link');
      expect(hits[0].message).toContain('ADD COLUMN on "Link"');
      expect(hits[0].message).toContain('ACCESS EXCLUSIVE');
      expect(hits[0].message).toContain('a DO block that modifies data');
      expect(hits[0].statement).toContain('DO $$');
      expect(hits[0].safeRewrite?.description).toContain('separate migrations');
      expect(hits[0].message).toContain('Prisma versions before 7.4 run each migration file in one transaction');
      expect(hits[0].safeRewrite?.steps.join('\n')).toContain('upgrade to Prisma 7.4+');
      // The fast-default ADD COLUMN itself is still reported as LOW.
      expect(result.checks.some((c) => c.ruleId === 'add-column-constant-default')).toBe(true);
      expect(result.maxRisk).toBe(RiskLevel.HIGH);
    });

    it('explicit BEGIN ... COMMIT in a plain SQL file', async () => {
      const result = await run(`BEGIN;
ALTER TABLE users ADD COLUMN age integer DEFAULT 0;
UPDATE users SET age = 1 WHERE age IS NULL;
COMMIT;
`);
      expect(findings(result)).toHaveLength(1);
      expect(findings(result)[0].message).toContain('UPDATE on "users"');
    });

    it('TypeORM: migrations are wrapped in a transaction by default', async () => {
      const result = await run(`import { MigrationInterface, QueryRunner } from "typeorm";
export class M1 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("ALTER TABLE users ADD COLUMN age integer DEFAULT 0");
    await queryRunner.query("UPDATE users SET age = 1 WHERE age IS NULL");
  }
  async down(queryRunner: QueryRunner): Promise<void> {}
}`, { fileName: 'migration.ts', format: 'typeorm' });
      expect(findings(result)).toHaveLength(1);
    });

    it('goose: the migration is wrapped in a transaction unless NO TRANSACTION', async () => {
      const result = await run(`-- +goose Up
ALTER TABLE users ADD COLUMN age integer DEFAULT 0;
INSERT INTO user_ages (id, age) SELECT id, age FROM users;
-- +goose Down
ALTER TABLE users DROP COLUMN age;
`);
      expect(findings(result)).toHaveLength(1);
      expect(findings(result)[0].message).toContain('INSERT ... SELECT');
    });

    it('SHARE ROW EXCLUSIVE (ADD FOREIGN KEY) held across a CREATE INDEX', async () => {
      const result = await run(`BEGIN;
ALTER TABLE orders ADD CONSTRAINT fk FOREIGN KEY (user_id) REFERENCES users(id) NOT VALID;
CREATE INDEX idx_orders_user ON orders (user_id);
COMMIT;
`);
      const hits = findings(result);
      expect(hits).toHaveLength(1);
      expect(hits[0].lockMode).toBe(LockMode.SHARE_ROW_EXCLUSIVE);
    });

    it('VALIDATE CONSTRAINT after an ACCESS EXCLUSIVE statement', async () => {
      const result = await run(`BEGIN;
ALTER TABLE orders ADD COLUMN note text;
ALTER TABLE orders VALIDATE CONSTRAINT chk;
COMMIT;
`);
      expect(findings(result)).toHaveLength(1);
      expect(findings(result)[0].message).toContain('VALIDATE CONSTRAINT on "orders"');
    });

    it('reports one finding per transaction, even with several long statements', async () => {
      const result = await run(`BEGIN;
ALTER TABLE users ADD COLUMN a integer DEFAULT 0;
ALTER TABLE accounts ADD COLUMN b integer DEFAULT 0;
UPDATE users SET a = 1;
DELETE FROM users WHERE a = 2;
CREATE INDEX idx_users_a ON users (a);
COMMIT;
`);
      const hits = findings(result);
      expect(hits).toHaveLength(1);
      expect(hits[0].message).toContain('"users"');
      expect(hits[0].message).toContain('"accounts"');
    });

    it('fires again in a second transaction of the same file', async () => {
      const result = await run(`BEGIN;
ALTER TABLE users ADD COLUMN a integer DEFAULT 0;
UPDATE users SET a = 1;
COMMIT;
BEGIN;
ALTER TABLE accounts ADD COLUMN b integer DEFAULT 0;
UPDATE accounts SET b = 1;
COMMIT;
`);
      expect(findings(result)).toHaveLength(2);
    });

    it('is available in the editor (LSP) analysis', async () => {
      const result = await analyzeText({
        content: 'BEGIN;\nALTER TABLE users ADD COLUMN a integer DEFAULT 0;\nUPDATE users SET a = 1;\nCOMMIT;\n',
        filePath: 'migrations/001.sql',
        config: baseConfig,
      });
      const index = result.checks.findIndex((c) => c.ruleId === RULE);
      expect(index).toBeGreaterThanOrEqual(0);
      expect(result.sourceRanges.length).toBe(result.checks.length);
      const range = result.sourceRanges[index];
      expect('BEGIN;\nALTER TABLE users ADD COLUMN a integer DEFAULT 0;\nUPDATE users SET a = 1;\nCOMMIT;\n'.slice(range.startOffset, range.endOffset))
        .toContain('UPDATE users');
    });
  });

  describe('Prisma: a transaction only before 7.4 (prisma-engines #5767)', () => {
    const prismaRun = (files: Record<string, string> | undefined, config?: Partial<PgfenceConfig>, sql = LINKWARDEN) =>
      run(sql, { format: 'prisma', files, config });

    it('fires for ^7.3.0, which allows a version before 7.4', async () => {
      expect(findings(await prismaRun(prismaPackage('^7.3.0')))).toHaveLength(1);
    });

    it('fires for older majors and for a dependency (not only devDependencies)', async () => {
      expect(findings(await prismaRun(prismaPackage('5.22.0', 'dependencies')))).toHaveLength(1);
      expect(findings(await prismaRun(prismaPackage('~6.1', 'dependencies', '@prisma/client')))).toHaveLength(1);
    });

    it('does not fire for ^7.4.0 or 8.x', async () => {
      expect(findings(await prismaRun(prismaPackage('^7.4.0')))).toHaveLength(0);
      expect(findings(await prismaRun(prismaPackage('7.4.0')))).toHaveLength(0);
      expect(findings(await prismaRun(prismaPackage('^8.0.0')))).toHaveLength(0);
      expect(findings(await prismaRun(prismaPackage('8.x')))).toHaveLength(0);
    });

    it('does not fire without a package.json, or with an unknown version', async () => {
      expect(findings(await prismaRun(undefined))).toHaveLength(0);
      expect(findings(await prismaRun({ 'package.json': JSON.stringify({ name: 'app' }) }))).toHaveLength(0);
      for (const range of ['latest', 'workspace:*', 'catalog:', '*', '<7.4.0']) {
        expect(findings(await prismaRun(prismaPackage(range)))).toHaveLength(0);
      }
    });

    it('falls back to @prisma/client when the prisma CLI version is not resolvable (catalog:)', async () => {
      const both = (cli: string, client: string) => ({
        'package.json': JSON.stringify({ devDependencies: { prisma: cli }, dependencies: { '@prisma/client': client } }),
      });
      expect(findings(await prismaRun(both('catalog:', '^6.0.0')))).toHaveLength(1);
      expect(findings(await prismaRun(both('catalog:', '^7.5.0')))).toHaveLength(0);
      // The CLI applies the migrations, so it wins when both resolve.
      expect(findings(await prismaRun(both('7.5.0', '^6.0.0')))).toHaveLength(0);
      expect(findings(await prismaRun(both('catalog:', 'workspace:*')))).toHaveLength(0);
    });

    it('an unparseable package.json is an unknown version, not a crash', async () => {
      expect(findings(await prismaRun({ 'package.json': '{ not json' }))).toHaveLength(0);
    });

    it('prefers the installed node_modules version over the declared range', async () => {
      const installed = (version: string) => ({
        ...prismaPackage('^7.3.0'),
        'node_modules/prisma/package.json': JSON.stringify({ name: 'prisma', version }),
      });
      expect(findings(await prismaRun(installed('7.4.1')))).toHaveLength(0);
      expect(findings(await prismaRun(installed('7.3.5')))).toHaveLength(1);
    });

    it('finds the package.json that lists Prisma above a nested prisma/ directory', async () => {
      const files = {
        ...prismaPackage('^7.3.0'),
        'prisma/package.json': JSON.stringify({ name: 'unrelated' }),
      };
      const result = await run(LINKWARDEN, { format: 'prisma', fileName: 'prisma/migrations/1_x/migration.sql', files });
      expect(findings(result)).toHaveLength(1);
    });

    it('an explicit BEGIN ... COMMIT fires regardless of the Prisma version', async () => {
      const sql = 'BEGIN;\nALTER TABLE users ADD COLUMN a integer DEFAULT 0;\nUPDATE users SET a = 1;\nCOMMIT;\n';
      expect(findings(await prismaRun(prismaPackage('^7.5.0'), undefined, sql))).toHaveLength(1);
      expect(findings(await prismaRun(undefined, undefined, sql))).toHaveLength(1);
    });

    it('the prismaVersion config override wins over package.json', async () => {
      expect(findings(await prismaRun(prismaPackage('^7.5.0'), { prismaVersion: '7.3.0' }))).toHaveLength(1);
      expect(findings(await prismaRun(prismaPackage('^7.3.0'), { prismaVersion: '7.4.0' }))).toHaveLength(0);
      expect(findings(await prismaRun(undefined, { prismaVersion: '^6.0.0' }))).toHaveLength(1);
    });

    it('gives the same answer in the editor (LSP) analysis', async () => {
      const dir = await mkdtemp(path.join(tmpdir(), 'pgfence-lock-held-lsp-'));
      try {
        await writeFile(path.join(dir, 'package.json'), JSON.stringify({ devDependencies: { prisma: '^6.0.0' } }), 'utf8');
        const lsp = (prismaVersion?: string) => analyzeText({
          content: LINKWARDEN,
          filePath: path.join(dir, 'prisma', 'migrations', '1_x', 'migration.sql'),
          config: { ...baseConfig, format: 'prisma', prismaVersion },
        });
        expect((await lsp()).checks.filter((c) => c.ruleId === RULE)).toHaveLength(1);
        expect((await lsp('7.4.0')).checks.filter((c) => c.ruleId === RULE)).toHaveLength(0);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it('Drizzle still runs the whole migration in a transaction', async () => {
      const sql = 'ALTER TABLE users ADD COLUMN a integer DEFAULT 0;\nUPDATE users SET a = 1;\n';
      expect(findings(await run(sql, { format: 'drizzle' }))).toHaveLength(1);
    });
  });

  describe('does not fire', () => {
    it('plain SQL without a transaction: the runner is unknown, each statement may autocommit', async () => {
      const result = await run(`ALTER TABLE users ADD COLUMN a integer DEFAULT 0;
UPDATE users SET a = 1;
`);
      expect(findings(result)).toHaveLength(0);
    });

    it('the lock is committed before the long statement', async () => {
      const result = await run(`BEGIN;
ALTER TABLE users ADD COLUMN a integer DEFAULT 0;
COMMIT;
UPDATE users SET a = 1;
`);
      expect(findings(result)).toHaveLength(0);
    });

    it('the long statement comes before the lock', async () => {
      const result = await run(`BEGIN;
UPDATE users SET a = 1;
ALTER TABLE users ADD COLUMN b integer DEFAULT 0;
COMMIT;
`);
      expect(findings(result)).toHaveLength(0);
    });

    it('goose NO TRANSACTION and TypeORM transaction = false run each statement on its own', async () => {
      const goose = await run(`-- +goose Up
-- +goose NO TRANSACTION
ALTER TABLE users ADD COLUMN a integer DEFAULT 0;
UPDATE users SET a = 1;
-- +goose Down
SELECT 1;
`);
      expect(findings(goose)).toHaveLength(0);

      const typeorm = await run(`import { MigrationInterface, QueryRunner } from "typeorm";
export class M1 implements MigrationInterface {
  transaction = false;
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query("ALTER TABLE users ADD COLUMN age integer DEFAULT 0");
    await queryRunner.query("UPDATE users SET age = 1 WHERE age IS NULL");
  }
  async down(queryRunner: QueryRunner): Promise<void> {}
}`, { fileName: 'migration.ts', format: 'typeorm' });
      expect(findings(typeorm)).toHaveLength(0);
    });

    it('the locked table was created in the same file', async () => {
      const result = await run(`BEGIN;
CREATE TABLE tasks (id bigint primary key, done boolean);
ALTER TABLE tasks ADD COLUMN owner_id bigint DEFAULT 0;
UPDATE tasks SET owner_id = 1;
CREATE INDEX idx_tasks_owner ON tasks (owner_id);
COMMIT;
`);
      expect(findings(result)).toHaveLength(0);
    });

    it('index build or backfill on a table created in the same file works on an empty table', async () => {
      // Typical generated migration: ALTER an existing table, then CREATE TABLE + CREATE INDEX.
      const result = await run(`BEGIN;
ALTER TABLE "CalVideoSettings" ADD COLUMN "disableRecordingForGuests" BOOLEAN NOT NULL DEFAULT false;
CREATE TABLE "VideoCallGuest" (id serial primary key, "bookingUid" text NOT NULL);
UPDATE "VideoCallGuest" SET "bookingUid" = 'x';
CREATE INDEX "VideoCallGuest_bookingUid_idx" ON "VideoCallGuest"("bookingUid");
COMMIT;
`);
      expect(findings(result)).toHaveLength(0);
    });

    it('an index on an existing table still counts after a table was created', async () => {
      const result = await run(`BEGIN;
ALTER TABLE users ADD COLUMN a integer DEFAULT 0;
CREATE TABLE fresh (id int);
CREATE INDEX idx_users_a ON users (a);
COMMIT;
`);
      expect(findings(result)).toHaveLength(1);
      expect(findings(result)[0].message).toContain('CREATE INDEX "idx_users_a" on "users"');
    });

    it('short statements after the lock: INSERT ... VALUES and idempotent DO guards', async () => {
      const result = await run(`BEGIN;
ALTER TABLE users ADD COLUMN a integer DEFAULT 0;
INSERT INTO settings (key, value) VALUES ('k', 'v');
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'mood') THEN
    CREATE TYPE mood AS ENUM ('sad', 'ok');
  END IF;
END $$;
SELECT 1;
COMMIT;
`);
      expect(findings(result)).toHaveLength(0);
    });

    it('weaker locks (CREATE INDEX, VALIDATE alone) do not count as the held lock', async () => {
      const result = await run(`BEGIN;
CREATE INDEX idx_users_a ON users (a);
ALTER TABLE users VALIDATE CONSTRAINT chk;
UPDATE users SET a = 1;
COMMIT;
`);
      expect(findings(result)).toHaveLength(0);
    });

    it('respects -- pgfence-ignore on the long statement, and rule disabling', async () => {
      const sql = `BEGIN;
ALTER TABLE users ADD COLUMN a integer DEFAULT 0;
-- pgfence-ignore: ${RULE}
UPDATE users SET a = 1;
COMMIT;
`;
      expect(findings(await run(sql))).toHaveLength(0);

      const plain = sql.replace(`-- pgfence-ignore: ${RULE}\n`, '');
      expect(findings(await run(plain))).toHaveLength(1);
      expect(findings(await run(plain, { config: { rules: { disable: [RULE] } } }))).toHaveLength(0);
    });

    it('does not make the long statement look like an ACCESS EXCLUSIVE statement to lock_timeout ordering', async () => {
      const result = await run(`SET lock_timeout = '2s';
BEGIN;
ALTER TABLE users ADD COLUMN a integer DEFAULT 0;
UPDATE users SET a = 1;
COMMIT;
`);
      expect(findings(result)).toHaveLength(1);
      expect(result.policyViolations.some((v) => v.ruleId === 'lock-timeout-after-dangerous-statement')).toBe(false);
    });
  });
});

describe('assume-in-transaction (CLI and editor agree)', () => {
  const SQL = `ALTER TABLE orders ADD COLUMN flag boolean DEFAULT false;
UPDATE orders SET flag = true WHERE created_at < now();
`;

  it('treats a plain .sql file as one transaction when assume-in-transaction is set', async () => {
    const result = await run(SQL, { config: { assumeInTransaction: true } });
    expect(findings(result)).toHaveLength(1);
  });

  it('does not assume a transaction for a plain .sql file by default', async () => {
    const result = await run(SQL);
    expect(findings(result)).toHaveLength(0);
  });
});
