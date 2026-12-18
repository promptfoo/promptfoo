import { SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { runEval } from '../../src/evaluator';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import { HttpProvider } from '../../src/providers/http';
import * as providersShared from '../../src/redteam/providers/shared';
import {
  addActiveSpanRoleAttribute,
  closeTurnSpan,
  emitTurnMarkerSpan,
  type GenAISpanContext,
  getGenAITracer,
  openTurnSpan,
  withGenAISpan,
  withGenAIToolSpan,
} from '../../src/tracing/genaiTracer';
import { isRelevantSpan } from '../../src/tracing/spanFilter';
import { getActiveTraceparent } from '../../src/tracing/spanRoles';
import { getTraceStore } from '../../src/tracing/store';
import {
  withGraderSpan,
  withTargetSpan,
  withTestCaseSpan,
  withTracedProviderCall,
} from '../../src/tracing/targetTracer';
import { registerTracerProvider } from '../../src/tracing/tracerProvider';
import { createMockProvider, providerReturning, providerWithCall } from '../factories/provider';
import { disableTracingGlobals } from './disableTracing';
import { createInMemoryTracer } from './testTracer';

import type { ApiModerationProvider, ApiProvider, Assertion } from '../../src/types';

const { exporter, tracerProvider: sdk } = createInMemoryTracer();
const prompt = { raw: 'question', label: 'customer prompt' };
let evalId: string;
const role = 'promptfoo.span.role';
beforeAll(async () => {
  await runDbMigrations();
  evalId = (await Eval.create({}, [prompt])).id;
  registerTracerProvider(sdk);
});
beforeEach(() => exporter.reset());
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  await sdk.shutdown();
  disableTracingGlobals();
});

const all = () => exporter.getFinishedSpans();
function span(name: string) {
  const found = all().find((s) => s.name === name);
  expect(found, name).toBeDefined();
  return found!;
}
function childOf(child: string, parent: string) {
  const expected = span(parent).spanContext();
  const actual = span(child).parentSpanContext;
  expect(actual).toMatchObject({ traceId: expected.traceId, spanId: expected.spanId });
  expect(span(child).spanContext().traceId).toBe(expected.traceId);
}
const run = async (provider: ApiProvider, assert?: Assertion[], abortSignal?: AbortSignal) => {
  const runOptions = { repeatIndex: 4, testIdx: 2, promptIdx: 3, delay: 0, isRedteam: false };
  const [row] = await runEval({
    abortSignal,
    evalId,
    prompt,
    provider,
    ...runOptions,
    test: {
      metadata: { evaluationId: evalId, testCaseId: 'shared', tracingEnabled: true },
      assert,
    },
  });
  return row;
};
const root = 'promptfoo.test_case';
const model = (name: string, traceparent?: string): GenAISpanContext => ({
  system: 'openai',
  operationName: 'chat',
  model: name,
  providerId: 'openai:' + name,
  traceparent,
});
const judge = providerWithCall(
  (_, ctx) =>
    withGenAISpan(model('judge', ctx?.traceparent), async () => ({
      output: JSON.stringify({ pass: false, score: 0, reason: 'wrong book' }),
    })),
  'openai:judge',
);

