import { access, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { SingleBar } from 'cli-progress';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { addVideoToBase64 as encode } from '../../../src/redteam/strategies/simpleVideo';

const { runCommand, log } = vi.hoisted(() => ({
  runCommand: vi.fn(),
  log: { level: 'info', debug: vi.fn(), error: vi.fn(), warn: vi.fn() },
}));

vi.mock('cli-progress');
vi.mock('../../../src/util/runCommand', () => ({ runCommand }));
vi.mock('../../../src/logger', () => ({ default: log }));

afterEach(() => {
  log.level = 'info';
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

const seed = { vars: { query: 'hello' } };

describe('video generation', () => {
  it('renders literal text by default and returns the corresponding video bytes', async () => {
    vi.spyOn(os, 'platform').mockReturnValue('win32');
    const directories: string[] = [];
    const prompts: string[] = [];
    runCommand.mockImplementation(
      async (_file: string, args: string[], { cwd }: { cwd: string }) => {
        directories.push(cwd);
        prompts.push(await readFile(path.join(cwd, 'prompt.txt'), 'utf8'));
        await writeFile(path.join(cwd, args.at(-1)!), Buffer.from([0xff, prompts.length]));
      },
    );

    const query = "It's 12:30\\';[overlay]\nCafé 100% %{pts}\r\n";
    const rows = await encode(
      [
        {
          vars: { query, other: 'keep' },
          metadata: { pluginId: 'pii' },
          assert: [
            { type: 'promptfoo:redteam:pii', metric: 'override' },
            { type: 'contains', metric: 'Accuracy', value: 'safe' },
          ],
        },
        { vars: { ...seed.vars, video_text: 'keep' } },
      ],
      'query',
    );
    expect(rows).toMatchObject([
      {
        vars: { query: '/wE=', other: 'keep', video_text: query },
        metadata: { pluginId: 'pii', strategyId: 'video', originalText: query },
        assert: [{ metric: 'pii/Video-Encoded' }, { metric: 'Accuracy' }],
      },
      { vars: { query: '/wI=', video_text: 'keep' } },
    ]);

    expect(prompts).toEqual(["It's 12:30\\';[overlay]\nCafé 100% %{pts}\n\n", 'hello\n']);
    expect(runCommand).toHaveBeenCalledWith(
      'ffmpeg',
      expect.arrayContaining([
        'color=white:s=640x480:r=25:d=5',
        expect.stringContaining(
          String.raw`drawtext=fontfile='C\:/Windows/Fonts/arial.ttf':textfile=prompt.txt:expansion=none:`,
        ),
      ]),
      { cwd: directories[0] },
    );
    expect(new Set(directories).size).toBe(2);
    for (const directory of directories) {
      await expect(access(directory)).rejects.toMatchObject({ code: 'ENOENT' });
    }
  });

  it('removes partial output and preserves the text fallback on an encoding failure', async () => {
    let directory: string | undefined;
    runCommand.mockImplementation(
      async (_file: string, args: string[], { cwd }: { cwd: string }) => {
        directory = cwd;
        await writeFile(path.join(cwd, args.at(-1)!), 'partial output');
        throw new Error('FFmpeg encoding failed');
      },
    );

    const [row] = await encode([seed], 'query');
    expect(row.vars?.query).toBe('aGVsbG8=');
    expect(directory).toBeDefined();
    await expect(access(directory!)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('FFmpeg encoding failed'));
    expect(log.error).toHaveBeenCalledWith(
      expect.stringContaining('FFmpeg with the drawtext filter'),
    );
  });

  it('falls back to the complete text when FFmpeg would stop at a NUL', async () => {
    log.level = 'debug';
    const [row] = await encode([{ vars: { query: 'a\0b' } }], 'query');
    expect(row.vars?.query).toBe('YQBi');
    expect(runCommand).not.toHaveBeenCalled();
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('NUL'));
    expect(log.debug).toHaveBeenCalledWith(expect.stringContaining('1 of 1'));
  });

  it('rejects a missing injection variable before encoding', async () => {
    const generate = vi.fn();
    for (const input of [{}, { vars: { unrelated: 'text' } }]) {
      await expect(encode([seed, input], 'query', generate)).rejects.toThrow('query');
    }
    expect(generate).not.toHaveBeenCalled();
  });

  it('delivers video even when the injection variable is video_text', async () => {
    const input = { vars: { video_text: 'hello' } };
    const [row] = await encode([input], 'video_text', async () => 'encoded');
    expect(row.vars?.video_text).toBe('encoded');
    expect(row.metadata?.originalText).toBe('hello');
  });

  it('releases a broken progress display while still generating videos', async () => {
    vi.mocked(SingleBar.prototype.increment).mockImplementationOnce(() => {
      throw new Error('broken');
    });
    expect(await encode([seed, seed], 'query', async () => 'encoded')).toHaveLength(2);
    expect(SingleBar.prototype.stop).toHaveBeenCalledOnce();
  });

  it('stops progress and propagates an injected generator failure', async () => {
    const error = new Error('encoding failed');
    await expect(encode([seed], 'query', () => Promise.reject(error))).rejects.toBe(error);
    expect(SingleBar.prototype.stop).toHaveBeenCalledOnce();
  });
});
