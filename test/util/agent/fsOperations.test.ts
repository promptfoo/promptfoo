import * as fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  return { ...actual, readFile: vi.fn(actual.readFile), mkdir: vi.fn(actual.mkdir) };
});

import { grepFiles, readFile, writeFile } from '../../../src/util/agent/fsOperations';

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
      await expect(fs.lstat(outsideTarget)).rejects.toMatchObject({ code: 'ENOENT' });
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

  it('does not truncate a file with another name outside the root', async () => {
    const workspace = path.join(rootDir, 'workspace');
    const outside = path.join(rootDir, 'config.json');
    await fs.mkdir(workspace);
    await fs.writeFile(outside, '{}');
    await fs.link(outside, path.join(workspace, 'script.js'));

    await expect(writeFile('script.js', 'replacement', workspace)).rejects.toThrow(
      'Write rejected',
    );
    expect(await fs.readFile(outside, 'utf8')).toBe('{}');
  });

  it.runIf(process.platform !== 'win32')(
    'checks traversal before collapsing parent segments',
    async () => {
      const workspace = path.join(rootDir, 'workspace');
      await fs.mkdir(workspace);
      await fs.mkdir(path.join(rootDir, 'outside'));
      await fs.symlink('../outside', path.join(workspace, 'linked'));
      await fs.writeFile(path.join(workspace, 'script.js'), 'original');

      await expect(writeFile('linked/../script.js', 'replacement', workspace)).rejects.toThrow(
        'Path traversal rejected',
      );
      expect(await fs.readFile(path.join(workspace, 'script.js'), 'utf8')).toBe('original');
      await expect(fs.lstat(path.join(rootDir, 'script.js'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    },
  );

  it('creates and overwrites scripts through an in-root directory link', async () => {
    const inside = path.join(rootDir, 'inside');
    await fs.mkdir(inside);
    await fs.symlink(inside, path.join(rootDir, 'alias'), 'junction');
    const file = 'alias/nested/script.mjs';
    await writeFile(file, 'longer first version', rootDir);
    const written = await writeFile(file, 'new', rootDir);

    expect(written).toBe(path.join(rootDir, file));
    expect(await fs.readFile(path.join(inside, 'nested/script.mjs'), 'utf8')).toBe('new');
  });

  it.runIf(process.platform !== 'win32')(
    'reports matches relative to a symlinked workspace',
    async () => {
      const workspace = path.join(rootDir, 'workspace');
      const alias = path.join(rootDir, 'alias');
      await fs.mkdir(workspace);
      await fs.symlink(workspace, alias, 'dir');
      const file = "it's here.js";
      await fs.writeFile(path.join(workspace, file), "it's here");

      await expect(grepFiles("it's", alias, { path: file })).resolves.toEqual({
        matches: [{ file, line: 1, content: "it's here" }],
        truncated: false,
      });
    },
  );

  it.runIf(process.platform !== 'win32')(
    'parses grep results through a directory alias containing a colon',
    async () => {
      const dir = path.join(rootDir, 'checks:local');
      await fs.mkdir(dir);
      await fs.symlink(dir, path.join(rootDir, 'checks'), 'dir');
      const file = 'checks:local/script.js';
      await fs.writeFile(path.join(rootDir, file), 'first\ntest:a\ntest:b');

      await expect(grepFiles('test', rootDir, { path: 'checks' })).resolves.toEqual({
        matches: [
          { file, line: 2, content: 'test:a' },
          { file, line: 3, content: 'test:b' },
        ],
        truncated: false,
      });
    },
  );

  it('rejects malformed requests before truncating an existing script', async () => {
    const script = path.join(rootDir, 'script.js');
    await fs.writeFile(script, 'original');

    // The event payload is supplied at runtime, outside TypeScript's checks.
    // @ts-expect-error Missing content in an FS_WRITE request.
    await expect(writeFile('script.js', undefined, rootDir)).rejects.toThrow();
    expect(await fs.readFile(script, 'utf8')).toBe('original');
    await expect(writeFile('script.js/', 'replacement', rootDir)).rejects.toThrow();
    expect(await fs.readFile(script, 'utf8')).toBe('original');
  });

  it('rechecks the destination after creating directories', async () => {
    const workspace = path.join(rootDir, 'workspace');
    const outside = path.join(rootDir, 'outside');
    await fs.mkdir(workspace);
    await fs.mkdir(outside);
    vi.mocked(fs.mkdir).mockImplementationOnce(async () => {
      await fs.symlink(outside, path.join(workspace, 'nested'), 'junction');
      return undefined;
    });

    await expect(writeFile('nested/script.js', 'new', workspace)).rejects.toThrow('Write rejected');
    expect(await fs.readdir(outside)).toEqual([]);
  });

  it('writes new files inside the root', async () => {
    const resolved = await writeFile('nested/new.js', 'export default 1;', rootDir);

    expect(resolved).toBe(path.join(rootDir, 'nested', 'new.js'));
    await expect(fs.readFile(resolved, 'utf8')).resolves.toBe('export default 1;');
  });
});
