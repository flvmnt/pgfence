/**
 * Up/Down section handling for SQL migration runners that keep the forward and
 * rollback SQL in a single file:
 *
 *   goose        -- +goose Up / -- +goose Down / -- +goose NO TRANSACTION
 *   sql-migrate  -- +migrate Up / -- +migrate Down  (Up/Down accept `notransaction`)
 *   dbmate       -- migrate:up / -- migrate:down    (`transaction:false` option)
 *
 * Only the Up section is applied by the runner when migrating forward, so the
 * Down section must not be analyzed as forward SQL (it is rollback code and
 * produces false HIGH/CRITICAL findings such as DROP TABLE / DROP COLUMN).
 *
 * The Down section is blanked (every non-newline character becomes a space)
 * rather than removed, so character offsets and line numbers of the remaining
 * statements are unchanged.
 *
 * Fail-safe: SQL is only dropped when the marker structure is unambiguous
 * (exactly one Up marker followed by exactly one Down marker, one dialect, and
 * the Down marker is not inside a block comment or dollar-quoted body).
 * Anything else leaves the whole file in place so no SQL is silently dropped.
 */

export type MigrationRunner = 'goose' | 'sql-migrate' | 'dbmate';

export interface MigrationSections {
  /** SQL text with the Down section blanked (same length as the input). */
  sql: string;
  /** Runner whose markers were recognised, if any. */
  runner?: MigrationRunner;
  /** True when a Down section was found and blanked. */
  downStripped: boolean;
  /**
   * True when the runner was told not to wrap the Up section in a transaction
   * (goose NO TRANSACTION, sql-migrate notransaction, dbmate transaction:false).
   * False when markers were recognised and the runner wraps the migration in a
   * transaction (the default for all three). Undefined when no runner markers
   * were recognised.
   */
  noTransaction?: boolean;
}

type MarkerKind = 'up' | 'down' | 'no-transaction';

interface Marker {
  kind: MarkerKind;
  runner: MigrationRunner;
  /** Offset of the first character of the marker line. */
  lineStart: number;
  noTransaction: boolean;
}

const GOOSE_RE = /^\s*--\s*\+goose\s+(up|down|no\s+transaction)\b/i;
const SQL_MIGRATE_RE = /^\s*--\s*\+migrate\s+(up|down)\b(.*)$/i;
const DBMATE_RE = /^\s*--\s*migrate:(up|down)\b(.*)$/i;

function parseMarker(line: string): { kind: MarkerKind; runner: MigrationRunner; noTransaction: boolean } | null {
  const goose = GOOSE_RE.exec(line);
  if (goose) {
    const word = goose[1].toLowerCase().replace(/\s+/g, ' ');
    if (word === 'up') return { kind: 'up', runner: 'goose', noTransaction: false };
    if (word === 'down') return { kind: 'down', runner: 'goose', noTransaction: false };
    return { kind: 'no-transaction', runner: 'goose', noTransaction: true };
  }
  const sqlMigrate = SQL_MIGRATE_RE.exec(line);
  if (sqlMigrate) {
    return {
      kind: sqlMigrate[1].toLowerCase() === 'up' ? 'up' : 'down',
      runner: 'sql-migrate',
      noTransaction: /\bnotransaction\b/i.test(sqlMigrate[2]),
    };
  }
  const dbmate = DBMATE_RE.exec(line);
  if (dbmate) {
    return {
      kind: dbmate[1].toLowerCase() === 'up' ? 'up' : 'down',
      runner: 'dbmate',
      noTransaction: /\btransaction\s*:\s*false\b/i.test(dbmate[2]),
    };
  }
  return null;
}

function findMarkers(sql: string): Marker[] {
  const markers: Marker[] = [];
  let pos = 0;
  while (pos < sql.length) {
    const nl = sql.indexOf('\n', pos);
    const lineEnd = nl === -1 ? sql.length : nl + 1;
    const line = sql.slice(pos, nl === -1 ? sql.length : nl).replace(/\r$/, '');
    // Cheap pre-check keeps this linear and fast on large dumps.
    if (line.includes('--')) {
      const parsed = parseMarker(line);
      if (parsed) markers.push({ ...parsed, lineStart: pos });
    }
    pos = lineEnd;
  }
  return markers;
}

/**
 * True when `offset` may sit inside a block comment or a dollar-quoted string.
 * A marker line inside either is SQL text, not a runner directive, so the file
 * is treated as ambiguous.
 */
function mayBeInsideQuotedRegion(sql: string, offset: number): boolean {
  const before = sql.slice(0, offset);
  const opens = before.split('/*').length - 1;
  const closes = before.split('*/').length - 1;
  if (opens !== closes) return true;
  const tagCounts = new Map<string, number>();
  for (const match of before.matchAll(/\$[A-Za-z_][A-Za-z0-9_]*\$|\$\$/g)) {
    tagCounts.set(match[0], (tagCounts.get(match[0]) ?? 0) + 1);
  }
  for (const count of tagCounts.values()) {
    if (count % 2 !== 0) return true;
  }
  return false;
}

function blankFrom(sql: string, from: number): string {
  return sql.slice(0, from) + sql.slice(from).replace(/[^\r\n]/g, ' ');
}

export function splitMigrationSections(sql: string): MigrationSections {
  const markers = findMarkers(sql);
  if (markers.length === 0) return { sql, downStripped: false };

  // Mixed dialects are ambiguous: leave everything in place.
  const runner = markers[0].runner;
  if (markers.some((m) => m.runner !== runner)) return { sql, downStripped: false };

  const ups = markers.filter((m) => m.kind === 'up');
  const downs = markers.filter((m) => m.kind === 'down');
  const gooseNoTx = markers.filter((m) => m.kind === 'no-transaction');

  const unchanged = (noTransaction: boolean): MigrationSections => ({ sql, runner, downStripped: false, noTransaction });

  // Only an unambiguous Up marker lets us claim anything about transactions.
  if (ups.length !== 1) return { sql, runner, downStripped: false };
  const up = ups[0];

  if (downs.length === 0) {
    const noTx = runner === 'goose' ? gooseNoTx.length > 0 : up.noTransaction;
    return unchanged(noTx);
  }

  if (downs.length !== 1) {
    return unchanged(runner === 'goose' ? gooseNoTx.length > 0 : up.noTransaction);
  }

  const down = downs[0];
  const upNoTx = runner === 'goose'
    ? gooseNoTx.some((m) => m.lineStart < down.lineStart)
    : up.noTransaction;

  // A Down marker before the Up marker is malformed (goose rejects it), and a
  // marker inside a comment or string body is not a directive.
  if (down.lineStart < up.lineStart || mayBeInsideQuotedRegion(sql, down.lineStart)) {
    return unchanged(upNoTx);
  }

  return {
    sql: blankFrom(sql, down.lineStart),
    runner,
    downStripped: true,
    noTransaction: upNoTx,
  };
}
