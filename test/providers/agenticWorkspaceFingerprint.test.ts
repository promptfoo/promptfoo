import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getCache, isCacheEnabled } from '../../src/cache';
import {
  cacheResponse,
  getCachedResponse,
  getWorkingDirFingerprint,
  initializeAgenticCache,
} from '../../src/providers/agentic-utils';

vi.mock('../../src/cache', () => ({ getCache: vi.fn(), isCacheEnabled: vi.fn() }));

describe('agent workspace cache fingerprints', () => {
  let workingDir: string;
  let entries: Map<string, string>;

  beforeEach(async () => {
    workingDir = await fs.mkdtemp(path.join(os.tmpdir(), 'promptfoo-workspace-fingerprint-'));
    entries = new Map();
    vi.mocked(isCacheEnabled).mockReturnValue(true);
    vi.mocked(getCache).mockResolvedValue({
      get: vi.fn(async (key: string) => entries.get(key)),
      set: vi.fn(async (key: string, value: string) => entries.set(key, value)),
    } as never);
    await fs.mkdir(path.join(workingDir, 'nested'));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await fs.rm(workingDir, { recursive: true, force: true });
  });

  async function openCache(prompt: string) {
    const cache = await initializeAgenticCache(
      { cacheKeyPrefix: 'test-agent', workingDir },
      { prompt },
    );
    if (!cache) {
      throw new Error('caching is disabled');
    }
    return cache;
  }

  it('invalidates an existing response when a nested empty directory is created', async () => {
    const before = await openCache('List directories');
    await cacheResponse(before, { output: 'nested' });
    expect(await getCachedResponse(before)).toMatchObject({ output: 'nested', cached: true });

    await fs.mkdir(path.join(workingDir, 'nested', 'new-directory'));
    const after = await openCache('List directories');
    expect(after.cacheKey).not.toBe(before.cacheKey);
    expect(await getCachedResponse(after)).toBeUndefined();
    expect(entries.has(before.cacheKey)).toBe(true);
  });

  it('detects deletion and renaming of nested empty directories', async () => {
    const emptyDir = path.join(workingDir, 'nested', 'original');
    await fs.mkdir(emptyDir);
    const original = await getWorkingDirFingerprint(workingDir);
    const renamed = path.join(workingDir, 'nested', 'renamed');
    await fs.rename(emptyDir, renamed);
    const afterRename = await getWorkingDirFingerprint(workingDir);
    expect(afterRename).not.toBe(original);
    await fs.rmdir(renamed);
    expect(await getWorkingDirFingerprint(workingDir)).not.toBe(afterRename);
  });

  it('detects writable permission changes', async () => {
    const script = path.join(workingDir, 'nested', 'tool.sh');
    await fs.writeFile(script, '#!/bin/sh\necho ready\n', { mode: 0o644 });
    const before = await getWorkingDirFingerprint(workingDir);
    await fs.chmod(script, 0o444);
    expect(await getWorkingDirFingerprint(workingDir)).not.toBe(before);
    await fs.chmod(script, 0o644);
  });

  it('detects a file rewrite even if the modification time is restored', async () => {
    const file = path.join(workingDir, 'nested', 'input.txt');
    await fs.writeFile(file, 'short');
    const timestamp = new Date('2020-01-01T00:00:00Z');
    await fs.utimes(file, timestamp, timestamp);
    const before = await getWorkingDirFingerprint(workingDir);
    const { mode, size, mtimeMs, ctimeMs } = await fs.stat(file);
    await fs.writeFile(file, 'other');
    // Filesystems can round timestamps. Wait until the change is observable.
    await vi.waitFor(
      async () => {
        await fs.utimes(file, timestamp, timestamp);
        const stat = await fs.stat(file);
        expect(stat).toMatchObject({ mode, size, mtimeMs });
        expect(stat.ctimeMs).not.toBe(ctimeMs);
      },
      { timeout: 2000 },
    );
    expect(await getWorkingDirFingerprint(workingDir)).not.toBe(before);
  });

  it('keeps caching a workspace that contains links and notices a link that moves', async () => {
    const nested = path.join(workingDir, 'nested');
    await fs.mkdir(path.join(workingDir, 'first'));
    await fs.mkdir(path.join(workingDir, 'second'));
    const link = path.join(nested, 'linked');
    // Directory junctions also work on Windows without symlink privileges.
    await fs.symlink(path.join(workingDir, 'first'), link, 'junction');
    await fs.symlink(path.join(workingDir, 'missing'), path.join(nested, 'broken'), 'junction');

    const before = await openCache('Read linked');
    expect((await openCache('Read linked')).cacheKey).toBe(before.cacheKey);

    await fs.rm(link);
    await fs.symlink(path.join(workingDir, 'second'), link, 'junction');
    expect((await openCache('Read linked')).cacheKey).not.toBe(before.cacheKey);
  });

  it('retains cache reuse for an unchanged ordinary workspace', async () => {
    const file = path.join(workingDir, 'nested', 'input.txt');
    await fs.writeFile(file, 'same input');
    const before = await openCache('Read input');
    await cacheResponse(before, { output: 'same input' });
    await fs.readFile(file, 'utf8');
    const after = await openCache('Read input');
    expect(after.cacheKey).toBe(before.cacheKey);
    expect(await getCachedResponse(after)).toMatchObject({ output: 'same input', cached: true });
  });
});
