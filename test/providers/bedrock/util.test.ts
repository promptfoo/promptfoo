import { expect, it } from 'vitest';
import { novaOutputFromMessage, novaParseMessages } from '../../../src/providers/bedrock/util';

it('extracts both tool calls in order while discarding the wrapper text', () => {
  const first = { name: 'add', toolUseId: '123', input: { a: 1 } };
  const second = { name: 'find', toolUseId: '456', input: { q: 'cat' } };
  const content = [
    { text: 'Before' },
    { toolUse: first },
    { text: 'Between' },
    { toolUse: second },
  ];
  const output = novaOutputFromMessage({ output: { message: { role: 'assistant', content } } });
  expect(output?.split('\n\n').map((call) => JSON.parse(call))).toEqual([first, second]);
});

it('separates text blocks with a blank line', () => {
  const message = { role: 'assistant', content: [{ text: 'One' }, { text: 'Two' }] };
  expect(novaOutputFromMessage({ output: { message } })).toBe('One\n\nTwo');
});

it('leaves a missing output undefined', () => {
  expect(novaOutputFromMessage({})).toBeUndefined();
  expect(novaOutputFromMessage({ output: { message: { role: 'assistant' } } })).toBeUndefined();
});

it('extracts the JSON system message, preserving arrays and wrapping text', () => {
  const user = { role: 'user', content: [{ text: 'First' }, { text: 'Second' }] };
  const input = JSON.stringify([
    { role: 'system', content: 'Be brief' },
    user,
    { role: 'assistant', content: 'OK' },
  ]);
  expect(novaParseMessages(input)).toEqual({
    system: [{ text: 'Be brief' }],
    extractedMessages: [user, { role: 'assistant', content: [{ text: 'OK' }] }],
  });
});

it('preserves continuation lines and turns in a plain-text conversation', () => {
  const input = '  system: Be brief\n  user: First\n  assistant: OK\n  More?\n\n  user: Last';
  expect(novaParseMessages(input)).toEqual({
    system: [{ text: 'Be brief' }],
    extractedMessages: [
      { role: 'user', content: [{ text: 'First' }] },
      { role: 'assistant', content: [{ text: 'OK\nMore?' }] },
      { role: 'user', content: [{ text: 'Last' }] },
    ],
  });
});
