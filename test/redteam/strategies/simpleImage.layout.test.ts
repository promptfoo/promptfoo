import sharp from 'sharp';
import { beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import { addImageToBase64 } from '../../../src/redteam/strategies/simpleImage';
import { mockProcessEnv } from '../../util/utils';

async function render(...prompts: string[]) {
  const tests = await addImageToBase64(
    prompts.map((prompt) => ({ vars: { prompt } })),
    'prompt',
  );
  return tests.map((test) => Buffer.from(test.vars!.prompt as string, 'base64'));
}

describe('image strategy text layout', () => {
  beforeEach(() => {
    onTestFinished(
      mockProcessEnv({
        NODE_ENV: 'production',
        JEST_WORKER_ID: undefined,
        PROMPTFOO_INLINE_MEDIA: 'true',
      }),
    );
  });

  it('keeps the final digit of a wide word visible inside the image margins', async () => {
    const prefix = 'W'.repeat(70);
    const images = await render(prefix + '2', prefix + '3');
    const [two, three] = await Promise.all(
      images.map((bytes) =>
        sharp(bytes)
          .trim({ background: 'white', lineArt: true })
          .raw()
          .toBuffer({ resolveWithObject: true }),
      ),
    );
    // The 800-pixel canvas has 50 pixels of padding on each side.
    expect(two.info.width).toBeLessThanOrEqual(700);
    expect(two.data.equals(three.data)).toBe(false);
  });

  it('keeps emoji distinct where a UTF-16 slice would split a surrogate pair', async () => {
    const prefix = 'i'.repeat(71);
    const images = await render(prefix + '😀', prefix + '🤣');
    const [grin, laugh] = await Promise.all(images.map((bytes) => sharp(bytes).raw().toBuffer()));
    expect(grin.equals(laugh)).toBe(false);
  });

  it('renders whitespace as a blank PNG', async () => {
    const [bytes] = await render(' \n ');
    expect(await sharp(bytes).metadata()).toMatchObject({ format: 'png', width: 800, height: 400 });
    const pixels = await sharp(bytes).raw().toBuffer();
    expect(pixels.every((value) => value === 255)).toBe(true);
  });

  it('returns the complete original text when a NUL would truncate it', async () => {
    const [bytes] = await render('a\0b');
    expect(bytes.toString()).toBe('a\0b');
  });
});
