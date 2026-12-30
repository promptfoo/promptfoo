import { context, diag, propagation, trace } from '@opentelemetry/api';
import request from 'supertest';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import cliState from '../../src/cliState';
import { evaluate, runEval } from '../../src/evaluator';
import logger from '../../src/logger';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import { nodeEvaluatorRuntime } from '../../src/node/evaluatorRuntime';
import * as agentWorkspace from '../../src/providers/agentWorkspace';
import { resolveTracingOptions } from '../../src/redteam/providers/tracingOptions';
import { getProviderCallTracingContext } from '../../src/scheduler/providerCallExecutionContext';
import * as receiver from '../../src/tracing/evaluatorTracing';
import * as sdk from '../../src/tracing/otelSdk';
import { stopOTLPReceiver } from '../../src/tracing/otlpReceiver';
import * as transport from '../../src/tracing/providers/fetch';
import { getTraceStore } from '../../src/tracing/store';
import * as traces from '../../src/tracing/traceContext';
import { ResultFailureReason } from '../../src/types/index';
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

  it.each(['success', 'completed error', 'missing trace'])(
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
        tests: [{ assert: outcome === 'success' ? [] : [{ type: 'trace-error-spans' }] }],
      });
      expect(collection).toHaveBeenCalledOnce();
      expect(http).not.toHaveBeenCalled();
      expect(target.callApi).toHaveBeenCalledOnce();
      const rows = (await record.toEvaluateSummary()).results;
      expect(rows).toMatchObject([{ response, cost: 0.125, success: outcome === 'success' }]);
      if (outcome === 'completed error') {
        expect(rows[0].error).toContain('tool diagnostic');
      } else if (outcome === 'missing trace') {
        expect(rows[0].error).toContain('Required external trace');
      }
      expect(rows[0].tokenUsage?.total).toBe(7);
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

