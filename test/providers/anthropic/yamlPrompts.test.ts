import dedent from 'dedent';
import { expect, it } from 'vitest';
import { parseMessages } from '../../../src/providers/anthropic/util';
import { BEDROCK_MODEL } from '../../../src/providers/bedrock';

const prompt = dedent`
  - role: system
    content: Answer briefly.
  - role: user
    content: My name is Zed.
  - role: assistant
    content: Hello, Zed.
`;
const system = [{ type: 'text', text: 'Answer briefly.' }];
const history = [
  { role: 'user', content: [{ type: 'text', text: 'My name is Zed.' }] },
  { role: 'assistant', content: [{ type: 'text', text: 'Hello, Zed.' }] },
];

it('extracts the system instruction and preserves the final assistant turn of a YAML prompt', () => {
  expect(parseMessages(prompt)).toEqual({ system, extractedMessages: history });
});

it('includes the YAML conversation and follow-up question in the Bedrock Claude request', async () => {
  const params = await BEDROCK_MODEL.CLAUDE_MESSAGES.params(
    {},
    `${prompt}\n- role: user\n  content: What is my name?`,
  );
  expect(params.system).toEqual(system);
  expect(params.messages).toEqual([
    ...history,
    { role: 'user', content: [{ type: 'text', text: 'What is my name?' }] },
  ]);
});

it.each([
  ['malformed YAML', '- role: user\n  content: Note: invalid YAML'],
  ['a YAML list mixing messages and data', '- role: user\n  content: sample\n- score: 2'],
])('preserves %s verbatim as one user message', (_kind, text) => {
  expect(parseMessages(text)).toEqual({
    extractedMessages: [{ role: 'user', content: [{ type: 'text', text }] }],
  });
});
