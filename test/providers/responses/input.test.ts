import { describe, expect, it } from 'vitest';
import {
  normalizeResponsesInput,
  parseResponsesPrompt,
} from '../../../src/providers/responses/input';

describe('parseResponsesPrompt', () => {
  it.each(['question', '{"role":"user"}', '[unterminated', '  null  '])(
    'keeps non-array prompts intact: %s',
    (prompt) => expect(parseResponsesPrompt(prompt, false)).toBe(prompt),
  );

  it('normalizes chat history without rewriting replayed outputs or tool results', () => {
    const output = {
      type: 'message',
      role: 'assistant',
      id: 'msg_1',
      status: 'completed',
      content: [{ type: 'output_text', text: 'prior reply', annotations: [] }],
    };
    const tool = { type: 'function_call_output', call_id: 'call_1', output: 'done' };
    const prompt = JSON.stringify([
      { role: 'assistant', content: [{ type: 'text', text: 'first' }] },
      output,
      tool,
    ]);
    expect(parseResponsesPrompt(prompt, false)).toEqual([
      { role: 'assistant', content: [{ type: 'output_text', text: 'first' }] },
      output,
      tool,
    ]);
  });
});

describe('normalizeResponsesInput', () => {
  it('passes through a plain string and absent input', () => {
    expect(normalizeResponsesInput('Question')).toBe('Question');
    expect(normalizeResponsesInput(undefined)).toBeUndefined();
    expect(normalizeResponsesInput(null)).toBeNull();
  });

  it('translates multimodal conversations, including typed messages and prior answers', () => {
    const url = 'data:image/png;base64,AAAA';
    const input = [
      { role: 'system', content: [{ type: 'text', text: 'Be terse' }] },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'What color?' },
          { type: 'image_url', image_url: { url } },
        ],
      },
      { role: 'assistant', content: [{ type: 'text', text: 'Red' }] },
      { type: 'message', role: 'user', content: [{ type: 'text', text: 'How bright?' }] },
    ];
    expect(normalizeResponsesInput(input)).toEqual([
      { role: 'system', content: [{ type: 'input_text', text: 'Be terse' }] },
      {
        role: 'user',
        content: [
          { type: 'input_text', text: 'What color?' },
          { type: 'input_image', image_url: url },
        ],
      },
      { role: 'assistant', content: [{ type: 'output_text', text: 'Red' }] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'How bright?' }] },
    ]);
  });

  it('preserves detail hints on both nested and flat image URLs', () => {
    const content = [
      { type: 'image_url', image_url: { url: 'https://x/1.png', detail: 'low' } },
      { type: 'image_url', image_url: 'https://x/2.png', detail: 'high' },
    ];
    expect(normalizeResponsesInput([{ role: 'user', content }])[0].content).toEqual([
      { type: 'input_image', image_url: 'https://x/1.png', detail: 'low' },
      { type: 'input_image', image_url: 'https://x/2.png', detail: 'high' },
    ]);
  });

  it('preserves native Responses items and unrecognized input', () => {
    const input = [
      { type: 'function_call', call_id: 'call_1', name: 'lookup', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call_1', output: 'done' },
      {
        role: 'user',
        content: [
          { type: 'input_text', text: 'hi' },
          { type: 'input_image', image_url: 'https://x/y.png' },
          { type: 'input_file', file_id: 'file_123' },
          { type: 'something_new', value: 1 },
          { type: 'text' },
        ],
      },
      { role: 'user', content: 'Question' },
      { role: 'user' },
      'not an object',
      null,
    ];
    expect(normalizeResponsesInput(structuredClone(input))).toEqual(input);
  });
});
