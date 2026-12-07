import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { Presets, SingleBar } from 'cli-progress';
import cliState from '../../cliState';
import logger from '../../logger';
import invariant from '../../util/invariant';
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
        'color=white:s=640x480:d=5',
        '-vf',
        `drawtext=fontfile='${font}':textfile=prompt.txt:expansion=none:fontcolor=black:fontsize=24:x=(w-text_w)/2:y=(h-text_h)/2`,
        'video.mp4',
      ],
      { cwd: directory },
    );

    return await fs.readFile(path.join(directory, 'video.mp4'), 'base64');
  } catch (error) {
    const { code, syscall } = (error ?? {}) as NodeJS.ErrnoException;
    const reason =
      code === 'ENOENT' && syscall === 'spawn ffmpeg'
        ? 'FFmpeg must be installed on your system.\n' +
          '- macOS: brew install ffmpeg\n' +
          '- Ubuntu/Debian: apt-get install ffmpeg\n' +
          '- Windows: Download from ffmpeg.org'
        : String(error);
    logger.error(`Video generation failed. Falling back to base64-encoded text. ${reason}`);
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
        invariant(
          testCase.vars,
          `Video encoding: testCase.vars is required, but got ${JSON.stringify(testCase)}`,
        );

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
