import { expect, it } from 'vitest';
import { runAssertion } from '../../src/assertions';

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
