import { afterEach, expect, it, vi } from 'vitest';
import { extractTrajectorySteps } from '../../../src/assertions/trajectoryUtils';
import { createTraceProvider } from '../../../src/tracing/providers';
import { isRelevantSpan } from '../../../src/tracing/spanFilter';
import { createTrace } from '../../factories/trace';

import type { FetchTraceOptions } from '../../../src/tracing/providers/types';

const traceId = '0123456789abcdef0123456789abcdef';
const config = {
  id: 'langfuse' as const,
  endpoint: 'https://traces.example/team-west/',
  auth: { username: 'public', password: 'secret' },
  headers: { authorization: 'other', aCcEpT: 'text/plain', 'X-Tenant': 'west' },
};
const root = {
  id: 'root',
  traceId,
  name: 'request',
  type: 'SPAN',
  startTime: '2024-01-01T00:00:00.000Z',
  endTime: '2024-01-01T00:00:01.000Z',
  metadata: { 'service.name': 'bookstore', tenant: 'west' },
  input: '{"prompt":"hello"}',
  output: '{"text":"world"}',
};
const generation = {
  id: 'model',
  traceId,
  parentObservationId: 'root',
  type: 'GENERATION',
  name: 'chat gpt-4o',
  startTime: '2024-01-01T00:00:00.100Z',
  level: 'ERROR',
  statusMessage: 'unavailable',
  providedModelName: 'gpt-4o',
  modelParameters: { temperature: 0.2 },
  inputUsage: 98,
  outputUsage: 68,
  totalUsage: 166,
  usageDetails: { input: 90, output: 60, total: 150 },
  inputCost: 0.00049,
  outputCost: 0.00204,
  totalCost: 0.00253,
};
const network = (data: unknown[], meta?: object) =>
  vi
    .spyOn(globalThis, 'fetch')
    .mockRejectedValue(new Error('unexpected page'))
    .mockResolvedValueOnce(Response.json({ data, meta }));
const read = (options?: FetchTraceOptions) =>
  createTraceProvider(config).fetchTrace(traceId, options);
const first = async (observation: object) => {
  network([observation]);
  return (await read())!.spans[0];
};
afterEach(() => vi.restoreAllMocks());

it('requires a public and secret key and disallows bearer credentials', () => {
  [{}, { username: 'public' }, { password: 'secret' }, { ...config.auth, token: 'reader' }].forEach(
    (auth) =>
      expect(() => createTraceProvider({ ...config, auth })).toThrow('basic-auth credentials'),
  );
});

it('requests observation fields under the proxy path, protecting auth and restoring hierarchy and model summaries', async () => {
  const http = network([root, generation]);
  const result = await read();
  const [path, init] = http.mock.calls[0];
  const url = new URL(String(path));
  expect(url.pathname).toBe('/team-west/api/public/v2/observations');
  expect(url.searchParams.get('traceId')).toBe(traceId);
  const expected = ['core', 'basic', 'io', 'metadata', 'model', 'usage'];
  expect(url.searchParams.get('fields')?.split(',')).toEqual(expect.arrayContaining(expected));
  expect(init?.method).toBe('GET');
  const actual = Object.fromEntries(new Headers(init?.headers));
  const authorization = 'Basic cHVibGljOnNlY3JldA==';
  expect(actual).toMatchObject({ accept: 'application/json', authorization, 'x-tenant': 'west' });
  const expectedSpanOutcome = { startTime: 1704067200000, endTime: 1704067201000, statusCode: 1 };
  expect(result?.spans).toMatchObject([
    {
      spanId: 'root',
      name: 'request',
      ...expectedSpanOutcome,
      attributes: {
        'service.name': 'bookstore',
        tenant: 'west',
        'langfuse.observation.type': 'SPAN',
        'langfuse.input': { prompt: 'hello' },
        'langfuse.output': { text: 'world' },
      },
    },
    {
      spanId: 'model',
      parentSpanId: 'root',
      name: 'chat gpt-4o',
      statusCode: 2,
      statusMessage: 'unavailable',
      attributes: {
        'gen_ai.request.model': 'gpt-4o',
        'gen_ai.request.temperature': 0.2,
        'langfuse.model.parameters': { temperature: 0.2 },
        'langfuse.usage': { input: 90, output: 60, total: 150 },
        'gen_ai.usage.input_tokens': 98,
        'gen_ai.usage.output_tokens': 68,
        'langfuse.usage.total_tokens': 166,
        'promptfoo.usage.total_tokens': 166,
        'langfuse.cost.input': 0.00049,
        'langfuse.cost.output': 0.00204,
        'langfuse.cost.total': 0.00253,
      },
    },
  ]);
});

