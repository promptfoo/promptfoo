import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

import { afterEach, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const setup = require('../../vendor/rimraf-compat/setup.cjs');
const directories: string[] = [];
function project() {
  // Canonicalize the caller-selected temp root before testing deliberate symlinks.
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'browser-setup-')));
  directories.push(root);
  fs.writeFileSync(path.join(root, 'package.json'), '{"private":true}\n');
  return root;
}
afterEach(() => {
  for (const directory of directories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

it('copies the shipped package outside node_modules and repeats without changing project inputs', () => {
  const root = project();
  const manifest = fs.readFileSync(path.join(root, 'package.json'));
  const first = setup(root);
  expect(first.copied).toBe(true);
  expect(first.directory).toBe(path.join(root, 'vendor/rimraf-compat'));
  expect(Object.keys(first.sha256).sort()).toEqual([
    'LICENSE',
    'README.md',
    'index.cjs',
    'package.json',
    'setup.cjs',
  ]);
  const again = setup(root);
  expect(again).toEqual({ ...first, copied: false });
  expect(fs.readFileSync(path.join(root, 'package.json'))).toEqual(manifest);
  expect(fs.existsSync(path.join(root, 'package-lock.json'))).toBe(false);
  expect(fs.existsSync(path.join(root, 'node_modules'))).toBe(false);
});

it.each(['modified', 'extra'])('refuses %s content without overwriting it', (kind) => {
  const root = project();
  setup(root);
  const file = path.join(root, 'vendor/rimraf-compat', kind === 'extra' ? 'custom' : 'index.cjs');
  fs.writeFileSync(file, 'user-owned');
  expect(() => setup(root)).toThrow(/differs|extra files/);
  expect(fs.readFileSync(file, 'utf8')).toBe('user-owned');
});

it('refuses a partial copy without filling in missing user-owned files', () => {
  const root = project();
  setup(root);
  const destination = path.join(root, 'vendor/rimraf-compat');
  fs.unlinkSync(path.join(destination, 'index.cjs'));
  const before = fs.readdirSync(destination).sort();
  expect(() => setup(root)).toThrow(/missing or extra files/);
  expect(fs.readdirSync(destination).sort()).toEqual(before);
});

it('refuses an individual file symlink without changing its target', () => {
  const root = project();
  const outside = project();
  const target = path.join(outside, 'user-owned.cjs');
  fs.writeFileSync(target, 'keep this file');
  setup(root);
  const destination = path.join(root, 'vendor/rimraf-compat/index.cjs');
  fs.unlinkSync(destination);
  fs.symlinkSync(target, destination, 'file');
  expect(() => setup(root)).toThrow(/must not be a symlink/);
  expect(fs.readFileSync(target, 'utf8')).toBe('keep this file');
  expect(fs.lstatSync(destination).isSymbolicLink()).toBe(true);
});

it.each(['vendor', 'destination', 'ancestor'])(
  'rejects a symlink %s without writing outside the project',
  (kind) => {
    const root = project();
    const outside = project();
    if (kind === 'ancestor') {
      fs.symlinkSync(outside, path.join(root, 'linked-project'), 'junction');
      expect(() => setup(path.join(root, 'linked-project'))).toThrow(/real directory/);
    } else {
      const link =
        kind === 'vendor' ? path.join(root, 'vendor') : path.join(root, 'vendor/rimraf-compat');
      if (kind === 'destination') {
        fs.mkdirSync(path.join(root, 'vendor'));
      }
      fs.symlinkSync(outside, link, 'junction');
      expect(() => setup(root)).toThrow(/real directory/);
    }
    expect(fs.readdirSync(outside)).toEqual(['package.json']);
  },
);