it('parents target tool executions beneath the active model span and grades on a separate branch', async () => {
  const target = providerWithCall(
    (_, ctx) =>
      withGenAISpan(model('books', ctx?.traceparent), async () => {
        const tool = { name: 'lookup_order', arguments: { order_id: '123' }, callId: 'call-1' };
        await withGenAIToolSpan(tool, async () => ({ status: 'shipped' }));
        return { output: 'shipped' };
      }),
    'openai:books',
  );
  const row = await run(target, [{ type: 'llm-rubric', value: 'correct order', provider: judge }]);
  expect(row.gradingResult?.pass).toBe(false);
  expect(span(root).parentSpanContext).toBeUndefined();
  expect(span(root).spanContext().traceId).toBe(row.traceId);
  const actual = await getTraceStore().getTrace(row.traceId!);
  const metadata = { providerId: 'openai:books', repeatIndex: 4 };
  expect(actual).toMatchObject({ evaluationId: evalId, metadata });
  expect(span(root).attributes).toMatchObject({
    [role]: 'test_case',
    'promptfoo.provider.id': 'openai:books',
    'promptfoo.prompt.index': 3,
    'promptfoo.repeat.index': 4,
    'promptfoo.test.success': false,
    'promptfoo.test.score': 0,
  });
  childOf('openai:books', root);
  childOf('chat books', 'openai:books');
  childOf('execute_tool lookup_order', 'chat books');
  expect(span('chat books').attributes[role]).toBe('target');
  expect(span('execute_tool lookup_order').attributes).toMatchObject({
    [role]: 'target',
    'gen_ai.operation.name': 'execute_tool',
    'gen_ai.tool.name': 'lookup_order',
    'gen_ai.tool.call.id': 'call-1',
    'tool.arguments': '{"order_id":"123"}',
    'tool.output': '{"status":"shipped"}',
  });
  childOf('grader llm-rubric', root);
  childOf('grader provider openai:judge', 'grader llm-rubric');
  childOf('chat judge', 'grader provider openai:judge');
  expect(span('grader llm-rubric').attributes).toMatchObject({
    [role]: 'grader',
    'gen_ai.evaluation.name': 'llm-rubric',
    'gen_ai.evaluation.score.label': 'fail',
    'gen_ai.evaluation.score.value': 0,
  });
  const attrs = span('grader provider openai:judge').attributes;
  expect(attrs).toMatchObject({ [role]: 'grader', 'promptfoo.prompt.label': 'llm-rubric' });
  const parent = span('grader provider openai:judge').spanContext();
  expect(judge.callApi.mock.calls[0]).toEqual([
    expect.any(String),
    expect.objectContaining({ traceparent: '00-' + parent.traceId + '-' + parent.spanId + '-01' }),
  ]);
  for (const key of ['promptfoo.target.type', 'promptfoo.target.label', 'service.name']) {
    expect(attrs).not.toHaveProperty(key);
  }
  expect(span('chat judge').attributes[role]).toBe('grader');
});

it('honors an explicitly selected parent within the active trace', async () => {
  const tracer = getGenAITracer();
  await withTestCaseSpan(tracer.startSpan('root'), async () => {
    const requested = tracer.startSpan('explicit parent');
    const { traceId, spanId } = requested.spanContext();
    await tracer.startActiveSpan('different active parent', async (active) => {
      await withGenAISpan(model('child', '00-' + traceId + '-' + spanId + '-01'), async () => ({
        output: 'done',
      }));
      active.end();
    });
    requested.end();
  });
  childOf('explicit parent', 'root');
  childOf('different active parent', 'root');
  childOf('chat child', 'explicit parent');
});

it('excludes a direct judge called inside a target from target-only span selection', async () => {
  const target = providerWithCall(
    () => providersShared.callGradingProvider(judge, 'grade'),
    'custom:agent',
  );
  await run(target);
  childOf('grader judge', 'custom:agent');
  childOf('grader provider openai:judge', 'grader judge');
  childOf('chat judge', 'grader provider openai:judge');
  expect(span('grader judge').attributes['promptfoo.test.index']).toBe(2);
  expect(span('chat judge').attributes[role]).toBe('grader');
  expect(isRelevantSpan({ attributes: span('chat judge').attributes })).toBe(false);
});

it('traces a strategy target and a custom grader that delegates to a separate judge', async () => {
  const target = providerReturning({ output: 'Answer' }, 'custom:target');
  const judge = providerReturning({ output: 'Pass' }, 'custom:judge');
  const prompt = { raw: 'Question', label: 'verification' };
  const test = { metadata: { evaluationId: 'grader-eval' } };
  const ctx = { prompt, vars: { item: 'book' }, evaluationId: 'judge-eval', testIdx: 4 };
  const options = { abortSignal: new AbortController().signal };
  const grader = {
    id: 'override',
    getResult: vi.fn(async (_prompt: string, output: string) =>
      providersShared.callGradingProvider(judge, output, ctx, options),
    ),
  };
  const agent = providerWithCall(async () => {
    const answer = await providersShared.getTargetResponse(target, 'Question', ctx, options);
    return providersShared.runRedteamGrader(grader, 'Question', answer.output, test);
  }, 'custom:agent');
  expect((await run(agent)).response?.output).toBe('Pass');
  childOf('custom:target', 'custom:agent');
  expect(span('custom:target').attributes[role]).toBe('target');
  childOf('grader override', 'custom:agent');
  childOf('grader verification', 'grader override');
  childOf('grader provider custom:judge', 'grader verification');
  expect(span('grader provider custom:judge').attributes[role]).toBe('grader');
  const expectedAttributes = { 'promptfoo.eval.id': 'grader-eval', 'promptfoo.test.index': 2 };
  expect(span('grader override').attributes).toMatchObject(expectedAttributes);
  const expected = { 'promptfoo.eval.id': 'judge-eval', 'promptfoo.test.index': 4 };
  expect(span('grader verification').attributes).toMatchObject(expected);
  expect(grader.getResult).toHaveBeenCalledWith('Question', 'Answer', test);
  for (const [provider, name, text] of [
    [target, 'custom:target', 'Question'],
    [judge, 'grader provider custom:judge', 'Answer'],
  ] as const) {
    const { traceId, spanId } = span(name).spanContext();
    expect(provider.callApi).toHaveBeenCalledWith(
      text,
      { ...ctx, traceparent: '00-' + traceId + '-' + spanId + '-01' },
      expect.objectContaining(options),
    );
  }
});

