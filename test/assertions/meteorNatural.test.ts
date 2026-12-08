import { describe, expect, it, vi } from 'vitest';
import { runAssertion } from '../../src/assertions';

// Expose the package as Node's default-only CommonJS namespace.
vi.mock('natural', async (importOriginal) => {
  const natural = await importOriginal<typeof import('natural')>();
  return { default: 'default' in natural ? natural.default : natural };
});

describe('METEOR with Natural', () => {
  it.each([
    ['CATS. running', 'cat run.', 15 / 16, true],
    // WordNet indexes "automobile" under its original spelling, on both sides.
    ['automobile', 'car', 0.5, true],
    ['car', 'automobile', 0.5, true],
    ['qzxw', 'jvkp', 0, false],
  ] as const)('scores %j against %j', async (output, value, score, pass) => {
    const assertion = { type: 'meteor', value } as const;
    await expect(
      runAssertion({ assertion, test: {}, providerResponse: { output } }),
    ).resolves.toMatchObject({ assertion, pass, score });
  });
});
