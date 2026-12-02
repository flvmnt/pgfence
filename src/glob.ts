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
 *
 * Matching is a linear-time automaton simulation, never a backtracking regex, so no
 * pattern (repeated globstar segments, many single stars) can make a match take more than O(path x pattern)
 * time. Patterns longer than MAX_PATTERN_LENGTH, or whose braces expand to more than
 * MAX_ALTERNATIVES alternatives, are rejected with a config error.
 */

import path from 'node:path';

export const MAX_PATTERN_LENGTH = 512;
export const MAX_ALTERNATIVES = 64;

type Token =
  | { kind: 'lit'; ch: string }
  | { kind: 'any1' }
  | { kind: 'class'; negate: boolean; ranges: Array<[string, string]> }
  /** `*`: zero or more characters except "/". */
  | { kind: 'star' }
  /** `**`: zero or more characters of any kind. */
  | { kind: 'globstar' }
  /** `**` + "/": zero or more directories. Expanded to dirsEntry + dirsInside before matching. */
  | { kind: 'globdirs' }
  /** Entry state of `(?:.*\/)?`: reached from the previous token, may be skipped entirely. */
  | { kind: 'dirsEntry' }
  /** Inside the `.*\/` run of `(?:.*\/)?`: loops on any character, a "/" ends it. Never skippable. */
  | { kind: 'dirsInside' };

function parseClass(body: string): Array<[string, string]> {
  const ranges: Array<[string, string]> = [];
  let i = 0;
  while (i < body.length) {
    if (body[i + 1] === '-' && i + 2 < body.length) {
      if (body[i] > body[i + 2]) throw new Error(`range out of order in character class [${body}]`);
      ranges.push([body[i], body[i + 2]]);
      i += 3;
    } else {
      ranges.push([body[i], body[i]]);
      i += 1;
    }
  }
  return ranges;
}

/** A `{a,b}` group: each alternative is tokenized on its own, as a separate pattern. */
interface Group {
  kind: 'group';
  alternatives: Token[][];
}

function tokenizeRaw(pattern: string): Array<Token | Group> {
  const tokens: Array<Token | Group> = [];
  const push = (token: Token | Group): void => {
    tokens.push(token);
  };
  let i = 0;
  while (i < pattern.length) {
    const char = pattern[i];
    if (char === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          push({ kind: 'globdirs' });
          i += 3;
        } else {
          push({ kind: 'globstar' });
          i += 2;
        }
      } else {
        push({ kind: 'star' });
        i += 1;
      }
    } else if (char === '?') {
      push({ kind: 'any1' });
      i += 1;
    } else if (char === '[') {
      const close = pattern.indexOf(']', i + 2);
      if (close === -1) {
        push({ kind: 'lit', ch: '[' });
        i += 1;
      } else {
        let body = pattern.slice(i + 1, close);
        const negate = body.startsWith('!') || body.startsWith('^');
        if (negate) body = body.slice(1);
        push({ kind: 'class', negate, ranges: parseClass(body) });
        i = close + 1;
      }
    } else if (char === '{') {
      const close = pattern.indexOf('}', i + 1);
      if (close === -1) {
        push({ kind: 'lit', ch: '{' });
        i += 1;
      } else {
        const alternatives = pattern
          .slice(i + 1, close)
          .split(',')
          .map((alt) => tokenizeRaw(alt).filter((token): token is Token => token.kind !== 'group'));
        push({ kind: 'group', alternatives });
        i = close + 1;
      }
    } else {
      push({ kind: 'lit', ch: char });
      i += 1;
    }
  }
  return tokens;
}

/** Expand brace groups into flat token lists, one per combination. */
function expandGroups(items: ReadonlyArray<Token | Group>): Token[][] {
  let results: Token[][] = [[]];
  for (const item of items) {
    const options: Token[][] = item.kind === 'group' ? item.alternatives : [[item]];
    if (results.length * options.length > MAX_ALTERNATIVES) {
      throw new Error(`brace groups expand to more than ${MAX_ALTERNATIVES} alternatives`);
    }
    results = results.flatMap((prefix) => options.map((option) => [...prefix, ...option]));
  }
  return results;
}

