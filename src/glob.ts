/**
 * Minimal glob matching for the `exclude` config key.
 *
 * pgfence has no glob dependency, and the surface needed here is small, so this is a
 * self-contained matcher with gitignore-flavoured semantics:
 *
 *   *         any run of characters except "/"
 *   **        any run of characters including "/" ("**" + "/" also matches zero directories)
 *   ?         one character except "/"
 *   [abc]     a character class ("[!abc]" negates)
 *   {a,b}     alternation (not nested)
 *
 * A pattern with no "/" matches at any depth ("legacy.sql" matches "db/old/legacy.sql").
 * A pattern ending in "/" matches a directory and everything under it. A pattern that
 * matches a directory excludes every file below it.
 */

import path from 'node:path';

function escapeRegExp(char: string): string {
  return char.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');
}

function translate(pattern: string): string {
  let out = '';
  let i = 0;
  while (i < pattern.length) {
    const char = pattern[i];
    if (char === '*') {
      if (pattern[i + 1] === '*') {
        // "**/" matches zero or more directories; a bare "**" matches anything.
        if (pattern[i + 2] === '/') {
          out += '(?:.*/)?';
          i += 3;
        } else {
          out += '.*';
          i += 2;
        }
      } else {
        out += '[^/]*';
        i += 1;
      }
    } else if (char === '?') {
      out += '[^/]';
      i += 1;
    } else if (char === '[') {
      const close = pattern.indexOf(']', i + 2);
      if (close === -1) {
        out += '\\[';
        i += 1;
      } else {
        let body = pattern.slice(i + 1, close);
        const negate = body.startsWith('!') || body.startsWith('^');
        if (negate) body = body.slice(1);
        out += `[${negate ? '^' : ''}${body.replace(/[\\\]]/g, '\\$&')}]`;
        i = close + 1;
      }
    } else if (char === '{') {
      const close = pattern.indexOf('}', i + 1);
      if (close === -1) {
        out += '\\{';
        i += 1;
      } else {
        const alternatives = pattern.slice(i + 1, close).split(',').map((alt) => translate(alt));
        out += `(?:${alternatives.join('|')})`;
        i = close + 1;
      }
    } else {
      out += escapeRegExp(char);
      i += 1;
    }
  }
  return out;
}

/** Compile one exclude pattern to an anchored RegExp matching a posix relative path. */
export function globToRegExp(pattern: string): RegExp {
  let source = pattern.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (source.length === 0) throw new Error('empty glob pattern');
  const directoryOnly = source.endsWith('/');
  if (directoryOnly) source = source.slice(0, -1);
  if (!source.includes('/')) source = `**/${source}`;
  if (directoryOnly) source = `${source}/**`;
  return new RegExp(`^${translate(source)}$`);
}

export interface ExcludeMatcher {
  /** Returns the first pattern that excludes this path, or null. */
  match(filePath: string): string | null;
}

/**
 * Build a matcher for `patterns`, relative to `baseDir` (the directory of the config
 * file). Paths outside `baseDir` are matched by their absolute path, so a `**` pattern
 * still reaches them.
 */
export function createExcludeMatcher(patterns: readonly string[], baseDir: string): ExcludeMatcher {
  const compiled = patterns.map((pattern) => ({ pattern, regex: globToRegExp(pattern) }));
  return {
    match(filePath: string): string | null {
      if (compiled.length === 0) return null;
      const absolute = path.resolve(filePath);
      const relative = path.relative(baseDir, absolute);
      const inside = relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
      const posix = (inside ? relative : absolute).split(path.sep).join('/');
      const parts = posix.split('/');
      // Test the path itself and every ancestor directory, so excluding a directory
      // excludes everything below it.
      for (let end = parts.length; end >= 1; end -= 1) {
        const candidate = parts.slice(0, end).join('/');
        if (candidate === '') continue;
        for (const { pattern, regex } of compiled) {
          if (regex.test(candidate)) return pattern;
        }
      }
      return null;
    },
  };
}