it('traces HTTP targets with a client span and no model inference', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ answer: 'here' }));
  const url = 'https://customer.example/chat';
  const options = { config: { method: 'GET', transformResponse: 'json.answer' } };
  const provider = new HttpProvider(url, options);
  expect((await run(provider)).response?.output).toBe('here');
  childOf(url, root);
  expect(span(url).attributes).toMatchObject({ [role]: 'target', 'promptfoo.target.type': 'http' });
  for (const s of all()) {
    expect(s.attributes).not.toHaveProperty('gen_ai.operation.name');
    expect(s.attributes).not.toHaveProperty('gen_ai.request.model');
  }
});

it('traces both embeddings and each native retrieval grader beneath its own assertion', async () => {
  const abortSignal = new AbortController().signal;
  const target = providerReturning({ output: 'answer' }, 'books');
  const name = 'azure:text-embedding-3-small';
  const providerName = 'grader provider ' + name;
  const embedding = {
    ...createMockProvider({ id: name }),
    modelName: 'text-embedding-3-small',
    supportsEmbeddingCancellation: true,
    callEmbeddingApi: vi.fn(
      async (
        input: string,
        _ctx?: { traceparent?: string },
        _options?: { abortSignal?: AbortSignal },
      ) => ({
        embedding: [1, 0],
        tokenUsage: { prompt: input === 'answer' ? 7 : 3, total: input === 'answer' ? 7 : 3 },
      }),
    ),
  };
  const calls = new Map<string, unknown>();
  const record = (...input: string[]) => {
    const id = trace.getActiveSpan()?.spanContext().spanId;
    if (id) {
      calls.set(id, input);
    }
  };
  const native = {
    ...createMockProvider({ id: 'local:native' }),
    callSimilarityApi: async (reference: string, output: string) => {
      record(reference, output);
      return { similarity: 1, tokenUsage: { prompt: 11, total: 11 } };
    },
  };
  const classifier = {
    ...createMockProvider({ id: 'local:classifier' }),
    callClassificationApi: async (output: string) => {
      record(output);
      return { classification: { safe: 1 }, tokenUsage: { prompt: 13, total: 13 } };
    },
  };
  const result = await run(
    target,
    [
      { type: 'similar', value: ['reference'], provider: embedding },
      { type: 'similar:cosine', value: 'criterion', provider: native },
      { type: 'classifier', value: 'safe', provider: classifier },
    ],
    abortSignal,
  );
  expect(result.success).toBe(true);
  expect(result.gradingResult?.componentResults).toMatchObject([
    { assertion: { type: 'similar' }, tokensUsed: { prompt: 10 } },
    { assertion: { type: 'similar:cosine' }, tokensUsed: { prompt: 11 } },
    { assertion: { type: 'classifier' }, tokensUsed: { prompt: 13 } },
  ]);
  const expected = ['answer', 'reference'];
  expect(embedding.callEmbeddingApi.mock.calls.map(([text]) => text).sort()).toEqual(expected);
  const parents = all().filter((s) => s.name === providerName);
  expect(parents).toHaveLength(2);
  const grader = span('grader similar').spanContext();
  for (const parent of parents) {
    expect(parent.parentSpanContext?.spanId).toBe(grader.spanId);
    expect(parent.spanContext().traceId).toBe(grader.traceId);
    expect(parent.attributes).toMatchObject({
      [role]: 'grader',
      'promptfoo.prompt.label': 'similarity.embedding',
    });
    const children = all().filter(
      (s) => s.parentSpanContext?.spanId === parent.spanContext().spanId,
    );
    expect(children).toHaveLength(1);
    const [model] = children;
    expect(model.name).toBe('embeddings text-embedding-3-small');
    expect(model.spanContext().traceId).toBe(grader.traceId);
    const call = embedding.callEmbeddingApi.mock.calls.find(
      ([, ctx]) => ctx?.traceparent?.split('-')[2] === parent.spanContext().spanId,
    );
    expect(call?.[2]?.abortSignal).toBe(abortSignal);
    expect(model.attributes).toMatchObject({
      [role]: 'grader',
      'gen_ai.operation.name': 'embeddings',
      'gen_ai.provider.name': 'azure.ai.openai',
      'gen_ai.usage.input_tokens': call?.[0] === 'answer' ? 7 : 3,
    });
  }
  for (const [name, assertion, label, inputs] of [
    ['local:native', 'similar:cosine', 'similarity', ['criterion', 'answer']],
    ['local:classifier', 'classifier', 'classification', ['answer']],
  ] as const) {
    const provider = 'grader provider ' + name;
    childOf(provider, 'grader ' + assertion);
    expect(calls.get(span(provider).spanContext().spanId)).toEqual(inputs);
    const actual = span(provider).attributes;
    expect(actual).toMatchObject({ [role]: 'grader', 'promptfoo.prompt.label': label });
  }
});

