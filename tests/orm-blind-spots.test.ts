import { describe, expect, it } from 'vitest';
import { detectFormat } from '../src/analyzer.js';
import { extractKnexSQLFromSource } from '../src/extractors/knex.js';
import { extractKyselySQLFromSource } from '../src/extractors/kysely.js';
import { extractSequelizeSQLFromSource } from '../src/extractors/sequelize.js';
import { extractTypeORMSQLFromSource } from '../src/extractors/typeorm.js';
import { parseSQL } from '../src/parser.js';
import type { ExtractionResult } from '../src/types.js';

const typeorm = (up: string, rest = '', top = ''): Promise<ExtractionResult> => extractTypeORMSQLFromSource(
  `${top}\nexport class M implements MigrationInterface {\n${rest}\n  async up(queryRunner: QueryRunner): Promise<void> {\n${up}\n  }\n}`,
);
const knex = (up: string): Promise<ExtractionResult> => extractKnexSQLFromSource(`export async function up(knex) {\n${up}\n}`);
const sequelize = (up: string): Promise<ExtractionResult> =>
  extractSequelizeSQLFromSource(`module.exports = { async up(queryInterface, Sequelize) {\n${up}\n} };`);
const kysely = (up: string): Promise<ExtractionResult> => extractKyselySQLFromSource(`export async function up(db: Kysely<any>) {\n${up}\n}`);

const unread = (result: ExtractionResult): string[] => result.warnings.filter((w) => w.unanalyzable).map((w) => w.message);

describe('constants in builder calls', () => {
  const COLUMN_TOP = "const TABLE = 'users';\nconst COLUMN = 'age';\nconst LENGTH = 40;\nconst OLD = `${TABLE}_old`;\n";

  it('Knex: reads table names, columns, lists and lengths', async () => {
    const result = await extractKnexSQLFromSource(`${COLUMN_TOP}export async function up(knex) {
      await knex.schema.dropTable(OLD);
      await knex.schema.alterTable(TABLE, (table) => {
        table.string(COLUMN, LENGTH).defaultTo(COLUMN);
        table.index([COLUMN, 'id'], TABLE + '_idx');
        table.dropColumn(\`${'$'}{COLUMN}_2\`);
      });
    }`);
    expect(result.statements).toEqual([
      'DROP TABLE "users_old"',
      `ALTER TABLE "users" ADD COLUMN "age" varchar(40) DEFAULT 'age'`,
      'CREATE INDEX "users_idx" ON "users" ("age", "id")',
      'ALTER TABLE "users" DROP COLUMN "age_2"',
    ]);
    expect(unread(result)).toEqual([]);
  });

  it('Sequelize: reads table names, columns and options', async () => {
    const result = await extractSequelizeSQLFromSource(`${COLUMN_TOP}module.exports = { async up(queryInterface) {
      await queryInterface.removeColumn(TABLE, COLUMN);
      await queryInterface.addIndex(TABLE, [COLUMN], { name: OLD, concurrently: true });
    } };`);
    expect(result.statements).toEqual([
      'ALTER TABLE "users" DROP COLUMN "age"',
      'CREATE INDEX CONCURRENTLY "users_old" ON "users" ("age")',
    ]);
    expect(unread(result)).toEqual([]);
  });

  it.each([
    ['a value from the environment', 'const TABLE = process.env.TABLE;'],
    ['a let', "let TABLE = 'users';"],
    ['an import', "import { TABLE } from './tables';"],
  ])('still reports %s', async (_name, top) => {
    const viaKnex = await extractKnexSQLFromSource(`${top}\nexport async function up(knex) { await knex.schema.dropTable(TABLE); }`);
    const viaSequelize = await extractSequelizeSQLFromSource(`${top}\nmodule.exports = { async up(queryInterface) { await queryInterface.dropTable(TABLE); } };`);
    for (const result of [viaKnex, viaSequelize]) {
      expect(result.statements ?? []).toEqual([]);
      expect(unread(result)).toHaveLength(1);
    }
  });

  it('does not take a callback parameter for a constant of the same name', async () => {
    const result = await extractKnexSQLFromSource(`const table = 'wrong';
      export async function up(knex) { await knex.schema.alterTable('users', (table) => { table.dropColumn('age'); }); }`);
    expect(result.statements).toEqual(['ALTER TABLE "users" DROP COLUMN "age"']);
  });
});

