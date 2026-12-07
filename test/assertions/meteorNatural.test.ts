import { expect, it, vi } from 'vitest';
import { runAssertion } from '../../src/assertions';

// Expose the package as Node's default-only CommonJS namespace.
vi.mock('natural', async (importOriginal) => {
  const natural = await importOriginal<typeof import('natural')>();
  return { default: 'default' in natural ? natural.default : natural };
});

it('scores adjacent WordNet and Porter matches using the original words', async () => {
  const assertion = { type: 'meteor', value: 'rejected friend leaves' } as const;
  const result = await runAssertion({
    assertion,
    test: {},
    providerResponse: { output: 'JILTED friends.' },
  });

  // Porter matches friends to friend. WordNet matches jilted to rejected in one lookup.
  // Two consecutive matches among three reference words give F-mean 20/29 and penalty 1/16.
  expect(result).toMatchObject({ assertion, pass: true });
  expect(result.score).toBeCloseTo(75 / 116, 12);
});
