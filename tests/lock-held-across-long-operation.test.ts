import { describe, it, expect } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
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
  options: { fileName?: string; format?: PgfenceConfig['format']; config?: Partial<PgfenceConfig> } = {},
): Promise<Awaited<ReturnType<typeof analyze>>[number]> {
  const dir = await mkdtemp(path.join(tmpdir(), 'pgfence-lock-held-'));
  const file = path.join(dir, options.fileName ?? 'migration.sql');
  await writeFile(file, content, 'utf8');
  try {
    const [result] = await analyze([file], { ...baseConfig, format: options.format ?? 'sql', ...options.config });
    return result;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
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
      const result = await run(LINKWARDEN, { format: 'prisma' });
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