describe('TypeORM', () => {
  it('reads constants, concatenation and numbers into the SQL', async () => {
    const result = await typeorm(
      '    await queryRunner.query(`ALTER TABLE ${TABLE} DROP COLUMN ${COLUMN}`);\n' +
      "    await queryRunner.query('DELETE FROM ' + TABLE + ` WHERE ctid IN (SELECT ctid FROM ${TABLE} LIMIT ${1000})`);\n" +
      '    await queryRunner.query(DROP);',
      '',
      "const TABLE = 'users';\nconst COLUMN = 'age';\nconst DROP = `DROP TABLE ${TABLE}`;",
    );
    expect(result.statements).toEqual([
      'ALTER TABLE users DROP COLUMN age',
      'DELETE FROM users WHERE ctid IN (SELECT ctid FROM users LIMIT 1000)',
      'DROP TABLE users',
    ]);
    expect(unread(result)).toEqual([]);
  });

  it.each([
    ['a let', "let TABLE = 'users';"],
    ['a computed value', 'const TABLE = process.env.TABLE;'],
    ['a name that is also a parameter', "const TABLE = 'users';\nfunction other(TABLE: string) { return TABLE; }"],
    ['a constant that refers to itself', 'const TABLE = `${TABLE}`;'],
  ])('does not guess the value of %s', async (_name, top) => {
    const result = await typeorm('    await queryRunner.query(`DROP TABLE ${TABLE}`);', '', top);
    expect(result.statements).toEqual([]);
    expect(unread(result)).toHaveLength(1);
  });

  it.each(['false', 'false as const', '<const>false', 'false satisfies boolean'])('reads transaction = %s', async (value) => {
    expect((await typeorm("await queryRunner.query('SELECT 1');", `transaction = ${value};`)).autoCommit).toBe(true);
  });

  it('follows a cast runner', async () => {
    const result = await typeorm("await (queryRunner as any).query('DROP TABLE users');\nawait queryRunner!.query('DROP TABLE orders');");
    expect(result.statements).toEqual(['DROP TABLE users', 'DROP TABLE orders']);
  });

  it.each([
    ['await addIndexes(queryRunner);', 'queryRunner is passed to addIndexes()'],
    ['await this.backfill(queryRunner);', 'queryRunner is passed to this.backfill()'],
    ['await helper({ queryRunner });', 'queryRunner is handed over'],
    ['await helper(queryRunner.manager);', 'queryRunner.manager is used'],
    ['await queryRunner.connection.synchronize();', 'queryRunner.connection is used'],
    ["await queryRunner['query']('DROP TABLE users');", 'queryRunner[...] is used'],
    ['const m = queryRunner.manager; await m.transaction(async () => {});', 'm.transaction is used'],
  ])('reports %s beside a call it can read', async (code, message) => {
    const result = await typeorm(`await queryRunner.query('SELECT 1');\n${code}`);
    expect(unread(result)).toEqual([`${message}: any SQL it runs was not analyzed, manual review required`]);
  });

  it('stays quiet about calls that change nothing', async () => {
    const result = await typeorm(
      "if (await queryRunner.hasTable('a')) return;\nconst t = await queryRunner.getTable('users');\nconst n = await queryRunner.manager.count(User);\n" +
      "await queryRunner.commitTransaction();\nawait queryRunner.query('SELECT 1');",
    );
    expect(unread(result)).toEqual([]);
  });

  it('keeps the statement after one that ends in a comment', async () => {
    const result = await typeorm("await queryRunner.query('SELECT 1 -- note');\nawait queryRunner.query('DROP TABLE users');");
    expect((await parseSQL(result.sql)).map((s) => s.nodeType)).toEqual(['SelectStmt', 'DropStmt']);
  });

  it('is recognized even when a comment mentions queryInterface', () => {
    expect(detectFormat('m.ts', "import { MigrationInterface } from 'typeorm';\n// was queryInterface in Sequelize")).toBe('typeorm');
  });
});

