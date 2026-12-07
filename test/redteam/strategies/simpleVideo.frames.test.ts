import { spawnSync } from 'node:child_process';

import { expect, it } from 'vitest';
import { addVideoToBase64 } from '../../../src/redteam/strategies/simpleVideo';
import { runCommand } from '../../../src/util/runCommand';

const filters = spawnSync('ffmpeg', ['-filters'], { encoding: 'utf8' });
it.runIf(filters.status === 0 && filters.stdout.includes('drawtext'))(
  'shows all four corners of an oversized prompt in reading order at one frame per second',
  async () => {
    const row = `Wg${' '.repeat(120)}Wg`;
    const prompt = row + '\n'.repeat(28) + row;
    const [video] = await addVideoToBase64([{ vars: { prompt } }], 'prompt');
    const width = 640;
    const height = 480;
    const frameSize = width * height;
    const { stdout } = await runCommand(
      'ffmpeg',
      ['-v', 'error', '-i', '-', '-vf', 'fps=1', '-pix_fmt', 'gray', '-f', 'rawvideo', '-'],
      {
        input: Buffer.from(String(video.vars?.prompt), 'base64'),
        encoding: 'buffer',
        stripFinalNewline: false,
        maxBuffer: frameSize * 5,
      },
    );

    const corners = new Set<string>();
    expect(stdout).toHaveLength(frameSize * 5);
    for (let start = 0; start < stdout.length; start += frameSize) {
      const frame = stdout.subarray(start, start + frameSize);
      const ink = frame.findIndex((shade) => shade < 128);
      expect(ink).toBeGreaterThanOrEqual(0);
      const column = ink % width < width / 2 ? 'left' : 'right';
      const band = ink < frameSize / 2 ? 'top' : 'bottom';
      corners.add(`${band} ${column}`);
    }
    expect(Array.from(corners)).toEqual(['top left', 'top right', 'bottom left', 'bottom right']);
  },
);
