import { Presets, SingleBar } from 'cli-progress';
import logger from '../../logger';
import invariant from '../../util/invariant';
import { appendPluginMetricSuffix } from './assertions';

import type { TestCase } from '../../types/index';

export interface EncodedMedia {
  base64: string;
  storageKey?: string;
}

export async function encodeMedia(
  strategyId: 'audio' | 'image',
  testCases: TestCase[],
  injectVar: string,
  config: { evalId?: string },
  convert: (text: string, evalId: string | undefined, testCase: TestCase) => Promise<EncodedMedia>,
): Promise<TestCase[]> {
  const encoded: TestCase[] = [];
  const evalId = config.evalId;
  const isImage = strategyId === 'image';
  const label = isImage ? 'Image' : 'Audio';

  let progressBar: SingleBar | undefined;
  if (logger.level !== 'debug') {
    progressBar = new SingleBar(
      {
        format: `Converting to ${isImage ? 'Images' : 'Audio'} {bar} {percentage}% | ETA: {eta}s | {value}/{total}`,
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
        `${label} encoding: testCase.vars is required, but got ${JSON.stringify(testCase)}`,
      );
      const originalText = String(testCase.vars[injectVar]);
      const { base64, storageKey } = await convert(originalText, evalId, testCase);
      encoded.push({
        ...testCase,
        assert: appendPluginMetricSuffix(testCase, `${label}-Encoded`),
        vars: {
          ...testCase.vars,
          [injectVar]: base64,
          ...(isImage && { image_text: originalText }),
        },
        metadata: {
          ...testCase.metadata,
          strategyId,
          originalText,
          ...(storageKey &&
            (isImage
              ? { imageStorageKey: storageKey, imageInjectVar: injectVar }
              : { audioStorageKey: storageKey, audioInjectVar: injectVar })),
        },
      });

      if (progressBar) {
        progressBar.increment(1);
      } else {
        logger.debug(`Processed ${encoded.length} of ${testCases.length}`);
      }
    }
  } catch (error) {
    try {
      progressBar?.stop();
    } catch {
      // A terminal failure must not mask the conversion error.
    }
    throw error;
  }
  progressBar?.stop();
  return encoded;
}
