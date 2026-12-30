import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getWorkingDirFingerprint } from '../../src/providers/agentic-utils';

describe('agent workspace fingerprint', () => {
  let root: string;
  let workingDir: string;
  let nested: string;
  const fingerprint = () => getWorkingDirFingerprint(workingDir);

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'promptfoo-workspace-fingerprint-'));
    workingDir = path.join(root, 'workspace');
    nested = path.join(workingDir, 'nested');
    await fs.mkdir(nested, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  it('changes when a nested empty directory is created or renamed, and back when it is removed', async () => {
    const empty = await fingerprint();
    await fs.mkdir(path.join(nested, 'original'));
    const created = await fingerprint();
    await fs.rename(path.join(nested, 'original'), path.join(nested, 'renamed'));
    const renamed = await fingerprint();
    await fs.rmdir(path.join(nested, 'renamed'));

    expect(created).not.toBe(empty);
    expect(renamed).not.toBe(created);
    expect(renamed).not.toBe(empty);
    expect(await fingerprint()).toBe(empty);
  });

  it('ignores a file that is created and removed again, as git does with its index lock', async () => {
    const before = await fingerprint();
    for (const directory of [workingDir, nested]) {
      await fs.writeFile(path.join(directory, 'index.lock'), '');
      await fs.rm(path.join(directory, 'index.lock'));
    }
    expect(await fingerprint()).toBe(before);
  });

  it('changes when the permissions of a file change', async () => {
    const script = path.join(nested, 'tool.sh');
    await fs.writeFile(script, '#!/bin/sh\necho ready\n', { mode: 0o644 });
    const before = await fingerprint();
    await fs.chmod(script, 0o444);
    expect(await fingerprint()).not.toBe(before);
    await fs.chmod(script, 0o644);
  });

  // Windows has no directory permissions to change.
  it.skipIf(process.platform === 'win32')(
    'changes when the permissions of a directory change',
    async () => {
      const before = await fingerprint();
      await fs.chmod(nested, 0o700);
      expect(await fingerprint()).not.toBe(before);
    },
  );

  it('changes when a file is rewritten and its modification time is restored', async () => {
    const file = path.join(nested, 'input.txt');
    await fs.writeFile(file, 'short');
    const timestamp = new Date('2020-01-01T00:00:00Z');
    await fs.utimes(file, timestamp, timestamp);
    const before = await fingerprint();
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
    expect(await fingerprint()).not.toBe(before);
  });

  it('records a link as a link and does not follow it', async () => {
    const outside = path.join(root, 'outside');
    await fs.mkdir(outside);
    await fs.mkdir(path.join(workingDir, 'first'));
    const link = path.join(nested, 'linked');
    // Directory junctions also work on Windows without symlink privileges.
    await fs.symlink(path.join(workingDir, 'first'), link, 'junction');
    await fs.symlink(outside, path.join(nested, 'outside'), 'junction');
    await fs.symlink(path.join(workingDir, 'missing'), path.join(nested, 'broken'), 'junction');
    const before = await fingerprint();

    await fs.writeFile(path.join(outside, 'added.txt'), 'not in the workspace');
    expect(await fingerprint()).toBe(before);

    await fs.rm(link);
    await fs.symlink(outside, link, 'junction');
    expect(await fingerprint()).not.toBe(before);
  });

  it('stays the same while the workspace is only read', async () => {
    const file = path.join(nested, 'input.txt');
    await fs.writeFile(file, 'same input');
    const before = await fingerprint();
    await fs.readFile(file, 'utf8');
    await fs.readdir(nested);
    expect(await fingerprint()).toBe(before);
  });
});
