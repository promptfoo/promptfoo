import { spawnSync } from 'node:child_process';

import { expect, it } from 'vitest';
import { addVideoToBase64 } from '../../../src/redteam/strategies/simpleVideo';
import { runCommand } from '../../../src/util/runCommand';

const width = 640;
const frameSize = width * 480;

async function samples(digit: string) {
  const row = 'W'.repeat(38);
  const edge = digit + row + digit;
  const prompt = [edge, ...Array(26).fill(row), edge].join('\n');
  const [video] = await addVideoToBase64([{ vars: { prompt } }], 'prompt');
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
  expect(stdout).toHaveLength(frameSize * 5);
  return stdout;
}

const filters = spawnSync('ffmpeg', ['-filters'], { encoding: 'utf8' });
it.runIf(filters.status === 0 && filters.stdout.includes('drawtext'))(
  'reveals a changed digit in each corner of an oversized prompt at one frame per second',
  async () => {
    const first = await samples('2');
    const second = await samples('3');
    const corners = new Set<string>();
    for (let pixel = 0; pixel < first.length; pixel++) {
      // Count changes in ink, allowing for minor differences from video compression.
      if (Math.abs(first[pixel] - second[pixel]) > 100) {
        const column = pixel % width < width / 2 ? 'left' : 'right';
        const band = pixel % frameSize < frameSize / 2 ? 'top' : 'bottom';
        corners.add(`${band} ${column}`);
      }
    }
    expect(corners).toEqual(new Set(['top left', 'top right', 'bottom left', 'bottom right']));
  },
);
