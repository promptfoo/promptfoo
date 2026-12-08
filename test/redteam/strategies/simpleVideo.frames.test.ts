import { spawnSync } from 'node:child_process';

import { expect, it } from 'vitest';
import { addVideoToBase64 } from '../../../src/redteam/strategies/simpleVideo';
import { runCommand } from '../../../src/util/runCommand';

const filters = spawnSync('ffmpeg', ['-filters'], { encoding: 'utf8', timeout: 5000 });
const testVideo = it.runIf(filters.status === 0 && filters.stdout.includes('drawtext'));
const width = 320;
const frameSize = width * 240;

async function decode(prompt: string, fps: number) {
  const [video] = await addVideoToBase64([{ vars: { prompt } }], 'prompt');
  const expectedBytes = frameSize * 5 * fps;
  const filter = `fps=${fps},scale=${width}:-1`;
  const { stdout } = await runCommand(
    'ffmpeg',
    ['-v', 'error', '-i', '-', '-vf', filter, '-pix_fmt', 'gray', '-f', 'rawvideo', '-'],
    {
      input: Buffer.from(String(video.vars?.prompt), 'base64'),
      encoding: 'buffer',
      stripFinalNewline: false,
      maxBuffer: expectedBytes,
    },
  );
  expect(stdout).toHaveLength(expectedBytes);
  return stdout;
}

testVideo('shows each corner of oversized text at one frame per second', async () => {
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
});

testVideo.each([
  { pages: 7, hold: 25 },
  { pages: 77, hold: 25 },
  { pages: 81, hold: 23 },
])('shows $pages pages in order with $hold-frame holds', async ({ pages, hold }) => {
  // Each 24-pixel em space advances by one font size. Place one H on each page,
  // spaced a little farther apart than the page offsets so the H moves right.
  const space = '\u2003';
  const prompt = space.repeat(2) + Array(pages).fill('H').join(space.repeat(24)) + space.repeat(2);
  const video = await decode(prompt, 25);
  const starts: number[] = [];
  let previousColumn = Number.NEGATIVE_INFINITY;
  for (let start = 0; start < video.length; start += frameSize) {
    const center = start + frameSize / 2;
    const column = video.subarray(center, center + width).findIndex((shade) => shade < 128);
    expect(column).toBeGreaterThanOrEqual(0);
    if (Math.abs(column - previousColumn) > 1) {
      expect(column).toBeGreaterThan(previousColumn);
      starts.push(start / frameSize);
      previousColumn = column;
    }
  }
  expect(starts).toHaveLength(pages);
  expect(starts[1]).toBe(hold);
  expect(starts.at(-1)).toBe(125 - hold);
});
