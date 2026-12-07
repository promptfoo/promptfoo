import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { beforeEach, expect, it, onTestFinished } from 'vitest';
import { createTempDir, mockProcessEnv, removeTempDir } from '../util/utils';

const script = fileURLToPath(new URL('../../scripts/styleChangedFiles.ts', import.meta.url));
const source = 'export function get(){let value=1;return value}\n';
const yaml = 'values: [1,2]\n';
const base = 'refs/remotes/origin/main';
const untouchedTs = 'notes-\uFFFD.ts';
let cwd: string;

const read = (name: string) => readFileSync(path.join(cwd, name), 'utf8');
const write = (name: string, contents: string) => writeFileSync(path.join(cwd, name), contents);
const git = (...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' });

function stage(files: Record<string, string>) {
  for (const [name, contents] of Object.entries(files)) {
    write(name, contents);
  }
  git('add', '.');
}

beforeEach(() => {
  cwd = createTempDir();
  onTestFinished(() => removeTempDir(cwd));
  onTestFinished(
    mockProcessEnv(
      { GIT_CONFIG_GLOBAL: path.join(cwd, 'gitconfig'), GIT_CONFIG_NOSYSTEM: '1' },
      { clearPrefixes: ['GIT_'] },
    ),
  );
  git('init', '--quiet');
  stage({ [untouchedTs]: source, 'untouched.yml': yaml });
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '-m', 'base');
  git('update-ref', base, 'HEAD');
});

function run(mode: 'format' | 'lint', expectedStatus = 0) {
  const { status, stderr, error } = spawnSync(process.execPath, [script, mode], {
    cwd,
    encoding: 'utf8',
  });
  if (error) {
    throw error;
  }
  expect(read(untouchedTs)).toBe(source);
  expect(read('untouched.yml')).toBe(yaml);
  expect(status, stderr).toBe(expectedStatus);
  return stderr;
}

it.each(['format', 'lint'] as const)('leaves files alone when the %s diff is empty', (mode) => {
  run(mode);
});

it('preserves a leading BOM in the first changed filename', () => {
  const file = '\uFEFF' + untouchedTs;
  stage({ [file]: source });
  run('format');
  expect(read(file)).toContain('const value = 1');
});

it('rejects malformed Git filenames before editing any files', () => {
  stage({ 'changed.ts': source });
  // Stage a raw filename in the index so the fixture works on filesystems requiring Unicode.
  // Lossy UTF-8 decoding would turn the 0xff byte into the U+FFFD in untouchedTs.
  const filename = Buffer.from('notes-\xff.ts\0', 'latin1');
  const blob = git('rev-parse', `HEAD:${untouchedTs}`).toString().trim();
  execFileSync('git', ['update-index', '-z', '--index-info'], {
    cwd,
    input: Buffer.concat([Buffer.from(`100644 ${blob}\t`), filename]),
  });
  execFileSync('git', ['update-index', '--skip-worktree', '-z', '--stdin'], {
    cwd,
    input: filename,
  });

  expect(run('format', 1)).toContain('UTF-8');
  expect(read('changed.ts')).toBe(source);
});

it('formats only the changed YAML file present in a sparse checkout', () => {
  const file = 'notes [draft].yaml';
  const omitted = '[u]ntouched.yml';
  stage({ [file]: yaml, [omitted]: yaml });
  git('sparse-checkout', 'set', '--no-cone', '/notes*', '/untouched.yml');
  expect(existsSync(path.join(cwd, omitted))).toBe(false);
  run('lint');
  expect(read(file)).toBe(yaml);
  run('format');
  expect(read(file).trim()).toBe('values: [1, 2]');
});

it('lints only the TypeScript file in a mixed diff', () => {
  const file = "-Ada's notes λ.ts";
  stage({ [file]: source, 'changed.jsx': source, 'changed.yml': yaml });
  run('lint');
  expect(read(file)).toContain('const value');
  expect(read('changed.jsx')).toBe(source);
  expect(read('changed.yml')).toBe(yaml);
});

it('stops on a failed batch and formats the entire diff on retry', () => {
  // Together the paths exceed the Windows command-line limit of 32,767 characters.
  const files = Array.from({ length: 300 }, (_, i) => `${'x'.repeat(110)}${i}.ts`).sort();
  for (const file of files) {
    write(file, source);
  }
  write(files[0], 'export const broken = @');
  git('add', '.');
  run('format', 1);
  expect(read(files[files.length - 1])).toBe(source);

  write(files[0], source);
  run('format');
  for (const file of files) {
    expect(read(file), file).toContain('const value = 1');
  }
});

it('returns Prettier’s syntax error status', () => {
  stage({ 'broken.yml': 'values: [' });
  run('format', 2);
});

it('fails without editing files when Git cannot resolve the base', () => {
  stage({ 'changed.ts': source });
  git('update-ref', '-d', base);
  run('lint', 1);
  expect(read('changed.ts')).toBe(source);
});