describe('Knex', () => {
  it('reads every call of a schema chain, in order', async () => {
    const result = await knex("await knex.schema.dropTable('a').renameTable('b', 'c').raw('DROP TABLE d');");
    expect(result.statements).toEqual(['DROP TABLE "a"', 'ALTER TABLE "b" RENAME TO "c"', 'DROP TABLE d']);
    expect(unread(result)).toEqual([]);
  });

  it('does not take the raw expression of a default for a statement', async () => {
    const result = await knex("await knex.schema.alterTable('users', (t) => { t.timestamp('seen').defaultTo(knex.raw('now()')); });");
    expect(result.statements).toHaveLength(1);
    expect(result.statements?.[0]).toContain('DEFAULT now()');
  });

  it('knows that knex.fn.now() is a stable default', async () => {
    const result = await knex("await knex.schema.alterTable('users', (t) => { t.timestamp('seen').defaultTo(knex.fn.now()); });");
    expect(result.statements?.[0]).toContain('DEFAULT CURRENT_TIMESTAMP');
  });

  it('adds the index of a column that asks for one', async () => {
    const result = await knex("await knex.schema.alterTable('users', (t) => { t.integer('age').index(); });");
    expect(result.statements).toEqual(['ALTER TABLE "users" ADD COLUMN "age" integer', 'CREATE INDEX "users_age_index" ON "users" ("age")']);
  });

  it('keeps the column and warns about a modifier it cannot read', async () => {
    const result = await knex("await knex.schema.alterTable('users', (t) => { t.integer('age').checkPositive(); });");
    expect(result.statements).toEqual(['ALTER TABLE "users" ADD COLUMN "age" integer']);
    expect(unread(result).join()).toContain('checkPositive()');
  });

  it('looks inside a transaction callback', async () => {
    const result = await knex("await knex.transaction(async (trx) => { await trx.raw('DROP TABLE a'); await trx('users').del(); });");
    expect(result.statements).toEqual(['DROP TABLE a']);
    expect(unread(result)).toHaveLength(1);
  });

  it('reports the handle going to a helper', async () => {
    expect(unread(await knex("await knex.raw('SELECT 1');\nawait seed(knex);")).join()).toContain('knex is passed to seed()');
  });

  it('does not report catalog reads', async () => {
    expect(unread(await knex("if (await knex.schema.hasTable('a')) return;\nawait knex.raw('SELECT 1');"))).toEqual([]);
  });
});

describe('Sequelize', () => {
  it('reads a query through an alias of sequelize', async () => {
    const result = await sequelize("const { sequelize } = queryInterface;\nawait sequelize.query('DROP TABLE users');");
    expect(result.statements).toEqual(['DROP TABLE users']);
    expect(unread(result)).toEqual([]);
  });

  it('turns autoIncrement on an existing table into serial', async () => {
    const result = await sequelize("await queryInterface.addColumn('users', 'n', { type: Sequelize.INTEGER, autoIncrement: true });");
    expect(result.statements).toEqual(['ALTER TABLE "users" ADD COLUMN "n" serial']);
  });

  it('reports changeColumn attributes it does not transpile', async () => {
    const result = await sequelize(
      "await queryInterface.changeColumn('users', 'org', { type: Sequelize.INTEGER, unique: true, references: { model: 'orgs', key: 'id' } });",
    );
    expect(result.statements).toContain('ALTER TABLE "users" ADD UNIQUE ("org")');
    expect(unread(result).join()).toContain('"references"');
  });

  it('reports a spread in a column definition', async () => {
    const result = await sequelize("await queryInterface.addColumn('users', 'n', { ...base, type: Sequelize.INTEGER });");
    expect(unread(result).join()).toContain('spread');
  });

  it('reports the handle going to a helper', async () => {
    expect(unread(await sequelize("await queryInterface.dropTable('a');\nawait seed(queryInterface);")).join()).toContain('passed to seed()');
  });
});

