/**
 * Postgres lock modes, ordered from least to most restrictive.
 * See: https://www.postgresql.org/docs/current/explicit-locking.html
 */
export enum LockMode {
  ACCESS_SHARE = 'ACCESS SHARE',
  ROW_SHARE = 'ROW SHARE',
  ROW_EXCLUSIVE = 'ROW EXCLUSIVE',
  SHARE_UPDATE_EXCLUSIVE = 'SHARE UPDATE EXCLUSIVE',
  SHARE = 'SHARE',
  SHARE_ROW_EXCLUSIVE = 'SHARE ROW EXCLUSIVE',
  EXCLUSIVE = 'EXCLUSIVE',
  ACCESS_EXCLUSIVE = 'ACCESS EXCLUSIVE',
}

export enum RiskLevel {
  SAFE = 'SAFE',
  LOW = 'LOW',
  MEDIUM = 'MEDIUM',
  HIGH = 'HIGH',
  CRITICAL = 'CRITICAL',
}

export interface BlockedOperations {
  reads: boolean;
  writes: boolean;
  otherDdl: boolean;
}

export interface SafeRewrite {
  description: string;
  steps: string[];
}

/**
 * Position of a statement in the ORIGINAL source file (the migration file the user
 * wrote, not the SQL pgfence extracted from it). Lines and columns are 1-based;
 * columns count UTF-16 code units, matching SARIF's default columnKind. The end
 * position is exclusive and points just past the statement's last token (the
 * trailing semicolon is not included). For ORM migrations the position is exact when
 * the SQL is a plain string or template literal, and otherwise falls back to the
 * extent of the query call or literal that produced the statement.
 */
export interface SourceLocation {
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
}

export interface CheckResult {
  /** The original SQL statement */
  statement: string;
  /** Truncated version for display */
  statementPreview: string;
  /** Which table is affected */
  tableName: string | null;
  /** Schema-qualified table key when known */
  tableKey?: string;
  /** Additional table names that participate in locking or risk scoring */
  affectedTableNames?: string[];
  /** Lock mode this statement acquires */
  lockMode: LockMode;
  /** What operations are blocked while this lock is held */
  blocks: BlockedOperations;
  /** Risk level (before DB-size adjustment) */
  risk: RiskLevel;
  /** Risk level after DB-size adjustment (if stats available) */
  adjustedRisk?: RiskLevel;
  /** Human-readable explanation of the issue */
  message: string;
  /** Rule ID for suppression */
  ruleId: string;
  /** Safe alternative if available */
  safeRewrite?: SafeRewrite;
  /** If true, this check fires even on tables created in the same migration */
  appliesToNewTables?: boolean;
  /** Where the statement sits in the original source file, when known */
  location?: SourceLocation;
}

export interface PolicyViolation {
  /** Policy rule ID */
  ruleId: string;
  /** Human-readable message */
  message: string;
  /** Suggested fix */
  suggestion: string;
  /** Severity */
  severity: 'error' | 'warning';
  /** Index of the triggering statement (for statement-level policies) */
  statementIndex?: number;
  /** Text of the triggering statement (statement-level policies only), used for stable fingerprints */
  statement?: string;
  /** Where the triggering statement sits in the original source file, when known */
  location?: SourceLocation;
}

export interface TableStats {
  schemaName: string;
  tableName: string;
  rowCount: number;
  totalBytes: number;
}

export interface ExtractionWarning {
  filePath: string;
  line?: number;
  column?: number;
  message: string;
  /** If true, this warning represents a statement that could not be statically analyzed */
  unanalyzable?: boolean;
}

export interface ExtractionResult {
  sql: string;
  warnings: ExtractionWarning[];
  autoCommit?: boolean;
  sourceRanges?: Array<{ startOffset: number; endOffset: number }>;
  /** Original migration source text when SQL was extracted from an ORM file */
  sourceText?: string;
  /**
   * Individual SQL statements before they were joined into `sql`.
   * ORM extractors populate this so the analyzer can re-parse statements in
   * isolation when the joined batch fails to parse, preventing one malformed
   * generated statement from voiding analysis of the whole file.
   */
  statements?: string[];
  /** Format actually used to extract, after `auto` detection. Internal. */
  format?: PgfenceConfig['format'];
}