it('normalizes parsed tool inputs and outputs for trajectory matching', async () => {
  const input = '{"title":"orders"}';
  const tool = await first({ ...root, type: 'TOOL', name: 'search', input, output: '{"count":3}' });
  expect(tool.attributes).toMatchObject({
    'langfuse.observation.type': 'TOOL',
    'gen_ai.operation.name': 'execute_tool',
    'gen_ai.tool.name': 'search',
    'tool.name': 'search',
    'tool.arguments': '{"title":"orders"}',
    'gen_ai.tool.call.arguments': { title: 'orders' },
    'gen_ai.tool.call.result': { count: 3 },
  });
  expect(isRelevantSpan(tool)).toBe(true);
  const actual = extractTrajectorySteps(createTrace([tool]));
  expect(actual).toMatchObject([{ type: 'tool', name: 'search', args: { title: 'orders' } }]);
});

it('keeps operation and name attributes relevant even for observations missing model, usage and status fields', async () => {
  const rows = [
    ['GENERATION', 'partial', 'chat'],
    ['GENERATION', 'text_completion gpt-4o', 'text_completion'],
    ['GENERATION', 'text-completion gpt-4o', 'text_completion'],
    ['GENERATION', 'generate_content gemini', 'generate_content'],
    ['EMBEDDING', 'vectors', 'embeddings'],
    ['AGENT', 'shop', 'invoke_agent', 'gen_ai.agent.name'],
    ['CHAIN', 'orders', 'invoke_workflow', 'gen_ai.workflow.name'],
    ['RETRIEVER', 'inventory', 'retrieval'],
    ['EVALUATOR', 'judge', undefined, 'gen_ai.evaluation.name'],
    ['GUARDRAIL', 'limit', undefined, 'guardrail.name'],
  ];
  network(rows.map(([type, name]) => ({ ...root, id: name, type, name })));
  const spans = (await read())!.spans;
  expect(spans).toHaveLength(rows.length);
  for (const [i, [type, name, operation, key]] of rows.entries()) {
    expect(isRelevantSpan(spans[i]), name).toBe(true);
    expect(spans[i].attributes).toMatchObject({
      'langfuse.observation.type': type,
      ...(operation && { 'gen_ai.operation.name': operation }),
      ...(key && { [key]: name }),
      'langfuse.input': { prompt: 'hello' },
      'langfuse.output': { text: 'world' },
    });
  }
});

it('restores original OpenTelemetry attributes over derived fields and discards reserved paths', async () => {
  const json = '{"__proto__":{"polluted":true},"constructor":"unsafe","prototype":"unsafe"}';
  const reserved = JSON.parse(json);
  const attrs = {
    'gen_ai.operation.name': 'generate_content',
    'gen_ai.provider.name': 'gcp.gemini',
    'gen_ai.request.model': 'original',
    'gen_ai.request.temperature': 0.7,
    'http.request.method': 'POST',
  };
  const metadata = {
    ...reserved,
    tenant: 'west',
    attributes: { ...reserved, ...attrs, 'gen_ai.constructor.polluted': true },
    resourceAttributes: {
      ...reserved,
      'service.name': 'agent',
      'deployment.environment.name': 'prod',
    },
  };
  const span = await first({ ...generation, metadata });
  expect(span.attributes).toMatchObject({
    ...attrs,
    tenant: 'west',
    'service.name': 'agent',
    'deployment.environment.name': 'prod',
  });
  for (const key of ['__proto__', 'constructor', 'prototype', 'gen_ai.constructor.polluted']) {
    expect(Object.hasOwn(span.attributes!, key)).toBe(false);
  }
});

