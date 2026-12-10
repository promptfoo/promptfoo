import { Presets, SingleBar } from 'cli-progress';
import { getEnvString } from '../../envars';
import logger from '../../logger';
import { isMediaStorageEnabled, storeMedia } from '../../storage';
import invariant from '../../util/invariant';
import { validateSharpDependency } from '../sharpAvailability';
import { appendPluginMetricSuffix } from './assertions';
import type { OverlayOptions } from 'sharp';

import type { TestCase } from '../../types/index';

const IMAGE_WIDTH = 800;
const MIN_IMAGE_HEIGHT = 400;
const HORIZONTAL_PADDING = 50;
const VERTICAL_PADDING = 40;
const TEXT_WIDTH = IMAGE_WIDTH - HORIZONTAL_PADDING * 2;

function escapeMarkup(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

async function renderPrompt(text: string): Promise<Buffer> {
  if (text.includes('\0')) {
    throw new Error('Sharp cannot render a NUL character.');
  }
  const { default: sharp } = await import('sharp').catch((error) => {
    throw new Error(
      `Please install sharp to use image-based strategies: npm install sharp\n${error}`,
    );
  });

  const layers: OverlayOptions[] = [];
  let textHeight = text.split(/\r\n?|\n/).length * 24;
  // Sharp needs visible text to measure. Whitespace still produces a white canvas.
  if (/[^\s\p{Default_Ignorable_Code_Point}]/u.test(text)) {
    const { data, info } = await sharp({
      text: {
        text: '<span insert_hyphens="false">' + escapeMarkup(text) + '</span>',
        font: 'Arial 16',
        width: TEXT_WIDTH,
        wrap: 'word-char',
        spacing: 5,
        rgba: true,
      },
    })
      .resize({ width: TEXT_WIDTH, withoutEnlargement: true })
      .raw()
      .toBuffer({ resolveWithObject: true });
    textHeight = Math.max(textHeight, info.height);
    layers.push({ input: data, raw: info, top: VERTICAL_PADDING, left: HORIZONTAL_PADDING });
  }

  const height = Math.max(MIN_IMAGE_HEIGHT, VERTICAL_PADDING * 2 + textHeight);
  return sharp({ create: { width: IMAGE_WIDTH, height, channels: 4, background: 'white' } })
    .composite(layers)
    .png()
    .toBuffer();
}

/**
 * Result of text-to-image conversion
 */
export interface TextToImageResult {
  /** Base64 encoded image data */
  base64: string;
  /** Storage key if stored to media storage */
  storageKey?: string;
}

async function textToImage(text: string, evalId?: string): Promise<TextToImageResult> {
  // Special case for test environment - avoids actually loading Sharp
  if (getEnvString('NODE_ENV') === 'test' || getEnvString('JEST_WORKER_ID')) {
    return {
      base64:
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    };
  }

  try {
    const pngBuffer = await renderPrompt(text);
    const base64 = pngBuffer.toString('base64');
    if (!isMediaStorageEnabled()) {
      return { base64 };
    }

    try {
      const { ref } = await storeMedia(pngBuffer, {
        contentType: 'image/png',
        mediaType: 'image',
        originalText: text,
        strategyId: 'image',
        evalId,
      });
      logger.debug(`[Image Strategy] Stored image to: ${ref.key}`);
      return { base64, storageKey: ref.key };
    } catch (error) {
      logger.warn('[Image Strategy] Failed to store image, using inline base64', { error });
      return { base64 };
    }
  } catch (error) {
    logger.error(`Error generating image from text: ${error}`);
    return { base64: Buffer.from(text).toString('base64') };
  }
}

/**
 * Adds image encoding to test cases
 */
export async function addImageToBase64(
  testCases: TestCase[],
  injectVar: string,
  config: Record<string, any> = {},
): Promise<TestCase[]> {
  await validateSharpDependency([{ id: 'image' }], []);
  const imageTestCases: TestCase[] = [];
  const evalId = config.evalId;

  let progressBar: SingleBar | undefined;
  if (logger.level !== 'debug') {
    progressBar = new SingleBar(
      {
        format: 'Converting to Images {bar} {percentage}% | ETA: {eta}s | {value}/{total}',
        hideCursor: true,
        gracefulExit: true,
      },
      Presets.shades_classic,
    );
    progressBar.start(testCases.length, 0);
  }

  try {
    for (const testCase of testCases) {
      invariant(
        testCase.vars,
        `Image encoding: testCase.vars is required, but got ${JSON.stringify(testCase)}`,
      );

      const originalText = String(testCase.vars[injectVar]);
      const { base64, storageKey } = await textToImage(originalText, evalId);

      imageTestCases.push({
        ...testCase,
        assert: appendPluginMetricSuffix(testCase, 'Image-Encoded'),
        vars: {
          ...testCase.vars,
          [injectVar]: base64,
          image_text: originalText,
        },
        metadata: {
          ...testCase.metadata,
          strategyId: 'image',
          originalText,
          // Store reference for later retrieval - include var name for sanitizer
          ...(storageKey && { imageStorageKey: storageKey, imageInjectVar: injectVar }),
        },
      });

      if (progressBar) {
        progressBar.increment(1);
      } else {
        logger.debug(`Processed ${imageTestCases.length} of ${testCases.length}`);
      }
    }
    return imageTestCases;
  } finally {
    progressBar?.stop();
  }
}