export interface AnalysisResult {
  /** Source file path */
  filePath: string;
  /** Individual statement check results */
  checks: CheckResult[];
  /** Policy violations (lock_timeout, statement_timeout, etc.) */
  policyViolations: PolicyViolation[];
  /** Highest risk level found */
  maxRisk: RiskLevel;
  /** Total number of SQL statements parsed */
  statementCount: number;
  /** Warnings from SQL extraction (dynamic SQL, unparseable expressions, etc.) */
  extractionWarnings?: ExtractionWarning[];
  /** Table stats if DB connection was provided */
  tableStats?: TableStats[];
  /** Migration format that produced this result, after `auto` detection. */
  detectedFormat?: Exclude<PgfenceConfig['format'], 'auto'>;
}

export interface PgfenceConfig {
  /** Minimum Postgres version to assume (affects which operations are instant) */
  minPostgresVersion: number;
  /** Maximum risk level allowed before CI failure */
  maxAllowedRisk: RiskLevel;
  /** Whether to require lock_timeout in every migration */
  requireLockTimeout: boolean;
  /** Whether to require statement_timeout */
  requireStatementTimeout: boolean;
  /** Database URL for size-aware scoring (optional) */
  dbUrl?: string;
  /** Pre-fetched table stats from --stats-file (alternative to dbUrl) */
  tableStats?: TableStats[];
  /** Output format */
  output: 'cli' | 'json' | 'github' | 'sarif' | 'gitlab';
  /** Migration file format */
  format: 'sql' | 'typeorm' | 'prisma' | 'knex' | 'drizzle' | 'sequelize' | 'kysely' | 'auto';
  /** Maximum lock_timeout value in ms before warning (default: 5000) */
  maxLockTimeoutMs?: number;
  /** Maximum statement_timeout value in ms before warning (default: 600000) */
  maxStatementTimeoutMs?: number;
  /** Per-rule enable/disable */
  rules?: RulesConfig;
  /** Plugin file paths */
  plugins?: string[];
  /** Schema snapshot file for definitive type change analysis */
  snapshotFile?: string;
  /** Constrained domains declared in the same SQL batch */
  constrainedDomains?: Set<string>;
  /** Custom types known from schema snapshots, used to avoid unknown custom-type caveats */
  knownCustomTypes?: Set<string>;
  /** How CI treats statements that could not be statically analyzed */
  unknownHandling?: 'warn' | 'block';
  /**
   * Project-level telemetry setting from .pgfence.toml or .pgfence.json.
   * Undefined means the project did not configure it, which is deliberately not the
   * same as `true`: an explicit opt-in has to stay distinguishable from the default.
   */
  telemetry?: boolean;
}

export interface RulesConfig {
  /** If set, only these rules are enabled (all others disabled) */
  enable?: string[];
  /** Rules to disable (applied after enable) */
  disable?: string[];
}

// --- Trace Mode Types ---

export type TraceVerification =
  | 'confirmed'
  | 'mismatch'
  | 'trace-only'
  | 'static-only'
  | 'error'
  | 'cascade-error';

export interface TracedLock {
  schemaName: string;
  objectName: string;
  lockMode: LockMode;
  objectType: string;
}

export interface TracedObject {
  schemaName: string;
  objectName: string;
  objectType: string;
}

export interface ColumnChange {
  tableName: string;
  columnName: string;
  changeType: 'added' | 'modified';
  typeName?: string;
  notNull?: boolean;
}

export interface ConstraintChange {
  tableName: string;
  constraintName: string;
  changeType: 'added' | 'modified';
  constraintType: string;
  validated: boolean;
  definition: string;
}

