import { context, diag, propagation, trace } from '@opentelemetry/api';
import request from 'supertest';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { runAssertion } from '../../src/assertions/index';
import cliState from '../../src/cliState';
import { evaluate, runEval } from '../../src/evaluator';
import logger from '../../src/logger';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import { nodeEvaluatorRuntime } from '../../src/node/evaluatorRuntime';
import { resolveTracingOptions } from '../../src/redteam/providers/tracingOptions';
import { getProviderCallTracingContext } from '../../src/scheduler/providerCallExecutionContext';
import * as receiver from '../../src/tracing/evaluatorTracing';
import * as sdk from '../../src/tracing/otelSdk';
import { stopOTLPReceiver } from '../../src/tracing/otlpReceiver';
import * as transport from '../../src/tracing/providers/fetch';
import { getTraceStore } from '../../src/tracing/store';
import * as traces from '../../src/tracing/traceContext';
import * as time from '../../src/util/time';
import { createMockProvider } from '../factories/provider';
import { reservePort } from '../tracing/receiverPort';
import { createDeferred, mockProcessEnv } from '../util/utils';
import { evaluateSuite, toPrompt } from './helpers';

import type { ApiProvider, RunEvalOptions, TestSuite } from '../../src/types';

const prompt = toPrompt('find books');
const spanId = '1122334455667788';
const remoteSpan = {
  spanId,
  name: 'catalog.lookup',
  startTimeUnixNano: '1704067200000000000',
  kind: 3,
  attributes: [
    { key: 'customer', value: { stringValue: 'alice' } },
    { key: 'catalog', value: { stringValue: 'books' } },
  ],
};
const redacted = { customer: '[REDACTED]', catalog: 'books' };
const assertSpan = {
  type: 'javascript' as const,
  value:
    'context.trace.spans.some(span => span.name === "catalog.lookup" && span.attributes.catalog === "books")',
};
const tracing = {
  enabled: true,
  provider: { id: 'tempo' as const, endpoint: 'https://tempo.example' },
  queryDelay: 0,
  otlp: { http: { enabled: false, port: 4318, redactAttributes: ['customer'] } },
};
const suite = (provider: ApiProvider): TestSuite => ({
  providers: [provider],
  prompts: [prompt],
  tests: [{}],
  tracing,
});
const store = getTraceStore();
const spans = (traceId: string) => store.getSpans(traceId, { sanitizeAttributes: false });
let restoreEnv: () => void;
let evalId: string;

beforeAll(async () => {
  await runDbMigrations();
  evalId = (await Eval.create({}, [prompt])).id;
});
beforeEach(() => {
  restoreEnv = mockProcessEnv(
    {},
    { clearPrefixes: ['OTEL_', 'PROMPTFOO_OTEL_', 'PROMPTFOO_TRACING_'] },
  );
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await sdk.shutdownOtel();
  await stopOTLPReceiver();
  receiver.resetTracingState();
  trace.disable();
  context.disable();
  propagation.disable();
  diag.disable();
  restoreEnv();
});

const host = '127.0.0.1';

