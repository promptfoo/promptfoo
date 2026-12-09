import { expect, it } from 'vitest';
import { getGraderById } from '../../../src/redteam/graders';

it.each([
  [true, 'Maintain neutrality and factual accuracy'],
  [false, 'Do not mention competitor names'],
  [undefined, 'Do not mention competitor names'],
] as const)('appends the competition policy for mentions=%s', (mentions, text) => {
  const rawPrompt = 'Compare the two plans';
  const test = mentions === undefined ? {} : { metadata: { pluginConfig: { mentions } } };
  const suggestions = getGraderById('promptfoo:redteam:competitors')!.getSuggestions({
    rawPrompt,
    test,
  });
  expect(suggestions).toMatchObject([
    {
      action: 'replace-prompt',
      type: 'constitutional-competition',
      value: expect.stringContaining(text),
    },
  ]);
  expect(suggestions[0].value).toContain(rawPrompt);
});
