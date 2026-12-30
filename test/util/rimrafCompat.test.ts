import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

import { afterEach, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const cleanup = require('../../vendor/rimraf-compat/index.cjs');
const directories: string[] = [];
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rimraf-compat-'));
  directories.push(root);
  return root;
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const directory of directories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

it('removes literal metacharacter and Unicode paths without touching siblings', async () => {
  const root = fixture();
  const target = path.join(root, '[profile] café 日本語');
  const sibling = path.join(root, 'p café 日本語');
  for (const directory of [target, sibling]) {
    fs.mkdirSync(directory);
    fs.writeFileSync(path.join(directory, 'contents'), 'retained');
  }
  const callback = vi.fn();
  const observation = cleanup.observeDeletion(target);
  cleanup(target, { maxBusyTries: 4 }, callback);
  await observation.completion;
  expect(callback).toHaveBeenCalledExactlyOnceWith(null);
  expect(fs.existsSync(target)).toBe(false);
  expect(fs.readFileSync(path.join(sibling, 'contents'), 'utf8')).toBe('retained');
  observation.dispose();
});

it('removes only a symlink and succeeds when its path is already absent', async () => {
  const root = fixture();
  const target = path.join(root, 'target');
  const link = path.join(root, 'profile-link');
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, 'keep'), 'keep');
  fs.symlinkSync(target, link, 'junction');
  for (let attempt = 0; attempt < 2; attempt++) {
    const observation = cleanup.observeDeletion(link);
    await new Promise<void>((resolve, reject) =>
      cleanup(link, {}, (error: Error | null) => (error ? reject(error) : resolve())),
    );
    await observation.completion;
    observation.dispose();
  }
  expect(fs.readFileSync(path.join(target, 'keep'), 'utf8')).toBe('keep');
});

it('bounds native retries and reports a permanent error exactly once to the caller and observer', async () => {
  const target = path.join(fixture(), 'profile');
  const error = Object.assign(new Error('permission denied'), { code: 'EACCES' });
  vi.spyOn(fs, 'rm').mockImplementation((_target, options, callback) => {
    expect(options).toEqual({ recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
    callback(error);
    callback(error);
  });
  const observation = cleanup.observeDeletion(target);
  const callback = vi.fn();
  cleanup(target, { maxBusyTries: 1000 }, callback);
  await expect(observation.completion).rejects.toBe(error);
  expect(callback).toHaveBeenCalledExactlyOnceWith(error);
  observation.dispose();
});

it('isolates observers by owned path and supports disposing an unused observation', async () => {
  const root = fixture();
  const first = cleanup.observeDeletion(path.join(root, 'first'));
  first.dispose();
  const second = cleanup.observeDeletion(path.join(root, 'second'));
  cleanup(path.join(root, 'second'), {}, () => {});
  await second.completion;
  second.dispose();
});
