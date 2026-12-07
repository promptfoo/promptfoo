import { randomUUID } from 'node:crypto';

import { trace } from '@opentelemetry/api';
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
import { expect, it, onTestFinished, vi } from 'vitest';
import { withCacheEnabled } from '../../../src/cache';
import logger from '../../../src/logger';
import { VertexChatProvider } from '../../../src/providers/google/vertex';

import type { ClaudeRequest } from '../../../src/providers/google/types';

const text = { type: 'text', text: 'Answer' };
const format = { type: 'json_schema', schema: { type: 'object', properties: {} } };
const parameters = { type: 'object', properties: { city: { type: 'string' } } };
const weather = { name: 'get_weather', description: 'Get the weather' };
const weatherTool = { ...weather, input_schema: parameters };
const forcedTool = {
  tools: [{ type: 'function', function: { ...weather, parameters } }],
  tool_choice: 'required',
};

function vertex(config: Record<string, unknown> = {}, response = {}, model = 'claude-sonnet-4-6') {
  const requests: ClaudeRequest[] = [];
  const fetchImplementation: typeof fetch = async (input, init) => {
    requests.push(await new Request(input, init).json());
    return Response.json({
      content: [text],
      stop_reason: 'end_turn',
      usage: { input_tokens: 1000, output_tokens: 100 },
      ...response,
    });
  };
  const provider = new VertexChatProvider(model, {
    config: {
      ...config,
      region: 'global',
      projectId: 'local-project',
      googleAuthOptions: {
        projectId: 'local-project',
        apiKey: 'local-key',
        clientOptions: { transporterOptions: { fetchImplementation } },
      },
    },
  });
  const prompt = randomUUID();
  const call = (options?: Record<string, unknown>) =>
    provider.callApi(prompt, { prompt: { raw: prompt, label: 'test', config: options }, vars: {} });
  return { requests, call };
}

it('sends and traces the prompt sampling settings over the provider defaults', async () => {
  const exporter = new InMemorySpanExporter();
  const tracer = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
  onTestFinished(() => tracer.shutdown());
  using _tracer = vi.spyOn(trace, 'getTracer').mockReturnValue(tracer.getTracer('test'));
  const { call, requests } = vertex({
    max_tokens: 1111,
    temperature: 0.1,
    top_k: 5,
    stopSequences: ['PROVIDER'],
  });

  await call({ maxOutputTokens: 2222, temperature: 0.7, top_k: 40, stop_sequences: ['END'] });

  expect(requests[0]).toMatchObject({
    max_tokens: 2222,
    temperature: 0.7,
    top_k: 40,
    stop_sequences: ['END'],
  });
  expect(exporter.getFinishedSpans().at(-1)?.attributes).toMatchObject({
    'gen_ai.request.max_tokens': 2222,
    'gen_ai.request.temperature': 0.7,
    'gen_ai.request.top_k': 40,
  });
});

it.each([
  { stopSequences: ['END'] },
  { stop_sequences: ['END'] },
  { stopSequences: ['OTHER'], generationConfig: { stopSequences: ['END'] } },
])('sends provider stop sequences from %j', async (config) => {
  const { call, requests } = vertex(config);
  await call();
  expect(requests[0].stop_sequences).toEqual(['END']);
});

it('merges the provider format and prompt effort across native fields and aliases', async () => {
  const native = vertex({ effort: 'high', output_config: { effort: 'medium', format } });
  await native.call();
  await native.call({ effort: 'low' });
  expect(native.requests[0].output_config).toEqual({ effort: 'medium', format });
  expect(native.requests[1].output_config).toEqual({ effort: 'low', format });

  const alias = vertex({ effort: 'high', output_format: format });
  await alias.call({ output_config: { effort: 'low' } });
  expect(alias.requests[0].output_config).toEqual({ effort: 'low', format });
});

it('uses prompt rates to price fresh and cached completions', async () => {
  const { call, requests } = vertex({ inputCost: 1, outputCost: 1 });
  const rates = { inputCost: 1e-6, outputCost: 2e-6 };
  await withCacheEnabled(true, async () => {
    expect((await call(rates)).cost).toBeCloseTo(0.0012, 10);
    expect((await call({ ...rates, inputCost: 2e-6 })).cost).toBeCloseTo(0.0022, 10);
    expect((await call({ ...rates, outputCost: 1e-6 })).cost).toBeCloseTo(0.0011, 10);
    const replay = await call(rates);
    expect(replay.cached).toBe(true);
    expect(replay.cost).toBeCloseTo(0.0012, 10);
  });
  expect(requests).toHaveLength(3);
});

it('converts OpenAI provider tools and allows native prompt tools to replace them', async () => {
  const { call, requests } = vertex(forcedTool);
  const replacement = {
    tools: [{ name: 'lookup', input_schema: { type: 'object' } }],
    tool_choice: { type: 'tool', name: 'lookup' },
  };
  await call();
  await call(replacement);
  expect(requests[0]).toMatchObject({ tools: [weatherTool], tool_choice: { type: 'any' } });
  expect(requests[1]).toMatchObject(replacement);
});

it('enables hidden thinking per prompt and warns when that precludes forced tool use', async () => {
  using warn = vi.spyOn(logger, 'warn');
  const thinking = { type: 'enabled', budget_tokens: 1024 };
  const { call, requests } = vertex(
    { ...forcedTool, max_tokens: 4096, showThinking: true },
    { content: [{ type: 'thinking', thinking: 'Considering...', signature: 'sig' }, text] },
    'claude-sonnet-4-5',
  );
  const result = await call({ thinking, showThinking: false });

  expect(result.output).toBe('Answer');
  expect(requests[0].thinking).toEqual(thinking);
  expect(requests[0].tools).toEqual([weatherTool]);
  expect(requests[0]).not.toHaveProperty('tool_choice');
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('incompatible with extended thinking'));
});

it('keeps tool declarations and warns about forced tool use on Opus 5.5', async () => {
  using warn = vi.spyOn(logger, 'warn');
  const { call, requests } = vertex(forcedTool, {}, 'claude-opus-5-5');
  await call();
  expect(requests[0].tools).toEqual([weatherTool]);
  expect(requests[0]).not.toHaveProperty('tool_choice');
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('not supported'));
});

it('returns Claude refusal details on fresh and cached partial answers', async () => {
  const { call, requests } = vertex(
    {},
    {
      content: [{ type: 'text', text: 'Partial response' }],
      stop_reason: 'refusal',
      stop_details: { type: 'refusal', category: 'general_harms', explanation: 'Fixture reason' },
    },
  );
  const expected = {
    output: 'Partial response',
    finishReason: 'content_filter',
    isRefusal: true,
    guardrails: {
      flagged: true,
      reason:
        'Content refused by Anthropic safety filters — category: general_harms — explanation: Fixture reason',
    },
  };
  await withCacheEnabled(true, async () => {
    await expect(call()).resolves.toMatchObject(expected);
    await expect(call()).resolves.toMatchObject({ ...expected, cached: true });
  });
  expect(requests).toHaveLength(1);
});
