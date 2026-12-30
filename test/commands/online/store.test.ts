import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as timers from 'node:timers/promises';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendLine, readJson, writeJson } from '../../../src/commands/online/store';

vi.mock('node:fs/promises', { spy: true });
vi.mock('node:timers/promises', { spy: true });
let directory: string;

beforeEach(async () => {
  vi.resetAllMocks();
  directory = await fs.mkdtemp(path.join(tmpdir(), 'online-store-'));
  vi.mocked(timers.setTimeout).mockResolvedValue(undefined);
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(directory, { recursive: true, force: true });
});

it('refuses a link that takes the place of a record after it was checked', async () => {
  if (process.platform === 'win32') {
    return; // Windows has no O_NOFOLLOW.
  }
  const file = path.join(directory, 'record.json');
  await writeJson(file, {});
  const link = path.join(directory, 'link.json');
  await fs.symlink(file, link);
  vi.mocked(fs.lstat).mockResolvedValueOnce(await fs.lstat(file));
  await expect(readJson(link)).rejects.toThrow('ELOOP');
});

it('keeps long lines whole that are appended at the same time', async () => {
  const file = path.join(directory, 'prompt.jsonl');
  const length = 700_000;
  await Promise.all([...'abcd'].map((letter) => appendLine(file, letter.repeat(length))));
  const lines = (await fs.readFile(file, 'utf8')).trimEnd().split('\n');
  expect(lines.map((line) => [line.length, new Set(line).size])).toEqual(
    Array.from({ length: 4 }, () => [length, 1]),
  );
});

describe('atomic online record replacement', () => {
  it.each(['EPERM', 'EACCES', 'EBUSY'])(
    'retries transient %s without deleting the old record',
    async (code) => {
      const file = path.join(directory, 'state.json');
      await writeJson(file, { value: 'old' });
      vi.mocked(fs.rename).mockImplementationOnce(async () => {
        expect(await readJson(file)).toEqual({ value: 'old' });
        throw Object.assign(new Error('temporarily locked'), { code });
      });
      await writeJson(file, { value: 'new' });
      expect(await readJson(file)).toEqual({ value: 'new' });
      expect(fs.rename).toHaveBeenCalledTimes(3);
      expect(timers.setTimeout).toHaveBeenCalledExactlyOnceWith(20);
      expect(await fs.readdir(directory)).toEqual(['state.json']);
    },
  );

  it.each([
    ['EPERM', [20, 40, 80, 160, 320, 640, 1280]],
    ['ENOENT', []],
  ])('bounds retries for %s and retains the previous record', async (code, waits) => {
    const file = path.join(directory, 'state.json');
    await writeJson(file, { value: 'old' });
    vi.mocked(fs.rename).mockClear();
    vi.mocked(fs.rename).mockRejectedValue(Object.assign(new Error('cannot replace'), { code }));
    await expect(writeJson(file, { value: 'new' })).rejects.toMatchObject({ code });
    expect(vi.mocked(timers.setTimeout).mock.calls).toEqual(waits.map((ms) => [ms]));
    expect(fs.rename).toHaveBeenCalledTimes(waits.length + 1);
    expect(await readJson(file)).toEqual({ value: 'old' });
    expect(await fs.readdir(directory)).toEqual(['state.json']);
  });
});
