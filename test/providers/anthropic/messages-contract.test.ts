import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';

import { aroundEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { withCacheEnabled, withCacheNamespace } from '../../../src/cache';
import { matchesLlmRubric } from '../../../src/matchers/llmGrading';
import {
  AnthropicLlmRubricProvider,
  DEFAULT_ANTHROPIC_MODEL,
} from '../../../src/providers/anthropic/defaults';
import { AnthropicMessagesProvider } from '../../../src/providers/anthropic/messages';
import { CloudflareGatewayAnthropicProvider } from '../../../src/providers/cloudflare-gateway';
import { createTempDir, mockProcessEnv, removeTempDir } from '../../util/utils';

import type { AnthropicMessageOptions } from '../../../src/providers/anthropic/types';

const alias = 'claude-sonnet-5';
const servedModel = 'claude-sonnet-5-20260101';
const apiKey = 'test-claude-key';
const gateway = { accountId: 'account', gatewayId: 'gateway' };
const verdict = { pass: true, score: 0.85, reason: 'Mentions the refund window' };
const grade = { type: 'tool_use', id: 'grade-id', name: 'grade_output', input: verdict };
const text = (text: string) => ({ type: 'text', text });
const send = vi.fn<(request: Request) => Promise<Response>>();

function reply(
  content: object,
  overrides: { model?: string; stop_reason?: string; stop_details?: object | null } = {},
) {
  send.mockResolvedValueOnce(
    Response.json({
      id: 'msg_test',
      type: 'message',
      role: 'assistant',
      model: servedModel,
      content: Array.isArray(content) ? content : [content],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 4, output_tokens: 1 },
      ...overrides,
    }),
  );
}

function format(field: string) {
  return {
    type: 'json_schema' as const,
    schema: {
      type: 'object' as const,
      properties: { [field]: { type: 'string' } },
      required: [field],
      additionalProperties: false as const,
    },
  };
}

aroundEach((run) => withCacheEnabled(false, run));
beforeEach(() => {
  const restoreEnv = mockProcessEnv(
    { ANTHROPIC_API_KEY: apiKey },
    { clearPrefixes: ['ANTHROPIC_', 'CLAUDE_', 'CLOUDFLARE_', 'OPENAI_', 'AZURE_'] },
  );
  send.mockReset().mockImplementation(async () => Response.json({}, { status: 400 }));
  const fetch = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation((url, init) => send(new Request(url, init)));
  return () => {
    fetch.mockRestore();
    restoreEnv();
  };
});

it.each([
  '  def f():\n    return 1\n\nprint(f())\n',
  '[1, 2, 3]',
  '[{"name":"Ada"},{"name":"Sam"}]',
  '[{"role":"user","content":"sample"},{"score":2}]',
])('sends %j verbatim as one user message', async (prompt) => {
  const provider = new AnthropicMessagesProvider(alias);
  reply(text('OK'));
  expect((await provider.callApi(prompt)).output).toBe('OK');
  const body = await send.mock.calls[0][0].json();
  expect(body.messages).toEqual([{ role: 'user', content: [text(prompt)] }]);
  expect(body).not.toHaveProperty('system');
});

it('prefers native output settings within the provider and prompt aliases on the next request', async () => {
  const native = { format: format('name'), effort: 'xhigh' } as const;
  const provider = new AnthropicMessagesProvider('claude-opus-5', {
    config: {
      output_config: native,
      output_format: format('other'),
      effort: 'medium',
      thinking: { type: 'disabled' },
    },
  });
  reply(text('{"name":"Ada"}'));
  expect((await provider.callApi('Extract the name')).output).toEqual({ name: 'Ada' });
  const first = await send.mock.calls[0][0].json();
  expect(first.output_config).toEqual(native);
  expect(first).not.toHaveProperty('thinking');

  reply(text('{"status":"ok"}'));
  const result = await provider.callApi('Report status', {
    prompt: {
      raw: 'Report status',
      label: 'test',
      config: { output_format: format('status'), effort: 'low' },
    },
    vars: {},
  });
  expect(result.output).toEqual({ status: 'ok' });
  const second = await send.mock.calls[1][0].json();
  expect(second.output_config).toEqual({ format: format('status'), effort: 'low' });
  expect(second.thinking).toEqual({ type: 'disabled' });
});

it('uses the same Claude Messages body and structured output through Cloudflare Gateway', async () => {
  const outputFormat = format('answer');
  const config = {
    apiKey,
    tools: [{ name: 'lookup', input_schema: outputFormat.schema }],
    thinking: { type: 'adaptive' },
    effort: 'low',
    stop_sequences: ['END'],
    output_format: outputFormat,
  } satisfies AnthropicMessageOptions;
  const direct = new AnthropicMessagesProvider(alias, { config });
  const proxied = new CloudflareGatewayAnthropicProvider(alias, {
    config: { ...gateway, ...config, cfAigToken: 'gateway-token' },
  });
  for (const provider of [direct, proxied]) {
    reply(text('{"answer":"Ready"}'));
    expect((await provider.callApi('Look up the answer')).output).toEqual({ answer: 'Ready' });
  }

  expect(send).toHaveBeenCalledTimes(2);
  const [[native], [request]] = send.mock.calls;
  expect(request.url).toBe(
    'https://gateway.ai.cloudflare.com/v1/account/gateway/anthropic/v1/messages',
  );
  expect(request.headers.get('x-api-key')).toBe(apiKey);
  expect(request.headers.get('cf-aig-authorization')).toBe('Bearer gateway-token');
  const body = await request.json();
  expect(body).toEqual(await native.json());
  expect(body).toMatchObject({
    tools: [{ name: 'lookup', input_schema: outputFormat.schema }],
    thinking: { type: 'adaptive' },
    stop_sequences: ['END'],
    output_config: { effort: 'low', format: outputFormat },
  });
});

