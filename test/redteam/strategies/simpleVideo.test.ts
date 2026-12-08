import { access, writeFile } from 'node:fs/promises';
import os from 'node:os';

import { SingleBar } from 'cli-progress';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { runCommand, local, log } = vi.hoisted(() => ({
  runCommand: vi.fn(),
  local: vi.fn(),
  log: { level: 'info', debug: vi.fn(), error: vi.fn(), warn: vi.fn() },
}));

vi.mock('cli-progress');
vi.mock('../../../src/util/runCommand', () => ({ runCommand }));
vi.mock('../../../src/logger', () => ({ default: log }));
vi.mock('../../../src/redteam/remoteGeneration', () => ({ neverGenerateRemote: local }));

let encode: typeof import('../../../src/redteam/strategies/simpleVideo').addVideoToBase64;

beforeEach(async () => {
  // The availability probe caches successful checks for the lifetime of the module.
  vi.resetModules();
  local.mockReturnValue(true);
  log.level = 'info';
  encode = (await import('../../../src/redteam/strategies/simpleVideo')).addVideoToBase64;
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

const seed = { vars: { query: 'hello' } };

describe('video generation', () => {
  it('reuses the FFmpeg probe, quotes filter values and returns the corresponding video bytes', async () => {
    vi.spyOn(os, 'platform').mockReturnValue('win32');
    const paths: string[] = [];
    runCommand.mockImplementation(async (_file: string, args: string[]) => {
      if (args[0] !== '-version') {
        paths.push(args.at(-1)!);
        await writeFile(args.at(-1)!, Buffer.from([0xff, paths.length]));
      }
      return { stdout: '', stderr: '' };
    });

    const query = "It's 12:30\\';[overlay]\n%{pts}";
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
        seed,
      ],
      'query',
    );
    expect(rows).toMatchObject([
      {
        vars: { query: '/wE=', other: 'keep', video_text: query },
        metadata: { pluginId: 'pii', strategyId: 'video', originalText: query },
        assert: [{ metric: 'pii/Video-Encoded' }, { metric: 'Accuracy' }],
      },
      { vars: { query: '/wI=', video_text: 'hello' } },
    ]);

    expect(runCommand).toHaveBeenCalledTimes(3);
    expect(runCommand).toHaveBeenNthCalledWith(1, 'ffmpeg', ['-version']);
    expect(runCommand).toHaveBeenNthCalledWith(2, 'ffmpeg', [
      '-f',
      'lavfi',
      '-i',
      'color=white:s=640x480:d=5',
      '-vf',
      expect.stringContaining(
        String.raw`drawtext=fontfile='C\:/Windows/Fonts/arial.ttf':text='It'\\\''s 12\:30\\'\\\'';[overlay]\n%%{pts}':fontcolor=black:fontsize=24:`,
      ),
      '-y',
      paths[0],
    ]);
    expect(runCommand.mock.calls[2][1]).toContainEqual(expect.stringContaining(":text='hello':"));
    expect(new Set(paths).size).toBe(2);
    for (const path of paths) {
      await expect(access(path)).rejects.toMatchObject({ code: 'ENOENT' });
    }
  });

  it('retains installation guidance and the text fallback when FFmpeg is missing', async () => {
    runCommand.mockRejectedValue(
      Object.assign(new Error('spawn ffmpeg ENOENT'), { code: 'ENOENT' }),
    );
    const [row] = await encode([seed], 'query');
    expect(row.vars?.query).toBe('aGVsbG8=');
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('FFmpeg must be installed'));
    expect(runCommand).toHaveBeenCalledOnce();
  });

  it('removes partial output and preserves the text fallback on an encoding failure', async () => {
    let outputPath: string | undefined;
    runCommand.mockImplementation(async (_file: string, args: string[]) => {
      if (args[0] === '-version') {
        return { stdout: 'FFmpeg', stderr: '' };
      }
      outputPath = args.at(-1)!;
      await writeFile(outputPath, 'partial output');
      throw new Error('FFmpeg encoding failed');
    });

    const [row] = await encode([seed], 'query');
    expect(row.vars?.query).toBe('aGVsbG8=');
    expect(outputPath).toBeDefined();
    await expect(access(outputPath!)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('FFmpeg encoding failed'));
  });

  it('returns the text fallback and debug progress when remote video generation is unavailable', async () => {
    local.mockReturnValue(false);
    log.level = 'debug';
    const [row] = await encode([seed], 'query');
    expect(row.vars?.query).toBe('aGVsbG8=');
    expect(log.debug).toHaveBeenCalledWith(expect.stringContaining('1 of 1'));
  });

  it('rejects a missing vars object', async () => {
    await expect(encode([{}], 'query')).rejects.toThrow('testCase.vars is required');
  });

  it('stops progress and propagates an injected generator failure', async () => {
    const error = new Error('encoding failed');
    await expect(encode([seed], 'query', () => Promise.reject(error))).rejects.toBe(error);
    expect(SingleBar.prototype.stop).toHaveBeenCalledOnce();
  });
});
