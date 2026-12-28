import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { processDiff } from '../../../src/codeScan/git/diffProcessor';

const mockRunCommand = vi.hoisted(() => vi.fn());

vi.mock('../../../src/util/runCommand', () => ({
  runCommand: mockRunCommand,
}));

describe('processDiff', () => {
  beforeEach(() => {
    mockRunCommand.mockReset();
  });

  afterEach(() => {
    vi.resetAllMocks();
  });

  it('counts missing objects without attempting an unbounded read', async () => {
    const sha = 'f'.repeat(40);
    mockRunCommand
      .mockResolvedValueOnce({ stdout: `:000000 100644 ${'0'.repeat(40)} ${sha} A\0file.ts\0` })
      .mockResolvedValueOnce({ stdout: '1\t0\tfile.ts\0' })
      .mockResolvedValueOnce({ stdout: `${sha} missing\n` });
    expect(await processDiff('/repo', 'base', 'head')).toMatchObject({
      totalFiles: 1,
      files: [{ skipReason: 'diff error' }],
    });
    expect(mockRunCommand).toHaveBeenCalledTimes(3);
  });

  it('skips newly recognized binary formats from binary-extensions 3.2.0', async () => {
    // .dylib is already denylisted and .sqlite is explicitly treated as text.
    const extensions = ['dds', 'msi', 'msp', 'p12', 'pfx', 'sqlite3', 'wasm'];
    const files = extensions.map((extension, index) => ({
      path: `fixture.${extension}`,
      sha: `${index + 1}`.repeat(40),
    }));
    const rawDiff = files
      .flatMap(({ path, sha }) => [`:000000 100644 ${'0'.repeat(40)} ${sha} A`, path])
      .concat('')
      .join('\0');
    const numstat = files.map(({ path }) => `1\t0\t${path}\0`).join('');
    const blobSizes = files.map(({ sha }) => `${sha} blob 4`).join('\n');

    mockRunCommand
      .mockResolvedValueOnce({ stdout: rawDiff })
      .mockResolvedValueOnce({ stdout: numstat })
      .mockResolvedValueOnce({ stdout: blobSizes });

    const { files: result } = await processDiff('/repo', 'base', 'head');

    expect(result).toHaveLength(extensions.length);
    expect(result).toEqual(
      files.map(({ path }) =>
        expect.objectContaining({
          path,
          linesAdded: 1,
          linesRemoved: 0,
          isText: false,
          skipReason: 'binary',
        }),
      ),
    );
    expect(mockRunCommand).toHaveBeenCalledTimes(3);
    for (const format of ['--raw', '--numstat']) {
      expect(mockRunCommand).toHaveBeenCalledWith(
        'git',
        expect.arrayContaining([
          'diff',
          format,
          '-z',
          '--no-ext-diff',
          '--ignore-submodules=none',
          'base...head',
        ]),
        { cwd: '/repo' },
      );
    }
    expect(mockRunCommand).toHaveBeenNthCalledWith(
      3,
      'git',
      ['cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'],
      {
        cwd: '/repo',
        input: files.map(({ sha }) => sha).join('\n'),
      },
    );
  });
});