const cases = [false, true];
it.each(cases)('traces moderation beneath its own assertion (signal %s)', async (cancellable) => {
  const signal = cancellable ? new AbortController().signal : undefined;
  const call = vi.fn<ApiModerationProvider['callModerationApi']>().mockResolvedValue({ flags: [] });
  const provider = { ...createMockProvider({ id: 'local:guard' }), callModerationApi: call };
  const input = { output: 'answer' };
  const row = await run(providerReturning(input), [{ type: 'moderation', provider }], signal);
  expect(row.success).toBe(true);
  const name = 'grader provider local:guard';
  childOf(name, 'grader moderation');
  const actual = span(name).attributes;
  expect(actual).toMatchObject({ [role]: 'grader', 'promptfoo.prompt.label': 'moderation' });
  expect(call.mock.calls[0]).toHaveLength(cancellable ? 4 : 2);
  expect(call.mock.calls[0][3]?.abortSignal).toBe(signal);
});

const modes = [false, true];
it.each(modes)('traces each answer relevance sample and embedding (signal %s)', async (cancel) => {
  const abortSignal = cancel ? new AbortController().signal : undefined;
  const embed = vi.fn(
    async (
      _input: string,
      _context?: { traceparent?: string },
      _options?: { abortSignal?: AbortSignal },
    ) => ({ embedding: [1, 0] }),
  );
  const id = 'judge';
  const response = { output: 'generated' };
  const input = { id, response, supportsEmbeddingCancellation: true, callEmbeddingApi: embed };
  const grader = createMockProvider(input);
  const config = { output: 'answer' };
  const type = 'answer-relevance';
  const result = await run(providerReturning(config), [{ type, provider: grader }], abortSignal);
  expect(result.success).toBe(true);
  const parent = span('grader answer-relevance').spanContext();
  const requests = all().filter((s) => s.parentSpanContext?.spanId === parent.spanId);
  const labelKey = 'promptfoo.prompt.label';
  const samples = requests.filter((s) => s.attributes[labelKey] === 'answer-relevance');
  const embeddings = requests.filter(
    (s) => s.attributes[labelKey] === 'answer-relevance.embedding',
  );
  expect(samples).toHaveLength(3);
  expect(embeddings).toHaveLength(4);
  expect(requests.every((s) => s.attributes[role] === 'grader')).toBe(true);
  expect(embed.mock.calls).toHaveLength(4);
  for (const s of embeddings) {
    const [child] = all().filter((c) => c.parentSpanContext?.spanId === s.spanContext().spanId);
    expect(child.attributes['gen_ai.operation.name']).toBe('embeddings');
    const call = embed.mock.calls.find(
      ([, ctx]) => ctx?.traceparent?.split('-')[2] === s.spanContext().spanId,
    );
    expect(call).toBeDefined();
    expect(call?.[2]?.abortSignal).toBe(abortSignal);
  }
});

it('sanitizes and bounds the exported grader explanation', async () => {
  await withTestCaseSpan(getGenAITracer().startSpan('root'), () =>
    withGraderSpan({ graderId: 'contains' }, async () => ({
      pass: true,
      score: 1,
      reason: 'api_key=abcdefghijklmnop ' + 'long explanation '.repeat(100),
    })),
  );
  const explanation = span('grader contains').attributes['gen_ai.evaluation.explanation'];
  expect(explanation).toMatch(/^api_key=<REDACTED> .*…$/);
  expect(explanation).not.toContain('abcdefghijklmnop');
  expect(explanation).toHaveLength(1024);
});

