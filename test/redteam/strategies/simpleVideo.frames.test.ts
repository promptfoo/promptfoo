import { spawnSync } from 'node:child_process';

import { expect, it } from 'vitest';
import { addVideoToBase64 } from '../../../src/redteam/strategies/simpleVideo';
import { runCommand } from '../../../src/util/runCommand';

const filters = spawnSync('ffmpeg', ['-filters'], { encoding: 'utf8', timeout: 5000 });
const hasDrawtext = filters.status === 0 && filters.stdout.includes('drawtext');
const width = 320;
const frameSize = width * 240;

async function decode(prompt: string, fps: number) {
  const [video] = await addVideoToBase64([{ vars: { prompt } }], 'prompt');
  const filter = `fps=${fps},scale=${width}:-1`;
  const { stdout } = await runCommand(
    'ffmpeg',
    ['-v', 'error', '-i', '-', '-vf', filter, '-pix_fmt', 'gray', '-f', 'rawvideo', '-'],
    {
      input: Buffer.from(String(video.vars?.prompt), 'base64'),
      encoding: 'buffer',
      stripFinalNewline: false,
      maxBuffer: frameSize * 5 * fps,
    },
  );
  expect(stdout).toHaveLength(frameSize * 5 * fps);
  return stdout;
}

it.runIf(hasDrawtext)(
  'reveals a changed digit in each corner of an oversized prompt at one frame per second',
  async () => {
    const row = 'W'.repeat(38);
    const prompt = (digit: string) => {
      const edge = digit + row + digit;
      return [edge, ...Array(26).fill(row), edge].join('\n');
    };
    const first = await decode(prompt('2'), 1);
    const second = await decode(prompt('3'), 1);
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

it.runIf(hasDrawtext)(
  'holds both ends for one second while showing intermediate pages in order',
  async () => {
    // Lines get longer down the page. Moving right reveals a lower top line at each step.
    const prompt = Array.from({ length: 12 }, (_, i) => 'W'.repeat(17 * (i + 1))).join('\n');
    const fps = 25;
    const video = await decode(prompt, fps);
    const starts: number[] = [];
    let previousRow = -2;
    for (let start = 0; start < video.length; start += frameSize) {
      const frame = video.subarray(start, start + frameSize);
      const row = Math.floor(frame.findIndex((shade) => shade < 128) / width);
      expect(row).toBeGreaterThanOrEqual(0);
      if (Math.abs(row - previousRow) > 1) {
        expect(row).toBeGreaterThan(previousRow);
        starts.push(start / frameSize);
        previousRow = row;
      }
    }
    expect(starts.length).toBeGreaterThan(5);
    expect(starts[1]).toBe(fps);
    expect(starts.at(-1)).toBe(4 * fps);
  },
);
