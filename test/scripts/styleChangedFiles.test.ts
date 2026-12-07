import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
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
  write(untouchedTs, source);
  write('untouched.yml', yaml);
  git('add', '.');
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

it.each(['changed.ts', "-Ada's notes λ.ts", `\uFEFF${untouchedTs}`])(
  'formats a TypeScript-only diff containing %s',
  (file) => {
    write(file, source);
    git('add', '.');
    run('format');
    expect(read(file)).toContain('const value = 1');
  },
);

it('rejects malformed Git filenames before editing any files', () => {
  write('changed.ts', source);
  git('add', 'changed.ts');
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

it('leaves a YAML-only diff alone during lint and formats it with Prettier', () => {
  const file = 'notes [draft].yaml';
  write(file, yaml);
  git('add', '.');
  run('lint');
  expect(read(file)).toBe(yaml);
  run('format');
  expect(read(file).trim()).toBe('values: [1, 2]');
});

it('lints only the TypeScript file in a mixed diff', () => {
  write('changed.ts', source);
  write('changed.jsx', source);
  write('changed.yml', yaml);
  git('add', '.');
  run('lint');
  expect(read('changed.ts')).toContain('const value');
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
  write('broken.yml', 'values: [');
  git('add', '.');
  run('format', 2);
});

it('fails without editing files when Git cannot resolve the base', () => {
  write('changed.ts', source);
  git('add', '.');
  git('update-ref', '-d', base);
  run('lint', 1);
  expect(read('changed.ts')).toBe(source);
});
