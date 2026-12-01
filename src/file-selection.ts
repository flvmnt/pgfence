/**
 * Decide which of the files named on the command line pgfence analyzes.
 *
 * Two things can remove a file: a config `exclude` pattern, and `--changed-since`. Both
 * are reported, never silent. The selection result says what was dropped and why, and the
 * run's governance summary prints it.
 */

import path from 'node:path';
import { createExcludeMatcher } from './glob.js';
import { canonicalPath, changedFilesSince } from './git-changes.js';
import type { PgfenceConfig } from './types.js';

export interface ExcludedFile {
  file: string;
  pattern: string;
}

export interface FileSelection {
  /** Files to analyze, in the order given. */
  files: string[];
  excluded: ExcludedFile[];
  changedSince?: {
    ref: string;
    /** Files that were candidates (after excludes). */
    considered: number;
    /** Candidates that differ from the ref. */
    selected: number;
  };
}

export async function selectFiles(
  requested: readonly string[],
  config: Pick<PgfenceConfig, 'exclude' | 'projectRoot'>,
  options: { changedSince?: string; cwd: string },
): Promise<FileSelection> {
  const excluded: ExcludedFile[] = [];
  let candidates = [...requested];

  if (config.exclude && config.exclude.length > 0) {
    const matcher = createExcludeMatcher(config.exclude, config.projectRoot ?? options.cwd);
    const kept: string[] = [];
    for (const file of candidates) {
      const pattern = matcher.match(path.resolve(options.cwd, file));
      if (pattern === null) kept.push(file);
      else excluded.push({ file, pattern });
    }
    candidates = kept;
  }

  if (options.changedSince === undefined) {
    return { files: candidates, excluded };
  }

  const changed = await changedFilesSince(options.changedSince, options.cwd);
  const selected: string[] = [];
  for (const file of candidates) {
    if (changed.has(await canonicalPath(file, options.cwd))) selected.push(file);
  }
  return {
    files: selected,
    excluded,
    changedSince: { ref: options.changedSince, considered: candidates.length, selected: selected.length },
  };
}
