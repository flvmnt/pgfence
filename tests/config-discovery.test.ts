import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { findRepoRoot, loadProjectConfig, mergeConfig, mergeConfigFiles } from '../src/config.js';

describe('config discovery, --config and extends', () => {
  let root: string;
  let repo: string;
  let pkg: string;

  beforeEach(async () => {
    root = await realpath(await mkdtemp(path.join(tmpdir(), 'pgfence-config-discovery-')));
    repo = path.join(root, 'repo');
    pkg = path.join(repo, 'packages', 'api');
    await mkdir(pkg, { recursive: true });
    await mkdir(path.join(repo, '.git'), { recursive: true });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('finds the nearest config by walking up to the repository root', async () => {
    await writeFile(path.join(repo, '.pgfence.json'), JSON.stringify({ 'max-risk': 'medium' }), 'utf8');
    const project = await loadProjectConfig(pkg);
    expect(project?.config['max-risk']).toBe('medium');
    expect(project?.dir).toBe(repo);

    await writeFile(path.join(pkg, '.pgfence.toml'), 'max-risk = "low"\n', 'utf8');
    const nearest = await loadProjectConfig(pkg);
    expect(nearest?.config['max-risk']).toBe('low');
    expect(nearest?.dir).toBe(pkg);
  });

  it('does not merge a parent config into a nearer one (use extends for that)', async () => {
    await writeFile(path.join(repo, '.pgfence.json'), JSON.stringify({ 'min-pg-version': 15 }), 'utf8');
    await writeFile(path.join(pkg, '.pgfence.json'), JSON.stringify({ 'max-risk': 'low' }), 'utf8');
    const project = await loadProjectConfig(pkg);
    expect(project?.config['max-risk']).toBe('low');
    expect(project?.config['min-pg-version']).toBeUndefined();
  });

  it('stops at the repository root and never reads a config above it', async () => {
    await writeFile(path.join(root, '.pgfence.json'), JSON.stringify({ 'max-risk': 'low' }), 'utf8');
    expect(await loadProjectConfig(pkg)).toBeNull();
  });

  it('without a repository root, only searches the starting directory', async () => {
    const loose = path.join(root, 'loose', 'deep');
    await mkdir(loose, { recursive: true });
    await writeFile(path.join(root, 'loose', '.pgfence.json'), JSON.stringify({ 'max-risk': 'low' }), 'utf8');
    expect(findRepoRoot(loose)).toBeNull();
    expect(await loadProjectConfig(loose)).toBeNull();
    await writeFile(path.join(loose, '.pgfence.json'), JSON.stringify({ 'max-risk': 'medium' }), 'utf8');
    expect((await loadProjectConfig(loose))?.config['max-risk']).toBe('medium');
  });

  it('--config loads exactly that file and an unreadable path is an error, not a fallback', async () => {
    await writeFile(path.join(repo, '.pgfence.json'), JSON.stringify({ 'max-risk': 'medium' }), 'utf8');
    await writeFile(path.join(root, 'elsewhere.toml'), 'max-risk = "critical"\n', 'utf8');
    const project = await loadProjectConfig(pkg, path.join(root, 'elsewhere.toml'));
    expect(project?.config['max-risk']).toBe('critical');
    await expect(loadProjectConfig(pkg, 'missing.toml')).rejects.toThrow('does not exist');
  });

  it('resolves extends relative to the extending file, child over base', async () => {
    await writeFile(
      path.join(repo, 'pgfence.base.json'),
      JSON.stringify({
        'max-risk': 'medium',
        'min-pg-version': 15,
        'disable-rules': ['rename-column'],
        rules: { 'create-index-not-concurrent': 'high', 'drop-column': 'low' },
      }),
      'utf8',
    );
    await writeFile(
      path.join(pkg, '.pgfence.json'),
      JSON.stringify({
        extends: '../../pgfence.base.json',
        'max-risk': 'low',
        'disable-rules': ['drop-table'],
        rules: { 'drop-column': 'off' },
      }),
      'utf8',
    );
    const project = await loadProjectConfig(pkg);
    const config = project?.config;
    expect(config?.['max-risk']).toBe('low');
    expect(config?.['min-pg-version']).toBe(15);
    // Arrays replace, they are not concatenated.
    expect(config?.['disable-rules']).toEqual(['drop-table']);
    // The rules table merges per rule ID.
    expect(config?.rules).toEqual({ 'create-index-not-concurrent': 'high', 'drop-column': 'off' });
    expect(config?.extends).toBeUndefined();
  });

  it('applies several extends entries in order, later entries winning', async () => {
    await writeFile(path.join(repo, 'a.json'), JSON.stringify({ 'max-risk': 'low', 'min-pg-version': 13 }), 'utf8');
    await writeFile(path.join(repo, 'b.json'), JSON.stringify({ 'max-risk': 'critical' }), 'utf8');
    await writeFile(path.join(repo, '.pgfence.json'), JSON.stringify({ extends: ['./a.json', './b.json'] }), 'utf8');
    const config = (await loadProjectConfig(repo))?.config;
    expect(config?.['max-risk']).toBe('critical');
    expect(config?.['min-pg-version']).toBe(13);
  });

  it('rewrites path-valued keys from an extended file so they stay valid from the working directory', async () => {
    await mkdir(path.join(repo, 'shared'), { recursive: true });
    await writeFile(path.join(repo, 'shared', 'base.json'), JSON.stringify({ snapshot: 'schema.json' }), 'utf8');
    await writeFile(path.join(repo, '.pgfence.json'), JSON.stringify({ extends: './shared/base.json' }), 'utf8');
    const config = (await loadProjectConfig(repo))?.config;
    expect(config?.snapshot).toBe(path.join('shared', 'schema.json'));
  });

  it('rejects extends cycles, absolute paths, URLs and targets outside the repository', async () => {
    await writeFile(path.join(repo, 'a.json'), JSON.stringify({ extends: './b.json' }), 'utf8');
    await writeFile(path.join(repo, 'b.json'), JSON.stringify({ extends: './a.json' }), 'utf8');
    await writeFile(path.join(repo, '.pgfence.json'), JSON.stringify({ extends: './a.json' }), 'utf8');
    await expect(loadProjectConfig(repo)).rejects.toThrow('forms a cycle');

    await writeFile(path.join(repo, '.pgfence.json'), JSON.stringify({ extends: path.join(root, 'x.json') }), 'utf8');
    await expect(loadProjectConfig(repo)).rejects.toThrow('must be a relative path');

    await writeFile(path.join(repo, '.pgfence.json'), JSON.stringify({ extends: 'https://example.com/x.json' }), 'utf8');
    await expect(loadProjectConfig(repo)).rejects.toThrow('must be a relative path');

    await writeFile(path.join(root, 'outside.json'), JSON.stringify({ 'max-risk': 'low' }), 'utf8');
    await writeFile(path.join(repo, '.pgfence.json'), JSON.stringify({ extends: '../outside.json' }), 'utf8');
    await expect(loadProjectConfig(repo)).rejects.toThrow('resolves outside');

    await writeFile(path.join(repo, '.pgfence.json'), JSON.stringify({ extends: './nope.json' }), 'utf8');
    await expect(loadProjectConfig(repo)).rejects.toThrow('does not exist');
  });

  it('validates each file in an extends chain on its own', async () => {
    await writeFile(path.join(repo, 'base.json'), JSON.stringify({ 'max-risk': 'severe' }), 'utf8');
    await writeFile(path.join(repo, '.pgfence.json'), JSON.stringify({ extends: './base.json' }), 'utf8');
    await expect(loadProjectConfig(repo)).rejects.toThrow('"max-risk" must be one of');
  });

  it('mergeConfigFiles replaces scalars and arrays and merges the rules table', () => {
    const merged = mergeConfigFiles(
      { 'max-risk': 'low', exclude: ['a/**'], rules: { 'drop-column': 'low' } },
      { 'max-risk': 'high', exclude: ['b/**'], rules: { 'drop-table': 'off' } },
    );
    expect(merged).toEqual({
      'max-risk': 'high',
      exclude: ['b/**'],
      rules: { 'drop-column': 'low', 'drop-table': 'off' },
    });
  });

  it('mergeConfig defaults are untouched and CLI overrides still win', () => {
    const merged = mergeConfig({ 'max-risk': 'low', 'assume-in-transaction': true }, { maxAllowedRisk: 'CRITICAL' as never });
    expect(merged.maxAllowedRisk).toBe('CRITICAL');
    expect(merged.assumeInTransaction).toBe(true);
  });
});
