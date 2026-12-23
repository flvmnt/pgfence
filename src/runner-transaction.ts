/**
 * How Drizzle and Prisma send a migration to PostgreSQL, for statements that fail in a transaction.
 *
 * - Drizzle: migrate() in pg-core runs all pending migrations inside session.transaction().
 *   drizzle-kit migrate 0.31.11 rolled back every pending migration on CREATE INDEX CONCURRENTLY.
 * - Prisma before 7.4.0 sends the whole file as one query. PostgreSQL runs such a query as one
 *   implicit transaction, unless the file holds a single statement.
 * - Prisma from 7.4.0 splits the file into statements (prisma-engines PR 5767) and sends it whole
 *   when its parser cannot read it. DROP INDEX CONCURRENTLY next to another statement failed with
 *   SQLSTATE 25001 on 6.19.3, 7.3.0, 7.4.0 and 7.10.1 against PostgreSQL 17.
 */

import type { ParsedStatement } from './parser.js';
import { detectPrismaVersion, isBeforePerStatementPrisma } from './prisma-version.js';
import type { PrismaVersion } from './prisma-version.js';

export interface RunnerBehavior {
  /** Set when the runner puts the statements of this file in one transaction. */
  transaction?: { reason: string; suggestion: string };
  /** The runner commits each statement, so SET LOCAL has no effect without a BEGIN in the file. */
  ignoresSetLocal?: boolean;
}

const PRISMA_SUGGESTION =
  'Give this statement a migration file of its own, with no other statement in it, not even a SET';

function dropsIndexConcurrently(stmt: ParsedStatement): boolean {
  return stmt.nodeType === 'DropStmt' && (stmt.node as { concurrent?: boolean }).concurrent === true;
}

export async function resolveRunnerBehavior(
  format: string | undefined,
  stmts: ParsedStatement[],
  filePath: string,
  prismaVersionOverride?: string,
  cache?: Map<string, PrismaVersion | null>,
): Promise<RunnerBehavior> {
  if (format === 'drizzle') {
    return {
      transaction: {
        reason: 'Drizzle runs all pending migrations in one transaction',
        suggestion: 'Drizzle cannot run this statement. Run it outside the migrator, for example with psql, before the deploy',
      },
    };
  }
  if (format !== 'prisma') return {};

  const version = await detectPrismaVersion(filePath, prismaVersionOverride, cache);
  const perStatement = version !== null && !isBeforePerStatementPrisma(version);
  if (stmts.length > 1) {
    if (version !== null && !perStatement) {
      return {
        transaction: {
          reason: 'Prisma before 7.4 sends a file with several statements as one transaction',
          suggestion: PRISMA_SUGGESTION,
        },
      };
    }
    // The version does not matter here, so this holds for an unknown one too.
    if (stmts.some(dropsIndexConcurrently)) {
      return {
        transaction: {
          reason: 'Prisma sends a file with DROP INDEX CONCURRENTLY and other statements as one transaction',
          suggestion: PRISMA_SUGGESTION,
        },
      };
    }
  }
  return { ignoresSetLocal: perStatement };
}
