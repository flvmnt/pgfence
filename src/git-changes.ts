/**
 * `--changed-since <ref>`: which files differ from a git ref.
 *
 * The set is everything that differs between the merge base of `<ref>` and HEAD and the
 * working tree: committed branch changes, staged and unstaged edits, and untracked files
 * that are not ignored. Using the merge base (not `<ref>` itself) means commits that landed
 * on the base branch after this branch forked are not mistaken for changes made here.
 *
 * Every failure is an error. Analyzing nothing because git was missing, the directory was
 * not a repository, or the ref did not resolve would make the run pass for the wrong
 * reason, so none of them is ever swallowed into an empty set.
 */

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import path from 'node:path';

const GIT_TIMEOUT_MS = 30_000;
const GIT_MAX_BUFFER = 64 * 1024 * 1024;

export class ChangedSinceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ChangedSinceError';
  }
}

function runGit(args: string[], cwd: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER }, (error, stdout, stderr) => {
      if (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') {
          reject(new ChangedSinceError('git is not installed or not on PATH, so --changed-since cannot tell which files changed'));
          return;
        }
        const detail = String(stderr).trim() || error.message;
        reject(new ChangedSinceError(`git ${args[0]} failed: ${detail}`));
        return;
      }
      resolve(stdout);
    });
  });
}

function splitNul(output: string): string[] {
  return output.split('\0').filter((entry) => entry.length > 0);
}

/** Absolute, symlink-resolved paths of files that changed since `ref`. */
export async function changedFilesSince(ref: string, cwd: string): Promise<Set<string>> {
  if (ref.trim().length === 0 || ref.startsWith('-')) {
    throw new ChangedSinceError(`--changed-since needs a git ref such as origin/main, got "${ref}"`);
  }

  let top: string;
  try {
    top = (await runGit(['rev-parse', '--show-toplevel'], cwd)).trim();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new ChangedSinceError(
      `--changed-since requires a git repository (${message}). ` +
      `Run pgfence inside the repository, or drop --changed-since to analyze the files you pass.`,
    );
  }

  let base: string;
  try {
    base = (await runGit(['merge-base', ref, 'HEAD'], top)).trim();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new ChangedSinceError(
      `cannot compare against "${ref}": ${message}. ` +
      `Check that the ref exists. In CI, fetch full history (for example actions/checkout with ` +
      `fetch-depth: 0) so the base branch is available; a shallow clone cannot be diffed.`,
    );
  }

  const tracked = splitNul(await runGit(['diff', '--name-only', '-z', '--diff-filter=d', base], top));
  const untracked = splitNul(await runGit(['ls-files', '--others', '--exclude-standard', '-z'], top));

  const realTop = await realpath(top);
  const changed = new Set<string>();
  for (const relative of [...tracked, ...untracked]) {
    changed.add(path.resolve(realTop, relative));
  }
  return changed;
}

/** Symlink-resolved absolute form of a user-supplied path, for comparing against git's output. */
export async function canonicalPath(filePath: string, cwd: string): Promise<string> {
  const resolved = path.resolve(cwd, filePath);
  return existsSync(resolved) ? realpath(resolved) : resolved;
}
