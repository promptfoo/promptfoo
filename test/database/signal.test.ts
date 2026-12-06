import { once } from 'node:events';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  hasDeleteComponent,
  hasUnscopedUpdate,
  hasUpdateComponent,
  isAllEvalsDeleted,
  readSignalEvalId,
  readSignalFile,
  updateSignalFileForDeletedEvals as remove,
  setupSignalWatcher,
  updateSignalFile as update,
  updateEvalIds,
} from '../../src/database/signal';
import logger from '../../src/logger';
import { setConfigDirectoryPath } from '../../src/util/config/manage';
import { createTempDir, removeTempDir } from '../util/utils';

let dir: string;
let file: string;
const now = '2025-03-02T10:25:43.123Z';
const alpha = 'eval-alpha:stage';
const beta = 'eval-beta';
const text = () => readFileSync(file, 'utf8');
const write = (payload: string) => writeFileSync(file, payload);
beforeEach(() => {
  dir = createTempDir();
  file = path.join(dir, 'evalLastWritten');
  setConfigDirectoryPath(dir);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(now));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  setConfigDirectoryPath(undefined);
  removeTempDir(dir);
});

it('keeps the timestamp and scoped text readable by legacy clients, including IDs with colons', () => {
  update();
  expect(text()).toBe(now);
  expect(readSignalEvalId()).toBeUndefined();
  vi.setSystemTime(Date.now() + 251);
  update(alpha);
  update(alpha);
  expect(text()).toBe('eval-alpha:stage:2025-03-02T10:25:43.374Z');
  write('  ' + alpha + ':' + now + '\n');
  expect(readSignalEvalId()).toBe(alpha);
  expect(readSignalFile()).toEqual({ type: 'update', evalId: alpha });
});

it('encodes short IDs explicitly and keeps nine-character IDs on the legacy boundary', () => {
  write('12345678:' + now);
  expect(readSignalEvalId()).toBeUndefined();
  update('12345678');
  expect(JSON.parse(text())).toMatchObject({ type: 'update', evalId: '12345678' });
  expect(readSignalEvalId()).toBe('12345678');
  write('');
  update('123456789');
  expect(text()).toBe('123456789:' + now);
  expect(readSignalEvalId()).toBe('123456789');
});

it('reads a legacy structured delete without turning it into a scoped update', () => {
  write('{"type":"delete","deletedEvalIds":["x",2,null]}');
  const signal = readSignalFile();
  expect(signal).toMatchObject({ type: 'delete', deletedEvalIds: ['x'] });
  expect(hasUpdateComponent(signal)).toBe(false);
  expect(readSignalEvalId()).toBeUndefined();
  write('{"type":"delete"}');
  expect(readSignalFile().deletedEvalIds).toBeUndefined();
});

it('falls back to unscoped refresh for a missing, partial or unrecognized signal', () => {
  expect(hasUnscopedUpdate(readSignalFile())).toBe(true);
  for (const payload of [
    '',
    now,
    '{"type":"delete"',
    '["x"]',
    'false',
    '{"type":"other","evalId":"demo"}',
  ]) {
    write(payload);
    expect(readSignalFile(), payload).toEqual({ type: 'update' });
    expect(hasUnscopedUpdate(readSignalFile())).toBe(true);
  }
});

it('retains distinct scoped updates and deletes across a mixed burst', () => {
  update(alpha);
  update(beta);
  update(beta);
  expect(readSignalEvalId()).toBe(beta);
  expect(updateEvalIds(readSignalFile())).toEqual([alpha, beta]);
  remove(['removed']);
  remove(['next', 'removed']);
  const deleted = readSignalFile();
  expect(deleted.type).toBe('delete');
  expect(readSignalEvalId()).toBe(beta);
  expect(hasUpdateComponent(deleted)).toBe(true);
  expect(updateEvalIds(deleted)).toEqual([alpha, beta]);
  update('demo');
  const updated = readSignalFile();
  expect(updated.type).toBe('update');
  expect(readSignalEvalId()).toBe('demo');
  expect(hasDeleteComponent(updated)).toBe(true);
  expect(updated.deletedEvalIds?.sort()).toEqual(['next', 'removed']);
  expect(updateEvalIds(updated)).toEqual([alpha, beta, 'demo']);
  expect(hasUnscopedUpdate(updated)).toBe(false);
});

it.each(['before', 'after'])(
  'carries an unscoped latest refresh written %s the scoped update into a delete',
  (order) => {
    if (order === 'before') {
      update();
      update(alpha);
    } else {
      update(alpha);
      update();
    }
    expect(hasUnscopedUpdate(readSignalFile())).toBe(true);
    remove(['gone']);
    const signal = readSignalFile();
    expect(hasUnscopedUpdate(signal)).toBe(true);
    expect(updateEvalIds(signal)).toEqual([alpha]);
    expect(signal.deletedEvalIds).toEqual(['gone']);
  },
);

it('preserves a pending delete-all through updates and specific deletes', () => {
  remove(['old']);
  remove();
  expect(readSignalFile()).toEqual({ type: 'delete' });
  update(alpha);
  let signal = readSignalFile();
  expect(hasDeleteComponent(signal)).toBe(true);
  expect(signal.deletedEvalIds).toEqual([]);
  remove(['latest']);
  signal = readSignalFile();
  expect(isAllEvalsDeleted(signal.deletedEvalIds)).toBe(true);
  expect(updateEvalIds(signal)).toEqual([alpha]);
});

it.each([
  [-1, false],
  [250, true],
  [251, false],
] as const)('coalesces scoped changes in the 250ms window at age %i ms', (age, merge) => {
  remove(['a']);
  vi.setSystemTime(Date.now() + age);
  remove(['b']);
  expect(readSignalFile().deletedEvalIds?.sort()).toEqual(merge ? ['a', 'b'] : ['b']);
  vi.setSystemTime(Date.now() + age);
  update(beta);
  expect(hasDeleteComponent(readSignalFile())).toBe(merge);
});

it('warns if the signal path cannot be written', () => {
  mkdirSync(file);
  const warn = vi.spyOn(logger, 'warn');
  update(alpha);
  expect(warn).toHaveBeenCalledWith(
    expect.stringContaining('Failed to write database signal file'),
  );
});

it('creates the watched file and delivers the scoped ID after a filesystem change', async () => {
  let seen: string | undefined;
  const watcher = setupSignalWatcher(() => {
    seen = readSignalEvalId();
  });
  try {
    expect(text()).toBe(now);
    // Some platforms register the watcher on a later event loop turn. Space writes
    // beyond the debounce window so a delivered event can reach the callback.
    await vi.waitFor(
      () => {
        if (seen === undefined) {
          update(alpha);
        }
        expect(seen).toBe(alpha);
      },
      { interval: 500, timeout: 5000 },
    );
  } finally {
    watcher.close();
  }
});

it('debounces change events at the trailing edge and cancels the timer on close', async () => {
  vi.useRealTimers();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const notify = vi.fn();
  const watcher = setupSignalWatcher(notify);
  try {
    watcher.emit('change');
    vi.advanceTimersByTime(200);
    watcher.emit('change');
    vi.advanceTimersByTime(249);
    expect(notify).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(notify).toHaveBeenCalledOnce();
    watcher.emit('change');
  } finally {
    const closed = once(watcher, 'close');
    watcher.close();
    await closed;
  }
  vi.advanceTimersByTime(250);
  expect(notify).toHaveBeenCalledOnce();
});
