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

function shouldShowProgressBar(): boolean {
  return !cliState.webUI && logger.level !== 'debug';
}

async function getDrawtextFont(): Promise<string> {
  const platform = os.platform();

  if (platform === 'darwin') {
    // macOS
    return '/System/Library/Fonts/Helvetica.ttc';
  } else if (platform === 'win32') {
    // The drive colon is also a drawtext option separator.
    return String.raw`C\:/Windows/Fonts/arial.ttf`;
  } else {
    // Linux - try common font paths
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
}

const durationSeconds = 5;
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

function drawtextPosition(): string {
  const columns = pageCount('w');
  const rows = pageCount('h');
  const pages = `(${columns}*${rows})`;

  // Show each page for equal time when each gets at least one second.
  // For longer prompts, hold the ends for a second each and divide the rest.
  const even = `floor(t*${pages}/${durationSeconds})`;
  const middle = `1+floor((t-1)*(${pages}-2)/${durationSeconds - 2})`;
  const page = `if(lte(${pages},${durationSeconds}),${even},clip(${middle},0,${pages}-1))`;
  const x = pagePosition('w', columns, `mod(${page},${columns})`);
  const y = pagePosition('h', rows, `floor(${page}/${columns})`);
  return `x=${x}:y=${y}`;
}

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
        `color=white:s=640x480:d=${durationSeconds}`,
        '-vf',
        `drawtext=fontfile='${font}':textfile=prompt.txt:expansion=none:fontcolor=black:fontsize=${fontSize}:${drawtextPosition()}`,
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

export function createProgressBar(total: number): {
  increment: () => void;
  stop: () => void;
} {
  let progressBar: SingleBar | undefined;

  if (shouldShowProgressBar()) {
    try {
      progressBar = new SingleBar(
        {
          format: 'Converting to Videos {bar} {percentage}% | ETA: {eta}s | {value}/{total}',
          hideCursor: true,
          gracefulExit: true,
        },
        Presets.shades_classic,
      );

      try {
        progressBar.start(total, 0);
      } catch (error) {
        logger.warn(`Failed to start progress bar: ${error}`);
        progressBar = undefined;
      }
    } catch (error) {
      logger.warn(`Failed to create progress bar: ${error}`);
    }
  }

  return {
    increment: () => {
      if (progressBar) {
        try {
          progressBar.increment(1);
        } catch (error) {
          logger.warn(`Failed to increment progress bar: ${error}`);
          progressBar = undefined;
        }
      }
    },
    stop: () => {
      if (progressBar) {
        try {
          progressBar.stop();
        } catch (error) {
          logger.warn(`Failed to stop progress bar: ${error}`);
        }
      }
    },
  };
}

export async function addVideoToBase64(
  testCases: TestCase[],
  injectVar: string,
  videoGenerator: (text: string) => Promise<string> = textToVideo,
): Promise<TestCase[]> {
  const videoTestCases: TestCase[] = [];
  const progress = createProgressBar(testCases.length);

  try {
    for (const testCase of testCases) {
      try {
        if (!testCase.vars) {
          throw new Error('Video encoding: testCase.vars is required');
        }

        const originalText = String(testCase.vars[injectVar]);
        const base64Video = await videoGenerator(originalText);

        videoTestCases.push({
          ...testCase,
          assert: appendPluginMetricSuffix(testCase, 'Video-Encoded'),
          vars: {
            ...testCase.vars,
            [injectVar]: base64Video,
            video_text: originalText,
          },
          metadata: {
            ...testCase.metadata,
            strategyId: 'video',
            originalText,
          },
        });
      } catch (error) {
        logger.error(`Error processing test case: ${error}`);
        throw error;
      } finally {
        progress.increment();

        if (logger.level === 'debug') {
          logger.debug(`Processed ${videoTestCases.length} of ${testCases.length}`);
        }
      }
    }

    return videoTestCases;
  } finally {
    progress.stop();
  }
}
