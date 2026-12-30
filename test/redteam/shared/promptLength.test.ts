import { expect, it } from 'vitest';
import { MULTI_INPUT_VAR } from '../../../src/redteam/constants/plugins';
import {
  getGeneratedPromptOverLimit,
  throwIfTargetPromptExceedsMaxChars,
} from '../../../src/redteam/shared/promptLength';

it('limits decoded generation fields but checks rendered target text', () => {
  const fields = JSON.stringify({ title: 'okay', body: 'okay' });
  expect(getGeneratedPromptOverLimit(fields, 4, MULTI_INPUT_VAR)).toBeUndefined();
  expect(() => throwIfTargetPromptExceedsMaxChars(fields, 4)).toThrow('at prompt');
});

it('reports the offending audio turn and falls back safely on invalid history', () => {
  const prompt = {
    _promptfoo_audio_hybrid: true,
    currentTurn: { role: 'user', transcript: 'hello' },
  };
  expect(() => throwIfTargetPromptExceedsMaxChars(JSON.stringify(prompt), 4)).toThrow(
    'currentTurn.transcript',
  );
  expect(() =>
    throwIfTargetPromptExceedsMaxChars(JSON.stringify({ ...prompt, history: [null] }), 4),
  ).toThrow('at prompt');
});