/**
 * Consecutive wildcards add no power (`**` + "/" + `**` + "/" is just `**` + "/", `***` is `**`),
 * so collapse them: the token list, and with it the work per input character, stays small.
 * Then split each directory wildcard into its entry and inside states.
 */
function finalize(tokens: readonly Token[]): Token[] {
  const out: Token[] = [];
  for (const token of tokens) {
    const last = out[out.length - 1];
    if (last && (token.kind === 'globstar' || token.kind === 'globdirs')) {
      if (last.kind === 'globdirs' && token.kind === 'globdirs') continue;
      if (last.kind === 'globstar') continue;
      if (last.kind === 'globdirs' && token.kind === 'globstar') {
        out[out.length - 1] = token;
        continue;
      }
    }
    if (last && token.kind === 'star' && last.kind === 'star') continue;
    out.push(token);
  }
  return out.flatMap((token): Token[] =>
    token.kind === 'globdirs' ? [{ kind: 'dirsEntry' }, { kind: 'dirsInside' }] : [token],
  );
}

function consumes(token: Token, ch: string): boolean {
  switch (token.kind) {
    case 'lit':
      return token.ch === ch;
    case 'any1':
      return ch !== '/';
    case 'class': {
      const inside = token.ranges.some(([lo, hi]) => ch >= lo && ch <= hi);
      return inside !== token.negate;
    }
    case 'star':
      return ch !== '/';
    case 'globstar':
    case 'globdirs':
    case 'dirsEntry':
    case 'dirsInside':
      return true;
  }
}

/** How many tokens a state can jump over for free (an empty match), or 0 if none. */
function skipLength(token: Token): number {
  if (token.kind === 'star' || token.kind === 'globstar') return 1;
  if (token.kind === 'dirsEntry') return 2;
  return 0;
}

/** Linear-time NFA simulation: O(input length x token count), no backtracking. */
function matchTokens(tokens: readonly Token[], input: string): boolean {
  const size = tokens.length;
  let current = new Uint8Array(size + 1);
  const close = (states: Uint8Array): void => {
    for (let t = 0; t < size; t += 1) {
      const jump = skipLength(tokens[t]);
      if (states[t] === 1 && jump > 0) states[t + jump] = 1;
    }
  };
  current[0] = 1;
  close(current);
  for (let pos = 0; pos < input.length; pos += 1) {
    const ch = input[pos];
    const next = new Uint8Array(size + 1);
    let any = false;
    for (let t = 0; t < size; t += 1) {
      if (current[t] !== 1) continue;
      const token = tokens[t];
      if (!consumes(token, ch)) continue;
      any = true;
      if (token.kind === 'star' || token.kind === 'globstar') {
        next[t] = 1;
      } else if (token.kind === 'dirsEntry') {
        // `(?:.*/)?`: any first character starts the run; a "/" can also end it at once.
        next[t + 1] = 1;
        if (ch === '/') next[t + 2] = 1;
      } else if (token.kind === 'dirsInside') {
        next[t] = 1;
        if (ch === '/') next[t + 1] = 1;
      } else {
        next[t + 1] = 1;
      }
    }
    if (!any) return false;
    close(next);
    current = next;
  }
  return current[size] === 1;
}

export interface CompiledGlob {
  test(posixPath: string): boolean;
}

/**
 * Compile one exclude pattern. Throws a clear error for an empty pattern, one longer than
 * MAX_PATTERN_LENGTH, brace groups that expand past MAX_ALTERNATIVES, or a bad class range.
 */
export function compileGlob(pattern: string): CompiledGlob {
  let source = pattern.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (source.length === 0) throw new Error('empty glob pattern');
  if (source.length > MAX_PATTERN_LENGTH) {
    throw new Error(`pattern is too long (${source.length} characters, the limit is ${MAX_PATTERN_LENGTH})`);
  }
  const directoryOnly = source.endsWith('/');
  if (directoryOnly) source = source.slice(0, -1);
  if (!source.includes('/')) source = `**/${source}`;
  if (directoryOnly) source = `${source}/**`;
  const alternatives = expandGroups(tokenizeRaw(source)).map(finalize);
  return { test: (posixPath) => alternatives.some((tokens) => matchTokens(tokens, posixPath)) };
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
  const compiled = patterns.map((pattern) => ({ pattern, regex: compileGlob(pattern) }));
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
