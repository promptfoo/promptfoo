import { expect, it } from 'vitest';
import { generateIdFromPrompt } from '../../src/models/prompt';

// SHA-256 compatibility vectors for identifiers referenced by existing database rows.
it('selects the first nonempty label, ID or raw prompt as its identity', () => {
  const abc = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
  for (const prompt of [
    { label: 'abc', id: 'other', raw: 'different' },
    { label: '', id: 'abc', raw: 'different' },
    { id: 'abc', raw: 'different' },
    { id: '', raw: 'abc' },
  ]) {
    expect(generateIdFromPrompt(prompt)).toBe(abc);
  }
  expect(generateIdFromPrompt({ label: ' ', raw: 'abc' })).toBe(
    '36a9e7f1c95b82ffb99743e0c5c4ce95d83c9a430aac59f84ef3cbfab6145068',
  );
});

it('preserves the compact JSON hash for structured prompt content', () => {
  expect(generateIdFromPrompt({ raw: { role: 'user' } })).toBe(
    '6b3061507ef8cc2ca95320f790a9f9ccb3c850ae081df4b6f6e56e40d57203e4',
  );
  expect(generateIdFromPrompt({ raw: ['hello'] })).toBe(
    'c7a0f7154e64cd96c617f251dc12c4396b7234c2856ccf4860ab7af537dfcdd9',
  );
});
