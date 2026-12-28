import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  return { ...actual, readFile: vi.fn(actual.readFile) };
});

import { readFile } from '../../../src/util/agent/fsOperations';

describe('agent fsOperations readFile', () => {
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
});
