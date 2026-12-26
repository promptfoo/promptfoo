import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  return { ...actual, readFile: vi.fn(actual.readFile) };
});

import { readFile, writeFile } from '../../../src/util/agent/fsOperations';

describe('agent fsOperations', () => {
  let rootDir: string;

  beforeEach(async () => {
    rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-fs-operations-'));
  });

  afterEach(async () => {
    vi.resetAllMocks();
    await fs.rm(rootDir, { recursive: true, force: true });
  });

  it('returns the full contents for files within the size limit', async () => {
    await fs.writeFile(path.join(rootDir, 'small.txt'), 'small file contents', 'utf8');

    await expect(readFile('small.txt', rootDir)).resolves.toBe('small file contents');
  });

  it('returns full multibyte content when decoded length fits within the limit', async () => {
    const multibyteContent = '你'.repeat(60_000);
    await fs.writeFile(path.join(rootDir, 'multibyte.txt'), multibyteContent, 'utf8');

    await expect(readFile('multibyte.txt', rootDir)).resolves.toBe(multibyteContent);
  });

  it('truncates very large files without using fs.readFile', async () => {
    const maxFileSize = 100_000;
    const oversizedContent = 'a'.repeat(450_000);
    await fs.writeFile(path.join(rootDir, 'large.txt'), oversizedContent, 'utf8');

    const result = await readFile('large.txt', rootDir);

    expect(fs.readFile).not.toHaveBeenCalled();
    expect(result).toBe(
      oversizedContent.slice(0, maxFileSize) +
        `\n\n[truncated — file is ${oversizedContent.length} bytes]`,
    );
  });

  it('rejects writes through dangling symlinks that escape the root', async () => {
    const outsideDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-fs-outside-'));
    const outsideTarget = path.join(outsideDir, 'escaped.js');
    await fs.symlink(outsideTarget, path.join(rootDir, 'escape.js'), 'file');

    try {
      await expect(writeFile('escape.js', 'escaped', rootDir)).rejects.toThrow(
        'Path traversal rejected',
      );
      await expect(fs.stat(outsideTarget)).rejects.toThrow();
    } finally {
      await fs.rm(outsideDir, { recursive: true, force: true });
    }
  });

  it('checks the target extension before overwriting an in-root symlink', async () => {
    const target = path.join(rootDir, 'config.json');
    await fs.writeFile(target, '{}');
    await fs.symlink(target, path.join(rootDir, 'script.js'), 'file');

    await expect(writeFile('script.js', 'replacement', rootDir)).rejects.toThrow('Write rejected');
    expect(await fs.readFile(target, 'utf8')).toBe('{}');
  });

  it('writes new files inside the root', async () => {
    const resolved = await writeFile('nested/new.js', 'export default 1;', rootDir);

    expect(resolved).toBe(path.join(rootDir, 'nested', 'new.js'));
    await expect(fs.readFile(resolved, 'utf8')).resolves.toBe('export default 1;');
  });
});