it('requires an API key before sending a gateway request with a saved Claude Code login', async () => {
  const dir = createTempDir();
  onTestFinished(() => removeTempDir(dir));
  await writeFile(
    path.join(dir, '.credentials.json'),
    JSON.stringify({ claudeAiOauth: { accessToken: 'test-login' } }),
  );
  const provider = new CloudflareGatewayAnthropicProvider(alias, {
    config: { ...gateway, apiKeyRequired: false },
    env: { ANTHROPIC_API_KEY: '', CLAUDE_CONFIG_DIR: dir },
  });
  expect(provider.usingClaudeCodeOAuth).toBe(false);
  expect(provider.requiresApiKey()).toBe(true);
  await expect(provider.callApi('Hello')).rejects.toThrow('Anthropic API key is not set');
  expect(send).not.toHaveBeenCalled();
});

const refusal = 'Content refused by Anthropic safety filters';

it.each([
  {
    stop_reason: 'end_turn',
    output: 'Paris',
    expected: { finishReason: 'stop' },
  },
  {
    stop_reason: 'refusal',
    output: 'Partial response',
    expected: {
      finishReason: 'content_filter',
      isRefusal: true,
      guardrails: { flagged: true, reason: refusal },
    },
  },
])(
  'keeps the text, served model and $stop_reason signals on a cache hit',
  async ({ stop_reason, output, expected }) => {
    const provider = new AnthropicMessagesProvider(alias, { config: { stream: false } });
    reply(text(output), { stop_reason, stop_details: null });
    await withCacheNamespace(randomUUID(), () =>
      withCacheEnabled(true, async () => {
        const fresh = await provider.callApi('Capital of France?');
        const cached = await provider.callApi('Capital of France?');
        expect(cached.cached).toBe(true);
        for (const response of [fresh, cached]) {
          expect(response.metadata).toEqual({ model: servedModel });
          expect(response).toMatchObject({ output, ...expected });
        }
      }),
    );
    expect(send).toHaveBeenCalledOnce();
    expect(await send.mock.calls[0][0].json()).toMatchObject({ model: alias, stream: false });
  },
);

it.each([undefined, ''])('omits metadata when the served model is %j', async (model) => {
  const provider = new AnthropicMessagesProvider(alias);
  reply(text('Paris'), { model });
  const response = await provider.callApi('Capital of France?');
  expect(response.output).toBe('Paris');
  expect(response.metadata).toBeUndefined();
});

it('keeps the served model when the default Claude grader returns a tool verdict', async () => {
  reply(grade, { stop_reason: 'tool_use' });
  const result = await matchesLlmRubric(
    'Mentions the refund window',
    'Refunds are accepted within 30 days of purchase.',
    {},
  );
  expect(send).toHaveBeenCalledOnce();
  expect(await send.mock.calls[0][0].json()).toMatchObject({
    model: DEFAULT_ANTHROPIC_MODEL,
    tool_choice: { type: 'tool', name: 'grade_output' },
  });
  expect(result).toMatchObject({ ...verdict, metadata: { model: servedModel } });
});

it('keeps the model and file references when the grader unwraps a parent verdict', async () => {
  const provider = new AnthropicLlmRubricProvider(alias);
  const metadata = {
    model: servedModel,
    fileReferences: [{ type: 'container_upload', file_id: 'file_upload' }],
  };
  using parent = vi.spyOn(AnthropicMessagesProvider.prototype, 'callApi');
  parent.mockResolvedValueOnce({ output: JSON.stringify(grade), metadata });
  expect(await provider.callApi('Grade')).toEqual({ output: verdict, metadata });
});

const refusalReason = refusal + ' — category: general_harms — explanation: Declined by classifier';
const partialGrade = { ...grade, input: { pass: true } };
it.each([
  {
    stop_reason: 'tool_use',
    content: grade,
    expected: { output: verdict },
  },
  {
    stop_reason: 'max_tokens',
    content: partialGrade,
    expected: {
      output: JSON.stringify(partialGrade),
      error: expect.stringContaining('incomplete grade_output call'),
    },
  },
  {
    stop_reason: 'refusal',
    stop_details: {
      type: 'refusal',
      category: 'general_harms',
      explanation: 'Declined by classifier',
    },
    content: [],
    expected: {
      error: refusalReason,
      isRefusal: true,
      finishReason: 'content_filter',
      guardrails: { flagged: true, reason: refusalReason },
    },
  },
])(
  'reports the grader outcome, usage and cost for $stop_reason',
  async ({ content, expected, ...stop }) => {
    const provider = new AnthropicLlmRubricProvider(alias);
    reply(content, stop);
    const result = await provider.callApi('Grade this output');
    expect(result).toMatchObject({
      ...expected,
      metadata: { model: servedModel },
      tokenUsage: { prompt: 4, completion: 1, total: 5 },
    });
    expect(result.cost).toBeGreaterThan(0);
  },
);

it('preserves the API error and request count from a failed grading call', async () => {
  const provider = new AnthropicLlmRubricProvider(alias);
  const failure = { error: 'API call error: 529 overloaded', tokenUsage: { numRequests: 1 } };
  using parent = vi.spyOn(AnthropicMessagesProvider.prototype, 'callApi');
  parent.mockResolvedValueOnce(failure);
  expect(await provider.callApi('Grade')).toEqual(failure);
});
