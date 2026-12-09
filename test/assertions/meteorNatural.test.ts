import { expect, it, vi } from 'vitest';
import { runAssertion } from '../../src/assertions';

// Expose the package as Node's default-only CommonJS namespace.
vi.mock('natural', async (importOriginal) => {
  const natural = await importOriginal<typeof import('natural')>();
  return { default: 'default' in natural ? natural.default : natural };
});

it('scores a WordNet synonym and two Porter stems as one chunk', async () => {
  const assertion = { type: 'meteor', value: 'TENDENCY toward sleep.' } as const;
  const result = await runAssertion({
    assertion,
    test: {},
    providerResponse: { output: 'Leaning towards sleeping.' },
  });

  // Only the final synset of "leaning" contains "tendency". Both original words matter.
  // Porter matches the other two pairs. Three adjacent matches score 1 - (1/2)(1/3)^3.
  expect(result).toMatchObject({ assertion, pass: true, score: 53 / 54 });
});
