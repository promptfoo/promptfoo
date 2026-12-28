import { context, propagation, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { runAssertion } from '../../src/assertions/index';
import { runEval } from '../../src/evaluator';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import { HttpProvider } from '../../src/providers/http';
import {
  callGradingProvider,
  getTargetResponse,
  runRedteamGrader,
} from '../../src/redteam/providers/shared';
import { generateTraceContextIfNeeded } from '../../src/tracing/evaluatorTracing';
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
import { createMockProvider } from '../factories/provider';
import { createDeferred } from '../util/utils';

import type { ApiModerationProvider, ApiProvider, Assertion, TestSuite } from '../../src/types';

const exporter = new InMemorySpanExporter();
const sdk = new TracerProvider({
  resource: resourceFromAttributes({
    'service.name': 'ledger',
    'run.label': 'a'.repeat(500),
    'org.private': 'protected-fixture',
    'promptfoo.test.score': 17,
  }),
  spanProcessors: [new SimpleSpanProcessor({ exporter })],
});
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
  trace.disable();
  context.disable();
  propagation.disable();
});

const all = () => exporter.getFinishedSpans();
function span(name: string) {
  const found = all().find((s) => s.name === name);
  expect(found, name).toBeDefined();
  return found!;
}
function childOf(child: string, parent: string) {
  const expected = span(parent).spanContext();
  expect(span(child).parentSpanContext).toMatchObject({
    traceId: expected.traceId,
    spanId: expected.spanId,
  });
  expect(span(child).spanContext().traceId).toBe(expected.traceId);
}
const run = async (provider: ApiProvider, assert?: Assertion[], abortSignal?: AbortSignal) => {
  const [row] = await runEval({
    abortSignal,
    evalId,
    prompt,
    provider,
    repeatIndex: 4,
    testIdx: 2,
    promptIdx: 3,
    delay: 0,
    isRedteam: false,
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
const judge = createMockProvider({
  id: 'openai:judge',
  callApi: (_, ctx) =>
    withGenAISpan(model('judge', ctx?.traceparent), async () => ({
      output: JSON.stringify({ pass: false, score: 0, reason: 'wrong book' }),
    })),
});

it('parents target tool executions beneath the active model span and grades on a separate branch', async () => {
  const target = createMockProvider({
    id: 'openai:books',
    callApi: (_, ctx) =>
      withGenAISpan(model('books', ctx?.traceparent), async () => {
        await withGenAIToolSpan(
          { name: 'lookup_order', arguments: { order_id: '123' }, callId: 'call-1' },
          async () => ({ status: 'shipped' }),
        );
        return { output: 'shipped' };
      }),
  });
  const row = await run(target, [{ type: 'llm-rubric', value: 'correct order', provider: judge }]);
  expect(row.gradingResult?.pass).toBe(false);
  expect(span(root).parentSpanContext).toBeUndefined();
  expect(span(root).spanContext().traceId).toBe(row.traceId);
  expect(await getTraceStore().getTrace(row.traceId!)).toMatchObject({
    evaluationId: evalId,
    metadata: { providerId: 'openai:books', repeatIndex: 4 },
  });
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
  const target = createMockProvider({
    id: 'custom:agent',
    callApi: () => callGradingProvider(judge, 'grade'),
  });
  await run(target);
  childOf('grader judge', 'custom:agent');
  childOf('grader provider openai:judge', 'grader judge');
  childOf('chat judge', 'grader provider openai:judge');
  expect(span('grader judge').attributes['promptfoo.test.index']).toBe(2);
  expect(span('chat judge').attributes[role]).toBe('grader');
  expect(isRelevantSpan({ attributes: span('chat judge').attributes })).toBe(false);
});

it('traces a strategy target and a custom grader that delegates to a separate judge', async () => {
  const target = createMockProvider({ id: 'custom:target', response: { output: 'Answer' } });
  const judge = createMockProvider({ id: 'custom:judge', response: { output: 'Pass' } });
  const prompt = { raw: 'Question', label: 'verification' };
  const test = { metadata: { evaluationId: 'grader-eval' } };
  const ctx = { prompt, vars: { item: 'book' }, evaluationId: 'judge-eval', testIdx: 4 };
  const options = { abortSignal: new AbortController().signal };
  const grader = {
    id: 'override',
    getResult: vi.fn(async (_prompt: string, output: string) =>
      callGradingProvider(judge, output, ctx, options),
    ),
  };
  const agent = createMockProvider({
    id: 'custom:agent',
    callApi: async () => {
      const answer = await getTargetResponse(target, 'Question', ctx, options);
      return runRedteamGrader(grader, 'Question', answer.output, test);
    },
  });
  expect((await run(agent)).response?.output).toBe('Pass');
  childOf('custom:target', 'custom:agent');
  expect(span('custom:target').attributes[role]).toBe('target');
  childOf('grader override', 'custom:agent');
  childOf('grader verification', 'grader override');
  childOf('grader provider custom:judge', 'grader verification');
  expect(span('grader provider custom:judge').attributes[role]).toBe('grader');
  expect(span('grader override').attributes).toMatchObject({
    'promptfoo.eval.id': 'grader-eval',
    'promptfoo.test.index': 2,
  });
  expect(span('grader verification').attributes).toMatchObject({
    'promptfoo.eval.id': 'judge-eval',
    'promptfoo.test.index': 4,
  });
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
  const provider = new HttpProvider(url, {
    config: { method: 'GET', transformResponse: 'json.answer' },
  });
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
  const target = createMockProvider({ id: 'books', response: { output: 'answer' } });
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
  expect(embedding.callEmbeddingApi.mock.calls.map(([text]) => text).sort()).toEqual([
    'answer',
    'reference',
  ]);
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
    expect(span(provider).attributes).toMatchObject({
      [role]: 'grader',
      'promptfoo.prompt.label': label,
    });
  }
});

it.each([false, true])(
  'traces moderation beneath its own assertion (signal %s)',
  async (cancellable) => {
    const signal = cancellable ? new AbortController().signal : undefined;
    const call = vi
      .fn<ApiModerationProvider['callModerationApi']>()
      .mockResolvedValue({ flags: [] });
    const provider = { ...createMockProvider({ id: 'local:guard' }), callModerationApi: call };
    const row = await run(
      createMockProvider({ response: { output: 'answer' } }),
      [{ type: 'moderation', provider }],
      signal,
    );
    expect(row.success).toBe(true);
    const name = 'grader provider local:guard';
    childOf(name, 'grader moderation');
    expect(span(name).attributes).toMatchObject({
      [role]: 'grader',
      'promptfoo.prompt.label': 'moderation',
    });
    expect(call.mock.calls[0]).toHaveLength(cancellable ? 4 : 2);
    expect(call.mock.calls[0][3]?.abortSignal).toBe(signal);
  },
);

it.each([false, true])(
  'traces each answer relevance sample and embedding (signal %s)',
  async (cancel) => {
    const abortSignal = cancel ? new AbortController().signal : undefined;
    const embed = vi.fn(
      async (
        _input: string,
        _context?: { traceparent?: string },
        _options?: { abortSignal?: AbortSignal },
      ) => ({ embedding: [1, 0] }),
    );
    const grader = createMockProvider({
      id: 'judge',
      response: { output: 'generated' },
      supportsEmbeddingCancellation: true,
      callEmbeddingApi: embed,
    });
    const result = await run(
      createMockProvider({ response: { output: 'answer' } }),
      [{ type: 'answer-relevance', provider: grader }],
      abortSignal,
    );
    expect(result.success).toBe(true);
    const parent = span('grader answer-relevance').spanContext();
    const requests = all().filter((s) => s.parentSpanContext?.spanId === parent.spanId);
    const samples = requests.filter(
      (s) => s.attributes['promptfoo.prompt.label'] === 'answer-relevance',
    );
    const embeddings = requests.filter(
      (s) => s.attributes['promptfoo.prompt.label'] === 'answer-relevance.embedding',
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
  },
);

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
  const gate = createDeferred<void>();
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
  expect(span(root).attributes).toMatchObject({
    'promptfoo.test.success': true,
    'promptfoo.test.score': 0.8,
  });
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
      withTracedProviderCall(
        {
          provider: createMockProvider({ id: 'agent' }),
        },
        async () => {
          if (kind === 'throw') {
            throw error;
          }
          return { error: error.message };
        },
      ),
    );
    if (kind === 'throw') {
      await expect(result).rejects.toBe(error);
      expect(span(root).status.code).toBe(SpanStatusCode.ERROR);
    } else {
      await expect(result).resolves.toEqual({ error: 'offline' });
    }
    expect(span('agent').status).toMatchObject({ code: SpanStatusCode.ERROR, message: 'offline' });
    expect(span('agent').events).toMatchObject([
      { name: 'exception', attributes: { 'exception.message': 'offline' } },
    ]);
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
        emitTurnMarkerSpan({
          tracer,
          index: 2,
          startTime: now,
          endTime: now + 1,
          attributes: { 'gen_ai.turn.index': 2 },
        });
        return { output: 'done' };
      }),
    );
    const children = all().filter(
      (s) => s.name.startsWith('gen_ai.turn') || s.name === 'tool search',
    );
    expect(children.map((s) => s.attributes['promptfoo.span.role'])).toEqual([role, role, role]);
  },
);
it('rules out a mismatched live root without persisting its attribute values', async () => {
  const ctx = await generateTraceContextIfNeeded(
    { metadata: { tracingEnabled: true, evaluationId: evalId } },
    {},
    0,
    0,
    { tracing: { otlp: { http: { redactAttributes: ['org.private'] } } } } as TestSuite,
  );
  const root = ctx!.rootSpan!;
  const { traceId, spanId } = root.spanContext();
  const metadata = (await getTraceStore().getTrace(traceId))!.metadata!;
  expect(metadata.testCaseSpanId).toBe(spanId);
  expect(metadata.testCaseSpanAttributeKeys).toEqual(
    expect.arrayContaining(['service.name', 'promptfoo.test.success', 'otel.scope.name']),
  );
  expect(metadata.promptfooTraceEvidence).toBe('partial');
  expect(JSON.stringify(metadata)).not.toContain('protected-fixture');
  const check = (attributes: Record<string, string | number>, id = traceId) =>
    runAssertion({
      assertion: {
        type: 'trace-span-count',
        value: { pattern: 'promptfoo.test_case', attributes, max: 0 },
      },
      test: {},
      traceId: id,
      traceData: {
        traceId: id,
        evaluationId: 'eval',
        testCaseId: 'test',
        // Model the completed row flush while its test-case root is still active.
        metadata: {
          ...metadata,
          promptfooTraceEvidence: 'complete',
          promptfooTraceSpanIds: ['wrapper', 'native'],
        },
        spans: [
          { spanId: 'wrapper', parentSpanId: spanId, name: 'provider', startTime: 0 },
          {
            spanId: 'native',
            parentSpanId: 'wrapper',
            name: 'execute_tool lookup',
            startTime: 1,
            attributes: { 'promptfoo.openai.hosted_trace': 'wrapper' },
          },
        ],
      },
      providerResponse: {
        output: 'ok',
        metadata: {
          hostedTrace: {
            source: 'openai:agents-api',
            status: 'imported',
            spanCount: 1,
            parentSpanId: 'wrapper',
            toolArgumentsComplete: false,
            includeToolArguments: false,
          },
        },
      },
    });
  await withTestCaseSpan(root, async () => {
    await expect(check({ 'service.name': 'another-service' })).resolves.toMatchObject({
      pass: true,
    });
    const possible: Record<string, string | number>[] = [
      { 'service.name': 'ledger' },
      { 'org.private': 'another-value' },
      { 'run.label': 'a'.repeat(450) },
      { 'promptfoo.test.score': 1 },
    ];
    for (const filter of possible) {
      await expect(check(filter)).resolves.toMatchObject({
        pass: false,
        reason: expect.stringContaining('ancestor'),
      });
    }
    await expect(
      check({ 'service.name': 'another-service' }, 'other-trace'),
    ).resolves.toMatchObject({ pass: false });
  });
  // Older and stripped exports may have only the root's keys.
  await expect(check({ 'service.name': 'another-service' })).resolves.toMatchObject({
    pass: false,
  });
});
