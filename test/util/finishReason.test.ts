import { expect, it } from 'vitest';
import { normalizeFinishReason } from '../../src/util/finishReason';

it('preserves standard and unfamiliar reasons after trimming and case normalization', () => {
  for (const reason of ['stop', 'length', 'content_filter', 'tool_calls', 'pause_turn']) {
    expect(normalizeFinishReason(reason)).toBe(reason);
  }
  expect(normalizeFinishReason('\tCustom_Reason\n')).toBe('custom_reason');
});

it.each([
  ['function_call', 'tool_calls'],
  ['max_output_tokens', 'length'],
  [' End_Turn ', 'stop'],
  ['stop_sequence', 'stop'],
  ['max_tokens', 'length'],
  ['model_context_window_exceeded', 'length'],
  ['tool_use', 'tool_calls'],
  ['refusal', 'content_filter'],
  ['tool-calls', 'tool_calls'],
  ['content-filter', 'content_filter'],
])('maps %s to %s', (raw, expected) => {
  expect(normalizeFinishReason(raw)).toBe(expected);
});

it('omits missing, blank and malformed reasons', () => {
  expect(normalizeFinishReason()).toBeUndefined();
  expect(normalizeFinishReason(null)).toBeUndefined();
  expect(normalizeFinishReason(' \t\n')).toBeUndefined();
  // @ts-expect-error Provider payloads can violate the declared type.
  expect(normalizeFinishReason(123)).toBeUndefined();
});

it.each([
  [' CONSTRUCTOR ', 'constructor'],
  [' __PROTO__ ', '__proto__'],
])('should preserve inherited object key %s as a normalized string', (raw, expected) => {
  expect(normalizeFinishReason(raw)).toBe(expected);
});

it.each(['FINISH', 'COMPLETE', 'ERROR_TOXIC', 'content_filtered'])(
  'keeps InvokeModel alias %s local to Bedrock',
  (raw) => {
    expect(normalizeFinishReason(raw)).toBe(raw.toLowerCase());
  },
);
