/**
 * Extractor: Raw SQL files (.sql)
 *
 * Reads .sql files and returns the SQL content. Strips UTF-8 BOM if present.
 *
 * Files written for goose, sql-migrate or dbmate keep the rollback SQL in the
 * same file behind a Down marker. Only the Up section is forward SQL, so the
 * Down section is blanked (offsets and line numbers are preserved). These
 * runners also wrap each migration in a transaction unless told otherwise, which
 * is reported through `autoCommit`.
 */

import type { ExtractionResult } from '../types.js';
import { readTextMigrationFile } from './file-guards.js';
import { splitMigrationSections } from './migration-sections.js';

/** Extract from SQL text that is already in memory (shared with the LSP). */
export function extractRawSQLFromText(text: string): ExtractionResult {
  const sections = splitMigrationSections(text);
  const result: ExtractionResult = { sql: sections.sql, warnings: [], sourceText: text };
  if (sections.noTransaction !== undefined) {
    result.autoCommit = sections.noTransaction;
  }
  return result;
}

export async function extractRawSQL(filePath: string): Promise<ExtractionResult> {
  const sql = await readTextMigrationFile(filePath);
  return extractRawSQLFromText(sql);
}
