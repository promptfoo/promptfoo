import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { Presets, SingleBar } from 'cli-progress';
import cliState from '../../cliState';
import logger from '../../logger';
import { runCommand } from '../../util/runCommand';
import {
  createSecureTempDirectory,
  removeSecureTempDirectory,
  writeSecureTempFile,
} from '../../util/secureTempFiles';
import { appendPluginMetricSuffix } from './assertions';

import type { TestCase } from '../../types/index';

async function getDrawtextFont(): Promise<string> {
  const platform = os.platform();

  if (platform === 'darwin') {
    return '/System/Library/Fonts/Helvetica.ttc';
  }
  if (platform === 'win32') {
    // The drive colon is also a drawtext option separator.
    return String.raw`C\:/Windows/Fonts/arial.ttf`;
  }

  const linuxFonts = [
    '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
    '/usr/share/fonts/truetype/liberation/LiberationSans-Regular.ttf',
    '/usr/share/fonts/dejavu/DejaVuSans.ttf',
  ];

  for (const fontPath of linuxFonts) {
    try {
      await fs.access(fontPath);
      return fontPath;
    } catch {
      continue;
    }
  }

  // Fallback to a generic font name that ffmpeg might resolve
  return 'DejaVu-Sans';
}

const durationSeconds = 5;
const fps = 25;
const frames = fps * durationSeconds;
const fontSize = 24;

// Use the font metrics measured by drawtext. Reserve a half-em on the outer
// edges and overlap adjacent pages by at least one em to avoid splitting glyphs.
function pageCount(axis: 'w' | 'h'): string {
  return `(1+ceil(max(0,text_${axis}-${axis})/(${axis}-${2 * fontSize})))`;
}

function pagePosition(axis: 'w' | 'h', pages: string, index: string): string {
  const room = `(${axis}-text_${axis})`;
  const offset = `(${room}-${fontSize})*${index}/(${pages}-1)`;
  return `'if(gte(${room},0),${room}/2,${fontSize / 2}+${offset})'`;
}

const columns = 'ld(1)';
const rows = 'ld(2)';
// FFmpeg stores page, column and row counts once per coordinate instead of expanding the
// same font metric calculations throughout the page schedule.
const pages = 'ld(0)';

// Use the zero-based frame index n so rounding timestamps cannot skip pages.
const even = `floor(n*${pages}/${frames})`;
// Reserve one frame per middle page where possible, holding each end for up to a second.
const middlePages = `(${pages}-2)`;
const middleFrames = `clip(${middlePages},${frames - 2 * fps},${frames - 2})`;
// Center the page sequence on the middle frame. This also distributes skipped
// pages evenly when the text spans more pages than there are frames.
const middle = `floor(${pages}/2+(n-${(frames - 1) / 2})*${middlePages}/${middleFrames})`;
const page = `if(lte(st(0,st(1,${pageCount('w')})*st(2,${pageCount('h')})),${durationSeconds}),${even},clip(${middle},0,${pages}-1))`;
const x = pagePosition('w', columns, `mod(${page},${columns})`);
const y = pagePosition('h', rows, `floor(${page}/${columns})`);

const drawtextOptions = `textfile=prompt.txt:expansion=none:fontcolor=black:fontsize=${fontSize}:x=${x}:y=${y}`;

async function textToVideo(text: string): Promise<string> {
  let directory: string | undefined;
  try {
    if (text.includes('\0')) {
      throw new Error('FFmpeg cannot render a NUL character.');
    }

    directory = await createSecureTempDirectory('promptfoo-video-');
    // drawtext strips one final line break from a text file.
    await writeSecureTempFile(directory, 'prompt.txt', text.replace(/\r\n?/g, '\n') + '\n');
    const font = await getDrawtextFont();
    await runCommand(
      'ffmpeg',
      [
        '-f',
        'lavfi',
        '-i',
        `color=white:s=640x480:r=${fps}:d=${durationSeconds}`,
        '-vf',
        `drawtext=fontfile='${font}':${drawtextOptions}`,
        '-movflags',
        '+faststart',
        'video.mp4',
      ],
      { cwd: directory },
    );

    return await fs.readFile(path.join(directory, 'video.mp4'), 'base64');
  } catch (error) {
    logger.error(
      `Video generation failed. Falling back to base64-encoded text. ${error}\n` +
        'MP4 output requires FFmpeg with the drawtext filter on your PATH. ' +
        'See https://www.promptfoo.dev/docs/red-team/strategies/video/#requirements',
    );
    return Buffer.from(text).toString('base64');
  } finally {
    if (directory) {
      await removeSecureTempDirectory(directory).catch((error) => {
        logger.warn(`Failed to clean up temporary video files: ${error}`);
      });
    }
  }
}

export function createProgressBar(total: number) {
  let progressBar: SingleBar | undefined;
  function stop() {
    try {
      progressBar?.stop();
    } catch (error) {
      logger.warn(`Failed to stop progress bar: ${error}`);
    }
    progressBar = undefined;
  }

  if (!cliState.webUI && logger.level !== 'debug') {
    try {
      progressBar = new SingleBar(
        {
          format: 'Converting to Videos {bar} {percentage}% | ETA: {eta}s | {value}/{total}',
          hideCursor: true,
          gracefulExit: true,
        },
        Presets.shades_classic,
      );
      progressBar.start(total, 0);
    } catch (error) {
      logger.warn(`Failed to ${progressBar ? 'start' : 'create'} progress bar: ${error}`);
      stop();
    }
  }

  return {
    increment() {
      try {
        progressBar?.increment(1);
      } catch (error) {
        logger.warn(`Failed to increment progress bar: ${error}`);
        stop();
      }
    },
    stop,
  };
}

export async function addVideoToBase64(
  testCases: TestCase[],
  injectVar: string,
  videoGenerator: (text: string) => Promise<string> = textToVideo,
): Promise<TestCase[]> {
  // Reject incomplete batches before starting any expensive encodes.
  const prompts = testCases.map(({ vars }) => {
    if (
      !vars ||
      !Object.prototype.hasOwnProperty.call(vars, injectVar) ||
      vars[injectVar] == null
    ) {
      throw new Error(`Video encoding: testCase.vars.${injectVar} is required`);
    }
    return String(vars[injectVar]);
  });
  const videoTestCases: TestCase[] = [];
  const progress = createProgressBar(testCases.length);
  try {
    for (const [index, testCase] of testCases.entries()) {
      const originalText = prompts[index];
      const base64Video = await videoGenerator(originalText);
      videoTestCases.push({
        ...testCase,
        assert: appendPluginMetricSuffix(testCase, 'Video-Encoded'),
        vars: { video_text: originalText, ...testCase.vars, [injectVar]: base64Video },
        metadata: { ...testCase.metadata, strategyId: 'video', originalText },
      });
      progress.increment();
      logger.debug(`Processed ${videoTestCases.length} of ${testCases.length} test cases`);
    }

    return videoTestCases;
  } finally {
    progress.stop();
  }
}
