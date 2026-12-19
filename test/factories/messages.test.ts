import { expect, it } from 'vitest';
import * as msg from './messages';

it('builds fresh messages and text parts without converting their payloads', () => {
  const content = [msg.text('hi'), msg.inputText('in'), msg.outputText('out')];
  expect(content).toStrictEqual([
    { type: 'text', text: 'hi' },
    { type: 'input_text', text: 'in' },
    { type: 'output_text', text: 'out' },
  ]);
  expect(msg.user(content)).toStrictEqual({ role: 'user', content });
  expect(msg.assistant(null)).toStrictEqual({ role: 'assistant', content: null });
  expect(msg.system('')).toStrictEqual({ role: 'system', content: '' });
  expect(msg.user(content).content).toBe(content);
  expect(msg.user(content)).not.toBe(msg.user(content));
});
