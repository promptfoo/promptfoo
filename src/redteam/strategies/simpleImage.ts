import { Presets, SingleBar } from 'cli-progress';
import { getEnvString } from '../../envars';
import logger from '../../logger';
import { isMediaStorageEnabled, storeMedia } from '../../storage';
import invariant from '../../util/invariant';
import { appendPluginMetricSuffix } from './assertions';
import type { OverlayOptions } from 'sharp';

import type { TestCase } from '../../types/index';

const IMAGE_WIDTH = 800;
const MIN_IMAGE_HEIGHT = 400;
const HORIZONTAL_PADDING = 50;
const VERTICAL_PADDING = 40;
const TEXT_WIDTH = IMAGE_WIDTH - HORIZONTAL_PADDING * 2;

function escapeMarkup(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

async function renderPrompt(text: string): Promise<Buffer> {
  if (text.includes('\0')) {
    throw new Error('Sharp cannot render a NUL character.');
  }
  const { default: sharp } = await import('sharp').catch((error) => {
    throw new Error('Please install sharp to use image-based strategies: npm install sharp', {
      cause: error,
    });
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

/**
 * Converts text to an image and then to base64 encoded string
 * using the sharp library which has better cross-platform support than canvas
 */
async function textToImage(
  text: string,
  options?: { evalId?: string; storeToStorage?: boolean },
): Promise<TextToImageResult> {
  // Special case for test environment - avoids actually loading Sharp
  if (getEnvString('NODE_ENV') === 'test' || getEnvString('JEST_WORKER_ID')) {
    return {
      base64:
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    };
  }

  try {
    const pngBuffer = await renderPrompt(text);
    const base64Image = pngBuffer.toString('base64');

    // Store to media storage if enabled
    const useStorage = options?.storeToStorage ?? isMediaStorageEnabled();
    if (useStorage) {
      try {
        const { ref } = await storeMedia(pngBuffer, {
          contentType: 'image/png',
          mediaType: 'image',
          originalText: text,
          strategyId: 'image',
          evalId: options?.evalId,
        });
        logger.debug(`[Image Strategy] Stored image to: ${ref.key}`);
        return { base64: base64Image, storageKey: ref.key };
      } catch (storageError) {
        logger.warn(`[Image Strategy] Failed to store image, using inline base64`, {
          error: storageError,
        });
      }
    }

    return { base64: base64Image };
  } catch (error) {
    logger.error(`Error generating image from text: ${error}`);
    // Return fallback if image generation fails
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

  for (const testCase of testCases) {
    invariant(
      testCase.vars,
      `Image encoding: testCase.vars is required, but got ${JSON.stringify(testCase)}`,
    );

    const originalText = String(testCase.vars[injectVar]);

    // Convert text to image and then to base64
    const imageResult = await textToImage(originalText, { evalId });

    imageTestCases.push({
      ...testCase,
      assert: appendPluginMetricSuffix(testCase, 'Image-Encoded'),
      vars: {
        ...testCase.vars,
        // Use base64 for the prompt (provider expects this)
        [injectVar]: imageResult.base64,
        image_text: originalText,
      },
      metadata: {
        ...testCase.metadata,
        strategyId: 'image',
        originalText,
        // Store reference for later retrieval - include var name for sanitizer
        ...(imageResult.storageKey && {
          imageStorageKey: imageResult.storageKey,
          imageInjectVar: injectVar,
        }),
      },
    });

    if (progressBar) {
      progressBar.increment(1);
    } else {
      logger.debug(`Processed ${imageTestCases.length} of ${testCases.length}`);
    }
  }

  if (progressBar) {
    progressBar.stop();
  }

  return imageTestCases;
}