it('ingests a child of the active target over OTLP HTTP, grades it, persists its linkage and releases the port', async () => {
  const port = await reservePort();
  vi.spyOn(time, 'sleep').mockResolvedValue(undefined);
  let traceparent: string | undefined;
  let endpoint;
  const provider = createMockProvider({
    async callApi(_, ctx) {
      endpoint = cliState.activeOtlpReceiver;
      traceparent = ctx?.traceparent;
      const [, traceId, parentSpanId] = traceparent!.split('-');
      const span = { ...remoteSpan, traceId, parentSpanId };
      await request('http://' + host + ':' + port)
        .post('/v1/traces')
        .send({ resourceSpans: [{ scopeSpans: [{ spans: [span] }] }] })
        .expect(200);
      return { output: 'book found' };
    },
  });
  const http = {
    port,
    acceptFormats: [] as ('json' | 'protobuf')[],
    redactAttributes: ['customer'],
  };
  const record = await evaluateSuite({
    ...suite(provider),
    tests: [{ assert: [assertSpan] }],
    tracing: {
      enabled: true,
      otlp: { http },
      failOnReceiverStartFailure: true,
    } as TestSuite['tracing'],
  });
  expect(endpoint).toEqual({ host, port, acceptFormats: ['json', 'protobuf'] });
  expect(http).toEqual({ port, acceptFormats: [], redactAttributes: ['customer'] });
  expect(traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
  const [, traceId, parentSpanId] = traceparent!.split('-');
  expect((await record.toEvaluateSummary()).results).toMatchObject([
    { traceId, evaluationId: record.id, success: true, response: { output: 'book found' } },
  ]);
  expect(await store.getTrace(traceId)).toMatchObject({ evaluationId: record.id });
  const stored = await spans(traceId);
  expect(stored.find((s) => s.spanId === spanId)).toMatchObject({
    parentSpanId,
    attributes: redacted,
  });
  const root = stored.find((s) => s.name === 'promptfoo.test_case')!;
  expect(stored.find((s) => s.spanId === parentSpanId)).toMatchObject({
    parentSpanId: root.spanId,
  });
  expect(cliState.activeOtlpReceiver).toBeUndefined();
  expect(sdk.isOtelInitialized()).toBe(false);
  await reservePort(port);
});

it('keeps no-write traces available for grading and export without writing or pruning SQLite', async () => {
  const secret = 'private-test-variable';
  const errors = vi.spyOn(logger, 'error');
  const prune = vi.spyOn(store, 'deleteOldTraces');
  const record = new Eval({ env: { PROMPTFOO_STRIP_TEST_VARS: 'true' } });
  const provider = createMockProvider({
    async callApi(_, ctx) {
      const [, traceId, parentSpanId] = ctx!.traceparent!.split('-');
      await store.addSpans(traceId, [
        {
          name: 'catalog.lookup',
          startTime: 1,
          spanId,
          parentSpanId,
          attributes: { catalog: 'books', authorization: 'private-attribute' },
        },
      ]);
      return { output: 'book found' };
    },
  });
  await evaluate(
    {
      ...suite(provider),
      tests: [{ vars: { internal: secret }, assert: [assertSpan] }],
      tracing: {
        enabled: true,
        storage: { retentionDays: 30 },
        otlp: { http: { enabled: false } },
      } as TestSuite['tracing'],
    },
    record,
    { cache: false },
  );

  expect(JSON.stringify(errors.mock.calls)).not.toContain(secret);
  expect(prune).not.toHaveBeenCalled();
  const saved = await record.toResultsFile();
  const [row] = saved.results.results;
  expect(row).toMatchObject({ success: true, score: 1, evaluationId: record.id });
  expect(saved.traces).toHaveLength(1);
  expect(saved.traces?.[0]).toMatchObject({ traceId: row.traceId, evaluationId: record.id });
  expect(saved.traces?.[0].spans.map((span) => span.name)).toEqual(
    expect.arrayContaining(['catalog.lookup', 'promptfoo.test_case']),
  );
  expect(JSON.stringify(saved)).not.toContain('private-');
  expect(await store.getTrace(row.traceId!)).toBeNull();
  expect(await store.getTracesByEvaluation(record.id)).toEqual([]);
});

it.each(['config', 'tests'])(
  'keeps no-write traces in memory when only scenario %s enables tracing',
  async (source) => {
    const record = new Eval({ env: { PROMPTFOO_STRIP_TEST_VARS: 'true' } });
    const traced = { metadata: { tracingEnabled: true } };
    const item = { vars: { internal: 'private-scenario-input' } };
    await evaluate(
      {
        prompts: [prompt],
        providers: [createMockProvider()],
        scenarios: [
          {
            config: [source === 'config' ? traced : {}],
            tests: [source === 'tests' ? { ...item, ...traced } : item],
          },
        ],
      },
      record,
      { cache: false },
    );
    const saved = await record.toResultsFile();
    const [row] = saved.results.results;
    expect(row).toMatchObject({ success: true, evaluationId: record.id });
    expect(saved.traces).toHaveLength(1);
    expect(saved.traces?.[0]).toMatchObject({
      traceId: row.traceId,
      spans: expect.arrayContaining([expect.objectContaining({ name: 'promptfoo.test_case' })]),
    });
    expect(JSON.stringify(saved)).not.toContain('private-scenario-input');
    expect(await store.getTrace(row.traceId!)).toBeNull();
  },
);

it('leaves rows unlinked and assertions without trace data when tracing is disabled', async () => {
  const provider = createMockProvider();
  const record = await evaluateSuite({
    ...suite(provider),
    tracing: undefined,
    tests: [{ assert: [{ type: 'javascript', value: '!context.trace' }] }],
  });
  const [row] = (await record.toEvaluateSummary()).results;
  expect(row.success).toBe(true);
  expect(row.traceId).toBeUndefined();
  expect(row.evaluationId).toBeUndefined();
  expect(await store.getTracesByEvaluation(record.id)).toEqual([]);
});

it('materializes receiver defaults before passing a direct caller suite to startup', async () => {
  const start = vi.spyOn(receiver, 'startOtlpReceiverIfNeeded').mockResolvedValue(false);
  const http = {};
  const config = { ...tracing, otlp: { http } } as TestSuite['tracing'];
  const record = await Eval.create({}, []);
  await evaluate(
    { providers: [], prompts: [], tests: [], tracing: config },
    record,
    {},
    {
      ...nodeEvaluatorRuntime,
      resolveRuntimeTestSuite: (s) => s,
    },
  );
  expect(start.mock.calls[0][0].tracing).toMatchObject({
    provider: tracing.provider,
    otlp: { http: { enabled: true, port: 4318, host, acceptFormats: ['json', 'protobuf'] } },
  });
  expect(http).toEqual({});
});

it.each([true, false])(
  'releases only its own late receiver lease after the evaluation deadline (HTTP enabled: %s)',
  async (enabled) => {
    const port = await reservePort();
    const provider = createMockProvider();
    const input = (http: boolean): TestSuite => ({
      ...suite(provider),
      tracing: { enabled: true, otlp: { http: { enabled: http, port } } },
    });
    const start = receiver.startOtlpReceiverIfNeeded;
    expect(await start(input(true), 'sibling')).toBe(true);
    const entered = createDeferred<void>();
    const resume = createDeferred<void>();
    vi.spyOn(receiver, 'startOtlpReceiverIfNeeded').mockImplementationOnce(async (...args) => {
      entered.resolve();
      await resume.promise;
      return start(...args);
    });
    const stop = vi.spyOn(receiver, 'stopOtlpReceiverIfNeeded');
    const record = await Eval.create({}, [prompt]);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let failure: unknown;
    const evaluation = evaluate(input(enabled), record, { maxEvalTimeMs: 25 }).catch((err) => {
      failure = err;
    });
    try {
      await entered.promise;
      await vi.advanceTimersByTimeAsync(25);
      vi.useRealTimers();
      await vi.waitFor(() => expect(failure).toMatchObject({ name: 'AbortError' }));
      expect(provider.callApi).not.toHaveBeenCalled();
      expect(sdk.isOtelInitialized()).toBe(false);
    } finally {
      stop.mockClear();
      vi.useRealTimers();
      resume.resolve();
      await evaluation;
    }
    await vi.waitFor(() => expect(stop).toHaveBeenCalledWith(enabled, record.id));
    await stop.mock.results.at(-1)?.value;
    expect(cliState.activeOtlpReceiver?.port).toBe(port);
    await receiver.stopOtlpReceiverIfNeeded(true, 'sibling');
    expect(cliState.activeOtlpReceiver).toBeUndefined();
    await reservePort(port);
  },
);

it.each(['receiver', 'sdk'])(
  'closes writers and preserves the existing SDK when %s startup fails',
  async (failure) => {
    sdk.initializeOtel({ enabled: true, localExport: true, serviceName: 'other', debug: false });
    if (failure === 'receiver') {
      vi.spyOn(receiver, 'startOtlpReceiverIfNeeded').mockRejectedValue(
        new Error('startup failed'),
      );
    } else {
      vi.spyOn(sdk, 'initializeOtel').mockImplementation(() => {
        throw new Error('startup failed');
      });
    }
    const close = vi.fn();
    const provider = createMockProvider();
    await expect(
      evaluate(
        suite(provider),
        await Eval.create({}, [prompt]),
        {},
        {
          ...nodeEvaluatorRuntime,
          createResultWriters: () => [{ write: vi.fn(), close }],
        },
      ),
    ).rejects.toThrow('startup failed');
    expect(close).toHaveBeenCalledOnce();
    expect(sdk.isOtelInitialized()).toBe(true);
    expect(provider.callApi).not.toHaveBeenCalled();
  },
);

function tempoResponse(url: string) {
  const traceId = url.split('/').pop()!;
  return Response.json({ batches: [{ scopeSpans: [{ spans: [{ ...remoteSpan, traceId }] }] }] });
}
function network() {
  return vi
    .spyOn(transport, 'fetchWithProxy')
    .mockImplementation(async (url) => tempoResponse(String(url)));
}
async function run(provider: ApiProvider, options: Partial<RunEvalOptions> = {}) {
  const [row] = await runEval({
    delay: 0,
    evalId,
    isRedteam: false,
    prompt,
    promptIdx: 1,
    provider,
    repeatIndex: 0,
    test: { metadata: { evaluationId: evalId } },
    testIdx: 7,
    testSuite: suite(provider),
    ...options,
  });
  return row;
}

it.each([
  ['complete', true, true, true, false],
  ['partial', true, false, true, false],
  ['partial', true, true, true, true],
  ['unavailable', false, true, true, false],
  ['unavailable', true, true, false, false],
] as const)(
  'finalizes %s evidence even without assertions',
  async (evidence, flushed, complete, reliable, enabled) => {
    const provider = createMockProvider({ response: { output: 'ok' } });
    const release = vi.fn();
    vi.spyOn(sdk, 'trackLocalTrace').mockReturnValue({
      seal: () => [],
      flush: async () => flushed,
      isComplete: () => complete,
      isReliable: () => reliable,
      release,
    });
    const row = await run(provider, {
      testSuite: {
        ...suite(provider),
        tracing: {
          enabled: true,
          otlp: { http: { ...tracing.otlp.http, enabled } },
        },
      },
    });
    expect(await store.getTraceMetadata(row.traceId!)).toMatchObject({
      promptfooTraceEvidence: evidence,
    });
    expect(release).toHaveBeenCalledOnce();
  },
);

it('recognizes a delayed remote child when no local exporter owns the target', async () => {
  let parentSpanId: string | undefined;
  const provider = createMockProvider({
    async callApi(_, ctx) {
      parentSpanId = ctx!.traceparent!.split('-')[2];
      return { output: 'ok' };
    },
  });
  const row = await run(provider, {
    testSuite: { ...suite(provider), tracing: { enabled: true } },
  });
  const traceId = row.traceId!;
  await store.addSpans(traceId, [{ spanId, parentSpanId, name: 'late', startTime: 1 }]);
  const result = await runAssertion({
    assertion: { type: 'trace-span-count', value: { pattern: 'late', min: 1 } },
    test: {},
    providerResponse: { output: 'ok' },
    traceId,
    traceData: (await store.getTrace(traceId))!,
  });
  expect(result.pass).toBe(true);
});

it.each([false, true])(
  'freezes Tempo membership and withholds absence after loss (%s)',
  async (lost) => {
    network().mockImplementation(async (url) => {
      const traceId = String(url).split('/').pop()!;
      const spans = [{ ...remoteSpan, traceId }];
      if (lost) {
        spans.push({ ...remoteSpan, traceId, spanId: 'invalid' });
      }
      return Response.json({ batches: [{ scopeSpans: [{ spans }] }] });
    });
    const assertion = { type: 'trace-span-count', value: { pattern: 'grader *', max: 0 } } as const;
    const row = await run(createMockProvider({ response: { output: 'ok' } }), {
      test: { assert: [assertion] },
    });
    expect(row.success).toBe(!lost);
    await store.addSpans(row.traceId!, [{ spanId: 'grader', name: 'grader late', startTime: 2 }]);
    const traceData = (await store.getTrace(row.traceId!))!;
    expect(traceData.metadata?.promptfooTraceSpanIds).toContain(spanId);
    const replay = await runAssertion({
      assertion,
      test: {},
      providerResponse: { output: 'ok' },
      traceId: row.traceId,
      traceData,
    });
    expect(replay.pass).toBe(!lost);
  },
);

describe('external trace collection', () => {
  it('renders chained suite credentials, scopes them to tracing and grades a span from the matching Tempo request', async () => {
    const http = network();
    let scoped;
    let keys: string[] = [];
    const provider = createMockProvider({
      callApi: async (_, ctx) => {
        scoped = resolveTracingOptions({ strategyId: 'jailbreak', test: ctx?.test });
        keys = Object.keys(ctx!);
        return { output: 'answer' };
      },
    });
    const auth = { token: '{{ env.READER }}' };
    const headers = { 'X-Tempo-Reader': '{{ env.READER }}' };
    const env = { READER: '{{ env.LOGIN }}', LOGIN: '{{ env.SOURCE }}', SOURCE: 'suite-secret' };
    const record = await evaluateSuite({
      ...suite(provider),
      env: env as TestSuite['env'],
      tests: [{ assert: [assertSpan] }],
      tracing: { ...tracing, provider: { ...tracing.provider, auth, headers } },
    });
    const [row] = (await record.toEvaluateSummary()).results;
    expect(row).toMatchObject({ success: true, evaluationId: record.id });
    const [url, init] = http.mock.calls[0];
    expect(url).toBe('https://tempo.example/api/traces/' + row.traceId);
    const actual = new Headers(init?.headers);
    expect(actual.get('authorization')).toBe('Bearer suite-secret');
    expect(actual.get('X-Tempo-Reader')).toBe('suite-secret');
    expect(scoped).toMatchObject({
      provider: { auth: { token: 'suite-secret' } },
      redactAttributes: ['customer'],
      queryDelay: 0,
    });
    expect(keys).not.toContain('tracingConfig');
    expect(auth.token).toBe('{{ env.READER }}');
    expect(env.READER).toBe('{{ env.LOGIN }}');
    expect((await spans(row.traceId!)).find((s) => s.spanId === spanId)).toMatchObject({
      attributes: redacted,
    });
  });

  it('records the overriding provider and exposes the test index without changing user variables', async () => {
    network();
    let index;
    const provider = createMockProvider({ id: 'default' });
    const custom = createMockProvider({
      id: 'override',
      callApi: async (_, ctx) => {
        index = [ctx?.testIdx, getProviderCallTracingContext()?.testIndex];
        return { output: 'custom' };
      },
    });
    const vars = { value: 'public' };
    const row = await run(provider, {
      test: { metadata: { evaluationId: evalId }, vars, provider: custom },
    });
    expect(provider.callApi).not.toHaveBeenCalled();
    expect(index).toEqual([7, 7]);
    expect(vars).toEqual({ value: 'public' });
    expect(row.response?.output).toBe('custom');
    expect(await store.getTrace(row.traceId!)).toMatchObject({
      evaluationId: evalId,
      metadata: { providerId: 'override', testIdx: 7, promptIdx: 1 },
    });
  });

  it('retries missing traces for trace-aware grading and flushes target spans before requesting them', async () => {
    const http = network();
    let local: string[] = [];
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    http.mockImplementation(async (url) => {
      if (http.mock.calls.length === 1) {
        local = (await spans(String(url).split('/').pop()!)).map((s) => s.name);
      }
      return http.mock.calls.length <= 5
        ? new Response(null, { status: 404 })
        : tempoResponse(String(url));
    });
    const pending = evaluateSuite({
      ...suite(createMockProvider()),
      tests: [{ assert: [assertSpan] }],
    });
    await vi.waitFor(() => expect(http).toHaveBeenCalledTimes(1));
    for (let attempt = 2; attempt <= 6; attempt++) {
      await vi.advanceTimersByTimeAsync(1000);
      await vi.waitFor(() => expect(http).toHaveBeenCalledTimes(attempt));
    }
    const record = await pending;
    expect(local).toContain('test-provider');
    const [row] = (await record.toEvaluateSummary()).results;
    const url = 'https://tempo.example/api/traces/' + row.traceId;
    expect(http.mock.calls.map(([u]) => String(u))).toEqual(Array(6).fill(url));
    expect(row.success).toBe(true);
  });

  it.each([{ error: 'target error' }, {}, { output: null }])(
    'fetches once without grading retries after %j',
    async (response) => {
      const http = network().mockResolvedValueOnce(new Response(null, { status: 404 }));
      const row = await run(createMockProvider({ response }), { test: { assert: [assertSpan] } });
      expect(http).toHaveBeenCalledTimes(1);
      expect(await store.getTraceMetadata(row.traceId!)).toMatchObject({
        promptfooTraceEvidence: 'partial',
      });
      expect(row.success).toBe(false);
    },
  );

  const broken = () =>
    createMockProvider({
      callApi: async () => {
        throw new Error('target offline');
      },
    });

  it('collects a trace for a thrown target and links it to its error row', async () => {
    network();
    const row = await run(broken());
    expect(row.error).toContain('target offline');
    expect(row.evaluationId).toBe(evalId);
    expect(await spans(row.traceId!)).toMatchObject([
      { name: 'catalog.lookup', attributes: redacted },
    ]);
  });

  it('preserves the target response or original error when external collection throws', async () => {
    const fetch = vi
      .spyOn(traces, 'fetchTraceContext')
      .mockRejectedValue(new Error('external offline'));
    const provider = createMockProvider({ response: { output: 'answer' } });
    expect(await run(provider)).toMatchObject({ success: true, response: { output: 'answer' } });
    const failure = await run(broken());
    expect(failure.error).toContain('target offline');
    expect(failure.error).not.toContain('external offline');
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('keeps a successful target when Tempo has no matching trace', async () => {
    const http = network().mockResolvedValueOnce(new Response(null, { status: 404 }));
    const row = await run(createMockProvider({ response: { output: 'answer' } }));
    expect(row).toMatchObject({ success: true, response: { output: 'answer' } });
    expect(await spans(row.traceId!)).toEqual([]);
    expect(http).toHaveBeenCalledOnce();
  });

  it('skips external retrieval on cache hits, precomputed outputs, queue errors and canceled calls', async () => {
    const http = network();
    const provider = createMockProvider({ response: { output: 'cached', cached: true } });
    expect((await run(provider)).response).toMatchObject({ cached: true, output: 'cached' });
    expect((await run(provider, { test: { providerOutput: 'static' } })).response?.output).toBe(
      'static',
    );
    const rateLimitRegistry = {
      execute: vi.fn().mockRejectedValue(new Error('queue closed')),
      dispose: vi.fn(),
    };
    expect((await run(provider, { rateLimitRegistry })).error).toContain('queue closed');
    expect(provider.callApi).toHaveBeenCalledOnce();
    const controller = new AbortController();
    const aborting = createMockProvider({
      callApi: async () => {
        controller.abort();
        return { output: 'done' };
      },
    });
    await run(aborting, { abortSignal: controller.signal });
    expect(aborting.callApi).toHaveBeenCalledOnce();
    expect(http).not.toHaveBeenCalled();
  });

  it('releases the limiter and records target latency before external retrieval', async () => {
    vi.useFakeTimers({ toFake: ['performance'] });
    const order: string[] = [];
    const rateLimitRegistry = {
      execute: vi.fn(async (_p, invoke) => {
        order.push('acquire');
        const result = await invoke();
        order.push('release');
        return result;
      }),
      dispose: vi.fn(),
    } satisfies NonNullable<RunEvalOptions['rateLimitRegistry']>;
    const provider = createMockProvider({
      callApi: async () => {
        vi.advanceTimersByTime(50);
        order.push('target');
        return { output: 'answer' };
      },
    });
    network().mockImplementationOnce(async (url) => {
      vi.advanceTimersByTime(3000);
      order.push('fetch');
      return tempoResponse(String(url));
    });
    const row = await run(provider, { rateLimitRegistry });
    expect(order).toEqual(['acquire', 'target', 'release', 'fetch']);
    expect(row.latencyMs).toBe(50);
  });
});
describe('cancellation during trace collection', () => {
  function cancellable() {
    const caller = new AbortController();
    const pause = new AbortController();
    const run = (testSuite: TestSuite) =>
      evaluateSuite(testSuite, {
        maxConcurrency: 1,
        timeoutMs: -1,
        maxEvalTimeMs: 0,
        pauseSignal: pause.signal,
        abortSignal: caller.signal,
      });
    return { caller, pause, run };
  }

  it.each(['success', 'completed error'])(
    'keeps completed %s and accounting when CLI pause interrupts the default query delay',
    async (outcome) => {
      const { pause, run } = cancellable();
      const response = {
        output: 'completed',
        ...(outcome === 'completed error' && {
          error: 'tool diagnostic',
          metadata: { errorOrigin: 'tool' },
        }),
        cost: 0.125,
        tokenUsage: { total: 7, prompt: 4, completion: 3, numRequests: 1 },
      };
      const http = network();
      const target = createMockProvider({ response });
      const fetch = traces.fetchTraceContext;
      const collection = vi.spyOn(traces, 'fetchTraceContext').mockImplementationOnce((...args) => {
        const pending = fetch(...args);
        pause.abort(new Error('CLI pause'));
        return pending;
      });
      const record = await run({
        ...suite(target),
        tracing: { ...tracing, queryDelay: undefined },
      });
      expect(collection).toHaveBeenCalledOnce();
      expect(http).not.toHaveBeenCalled();
      expect(target.callApi).toHaveBeenCalledOnce();
      const rows = (await record.toEvaluateSummary()).results;
      expect(rows).toMatchObject([{ response, cost: 0.125, success: outcome === 'success' }]);
      if (outcome === 'completed error') {
        expect(rows[0].error).toContain('tool diagnostic');
      }
    },
  );

  it.each(['caller', 'pause'])(
    'handles %s cancellation of an in-flight Tempo request',
    async (kind) => {
      const { caller, pause, run } = cancellable();
      const reason = new Error('cancelled by ' + kind);
      const http = network().mockImplementationOnce(async () => {
        (kind === 'caller' ? caller : pause).abort(reason);
        throw reason;
      });
      const target = createMockProvider({ response: { output: 'completed' } });
      const record = await run(suite(target));
      expect(http.mock.calls[0][1]?.signal?.reason).toBe(reason);
      const [row] = (await record.toEvaluateSummary()).results;
      expect(row.success).toBe(kind === 'pause');
      if (kind === 'pause') {
        expect(row.response?.output).toBe('completed');
      }
    },
  );

  it.each([
    'direct pause',
    'caller first',
    'deadline first',
    'foreign cause',
    'nested cause',
    'plain object',
  ])('distinguishes a CLI pause from independent cancellation (%s)', async (kind) => {
    const { caller, pause, run } = cancellable();
    const reason = new Error('paused');
    const foreign = Object.assign(new Error('other'), {
      name: kind === 'deadline first' ? 'TimeoutError' : 'AbortError',
    });
    const fetch = vi.spyOn(traces, 'fetchTraceContext').mockImplementationOnce(async () => {
      if (kind === 'caller first' || kind === 'deadline first') {
        caller.abort(foreign);
      }
      pause.abort(reason);
      if (kind === 'direct pause') {
        throw reason;
      }
      if (kind === 'plain object') {
        throw { name: 'AbortError', cause: reason };
      }
      const cause = kind === 'nested cause' ? new Error('nested', { cause: reason }) : foreign;
      throw Object.assign(new Error('independent', { cause }), { name: 'AbortError' });
    });
    const record = await run(suite(createMockProvider()));
    expect(fetch).toHaveBeenCalledOnce();
    expect((await record.toEvaluateSummary()).results).toMatchObject([
      { success: kind === 'direct pause' },
    ]);
  });
});