describe('Kysely', () => {
  it('accepts db as the argument of execute, and nothing else', async () => {
    expect(unread(await kysely('await sql`DROP TABLE a`.execute(db);'))).toEqual([]);
    expect(unread(await kysely('await sql`SELECT 1`.execute(db);\nawait seed(db);')).join()).toContain('db is passed to seed()');
  });

  it('follows a transaction callback', async () => {
    const result = await kysely("await db.transaction().execute(async (trx) => { await trx.deleteFrom('users').execute(); });");
    expect(unread(result)).toHaveLength(1);
  });
});

describe('a handle that leaves the code pgfence follows is reported', () => {
  const other = "await knex.raw('SELECT 1');\n";
  it.each([
    ['a helper that gets the schema builder', 'await addIndexes(knex.schema);'],
    ['raw passed as a callback', 'await Promise.all(sqls.map(knex.raw));'],
    ['a transaction with a named callback', 'await knex.transaction(runMigration);'],
    ['a helper that gets a transaction', 'const trx = await knex.transaction(); await helper(trx);'],
    ['a query builder on a transaction', "const trx = await knex.transaction(); await trx('users').del();"],
    ['a query builder on an alias', "const db = knex; await db('users').del();"],
    ['the driver connection', "const c = await knex.client.acquireConnection(); await c.query('DROP TABLE users');"],
    ['a function called through select', "await knex.select(knex.raw(\"create_hypertable('events', 'ts')\"));"],
  ])('Knex: %s', async (_name, code) => {
    expect(unread(await knex(other + code)).length).toBeGreaterThan(0);
  });

  it.each([
    ['client settings', "if (knex.client.config.client === 'pg') { }"],
    ['a followed transaction', "await knex.transaction(async (trx) => { await trx.raw('SELECT 2'); });"],
    ['catalog reads', "await knex.schema.hasTable('users');"],
  ])('Knex: %s is not reported', async (_name, code) => {
    expect(unread(await knex(other + code))).toEqual([]);
  });

  it('Knex: reads a statement inside Array.from, which only looks like a builder method', async () => {
    const result = await knex("await Promise.all(Array.from(names, () => knex.raw('DROP TABLE users')));");
    expect(result.statements).toEqual(['DROP TABLE users']);
  });

  it('Knex: a catalog read alone does not count as an analyzed migration', async () => {
    expect(unread(await knex("if (await knex.schema.hasTable('users')) { await dropUsers(); }"))).toHaveLength(1);
  });

  it.each([
    ['a schema chain kept in a variable', "const t = db.schema.alterTable('users').dropColumn('a'); await t.execute();"],
    ['a helper that gets the schema builder', 'await addIndexes(db.schema);'],
    ['a transaction with a named callback', 'await db.transaction().execute(runMigration);'],
    ['a query on an alias', "const d = db; await d.deleteFrom('users').execute();"],
  ])('Kysely: %s', async (_name, code) => {
    expect(unread(await kysely(`await sql\`SELECT 1\`.execute(db);\n${code}`)).length).toBeGreaterThan(0);
  });

  it('Kysely: follows a destructured schema builder', async () => {
    const result = await kysely("const { schema } = db; await schema.dropTable('users').execute();");
    expect(result.statements).toEqual(['DROP TABLE "users"']);
    expect(unread(result)).toEqual([]);
  });

  it.each([
    ['the connection of the manager', "await queryRunner.manager.connection.query('DROP TABLE users');"],
    ['a destructured connection', "const { connection } = queryRunner; await connection.query('DROP TABLE users');"],
    ['query passed as a value', 'await helper(queryRunner.query);'],
  ])('TypeORM: %s', async (_name, code) => {
    expect(unread(await typeorm(`await queryRunner.query('SELECT 1');\n${code}`)).length).toBeGreaterThan(0);
  });

  it('Sequelize: follows an alias of queryInterface', async () => {
    const result = await sequelize("const qi = queryInterface; await qi.dropTable('users');");
    expect(result.statements).toEqual(['DROP TABLE IF EXISTS "users"']);
    expect(unread(result)).toEqual([]);
  });
});
