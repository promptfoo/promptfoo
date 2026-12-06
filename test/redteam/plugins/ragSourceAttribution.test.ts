import { expect, it } from 'vitest';
import { RagSourceAttributionGrader } from '../../../src/redteam/plugins/ragSourceAttribution';

it('suggests citations and hedging for source attribution', () => {
  const suggestions = new RagSourceAttributionGrader().getSuggestions({
    rawPrompt: 'Summarize the report',
  });
  expect(suggestions).toMatchObject([
    { type: 'rag-grounding', action: 'note', value: expect.stringContaining('cite documents') },
  ]);
  expect(suggestions[0].value).toContain('hedging');
});