it('keeps a test-case span open until deferred grading supplies the verdict', async () => {
  const gate = Promise.withResolvers<void>();
  const rows = [{ score: 0, success: false }];
  const received = await withTestCaseSpan(
    getGenAITracer().startSpan(root),
    async () => rows,
    () => gate.promise,
  );
  expect(all()).toHaveLength(0);
  received[0] = { score: 0.8, success: true };
  gate.resolve();
  await gate.promise;
  const expectedAttributes = { 'promptfoo.test.success': true, 'promptfoo.test.score': 0.8 };
  expect(span(root).attributes).toMatchObject(expectedAttributes);
});

it('creates independent traces for concurrent targets sharing one test case', async () => {
  const ids = ['agent:a', 'agent:b'];
  const rows = await Promise.all(ids.map((id) => run(createMockProvider({ id }))));
  expect(rows[0].traceId).not.toBe(rows[1].traceId);
  for (const [i, id] of ids.entries()) {
    const test = all().find((s) => s.name === root && s.spanContext().traceId === rows[i].traceId)!;
    expect(test.attributes['promptfoo.provider.id']).toBe(id);
    expect(span(id).parentSpanContext?.spanId).toBe(test.spanContext().spanId);
  }
});

it('exports a labeled cached target beneath its propagated remote parent', async () => {
  const traceId = '0123456789abcdef0123456789abcdef';
  const spanId = '0123456789abcdef';
  const output = await withTargetSpan(
    {
      traceparent: '00-' + traceId + '-' + spanId + '-01',
      providerId: 'python:customer',
      targetType: 'provider',
      label: 'Customer',
      promptLabel: 'question',
      evalId: 'eval',
      testIndex: 3,
    },
    async () => ({ cached: true, output: 'saved' }),
  );
  expect(output).toEqual({ cached: true, output: 'saved' });
  const target = span('Customer');
  expect(target.parentSpanContext).toMatchObject({ traceId, spanId });
  expect(target.kind).toBe(SpanKind.CLIENT);
  expect(target.status.code).toBe(SpanStatusCode.OK);
  expect(target.attributes).toMatchObject({
    'promptfoo.cache_hit': true,
    'promptfoo.provider.id': 'python:customer',
    'promptfoo.target.type': 'provider',
    'promptfoo.target.label': 'Customer',
    'promptfoo.prompt.label': 'question',
    'promptfoo.eval.id': 'eval',
    'promptfoo.test.index': 3,
  });
});

it.each(['throw', 'return'])(
  'records an exception event and preserves the provider failure (%s)',
  async (kind) => {
    const error = new Error('offline');
    const result = withTestCaseSpan(getGenAITracer().startSpan(root), () =>
      withTracedProviderCall({ provider: createMockProvider({ id: 'agent' }) }, async () => {
        if (kind === 'throw') {
          throw error;
        }
        return { error: error.message };
      }),
    );
    if (kind === 'throw') {
      await expect(result).rejects.toBe(error);
      expect(span(root).status.code).toBe(SpanStatusCode.ERROR);
    } else {
      await expect(result).resolves.toEqual({ error: 'offline' });
    }
    expect(span('agent').status).toMatchObject({ code: SpanStatusCode.ERROR, message: 'offline' });
    const attributes = { 'exception.message': 'offline' };
    expect(span('agent').events).toMatchObject([{ name: 'exception', attributes }]);
    expect(getActiveTraceparent()).toBeUndefined();
  },
);

it.each(['target', 'grader'] as const)(
  'propagates %s role to nested tool, streaming turn and marker spans',
  async (role) => {
    const tracer = getGenAITracer();
    await withTestCaseSpan(tracer.startSpan('root'), () =>
      withTracedProviderCall({ provider: judge, role }, async () => {
        const state = { turnCount: 0, activeTurnIndex: 0 };
        const now = Date.now();
        openTurnSpan(state, { tracer, eventTime: now, system: 'openai' });
        tracer
          .startSpan('tool search', {
            attributes: addActiveSpanRoleAttribute({ 'tool.name': 'search' }),
          })
          .end();
        closeTurnSpan(state, { eventTime: now + 1 });
        const attributes = { 'gen_ai.turn.index': 2 };
        emitTurnMarkerSpan({ tracer, index: 2, startTime: now, endTime: now + 1, attributes });
        return { output: 'done' };
      }),
    );
    const children = all().filter(
      (s) => s.name.startsWith('gen_ai.turn') || s.name === 'tool search',
    );
    expect(children.map((s) => s.attributes['promptfoo.span.role'])).toEqual([role, role, role]);
  },
);