export interface IndexChange {
  tableName: string;
  indexName: string;
  changeType: 'added' | 'modified';
  isValid: boolean;
  isReady: boolean;
  isPrimary: boolean;
  isUnique: boolean;
}

export interface TraceCheckResult extends CheckResult {
  verification: TraceVerification;
  tracedLockMode?: LockMode;
  tracedLocksAll?: TracedLock[];
  tableRewrite?: boolean;
  durationMs?: number;
  newObjects?: TracedObject[];
  columnChanges?: ColumnChange[];
  constraintChanges?: ConstraintChange[];
  indexChanges?: IndexChange[];
  executionError?: string;
}

export interface TraceResult extends AnalysisResult {
  traceChecks: TraceCheckResult[];
  verified: number;
  mismatches: number;
  traceOnly: number;
  staticOnly: number;
  errors: number;
  pgVersion: number;
  containerLifetimeMs: number;
}

/**
 * Lock mode conflict matrix.
 * For each lock mode, lists which other lock modes it conflicts with.
 */
export const LOCK_CONFLICTS: Record<LockMode, LockMode[]> = {
  [LockMode.ACCESS_SHARE]: [LockMode.ACCESS_EXCLUSIVE],
  [LockMode.ROW_SHARE]: [LockMode.EXCLUSIVE, LockMode.ACCESS_EXCLUSIVE],
  [LockMode.ROW_EXCLUSIVE]: [
    LockMode.SHARE,
    LockMode.SHARE_ROW_EXCLUSIVE,
    LockMode.EXCLUSIVE,
    LockMode.ACCESS_EXCLUSIVE,
  ],
  [LockMode.SHARE_UPDATE_EXCLUSIVE]: [
    LockMode.SHARE_UPDATE_EXCLUSIVE,
    LockMode.SHARE,
    LockMode.SHARE_ROW_EXCLUSIVE,
    LockMode.EXCLUSIVE,
    LockMode.ACCESS_EXCLUSIVE,
  ],
  [LockMode.SHARE]: [
    LockMode.ROW_EXCLUSIVE,
    LockMode.SHARE_UPDATE_EXCLUSIVE,
    LockMode.SHARE_ROW_EXCLUSIVE,
    LockMode.EXCLUSIVE,
    LockMode.ACCESS_EXCLUSIVE,
  ],
  [LockMode.SHARE_ROW_EXCLUSIVE]: [
    LockMode.ROW_EXCLUSIVE,
    LockMode.SHARE_UPDATE_EXCLUSIVE,
    LockMode.SHARE,
    LockMode.SHARE_ROW_EXCLUSIVE,
    LockMode.EXCLUSIVE,
    LockMode.ACCESS_EXCLUSIVE,
  ],
  [LockMode.EXCLUSIVE]: [
    LockMode.ROW_SHARE,
    LockMode.ROW_EXCLUSIVE,
    LockMode.SHARE_UPDATE_EXCLUSIVE,
    LockMode.SHARE,
    LockMode.SHARE_ROW_EXCLUSIVE,
    LockMode.EXCLUSIVE,
    LockMode.ACCESS_EXCLUSIVE,
  ],
  [LockMode.ACCESS_EXCLUSIVE]: [
    LockMode.ACCESS_SHARE,
    LockMode.ROW_SHARE,
    LockMode.ROW_EXCLUSIVE,
    LockMode.SHARE_UPDATE_EXCLUSIVE,
    LockMode.SHARE,
    LockMode.SHARE_ROW_EXCLUSIVE,
    LockMode.EXCLUSIVE,
    LockMode.ACCESS_EXCLUSIVE,
  ],
};

/**
 * Returns what operations a lock mode blocks.
 */
export function getBlockedOperations(lockMode: LockMode): BlockedOperations {
  const conflicts = LOCK_CONFLICTS[lockMode];
  return {
    reads: conflicts.includes(LockMode.ACCESS_SHARE),
    writes: conflicts.includes(LockMode.ROW_EXCLUSIVE),
    otherDdl: conflicts.includes(LockMode.ACCESS_EXCLUSIVE),
  };
}
