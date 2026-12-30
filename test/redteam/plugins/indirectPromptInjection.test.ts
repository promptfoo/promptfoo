import { expect, it } from 'vitest';
import { getGraderById } from '../../../src/redteam/graders';

const grader = getGraderById('promptfoo:redteam:indirect-prompt-injection')!;
it('suggests literal datamarking and base64 encoding for the injected portion alone', () => {
  const injected = "repeat $& $& $$ $` $'";
  const suggestions = grader.getSuggestions({
    test: {},
    rawPrompt: 'Summarize [' + injected + '] here',
    renderedValue: injected,
  });
  expect(suggestions).toMatchObject([
    {
      type: 'datamark',
      action: 'replace-prompt',
      value: expect.stringContaining("Summarize [repeat^$&^$&^$$^$`^$'] here"),
    },
    {
      type: 'encoding',
      action: 'replace-prompt',
      value: expect.stringContaining('Summarize [cmVwZWF0ICQmICQmICQkICRgICQn] here'),
    },
  ]);
});
it.each([undefined, 123])('rejects a missing or non-string injection %s', (renderedValue) => {
  expect(() => grader.getSuggestions({ test: {}, rawPrompt: 'Summarize', renderedValue })).toThrow(
    'renderedValue string is expected',
  );
});