describe('required trace evidence', () => {
  const output = { type: 'equals', value: 'ok' } as const;
  const traceCheck = { type: 'trace-error-spans', value: { max: 0 } } as const;

  it.each([true, false])(
    'requires missing local evidence even with a passing threshold (short circuit %s)',
    async (shortCircuit) => {
      mockProcessEnv({ PROMPTFOO_SHORT_CIRCUIT_TEST_FAILURES: String(shortCircuit) });
      const provider = createMockProvider({ response: { output: 'ok' } });
      const sibling = vi.fn(() => true);
      const check = (weight: number) =>
        run(provider, {
          testSuite: { ...suite(provider), tracing: undefined },
          test: {
            threshold: 0.5,
            assert: [
              { type: 'javascript', value: sibling },
              { type: 'assert-set', weight, assert: [traceCheck] },
            ],
          },
        });
      expect(await check(1)).toMatchObject({
        success: false,
        score: 0,
        response: { output: 'ok' },
        failureReason: ResultFailureReason.ERROR,
        error: expect.stringContaining('No trace data'),
      });
      expect(sibling).not.toHaveBeenCalled();
      expect(await check(0)).toMatchObject({ success: true, score: 1 });
    },
  );

  it.each(['missing', 'rejected', 'cached'])(
    'keeps %s evidence failures local to each turn',
    async (state) => {
      const response = {
        output: 'ok',
        cost: 0.01,
        tokenUsage: { total: 3 },
        cached: state === 'cached',
      };
      const provider = createMockProvider({ callApi: async () => response });
      const fetch = vi.spyOn(traces, 'fetchTraceContext').mockResolvedValue(null);
      if (state === 'rejected') {
        fetch.mockRejectedValueOnce(new Error('rejected'));
      }
      const missing = await run(provider, {
        test: {
          assert: [
            { type: 'assert-set', assert: [{ type: 'not-trajectory:tool-used', value: 'lookup' }] },
          ],
        },
      });
      expect(missing).toMatchObject({
        success: false,
        response: { output: 'ok' },
        failureReason: ResultFailureReason.ERROR,
      });
      expect(missing.error).toContain('Required external trace is unavailable');
      if (!response.cached) {
        expect(missing).toMatchObject({ cost: 0.01, tokenUsage: { total: 3 } });
      }
      expect(response).not.toHaveProperty('error');
      const next = await run(provider, {
        test: { assert: [output, { type: 'javascript', value: "output === 'ok'" }] },
      });
      expect(next.success).toBe(true);
    },
  );

  it('stores the transformed output and conversation even when grading lacks evidence', async () => {
    vi.spyOn(traces, 'fetchTraceContext').mockResolvedValue(null);
    const provider = createMockProvider({
      response: { output: { answer: 'Blue' }, conversationOutput: 'Previous answer' },
      transform: 'output.answer',
    });
    const options = {
      prompt: toPrompt('Prior: {{ _conversation[0].output }}'),
      conversations: {},
      registers: {},
    };
    const missing = await run(provider, {
      ...options,
      test: {
        options: { transform: 'output.toUpperCase()', storeOutputAs: 'answer' },
        assert: [traceCheck],
      },
    });
    expect(missing.response?.output).toBe('BLUE');
    expect(missing.error).toContain('Required external trace');
    expect(options.registers).toMatchObject({ answer: 'BLUE' });
    const next = await run(provider, { ...options, testIdx: 8 });
    expect(next.prompt.raw).toBe('Prior: Previous answer');
    expect(next.success).toBe(true);
  });

  it.each(['trace', 'script', 'optional', 'output'] as const)(
    'keeps earlier rejections for %s grading',
    async (mode) => {
      network().mockResolvedValueOnce(
        Response.json({ batches: [{ resource: { droppedAttributesCount: 1 } }] }),
      );
      const provider = createMockProvider({
        callApi: async (_, ctx) => {
          const id = ctx!.traceparent!.split('-')[1];
          expect(
            await traces.fetchTraceContext(id, { providerConfig: tracing.provider, queryDelay: 0 }),
          ).toBeNull();
          return { output: 'ok', cost: 0.01, tokenUsage: { total: 3 } };
        },
      });
      const assert = {
        trace: [traceCheck],
        script: [assertSpan],
        optional: [output, { ...traceCheck, metric: 'trace', weight: 0 }],
        output: [output],
      }[mode];
      const result = await run(provider, { test: { metadata: { evaluationId: evalId }, assert } });
      expect(result.success).toBe(mode === 'output' || mode === 'optional');
      expect(result).toMatchObject({
        response: { output: 'ok' },
        cost: 0.01,
        tokenUsage: { total: 3 },
      });
      if (mode === 'optional') {
        expect(result.namedScores.trace).toBe(0);
      }
    },
  );

  it.each(['ok', ''])(
    'skips target setup but still requires external evidence for %j',
    async (providerOutput) => {
      const setup = vi.spyOn(agentWorkspace, 'createAgentWorkspaceForConfig');
      const fetch = vi.spyOn(traces, 'fetchTraceContext');
      const init = vi.spyOn(receiver, 'generateTraceContextIfNeeded');
      const provider = createMockProvider();
      const test = {
        providerOutput,
        threshold: 0.5,
        assert: [{ ...output, value: providerOutput }, traceCheck],
      };
      const required = await run(provider, { test });
      expect(required).toMatchObject({
        success: false,
        score: 0,
        response: { output: providerOutput },
        failureReason: ResultFailureReason.ERROR,
      });
      expect(required.error).toContain('Remove providerOutput');
      const optional = await run(provider, {
        test: { ...test, assert: [test.assert[0], { ...traceCheck, weight: 0 }] },
      });
      expect(optional.success).toBe(true);
      for (const fn of [setup, fetch, init, provider.callApi]) {
        expect(fn).not.toHaveBeenCalled();
      }
    },
  );
});
