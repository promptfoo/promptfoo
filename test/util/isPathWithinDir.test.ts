import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isPathWithinDir } from '../../src/util/isPathWithinDir';

describe('isPathWithinDir', () => {
  let testRoot: string;
  let workspace: string;
  let outsideDir: string;

  beforeEach(async () => {
    testRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'permissions-test-'));
    workspace = path.join(testRoot, 'workspace');
    outsideDir = path.join(testRoot, 'outside');

    await fs.mkdir(workspace);
    await fs.mkdir(outsideDir);
    await fs.mkdir(path.join(workspace, 'subdir'));

    await fs.writeFile(path.join(workspace, 'file.txt'), 'test');
    await fs.writeFile(path.join(workspace, 'subdir', 'nested.txt'), 'test');
    await fs.writeFile(path.join(outsideDir, 'external.txt'), 'test');

    // Create a symlink that points outside the workspace (for symlink attack testing)
    await fs.symlink(path.join(outsideDir, 'external.txt'), path.join(workspace, 'evil-symlink'));
  });

  afterEach(async () => {
    await fs.rm(testRoot, { recursive: true, force: true });
  });

  it('should allow files within directory', async () => {
    await expect(isPathWithinDir('file.txt', workspace)).resolves.toBe(true);
    await expect(isPathWithinDir('./file.txt', workspace)).resolves.toBe(true);
    await expect(isPathWithinDir('subdir/nested.txt', workspace)).resolves.toBe(true);
    await expect(isPathWithinDir('./subdir/nested.txt', workspace)).resolves.toBe(true);
    await expect(isPathWithinDir(path.join(workspace, 'file.txt'), workspace)).resolves.toBe(true);
  });

  it('should block files outside directory using relative paths', async () => {
    await expect(isPathWithinDir('../outside/external.txt', workspace)).resolves.toBe(false);
    await expect(isPathWithinDir('../../external.txt', workspace)).resolves.toBe(false);
  });

  it('should block files outside directory using absolute paths', async () => {
    await expect(isPathWithinDir('/etc/hosts', workspace)).resolves.toBe(false);
    await expect(isPathWithinDir(path.join(outsideDir, 'external.txt'), workspace)).resolves.toBe(
      false,
    );
  });

  it('should block access to parent directory', async () => {
    await expect(isPathWithinDir('..', workspace)).resolves.toBe(false);
    await expect(isPathWithinDir('../', workspace)).resolves.toBe(false);
  });

  it('should allow directory itself', async () => {
    await expect(isPathWithinDir('.', workspace)).resolves.toBe(true);
    await expect(isPathWithinDir(workspace, workspace)).resolves.toBe(true);
  });

  it('should handle path traversal attempts', async () => {
    await expect(isPathWithinDir('subdir/../../outside/external.txt', workspace)).resolves.toBe(
      false,
    );
  });

  it('should block symlinks that point outside directory (symlink attack)', async () => {
    await expect(isPathWithinDir('evil-symlink', workspace)).resolves.toBe(false);
  });

  it('should allow symlinks that resolve inside directory', async () => {
    await fs.symlink(
      path.join(workspace, 'file.txt'),
      path.join(workspace, 'inside-symlink'),
      'file',
    );

    await expect(isPathWithinDir('inside-symlink', workspace)).resolves.toBe(true);
  });

  it('should block paths through symlinked directories that point outside', async () => {
    await fs.symlink(outsideDir, path.join(workspace, 'evil-dir'), 'dir');

    await expect(isPathWithinDir('evil-dir/external.txt', workspace)).resolves.toBe(false);
    await expect(isPathWithinDir('evil-dir/new-file.js', workspace)).resolves.toBe(false);
  });

  it('should reject dangling symlinks that point outside directory', async () => {
    await fs.symlink(
      path.join(outsideDir, 'created-later.js'),
      path.join(workspace, 'dangling-symlink'),
      'file',
    );

    const link = path.join(workspace, 'dangling-symlink');
    for (const name of ['dangling-symlink', link + path.sep, [link, '', 'new.js'].join(path.sep)]) {
      await expect(isPathWithinDir(name, workspace)).resolves.toBe(false);
    }
  });

  it('checks parent segments after resolving symlinks', async () => {
    await fs.mkdir(path.join(outsideDir, 'child'));
    await fs.symlink(path.join(outsideDir, 'child'), path.join(workspace, 'linked'), 'dir');
    await fs.writeFile(path.join(workspace, 'external.txt'), 'inside');

    const relative = ['linked', '..', 'external.txt'].join(path.sep);
    const absolute = workspace + path.sep + relative;
    // Windows may normalize the parent segment before following the link.
    const inside =
      (await fs.realpath(absolute)) === (await fs.realpath(path.join(workspace, 'external.txt')));
    await expect(isPathWithinDir(relative, workspace)).resolves.toBe(inside);
    await expect(isPathWithinDir(absolute, workspace)).resolves.toBe(inside);
    await expect(isPathWithinDir('missing/../../outside/new.js', workspace)).resolves.toBe(false);
  });

  it.runIf(process.platform === 'linux')('rejects lossy decoding of symlink targets', async () => {
    const raw = Buffer.concat([Buffer.from(path.join(workspace, 'dir')), Buffer.of(0xff)]);
    await fs.mkdir(raw);
    await fs.symlink(raw, path.join(workspace, 'alias'));
    await fs.symlink(outsideDir, path.join(workspace, 'dir\ufffd'));

    await expect(isPathWithinDir('alias/new.js', workspace)).resolves.toBe(false);
    await expect(isPathWithinDir('valid\ufffd.js', workspace)).resolves.toBe(true);
  });

  it('should allow entries whose names start with two dots', async () => {
    await fs.mkdir(path.join(workspace, '..cache'));
    await fs.writeFile(path.join(workspace, '..cache', 'file.txt'), 'test');

    await expect(isPathWithinDir('..cache/file.txt', workspace)).resolves.toBe(true);
    await expect(isPathWithinDir('..cache/new-file.txt', workspace)).resolves.toBe(true);
  });

  it('should allow non-existent paths within directory (for Write tool)', async () => {
    await expect(isPathWithinDir('nonexistent.txt', workspace)).resolves.toBe(true);
    await expect(isPathWithinDir('subdir/new-file.txt', workspace)).resolves.toBe(true);

    await expect(isPathWithinDir('../nonexistent.txt', workspace)).resolves.toBe(false);
    await expect(isPathWithinDir('../../nonexistent.txt', workspace)).resolves.toBe(false);
  });

  it('should throw error immediately if directory itself does not exist', async () => {
    const nonExistentDir = path.join(testRoot, 'does-not-exist');

    await expect(isPathWithinDir('file.txt', nonExistentDir)).rejects.toThrow(
      'Directory does not exist or is inaccessible',
    );
    await expect(isPathWithinDir('subdir/file.txt', nonExistentDir)).rejects.toThrow(
      'Directory does not exist or is inaccessible',
    );
  });
});