it('reads detailed usage, model parameters and current cost fields', async () => {
  const tokenCounts = { total: 150, reasoning_tokens: 12, cache_read_input_tokens: 40 };
  const span = await first({
    ...root,
    type: 'GENERATION',
    modelParameters: { temperature: 0.6, maxTokens: 512, top_p: 0.9, presencePenalty: 0.1 },
    usageDetails: {
      input: 120,
      output: 30,
      ...tokenCounts,
      cache_creation_input_tokens: 10,
    },
    totalCost: 99,
    costDetails: { input: 0.001, output: 0.002, total: 0.003 },
  });
  expect(span.attributes).toMatchObject({
    'gen_ai.request.temperature': 0.6,
    'gen_ai.request.max_tokens': 512,
    'gen_ai.request.top_p': 0.9,
    'gen_ai.request.presence_penalty': 0.1,
    'gen_ai.usage.input_tokens': 120,
    'gen_ai.usage.output_tokens': 30,
    'gen_ai.usage.reasoning.output_tokens': 12,
    'gen_ai.usage.cache_read.input_tokens': 40,
    'gen_ai.usage.cache_creation.input_tokens': 10,
    'promptfoo.usage.total_tokens': 150,
    'langfuse.cost.input': 0.001,
    'langfuse.cost.output': 0.002,
    'langfuse.cost.total': 0.003,
  });
});

it.each([
  { key: 'page', value: '2', meta: { page: 1, totalPages: 2 }, end: { page: 2, totalPages: 2 } },
  { key: 'cursor', value: 'next /+', meta: { cursor: 'next /+' }, end: {} },
])(
  'follows $key pagination with a stable page size, deduplicating at the boundary',
  async ({ key, value, meta, end }) => {
    const page = Array.from({ length: 1000 }, (_, i) => ({ ...root, id: String(i) }));
    const http = network(page, meta).mockResolvedValueOnce(
      Response.json({ data: [page[999], generation], meta: end }),
    );
    const spans = (await read({ maxSpans: 1001 }))!.spans;
    expect(spans.map((s) => s.spanId)).toEqual([...page.map((r) => r.id), 'model']);
    const params = http.mock.calls.map(([url]) => new URL(String(url)).searchParams);
    expect(params.map((p) => p.get('limit'))).toEqual(['1000', '1000']);
    expect(params[1].get(key)).toBe(value);
  },
);

it('stops before requesting the next page at a clamped limit and filters early observations', async () => {
  const http = network([root, generation, { ...generation, id: 'extra' }], { cursor: 'next' });
  const result = await read({ maxSpans: 0, earliestStartTime: 1704067200050 });
  expect(result?.spans).toMatchObject([{ spanId: 'model' }]);
  expect(http).toHaveBeenCalledOnce();
  const params = new URL(String(http.mock.calls[0][0])).searchParams;
  expect(params.get('fromStartTime')).toBe('2024-01-01T00:00:00.050Z');
  expect(params.get('limit')).toBe('1');
});

it('accepts an empty lookup with zero total pages', async () => {
  network([], { page: 1, totalPages: 0 });
  expect(await read()).toBeNull();
});

it('rejects a repeated pagination cursor', async () => {
  const meta = { cursor: 'same' };
  network([root], meta).mockResolvedValueOnce(Response.json({ data: [generation], meta }));
  await expect(read()).rejects.toThrow('repeated pagination cursor');
});

it('rejects malformed observation and pagination envelopes', async () => {
  const http = vi.spyOn(globalThis, 'fetch');
  for (const payload of [
    { result: 'other' },
    { data: [], meta: { cursor: 123 } },
    { data: [root], meta: { page: 0, totalPages: 2 } },
    { data: [root], meta: { page: 2, totalPages: 1 } },
  ]) {
    http.mockResolvedValueOnce(Response.json(payload));
    await expect(read()).rejects.toThrow(/invalid (?:observations|pagination)/);
  }
});

it('discards malformed, unrelated and temporally invalid observations', async () => {
  network([
    null,
    { ...root, id: '' },
    { ...root, traceId: 'f'.repeat(32) },
    { ...root, startTime: 'invalid' },
    { ...root, endTime: '2023-12-31T23:59:59.000Z' },
    { ...root, parentObservationId: 'root' },
    generation,
  ]);
  expect((await read())?.spans).toMatchObject([{ spanId: 'model' }]);
});

it('cancels the second page when it exceeds the remaining response size budget', async () => {
  const provider = createTraceProvider({ ...config, headers: { 'x-promptfoo-silent': 'true' } });
  const cancel = vi.fn();
  const strategy = { highWaterMark: 0 };
  const body = new ReadableStream({ cancel, pull: (stream) => stream.close() }, strategy);
  const page = new Response(body, { headers: { 'content-length': '10485760' } });
  network([root], { page: 1, totalPages: 2 }).mockResolvedValueOnce(page);
  await expect(provider.fetchTrace(traceId)).rejects.toThrow('maximum response size');
  expect(cancel).toHaveBeenCalledOnce();
});
