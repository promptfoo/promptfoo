import { expect, it } from 'vitest';
import { filterPrompts } from '../../../src/util/eval/filterPrompts';

it('matches a case-sensitive pattern against prompt IDs and labels in their original order', () => {
  const byLabel = { raw: 'label only', label: 'Chat (v2)' };
  const byId = { raw: 'id only', label: '', id: 'prompt-2' };
  const wrongCase = { raw: 'Chat (v2)', label: 'chat (v2)', id: 'prompt-20' };
  const prompts = [byLabel, wrongCase, byId];
  expect(filterPrompts(prompts)).toEqual(prompts);
  expect(filterPrompts(prompts, 'Chat \\(v2\\)|prompt-[12]\\b')).toEqual([byLabel, byId]);
  expect(filterPrompts(prompts, 'missing')).toEqual([]);
  expect(filterPrompts(prompts, 'v2')).toEqual([byLabel, wrongCase]);
});

it('identifies the option and invalid pattern before filtering', () => {
  expect(() => filterPrompts([], '[')).toThrow('Invalid regex pattern for --filter-prompts: "["');
});
