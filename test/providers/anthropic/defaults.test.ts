import { afterEach, aroundEach, expect, it, vi } from 'vitest';
import cliState from '../../../src/cliState';
import { AnthropicLlmRubricProvider } from '../../../src/providers/anthropic/defaults';
import { AnthropicMessagesProvider } from '../../../src/providers/anthropic/messages';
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
afterEach(() => vi.restoreAllMocks());
function reply(response: WireMessage) {
  send.mockImplementationOnce(async (r) => {
    const body = await r.clone().json();
    return body.stream ? streamed(response) : Response.json(response);
  });
}
const request = () => send.mock.lastCall![0];

function expectGradingTool(body: { tool_choice: unknown; tools: unknown }) {
  expect(body.tool_choice).toEqual({ type: 'tool', name: 'grade_output' });
  expect(body.tools).toMatchObject([
    {
      name: 'grade_output',
      input_schema: { required: expect.arrayContaining(['pass', 'score', 'reason']) },
    },
  ]);
}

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
    const [a, anotherA, b] = await Promise.all([select('a'), select('a'), select('b')]);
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
        expect(p[role]).not.toBe(anotherA[role]);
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
          expectGradingTool(body);
        }
        if (role === 'webSearchProvider') {
          expect(body.tools).toContainEqual(expect.objectContaining({ name: 'web_search' }));
        }
      }
    }
  },
);

it.each([
  { stream: false },
  { stream: true },
  { stream: false, showThinking: true },
  { stream: true, showThinking: true },
])('parses a grade beside thinking and redacted blocks with %j', async (options) => {
  const provider = new AnthropicLlmRubricProvider(model, {
    config: { apiKey: 'test-key', ...options },
  });
  const served = { ...graded, model: 'claude-sonnet-5-served' };
  send.mockResolvedValueOnce(options.stream ? streamed(served) : Response.json(served));
  expect(await provider.callApi('Grade this output')).toMatchObject({
    output: grade,
    tokenUsage: { prompt: 10, completion: 5, total: 15 },
    cost: expect.any(Number),
    metadata: { model: served.model },
  });
  expect(send).toHaveBeenCalledOnce();
  expectGradingTool(await request().json());
});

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

it.each([
  {
    stop_reason: 'refusal',
    stop_details: { type: 'refusal', category: 'cyber', explanation: null },
    content: [],
    error: 'Content refused by Anthropic safety filters — category: cyber',
  },
  {
    stop_reason: 'max_tokens',
    content: [{ type: 'tool_use', id: 'grade-id', name: 'grade_output', input: { pass: true } }],
    error: 'incomplete grade_output call',
  },
])(
  'reports a $stop_reason grading call as an error with its usage',
  async ({ error, ...response }) => {
    const p = new AnthropicLlmRubricProvider(model, { config: { apiKey: 'test-key' } });
    reply({ ...response, usage: { input_tokens: 10, output_tokens: 20 } });
    expect(await p.callApi('Grade')).toMatchObject({
      error: expect.stringContaining(error),
      tokenUsage: { total: 30 },
    });
  },
);

it('keeps the grading call served model and file metadata', async () => {
  const metadata = {
    model: 'claude-sonnet-5-served',
    fileReferences: [{ type: 'container_upload' as const, file_id: 'file_upload' }],
  };
  vi.spyOn(AnthropicMessagesProvider.prototype, 'callApi').mockResolvedValue({
    output: JSON.stringify({
      type: 'tool_use',
      id: 'grade-id',
      name: 'grade_output',
      input: grade,
    }),
    metadata,
  });
  const p = new AnthropicLlmRubricProvider(model, { config: { apiKey: 'test-key' } });
  expect(await p.callApi('Grade')).toEqual({ output: grade, metadata });
});

it('returns a grading call error unchanged', async () => {
  const response = { error: 'API call error: 529 overloaded', tokenUsage: { numRequests: 1 } };
  vi.spyOn(AnthropicMessagesProvider.prototype, 'callApi').mockResolvedValue(response);
  const p = new AnthropicLlmRubricProvider(model, { config: { apiKey: 'test-key' } });
  expect(await p.callApi('Grade')).toEqual(response);
});
