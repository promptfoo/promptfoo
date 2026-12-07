import { aroundEach, describe, expect, it } from 'vitest';
import cliState from '../../../src/cliState';
import { AnthropicLlmRubricProvider } from '../../../src/providers/anthropic/defaults';
import { getDefaultProviders } from '../../../src/providers/defaults';
import { mockHttp } from '../mockHttp';
import { withoutCache } from '../openai/shared';
import { message, streamed, textResponse } from './wireMessage';

import type { WireMessage } from './wireMessage';

const send = mockHttp('');
const model = 'claude-sonnet-5';
const grade = { pass: false, score: 0.2, reason: 'Missing citations.' };
const graded = message(
  [
    { type: 'thinking', thinking: 'Checking the criteria.', signature: 'signature' },
    { type: 'redacted_thinking', data: 'redacted' },
    { type: 'tool_use', id: 'grade-id', name: 'grade_output', input: grade },
  ],
  'tool_use',
);

aroundEach(withoutCache);
function reply(response: WireMessage) {
  send.mockImplementationOnce(async (r) => {
    const body = await r.clone().json();
    return body.stream ? streamed(response) : Response.json(response);
  });
}
const request = () => send.mock.lastCall![0];

it.each([
  ['unscoped', undefined, undefined],
  ['overlapping', undefined, undefined],
  [
    'overlapping',
    { ANTHROPIC_BASE_URL: 'https://explicit.example.test' },
    'https://explicit.example.test',
  ],
  ['overlapping', { ANTHROPIC_BASE_URL: '' }, 'https://api.anthropic.com'],
] as const)(
  'retains each Anthropic role, credential and endpoint after %s selections (override %j)',
  async (source, override, endpoint) => {
    const select = (name: string) => {
      const env = {
        ANTHROPIC_API_KEY: name,
        ANTHROPIC_BASE_URL: `https://${name}.example.test`,
        ANTHROPIC_CUSTOM_HEADERS: `X-Scope: ${name}`,
      };
      if (source === 'unscoped') {
        return getDefaultProviders(env);
      }
      return cliState.withEnv(env, async () => {
        await Promise.resolve();
        return getDefaultProviders(override);
      });
    };
    const [a, b] = await Promise.all([select('a'), select('b')]);
    for (const [key, p] of [
      ['a', a],
      ['b', b],
    ] as const) {
      for (const role of [
        'gradingProvider',
        'gradingJsonProvider',
        'llmRubricProvider',
        'suggestionsProvider',
        'synthesizeProvider',
        'webSearchProvider',
      ] as const) {
        const rubric = role === 'llmRubricProvider';
        send.mockClear();
        reply(rubric ? graded : textResponse('done'));
        const result = await p[role]!.callApi('Grade');
        expect(send).toHaveBeenCalledOnce();
        expect(result.output, result.error).toEqual(rubric ? grade : 'done');
        expect(request().url).toBe((endpoint ?? `https://${key}.example.test`) + '/v1/messages');
        expect(request().headers.get('x-scope')).toBe(key);
        expect(request().headers.get('x-api-key')).toBe(key);
        const body = await request().json();
        expect(body.model).toBe(model);
        if (rubric) {
          expect(body).toMatchObject({
            tool_choice: { type: 'tool', name: 'grade_output' },
            tools: [
              {
                name: 'grade_output',
                input_schema: { required: expect.arrayContaining(['pass', 'score', 'reason']) },
              },
            ],
          });
        }
        if (role === 'webSearchProvider') {
          expect(body.tools).toContainEqual(expect.objectContaining({ name: 'web_search' }));
        }
      }
    }
  },
);

describe.each([false, true])(
  'forced grader verdicts with thinking and redacted blocks (stream=%s)',
  (stream) => {
    it.each([undefined, true])(
      'should parse grades with thinking blocks when showThinking is %s',
      async (showThinking) => {
        const provider = new AnthropicLlmRubricProvider(model, {
          config: { apiKey: 'test-key', showThinking, stream },
        });
        const response = stream ? streamed(graded) : Response.json(graded);
        const create = send.mockResolvedValueOnce(response);

        const result = await provider.callApi('Grade this output');
        expect(result.output).toEqual(grade);
        expect(create).toHaveBeenCalledOnce();
      },
    );
  },
);

it.each([
  ['Invalid JSON', {}, 'invalid JSON'],
  [
    '{}',
    { output_format: { type: 'json_schema', schema: { type: 'object', properties: {} } } },
    'malformed non-string output',
  ],
] as const)('reports malformed grades from %s', async (text, config, error) => {
  const p = new AnthropicLlmRubricProvider('claude-sonnet-4-6', {
    config: { apiKey: 'test-key', ...config },
  });
  reply(textResponse(text));
  expect((await p.callApi('Grade')).error).toContain(error);
  expect((await request().json()).model).toBe('claude-sonnet-4-6');
});
