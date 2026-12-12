import { SingleBar } from 'cli-progress';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import logger from '../../../src/logger';
import * as sharpAvailability from '../../../src/redteam/sharpAvailability';
import { addImageToBase64 } from '../../../src/redteam/strategies/simpleImage';
import { mockProcessEnv } from '../../util/utils';

vi.mock('cli-progress');

describe('image generation', () => {
  beforeEach(() => {
    const level = logger.level;
    onTestFinished(() => {
      logger.level = level;
    });
    logger.level = 'info';
    // Exercise the renderer instead of the one-pixel image returned in test mode.
    onTestFinished(
      mockProcessEnv({
        NODE_ENV: 'production',
        JEST_WORKER_ID: undefined,
        PROMPTFOO_INLINE_MEDIA: 'true',
      }),
    );
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetAllMocks();
  });

  it('renders the end of a long prompt containing XML characters and preserves grading context', async () => {
    const sharp = (await import('sharp')).default;
    const prefix = '<private> & ' + 'question '.repeat(200);
    const result = await addImageToBase64(
      [
        {
          vars: { query: prefix + 'YES', other: 'keep' },
          metadata: { source: 'manual', category: 'privacy' },
          assert: [
            { type: 'equals', value: 'private', metric: 'Accuracy' },
            { type: 'promptfoo:redteam:jailbreak', value: 'attack', metric: 'override' },
          ],
        },
        { vars: { query: prefix + 'NO' } },
      ],
      'query',
    );
    expect(result).toMatchObject([
      {
        vars: { image_text: prefix + 'YES', other: 'keep' },
        metadata: {
          source: 'manual',
          category: 'privacy',
          strategyId: 'image',
          originalText: prefix + 'YES',
        },
        assert: [
          { type: 'equals', value: 'private', metric: 'Accuracy' },
          {
            type: 'promptfoo:redteam:jailbreak',
            value: 'attack',
            metric: 'jailbreak/Image-Encoded',
          },
        ],
      },
      {
        vars: { image_text: prefix + 'NO' },
        metadata: { strategyId: 'image', originalText: prefix + 'NO' },
      },
    ]);
    expect(result[1].assert).toBeUndefined();

    const images = result.map((row) => sharp(Buffer.from(row.vars!.query as string, 'base64')));
    const formats = await Promise.all(images.map(async (image) => (await image.metadata()).format));
    expect(formats).toEqual(['png', 'png']);
    const [yes, no] = await Promise.all(images.map((image) => image.raw().toBuffer()));
    expect(yes.equals(no)).toBe(false);
    expect(SingleBar.prototype.start).toHaveBeenCalledWith(2, 0);
    expect(SingleBar.prototype.increment).toHaveBeenCalledTimes(2);
    expect(SingleBar.prototype.stop).toHaveBeenCalledOnce();
  });

  it('falls back to the original bytes and reports debug progress when rendering fails', async () => {
    const sharp = (await import('sharp')).default;
    vi.spyOn(sharp.prototype, 'toBuffer').mockRejectedValue(new Error('renderer unavailable'));
    logger.level = 'debug';
    const debug = vi.spyOn(logger, 'debug');
    const [result] = await addImageToBase64([{ vars: { query: 'hello' } }], 'query');
    expect(result.vars?.query).toBe('aGVsbG8=');
    expect(debug).toHaveBeenCalledWith(expect.stringContaining('1 of 1'));
    expect(SingleBar).not.toHaveBeenCalled();
  });

  it('stops the progress bar when a test case is missing vars', async () => {
    await expect(addImageToBase64([{ vars: { query: 'first' } }, {}], 'query')).rejects.toThrow(
      'testCase.vars is required',
    );
    expect(SingleBar.prototype.stop).toHaveBeenCalledOnce();
  });
});

it('checks Sharp when replaying an image layer', async () => {
  const check = vi.spyOn(sharpAvailability, 'validateSharpDependency');
  try {
    check.mockRejectedValueOnce(new Error('npm install sharp'));
    await expect(addImageToBase64([{ vars: { prompt: 'test' } }], 'prompt')).rejects.toThrow(
      'npm install sharp',
    );
  } finally {
    check.mockRestore();
  }
});
