import { expect, it } from 'vitest';
import { appendOpenAiApiPath } from '../../../src/providers/openai/util';

it('trims path separators without changing the query or fragment', () => {
  expect(appendOpenAiApiPath('https://gateway.example/v1///?a=1#test', '//responses', 'b=2')).toBe(
    'https://gateway.example/v1/responses?a=1&b=2#test',
  );
});

it('preserves long runs of separators in the middle of a gateway path', () => {
  const path = `https://gateway.example/${'/'.repeat(100_000)}proxy`;
  expect(appendOpenAiApiPath(`${path}///`, 'responses')).toBe(`${path}/responses`);
});
