import * as path from 'path';

import { trace as otelTrace } from '@opentelemetry/api';
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runAssertion, runAssertions } from '../../src/assertions/index';
import cliState from '../../src/cliState';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import { normalizeHostedTrace } from '../../src/providers/openai/agents-api-trace-spans';
import { withProviderCallTracingContext } from '../../src/scheduler/providerCallExecutionContext';
import { withGenAISpan } from '../../src/tracing/genaiTracer';
import { sanitizeTraceAttributes } from '../../src/tracing/sanitizeAttributes';
import { HOSTED_ERROR_STATUS_VERSION } from '../../src/tracing/spanError';
import { getTraceStore, UNRELIABLE_SPAN_ATTRIBUTE } from '../../src/tracing/store';
import { createTrace, runTraceAssertion } from '../factories/trace';
import { mockProcessEnv } from '../util/utils';

import type {
  ApiProvider,
  Assertion,
  AtomicTestCase,
  ProviderResponse,
} from '../../src/types/index';
import type { TraceData, TraceSpan } from '../../src/types/tracing';

const trace = createTrace([
  { spanId: 'request', name: 'http.request', startTime: 1000, endTime: 1500, statusCode: 200 },
  { name: 'api.call', parentSpanId: 'request', startTime: 1100, endTime: 1400, statusCode: 500 },
]);

describe('deterministic assertions with span attribute filters', () => {
  const name = 'execute_tool';
  const attributes = { 'gen_ai.tool.name': 'search' };
  const toolTrace = createTrace([
    { name, attributes, endTime: 100, statusCode: 0 },
    { name, attributes, endTime: 300, statusCode: 2 },
    { name, attributes: { 'gen_ai.tool.name': 'fetch' }, endTime: 5000, statusCode: 2 },
    { name, endTime: 9000, statusCode: 2 },
  ]);

  it.each([
    ['trace-span-count', { min: 2, max: 2 }, true],
    ['trace-span-count', { min: 3 }, false],
    ['trace-span-duration', { max: 500 }, true],
    ['trace-span-duration', { max: 200, percentile: 50 }, true],
    ['trace-span-duration', { max: 200, percentile: 95 }, false],
    ['trace-error-spans', { max_count: 1 }, true],
    ['trace-error-spans', { max_percentage: 49 }, false],
    ['trace-error-spans', { max_percentage: 50 }, true],
  ] as const)('applies filters before grading %s with %j', async (type, limit, pass) => {
    const result = await runTraceAssertion(
      { type, value: { pattern: 'execute_*', attributes, ...limit } },
      toolTrace,
    );
    expect(result).toMatchObject({ pass, score: pass ? 1 : 0 });
    expect(result.reason).toContain('gen_ai.tool.name');
    expect(result.reason).not.toContain('search');
  });

  it.each([
    ['trace-span-count', { min: 1 }, false],
    ['trace-span-duration', { max: 500 }, true],
    ['trace-error-spans', { max_count: 0 }, true],
  ] as const)('explains an empty attribute selection for %s', async (type, limit, pass) => {
    const value = {
      pattern: '*',
      attributes: { 'gen_ai.tool.name': 'private-tool-value' },
      ...limit,
    };
    const result = await runTraceAssertion({ type, value }, toolTrace);
    expect(result.pass).toBe(pass);
    expect(result.reason).toContain('gen_ai.tool.name');
    expect(result.reason).not.toContain('private-tool-value');
  });
});

describe('script context', () => {
  it('passes parent IDs and timestamps to an inline Python assertion', async () => {
    const result = await runTraceAssertion(
      {
        type: 'python',
        value: `
parent, child = context["trace"]["spans"]
return child["parentSpanId"] == parent["spanId"] and child["endTime"] - child["startTime"] == 300
`,
      },
      trace,
    );
    expect(result).toMatchObject({ pass: true });
  });

  it('passes trace spans to an inline Ruby assertion', async () => {
    const result = await runTraceAssertion(
      {
        type: 'ruby',
        value: 'context["trace"]["spans"].first["name"] == "http.request"',
      },
      trace,
    );
    expect(result).toMatchObject({ pass: true });
  });
});

describe('loading assertion traces', () => {
  const providerResponse = { output: 'Test output' };
  const hasSpans = { type: 'javascript', value: 'context.trace?.spans.length === 2' } as const;
  const missing = {
    type: 'javascript',
    value: 'context.trace === undefined && output === "Test output"',
  } as const;
  const grade = (assertion: Assertion) =>
    runAssertion({ assertion, test: {}, providerResponse, traceId: trace.traceId });
  const store = getTraceStore();
  const mockLookup = () => vi.spyOn(store, 'getTrace').mockResolvedValue(trace);
  let restoreEnv: () => void;
  const originalBasePath = cliState.basePath;

  beforeEach(() => {
    restoreEnv = mockProcessEnv({
      PROMPTFOO_TRACE_FETCH_RETRY_DELAY_MS: '0',
      PROMPTFOO_TRACE_FETCH_STABLE_POLLS: '1',
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    restoreEnv();
    cliState.basePath = originalBasePath;
  });

  it('uses the evaluation tracing context for the grader test index', async () => {
    const graderSpan = vi.fn();
    const test: AtomicTestCase = {
      metadata: { evaluationId: 'test-evaluation-id' },
      vars: { input: 'ordinary user variable' },
    };

    await withProviderCallTracingContext(
      {
        getActiveTraceparent: () => undefined,
        testIndex: 5,
        withGraderSpan: async (options, invoke) => {
          graderSpan(options);
          return invoke();
        },
        withProviderSpan: async ({ callContext }, invoke) => invoke(callContext),
      },
      () =>
        runAssertion({
          assertion: { type: 'contains', value: 'Test' },
          test,
          providerResponse: { output: 'Test output' },
          traceId: 'test-trace-id',
        }),
    );

    expect(graderSpan).toHaveBeenCalledWith({
      graderId: 'contains',
      evalId: 'test-evaluation-id',
      testIndex: 5,
    });
    expect(test.vars).toEqual({ input: 'ordinary user variable' });
  });

  describe('captured evidence', () => {
    const createSpanCountAssertion = (value: string) => ({ type: 'javascript' as const, value });
    beforeEach(() => {
      mockLookup();
    });
    const mockTest = { vars: { test: 'value' } };
    const mockTraceData: TraceData = {
      traceId: 'test-trace-id',
      evaluationId: 'test-evaluation-id',
      testCaseId: 'test-test-case-id',
      metadata: { test: 'value' },
      spans: [
        {
          spanId: 'span-1',
          name: 'http.request',
          startTime: 1000,
          endTime: 1500,
          attributes: { 'http.method': 'GET' },
          statusCode: 200,
        },
        {
          spanId: 'span-2',
          parentSpanId: 'span-1',
          name: 'api.call',
          startTime: 1100,
          endTime: 1400,
          attributes: { 'api.name': 'test-api' },
        },
      ],
    };
    describe('OpenAI Agents API trace evidence', () => {
      const noErrors: Assertion = { type: 'trace-error-spans', value: { max_count: 0 } };
      const noDelete: Assertion = { type: 'not-trajectory:tool-used', value: 'delete_record' };
      const imported = {
        source: 'openai:agents-api',
        status: 'imported',
        errorStatusComplete: true,
        includeToolArguments: false,
        toolArgumentsComplete: false,
        parentSpanId: 'wrapper',
        spanCount: 1,
      };
      const incomplete = { ...imported, includeToolArguments: true };
      const complete = { ...incomplete, toolArgumentsComplete: true };
      const unavailable = { source: 'openai:agents-api', status: 'unavailable' };
      const tool = (name: string, args?: unknown, redacted = false): TraceSpan => ({
        spanId: name,
        parentSpanId: 'wrapper',
        name: `execute_tool ${name}`,
        startTime: 1010,
        endTime: 1050,
        statusCode: 0,
        attributes: {
          'promptfoo.openai.hosted_trace': 'wrapper',
          'promptfoo.openai.error_status_complete': HOSTED_ERROR_STATUS_VERSION,
          'gen_ai.operation.name': 'execute_tool',
          'tool.name': name,
          ...(args !== undefined && {
            'tool.arguments': JSON.stringify(args),
            'gen_ai.tool.call.arguments': JSON.stringify(args),
          }),
          ...(redacted && { 'promptfoo.tool.arguments_redacted': true }),
        },
      });
      const grade = (
        assertion: Assertion,
        hostedTrace?: object,
        calls = [tool('lookup', { order_id: '123' })],
        provider?: ApiProvider,
        traceMetadata = mockTraceData.metadata,
      ) =>
        runAssertion({
          assertion,
          provider,
          test: mockTest,
          providerResponse: { output: 'ok', metadata: { hostedTrace } },
          traceId: mockTraceData.traceId,
          traceData: {
            ...mockTraceData,
            metadata: traceMetadata,
            spans: [
              { spanId: 'wrapper', name: 'invoke_agent', startTime: 1000, endTime: 1100 },
              {
                spanId: 'sibling',
                name: 'execute_tool other_provider',
                startTime: 1000,
                attributes: { 'tool.name': 'other_provider' },
              },
              ...calls,
            ],
          },
        });

      it('uses hosted coverage when unrelated OTLP collection is partial', async () => {
        const noDelete: Assertion = {
          type: 'not-trace-span-count',
          value: { pattern: 'execute_tool delete_record', min: 1 },
        };
        const calls = [tool('lookup')];
        const metadata = {
          promptfooTraceEvidence: 'partial',
          promptfooTraceSpanIds: ['wrapper', 'lookup'],
        };
        await expect(grade(noDelete, imported, calls, undefined, metadata)).resolves.toMatchObject({
          pass: true,
        });
        await expect(grade(noErrors, imported, calls, undefined, metadata)).resolves.toMatchObject({
          pass: true,
        });
        await expect(
          grade(noDelete, { ...imported, status: 'partial' }, calls, undefined, metadata),
        ).resolves.toMatchObject({ pass: false, reason: expect.stringContaining('partial') });
        await expect(grade(noDelete, imported, [], undefined, metadata)).resolves.toMatchObject({
          pass: false,
          reason: expect.stringContaining('incomplete'),
        });
        await expect(
          grade(noDelete, imported, calls, undefined, {
            ...metadata,
            promptfooTraceEvidence: 'unavailable',
          }),
        ).resolves.toMatchObject({ pass: false, reason: expect.stringContaining('unavailable') });
      });

      it.each([noErrors, noDelete])(
        'cannot infer absence for $type after a failed import',
        async (assertion) => {
          await expect(grade(assertion, unavailable)).resolves.toMatchObject({
            pass: false,
            score: 0,
            reason: expect.stringContaining('unavailable'),
          });
          await expect(grade(assertion, imported)).resolves.toMatchObject({ pass: true });
          await expect(grade(assertion)).resolves.toMatchObject({ pass: true });
        },
      );

      it('requires reliable error evidence to grade an older hosted projection', async () => {
        const legacy = { ...imported, errorStatusComplete: undefined };
        const zero: Assertion = {
          type: 'trace-error-spans',
          value: { pattern: 'execute_tool *', max_count: 0 },
        };
        const call = tool('lookup');
        const oldBoolean = {
          ...call,
          attributes: { ...call.attributes, 'promptfoo.openai.error_status_complete': true },
        };
        await expect(grade(zero, imported, [oldBoolean])).resolves.toMatchObject({ pass: false });
        await expect(
          grade(zero, imported, [{ ...call, statusCode: undefined }]),
        ).resolves.toMatchObject({ pass: false });
        delete call.attributes!['promptfoo.openai.error_status_complete'];
        await expect(grade(zero, legacy, [call])).resolves.toMatchObject({
          pass: false,
          reason: expect.stringContaining('did not preserve all error indicators'),
        });
        // An earlier exporter set the aggregate flag without checking OTLP resource attributes.
        await expect(grade(zero, imported, [call])).resolves.toMatchObject({ pass: false });
        const mixed = { ...imported, spanCount: 2, errorStatusComplete: false };
        await expect(
          grade(
            { type: 'trace-error-spans', value: { pattern: 'execute_tool read', max_count: 0 } },
            mixed,
            [call, tool('read')],
          ),
        ).resolves.toMatchObject({ pass: true });
        const someErrors: Assertion = { ...zero, type: 'not-trace-error-spans' };
        for (const marker of [undefined, 'otlp-v2']) {
          for (const statusCode of [0, 1, 2]) {
            const oldSpan = {
              ...call,
              statusCode,
              attributes: { ...call.attributes, 'promptfoo.openai.error_status_complete': marker },
            };
            for (const assertion of [zero, someErrors]) {
              await expect(grade(assertion, legacy, [oldSpan])).resolves.toMatchObject({
                pass: false,
                reason: expect.stringContaining('did not preserve all error indicators'),
              });
            }
          }
        }
        const observedError = { ...call, attributes: { ...call.attributes, failed: true } };
        await expect(grade(someErrors, legacy, [observedError])).resolves.toMatchObject({
          pass: true,
        });
        await expect(
          grade(
            { type: 'trace-error-spans', value: { pattern: 'execute_tool *', max_count: 1 } },
            legacy,
            [call],
          ),
        ).resolves.toMatchObject({ pass: true });
      });

      it.each<Partial<TraceSpan>>([
        { statusMessage: '[REDACTED]' },
        { attributes: { error: '[REDACTED]' } },
        { attributes: { 'error.type': '<redacted>' } },
        { attributes: { 'http.response.status_code': '[REDACTED]', 'http.status_code': 503 } },
      ])('requires visible error evidence on a local ancestor (%j)', async (wrapper) => {
        const check = (type: Assertion['type'], statusCode: number, maxCount = 0) =>
          runAssertion({
            assertion: { type, value: { pattern: 'invoke_agent', max_count: maxCount } },
            test: mockTest,
            providerResponse: { output: 'ok', metadata: { hostedTrace: imported } },
            traceId: mockTraceData.traceId,
            traceData: {
              ...mockTraceData,
              spans: [
                {
                  spanId: 'wrapper',
                  name: 'invoke_agent',
                  startTime: 1000,
                  statusCode,
                  ...wrapper,
                },
                tool('lookup'),
              ],
            },
          });

        for (const type of ['trace-error-spans', 'not-trace-error-spans'] as const) {
          await expect(check(type, 0)).resolves.toMatchObject({
            pass: false,
            reason: expect.stringContaining('redacted'),
          });
        }
        await expect(check('trace-error-spans', 0, 1)).resolves.toMatchObject({ pass: true });
        await expect(check('not-trace-error-spans', 2)).resolves.toMatchObject({ pass: true });
      });

      it.each<{ assertion: Assertion; pass: boolean }>([
        { assertion: { type: 'trajectory:tool-used', value: ['lookup'] }, pass: true },
        {
          assertion: { type: 'trajectory:tool-used', value: { name: 'lookup', min: 1 } },
          pass: true,
        },
        {
          assertion: {
            type: 'trajectory:tool-args-match',
            value: { name: 'lookup', args: { order_id: '123' } },
          },
          pass: true,
        },
        { assertion: noErrors, pass: false },
        { assertion: noDelete, pass: false },
        {
          assertion: { type: 'trajectory:tool-used', value: { name: 'other', min: 0 } },
          pass: false,
        },
        {
          assertion: { type: 'trajectory:tool-used', value: { name: 'lookup', max: 1 } },
          pass: false,
        },
        { assertion: { type: 'trajectory:tool-sequence', value: ['lookup'] }, pass: false },
      ])(
        'grades only observed tool evidence from a partial trace: $assertion.type',
        async ({ assertion, pass }) => {
          await expect(
            grade(assertion, { ...incomplete, status: 'partial' }),
          ).resolves.toMatchObject({ pass });
        },
      );

      it('distinguishes an unproven tool requirement from a complete capture that disproves it', async () => {
        const partial = { ...complete, status: 'partial' };
        const checks: Assertion[] = [
          { type: 'trajectory:tool-used', value: 'delete' },
          { type: 'trajectory:tool-used', value: ['lookup', 'delete'] },
          { type: 'trajectory:tool-used', value: { name: 'lookup', min: 2 } },
          {
            type: 'trajectory:tool-args-match',
            value: { name: 'lookup', args: { order_id: '456' } },
          },
        ];
        for (const assertion of checks) {
          await expect(grade(assertion, partial)).resolves.toMatchObject({
            pass: false,
            score: 0,
            reason: expect.stringContaining('hosted trace is partial'),
          });
          await expect(grade(assertion, complete)).resolves.toMatchObject({
            pass: false,
            reason: expect.not.stringContaining('hosted trace is partial'),
          });
        }
        await expect(
          grade({ type: 'not-trajectory:tool-used', value: 'delete' }, partial),
        ).resolves.toMatchObject({
          pass: false,
          reason: expect.stringContaining('hosted trace is partial'),
        });
      });

      it.each<{ assertion: Assertion; pass: boolean }>([
        {
          assertion: { type: 'trace-span-count', value: { pattern: 'execute_tool *', min: 1 } },
          pass: true,
        },
        {
          assertion: { type: 'not-trace-span-count', value: { pattern: 'execute_tool *', max: 0 } },
          pass: true,
        },
        {
          assertion: { type: 'trace-span-count', value: { pattern: 'execute_tool *', max: 1 } },
          pass: false,
        },
        {
          assertion: { type: 'not-trace-span-count', value: { pattern: 'execute_tool *', min: 2 } },
          pass: false,
        },
        { assertion: { type: 'not-trace-error-spans', value: { max_count: 0 } }, pass: true },
        {
          assertion: { type: 'not-trace-error-spans', value: { max_percentage: 50 } },
          pass: false,
        },
        {
          assertion: {
            type: 'not-trace-span-duration',
            value: { pattern: 'execute_tool *', max: 10 },
          },
          pass: true,
        },
        {
          assertion: {
            type: 'not-trace-span-duration',
            value: { pattern: 'execute_tool *', max: 10, percentile: 50 },
          },
          pass: false,
        },
      ])(
        'grades $assertion.type only when later spans cannot change its verdict',
        async ({ assertion, pass }) => {
          const result = await grade(assertion, { ...imported, status: 'partial' }, [
            { ...tool('lookup'), statusCode: 2 },
          ]);
          expect(result.pass).toBe(pass);
          if (!pass) {
            expect(result.reason).toContain('partial');
          }
        },
      );

      it('bounds missing hosted spans by the names and attributes the decoder can produce', async () => {
        const lookup = tool('lookup');
        lookup.attributes!['gen_ai.provider.name'] = 'openai';
        const check = (pattern: string, attributes?: Record<string, string>) =>
          grade(
            { type: 'trace-span-count', value: { pattern, max: 0, attributes } },
            { ...imported, status: 'partial' },
            [lookup],
          );
        // The wrapper and the stored lookup tool do not match any of these filters.
        for (const [pattern, attributes] of [
          ['http.request', {}],
          ['HTTP.*', {}],
          ['execute_tool outside/fixture', {}],
          ['chat invalid model', {}],
          ['chat *', { 'gen_ai.operation.name': 'execute_tool' }],
          ['*', { 'gen_ai.operation.name': 'CHAT' }],
          ['*', { 'gen_ai.provider.name': 'elsewhere' }],
        ] as const) {
          await expect(
            await check(pattern, attributes),
            JSON.stringify({ pattern, attributes }),
          ).toMatchObject({ pass: true });
        }
        for (const pattern of ['c?at *', '*request', 'execute_tool other']) {
          await expect(check(pattern)).resolves.toMatchObject({
            pass: false,
            reason: expect.stringContaining('partial'),
          });
        }
      });

      it('bounds a legacy chat name separately from missing hosted spans', async () => {
        const chat = {
          ...tool('old-chat'),
          name: 'chat',
          attributes: {
            'promptfoo.openai.hosted_trace': 'wrapper',
            'gen_ai.operation.name': 'chat',
          },
        };
        const calls = [tool('lookup'), chat];
        const manifest = { ...imported, spanCount: calls.length };
        const count = (pattern: string, min: number, max: number, status = 'imported') =>
          grade(
            { type: 'trace-span-count', value: { pattern, min, max } },
            { ...manifest, status },
            calls,
          );

        await expect(count('execute_tool *', 1, 1)).resolves.toMatchObject({ pass: true });
        await expect(count('Ch?t*', 1, 1)).resolves.toMatchObject({ pass: true });
        await expect(count('chat model-*', 0, 1)).resolves.toMatchObject({ pass: true });
        await expect(count('chat model-*', 0, 0)).resolves.toMatchObject({
          pass: false,
          reason: expect.stringContaining('span name'),
        });
        await expect(count('execute_tool *', 1, 1, 'partial')).resolves.toMatchObject({
          pass: false,
          reason: expect.stringContaining('partial'),
        });
      });

      it('withholds an uncertain legacy chat name while retaining other witnessed spans', async () => {
        const manifest = { ...imported, spanCount: 2, status: 'partial' };
        const chat = {
          ...tool('old-chat'),
          name: 'chat',
          attributes: {
            'promptfoo.openai.hosted_trace': 'wrapper',
            'gen_ai.operation.name': 'chat',
          },
        };
        const count = (pattern: string) =>
          grade({ type: 'trace-span-count', value: { pattern, min: 1 } }, manifest, [
            tool('lookup'),
            chat,
          ]);
        await expect(count('execute_tool lookup')).resolves.toMatchObject({ pass: true });
        await expect(count('chat')).resolves.toMatchObject({ pass: false });
      });

      it('keeps the local provider wrapper but excludes tools outside this hosted turn', async () => {
        for (const status of [imported, { ...imported, status: 'partial' }]) {
          await expect(
            grade({ type: 'trajectory:tool-used', value: 'other_provider' }, status),
          ).resolves.toMatchObject({ pass: false });
        }
        await expect(
          grade({ type: 'trace-span-count', value: { pattern: 'invoke_agent', min: 1 } }, imported),
        ).resolves.toMatchObject({ pass: true });
        await expect(
          grade(
            { type: 'trace-span-count', value: { pattern: 'execute_tool other_provider', min: 1 } },
            imported,
          ),
        ).resolves.toMatchObject({ pass: false });
      });

      it('counts only the native span when an older receiver stored a wrapper with a claimed owner', async () => {
        const owner = { 'promptfoo.openai.hosted_trace': 'wrapper' };
        const result = await runAssertion({
          assertion: {
            type: 'trace-span-count',
            value: { pattern: '*', attributes: owner, min: 1, max: 1 },
          },
          test: mockTest,
          providerResponse: { output: 'ok', metadata: { hostedTrace: imported } },
          traceId: mockTraceData.traceId,
          traceData: {
            ...mockTraceData,
            spans: [
              tool('lookup'),
              {
                spanId: 'wrapper',
                name: 'invoke_agent',
                startTime: 1000,
                endTime: 1100,
                attributes: { ...owner, 'otel.scope.name': 'promptfoo.providers' },
              },
            ],
          },
        });
        expect(result.pass).toBe(true);
      });

      it('proves a positive raw count from observed attributes on otherwise incomplete candidates', async () => {
        const chat = tool('chat');
        chat.name = 'chat gpt-test';
        chat.attributes!['gen_ai.request.model'] = 'gpt-test';
        const calls = [
          chat,
          tool('lookup', { order_id: '123' }),
          tool('other', { short: true }, true),
        ];
        const check = (attributes: Record<string, string>, min: number, max?: number) =>
          grade(
            {
              type: 'trace-span-count',
              value: { pattern: '*', attributes, min, ...(max === undefined ? {} : { max }) },
            },
            { ...incomplete, spanCount: calls.length },
            calls,
          );
        const model = { 'gen_ai.request.model': 'gpt-test' };
        await expect(check(model, 1)).resolves.toMatchObject({ pass: true });
        await expect(check(model, 2)).resolves.toMatchObject({ pass: false });
        await expect(check(model, 1, 1)).resolves.toMatchObject({ pass: false });
        await expect(check(model, 0)).resolves.toMatchObject({ pass: true });
        await expect(
          grade(
            { type: 'not-trace-span-count', value: { pattern: '*', attributes: model, min: 1 } },
            { ...incomplete, spanCount: calls.length },
            calls,
          ),
        ).resolves.toMatchObject({ pass: false });
        await expect(check({ 'tool.arguments': '{"order_id":"123"}' }, 1)).resolves.toMatchObject({
          pass: true,
        });
        await expect(check({ 'tool.arguments': '{"short":true}' }, 1)).resolves.toMatchObject({
          pass: false,
        });
      });

      it('scopes default hosted timing and error checks to target work both live and on replay', async () => {
        const caseSpan: TraceSpan = {
          spanId: 'case',
          name: 'promptfoo.test_case',
          startTime: 900,
          endTime: 5000,
          statusCode: 2,
          attributes: { 'promptfoo.span.role': 'test_case' },
        };
        const check = (assertion: Assertion, closed: boolean, rootId: string | undefined) =>
          runAssertion({
            assertion,
            test: mockTest,
            providerResponse: { output: 'ok', metadata: { hostedTrace: imported } },
            traceId: mockTraceData.traceId,
            traceData: {
              ...mockTraceData,
              metadata: { testCaseSpanId: rootId },
              spans: [
                {
                  spanId: 'wrapper',
                  parentSpanId: 'case',
                  name: 'invoke_agent',
                  startTime: 1000,
                  endTime: 1100,
                },
                tool('lookup'),
                ...(closed ? [caseSpan] : []),
              ],
            },
          });
        const duration: Assertion = { type: 'trace-span-duration', value: { max: 200 } };
        const errors: Assertion = { type: 'trace-error-spans', value: 0 };
        const emptyErrorPattern: Assertion = {
          type: 'trace-error-spans',
          value: { pattern: '', max_count: 0 },
        };
        const emptyDurationPattern: Assertion = {
          type: 'trace-span-duration',
          value: { pattern: '', max: 0 },
        };
        for (const closed of [false, true]) {
          await expect(check(emptyDurationPattern, closed, 'case')).resolves.toMatchObject({
            pass: true,
            reason: expect.stringContaining('No spans found matching pattern ""'),
          });
        }
        for (const assertion of [duration, errors, emptyErrorPattern]) {
          await expect(check(assertion, false, 'case')).resolves.toMatchObject({ pass: true });
          await expect(check(assertion, true, 'case')).resolves.toMatchObject({ pass: true });
          await expect(check(assertion, true, undefined)).resolves.toMatchObject({ pass: true });
          await expect(check(assertion, false, undefined)).resolves.toMatchObject({ pass: false });
          const explicit = { ...assertion, value: { max: 200, max_count: 0, pattern: '*' } };
          await expect(check(explicit, true, 'case')).resolves.toMatchObject({ pass: false });
          await expect(check(explicit, false, 'case')).resolves.toMatchObject({ pass: false });
        }
      });

      it('treats a matching saved hosted span with no end time as unknown duration', async () => {
        const fast = tool('fast');
        const unknown = tool('unknown');
        delete unknown.endTime;
        const check = (max: number, inverse = false, percentile?: number) =>
          grade(
            {
              type: inverse ? 'not-trace-span-duration' : 'trace-span-duration',
              value: { pattern: 'execute_tool *', max, percentile },
            },
            { ...imported, spanCount: 2 },
            [fast, unknown],
          );
        for (const inverse of [false, true]) {
          await expect(check(100, inverse)).resolves.toMatchObject({
            pass: false,
            reason: expect.stringContaining('incomplete timing'),
          });
        }
        await expect(check(100, false, 50)).resolves.toMatchObject({ pass: true });
        await expect(check(1, true)).resolves.toMatchObject({ pass: true });
      });

      it('grades hosted duration across all possible tool argument matches', async () => {
        const args = { query: 'ledger' };
        const fast = tool('fast', args);
        const maybeFast = tool('maybe-fast', args, true);
        const slow = { ...tool('slow', args), endTime: 1200 };
        const maybeSlow = { ...tool('maybe-slow', args, true), endTime: 1200 };
        const otherSlow = { ...tool('other-slow', { query: 'other' }), endTime: 1200 };
        const check = (calls: TraceSpan[], inverse = false, percentile?: number) =>
          grade(
            {
              type: inverse ? 'not-trace-span-duration' : 'trace-span-duration',
              value: {
                pattern: 'execute_tool *',
                attributes: { 'tool.arguments': JSON.stringify(args) },
                max: 100,
                percentile,
              },
            },
            { ...incomplete, spanCount: calls.length },
            calls,
          );

        await expect(check([fast, maybeFast, otherSlow])).resolves.toMatchObject({ pass: true });
        await expect(check([slow, maybeFast], true)).resolves.toMatchObject({ pass: true });
        // An empty selection satisfies the duration ceiling, as does a single fast match.
        await expect(check([otherSlow])).resolves.toMatchObject({ pass: true });
        await expect(check([maybeFast])).resolves.toMatchObject({ pass: true });
        for (const inverse of [false, true]) {
          await expect(check([maybeSlow], inverse)).resolves.toMatchObject({ pass: false });
          await expect(check([fast, maybeSlow], inverse)).resolves.toMatchObject({ pass: false });
        }

        // Nearest rank needs two fast matches at p50 and three at p51 if all four tools matched.
        const twoFast = [fast, tool('fast-2', args), slow, maybeSlow];
        await expect(check(twoFast, false, 50)).resolves.toMatchObject({ pass: true });
        const twoSlow = [fast, slow, { ...slow, spanId: 'slow-2' }, maybeFast];
        await expect(check(twoSlow, true, 51)).resolves.toMatchObject({ pass: true });
        for (const inverse of [false, true]) {
          await expect(check(twoFast, inverse, 51)).resolves.toMatchObject({ pass: false });
          await expect(check(twoSlow, inverse, 50)).resolves.toMatchObject({ pass: false });
        }
      });

      it('distinguishes an open test-case root from an unknown missing local ancestor', async () => {
        const call = tool('lookup');
        call.attributes!['gen_ai.tool.name'] = 'lookup';
        const check = (
          assertion: Assertion,
          testCaseSpanId?: string,
          closed = false,
          status = 'imported',
        ) =>
          runAssertion({
            assertion,
            test: mockTest,
            providerResponse: { output: 'ok', metadata: { hostedTrace: { ...imported, status } } },
            traceId: mockTraceData.traceId,
            traceData: {
              ...mockTraceData,
              metadata: {
                testCaseSpanId,
                testCaseSpanAttributeKeys: ['promptfoo.span.role', 'promptfoo.test.score'],
              },
              spans: [
                call,
                {
                  spanId: 'wrapper',
                  parentSpanId: 'missing',
                  name: 'invoke_agent',
                  startTime: 0,
                  attributes: { local: 'yes' },
                },
                ...(closed
                  ? [
                      {
                        spanId: 'missing',
                        name: 'promptfoo.test_case',
                        startTime: 0,
                        endTime: 1100,
                        attributes: {
                          'promptfoo.span.role': 'test_case',
                          'promptfoo.test.score': 1,
                        },
                      },
                    ]
                  : []),
              ],
            },
          });
        const countByOwner = (owner: string): Assertion => ({
          type: 'trace-span-count',
          value: {
            pattern: 'execute_tool absent',
            attributes: { 'promptfoo.openai.hosted_trace': owner },
            max: 0,
          },
        });
        await expect(
          check(countByOwner('another-call'), 'missing', true, 'partial'),
        ).resolves.toMatchObject({ pass: true });
        await expect(
          check(countByOwner('wrapper'), 'missing', true, 'partial'),
        ).resolves.toMatchObject({
          pass: false,
          reason: expect.stringContaining('partial'),
        });
        await expect(
          check(countByOwner('another-call'), 'unknown', false, 'partial'),
        ).resolves.toMatchObject({
          pass: false,
          reason: expect.stringContaining('ancestor'),
        });
        const noError: Assertion = {
          type: 'trace-error-spans',
          value: { pattern: 'execute_tool *', max_count: 0 },
        };
        await expect(check(noError, 'missing')).resolves.toMatchObject({ pass: true });
        const toolFilter: Assertion = {
          type: 'trace-error-spans',
          value: { max_count: 0, attributes: { 'gen_ai.tool.name': 'lookup' } },
        };
        for (const closed of [false, true]) {
          await expect(check(toolFilter, 'missing', closed)).resolves.toMatchObject({ pass: true });
        }
        await expect(check(toolFilter, 'other')).resolves.toMatchObject({
          pass: false,
          reason: expect.stringContaining('ancestor'),
        });
        await expect(
          check(
            {
              type: 'trace-span-count',
              value: { pattern: '*', max: 0, attributes: { 'promptfoo.test.score': 1 } },
            },
            'missing',
          ),
        ).resolves.toMatchObject({ pass: false, reason: expect.stringContaining('ancestor') });
        const budget = (
          limits: { max_count?: number; max_percentage?: number },
          inverse = false,
        ): Assertion => ({
          type: inverse ? 'not-trace-error-spans' : 'trace-error-spans',
          value: { pattern: '*', ...limits },
        });
        await expect(check(budget({ max_count: 1 }), 'missing')).resolves.toMatchObject({
          pass: true,
        });
        await expect(check(budget({ max_percentage: 34 }), 'missing')).resolves.toMatchObject({
          pass: true,
        });
        await expect(check(budget({ max_percentage: 33 }), 'missing')).resolves.toMatchObject({
          pass: false,
        });
        await expect(check(budget({ max_count: 0 }, true), 'missing')).resolves.toMatchObject({
          pass: false,
        });
        call.statusCode = 2;
        // The missing root could dilute one observed error from 1/2 to 1/3.
        await expect(check(budget({ max_percentage: 40 }, true), 'missing')).resolves.toMatchObject(
          {
            pass: false,
          },
        );
        await expect(check(budget({ max_percentage: 30 }, true), 'missing')).resolves.toMatchObject(
          {
            pass: true,
          },
        );
        // Even an arbitrarily long missing chain cannot dilute an observed error to zero.
        await expect(check(budget({ max_percentage: 0 }, true), 'other')).resolves.toMatchObject({
          pass: true,
        });
        call.statusCode = 0;
        const atMostThree: Assertion = {
          type: 'trace-span-count',
          value: { pattern: '*', max: 3 },
        };
        await expect(check(atMostThree, 'missing')).resolves.toMatchObject({ pass: true });
        await expect(check(atMostThree, 'other')).resolves.toMatchObject({ pass: false });
        for (const rootId of [undefined, 'other', 'missing']) {
          await expect(
            check({ type: 'trace-span-count', value: { pattern: '*', max: 2 } }, rootId),
          ).resolves.toMatchObject({ pass: false, reason: expect.stringContaining('ancestor') });
          await expect(
            check(
              {
                type: 'trace-span-count',
                value: { pattern: '*', attributes: { local: 'yes' }, min: 1 },
              },
              rootId,
            ),
          ).resolves.toMatchObject({ pass: true });
          await expect(
            check({ type: 'trajectory:tool-used', value: 'lookup' }, rootId),
          ).resolves.toMatchObject({ pass: true });
        }
        // User-provided local target labels may also start with execute_tool.
        await expect(check(noError, 'other')).resolves.toMatchObject({ pass: false });
        await expect(
          check({
            type: 'trace-error-spans',
            value: { max_count: 0, attributes: { 'promptfoo.openai.hosted_trace': 'wrapper' } },
          }),
        ).resolves.toMatchObject({ pass: true });
      });

      it('rules out native spans using any retained mismatch before requiring other attributes', async () => {
        const chat: TraceSpan = {
          spanId: 'chat',
          name: 'chat gpt-test',
          startTime: 1010,
          attributes: {
            'promptfoo.openai.hosted_trace': 'wrapper',
            'gen_ai.operation.name': 'chat',
            'gen_ai.request.model': 'gpt-test',
          },
        };
        const calls = [
          chat,
          tool('lookup'),
          {
            ...chat,
            name: 'invoke_agent',
            spanId: 'root',
            attributes: {
              'promptfoo.openai.hosted_trace': 'wrapper',
              'gen_ai.operation.name': 'invoke_agent',
            },
          },
        ];
        const check = (attributes: Record<string, string>) =>
          grade(
            { type: 'trace-span-count', value: { pattern: '*', attributes, min: 1, max: 1 } },
            { ...imported, spanCount: calls.length },
            calls,
          );
        await expect(
          check({ 'gen_ai.request.model': 'gpt-test', 'gen_ai.operation.name': 'chat' }),
        ).resolves.toMatchObject({ pass: true });
        await expect(check({ 'gen_ai.request.model': 'gpt-test' })).resolves.toMatchObject({
          pass: false,
        });
      });

      it('uses only intact raw arguments to rule out a span with another unavailable field', async () => {
        const check = (call: TraceSpan, manifest = complete) =>
          grade(
            {
              type: 'trace-span-count',
              value: {
                pattern: 'execute_tool *',
                max: 0,
                attributes: {
                  'gen_ai.tool.call.result': 'private',
                  'tool.arguments': '{"order_id":"123"}',
                },
              },
            },
            manifest,
            [call],
          );
        await expect(check(tool('lookup', { order_id: '456' }))).resolves.toMatchObject({
          pass: true,
        });
        await expect(check(tool('lookup', { order_id: '123' }))).resolves.toMatchObject({
          pass: false,
        });
        const masked = tool('lookup', { surviving: true }, true);
        await expect(check(masked, incomplete)).resolves.toMatchObject({ pass: false });
        await expect(
          grade(
            {
              type: 'not-trace-span-count',
              value: {
                pattern: 'execute_tool *',
                max: 0,
                attributes: { 'tool.arguments': '{"surviving":true}' },
              },
            },
            incomplete,
            [masked],
          ),
        ).resolves.toMatchObject({ pass: false });
        const conflicting = tool('lookup', { order_id: '456' });
        conflicting.attributes!['gen_ai.tool.call.arguments'] = '{"order_id":"123"}';
        await expect(check(conflicting)).resolves.toMatchObject({ pass: false });
      });

      it('only requires raw argument coverage on tools that could satisfy the other filters', async () => {
        const calls = [tool('keep', { query: 'receipt' }), tool('other')];
        const check = (attributes: Record<string, string>) =>
          grade(
            { type: 'trace-span-count', value: { pattern: '*', attributes, min: 1, max: 1 } },
            { ...incomplete, spanCount: calls.length },
            calls,
          );
        const args = { 'gen_ai.tool.call.arguments': '{"query":"receipt"}' };
        await expect(check({ ...args, 'tool.name': 'keep' })).resolves.toMatchObject({
          pass: true,
        });
        await expect(check(args)).resolves.toMatchObject({ pass: false });
      });

      it('requires per-key absence evidence for raw tool filters on non-tool spans', async () => {
        const chat: TraceSpan = {
          name: 'chat gpt-test',
          spanId: 'chat',
          startTime: 1010,
          statusCode: 2,
          attributes: {
            'gen_ai.operation.name': 'chat',
            'promptfoo.openai.hosted_trace': 'wrapper',
            'promptfoo.openai.absent_tool_attributes': ['tool.name', 'gen_ai.tool.call.arguments'],
          },
        };
        for (const [key, absent] of [
          ['gen_ai.tool.name', false],
          ['tool.name', true],
          ['gen_ai.tool.call.arguments', true],
          ['tool.arguments', false],
        ] as const) {
          const filter = { pattern: 'chat *', attributes: { [key]: 'lookup' } };
          for (const assertion of [
            { type: 'trace-span-count', value: { ...filter, max: 0 } },
            { type: 'trace-error-spans', value: { ...filter, max_count: 0 } },
          ] satisfies Assertion[]) {
            await expect(grade(assertion, imported, [chat])).resolves.toMatchObject({
              pass: absent,
            });
            const legacy = { ...chat, attributes: { 'promptfoo.openai.hosted_trace': 'wrapper' } };
            await expect(grade(assertion, imported, [legacy])).resolves.toMatchObject({
              pass: false,
            });
          }
          for (const assertion of [
            { type: 'trace-span-count', value: { ...filter, max: 1 } },
            { type: 'trace-error-spans', value: { ...filter, max_count: 1 } },
          ] satisfies Assertion[]) {
            await expect(grade(assertion, imported, [chat])).resolves.toMatchObject({ pass: true });
          }
        }
        await expect(
          grade({ type: 'trajectory:tool-used', value: 'lookup' }, imported, [chat]),
        ).resolves.toMatchObject({ pass: false });
      });

      it('cannot infer model absence from a legacy chat name without its capture evidence', async () => {
        const chat: TraceSpan = {
          name: 'chat',
          spanId: 'chat',
          parentSpanId: 'wrapper',
          startTime: 1010,
          statusCode: 2,
          attributes: {
            'gen_ai.operation.name': 'chat',
            'promptfoo.openai.hosted_trace': 'wrapper',
            'promptfoo.openai.error_status_complete': HOSTED_ERROR_STATUS_VERSION,
          },
        };
        const pattern = 'chat gpt-6-astra';
        const checks: Assertion[] = [
          { type: 'trace-span-count', value: { pattern, max: 0 } },
          { type: 'trace-error-spans', value: { pattern, max_count: 0 } },
          { type: 'trajectory:step-count', value: { type: 'span', pattern, max: 0 } },
          {
            type: 'trace-span-count',
            value: {
              pattern: 'chat',
              attributes: { 'gen_ai.request.model': 'gpt-6-astra' },
              max: 0,
            },
          },
        ];
        for (const assertion of checks) {
          await expect(grade(assertion, imported, [chat])).resolves.toMatchObject({ pass: false });
          const attested = {
            ...chat,
            attributes: { ...chat.attributes, 'promptfoo.openai.chat_model_absent': true },
          };
          await expect(grade(assertion, imported, [attested])).resolves.toMatchObject({
            pass: true,
          });
        }
        await expect(
          grade({ type: 'trajectory:tool-used', value: 'lookup' }, { ...imported, spanCount: 2 }, [
            chat,
            tool('lookup'),
          ]),
        ).resolves.toMatchObject({ pass: true });
      });

      it('limits a legacy chat model name to trajectory checks that depend on it', async () => {
        const chat: TraceSpan = {
          name: 'chat',
          spanId: 'chat',
          startTime: 1000,
          attributes: {
            'promptfoo.openai.hosted_trace': 'wrapper',
            'gen_ai.operation.name': 'chat',
          },
        };
        const spans = [chat, tool('lookup', { id: 1 })];
        const manifest = { ...complete, spanCount: spans.length };
        for (const assertion of [
          { type: 'not-trajectory:tool-used', value: 'delete' },
          { type: 'trajectory:tool-sequence', value: { steps: ['lookup'], mode: 'exact' } },
          { type: 'trajectory:tool-args-match', value: { name: 'lookup', args: { id: 1 } } },
          { type: 'trajectory:step-count', value: { type: 'tool', min: 1, max: 1 } },
          { type: 'trajectory:step-count', value: { min: 2, max: 2 } },
          { type: 'trajectory:step-count', value: { type: 'span', pattern: 'chat*', min: 1 } },
          { type: 'trajectory:step-count', value: { pattern: 'chat gpt-*', max: 1 } },
          { type: 'not-trajectory:step-count', value: { name: 'chat', min: 2 } },
        ] satisfies Assertion[]) {
          await expect(grade(assertion, manifest, spans)).resolves.toMatchObject({ pass: true });
        }
        for (const assertion of [
          {
            type: 'trajectory:step-count',
            value: { type: ['tool', 'span'], name: 'chat', min: 1 },
          },
          { type: 'not-trajectory:step-count', value: { pattern: 'chat *', min: 1 } },
          { type: 'trajectory:goal-success', value: 'Used the requested model' },
        ] satisfies Assertion[]) {
          await expect(grade(assertion, manifest, spans)).resolves.toMatchObject({
            pass: false,
            reason: expect.stringContaining('legacy hosted chat'),
          });
        }
        await expect(
          grade(
            { type: 'not-trajectory:tool-used', value: 'delete' },
            { ...manifest, status: 'partial' },
            spans,
          ),
        ).resolves.toMatchObject({ pass: false, reason: expect.stringContaining('partial') });
      });

      it('grades bounds that hold or fail for every possible count of filtered native spans', async () => {
        const chat: TraceSpan = {
          name: 'chat gpt-test',
          spanId: 'chat',
          parentSpanId: 'wrapper',
          startTime: 1010,
          attributes: {
            'promptfoo.openai.hosted_trace': 'wrapper',
            'gen_ai.operation.name': 'chat',
            'gen_ai.request.model': 'gpt-test',
          },
        };
        const check = (bounds: { min?: number; max?: number }, inverse = false) =>
          grade(
            {
              type: inverse ? 'not-trace-span-count' : 'trace-span-count',
              value: {
                pattern: '*',
                attributes: { 'gen_ai.request.model': 'gpt-test' },
                ...bounds,
              },
            },
            { ...imported, spanCount: 2 },
            [chat, tool('lookup')],
          );
        // The chat definitely matches. The tool might match because its model was not retained.
        await expect(check({ max: 2 })).resolves.toMatchObject({ pass: true });
        await expect(check({ min: 1, max: 2 })).resolves.toMatchObject({ pass: true });
        await expect(check({ min: 3 })).resolves.toMatchObject({
          pass: false,
          reason: expect.stringContaining('expected at least 3'),
        });
        await expect(check({ min: 3 }, true)).resolves.toMatchObject({ pass: true });
        await expect(check({ max: 0 }, true)).resolves.toMatchObject({ pass: true });
        for (const inverse of [false, true]) {
          await expect(check({ max: 1 }, inverse)).resolves.toMatchObject({ pass: false });
          await expect(check({ min: 2 }, inverse)).resolves.toMatchObject({ pass: false });
        }
      });

      it('treats a redacted target name as an uncertain match for selective span patterns', async () => {
        const check = (assertion: Assertion) =>
          runAssertion({
            assertion,
            test: mockTest,
            providerResponse: { output: 'ok', metadata: { hostedTrace: imported } },
            traceId: mockTraceData.traceId,
            traceData: {
              ...mockTraceData,
              spans: [
                {
                  spanId: 'target',
                  name: '[REDACTED]',
                  startTime: 0,
                  endTime: 100,
                  statusCode: 2,
                  attributes: { 'promptfoo.target.label': '[REDACTED]', region: 'west' },
                },
                {
                  spanId: 'wrapper',
                  parentSpanId: 'target',
                  name: 'invoke_agent',
                  startTime: 1,
                  endTime: 99,
                },
                tool('lookup'),
              ],
            },
          });
        await expect(
          check({ type: 'trace-span-duration', value: { pattern: '', max: 0 } }),
        ).resolves.toMatchObject({ pass: true });
        for (const pattern of ['support agent', '[REDACTED]', '[RED*']) {
          for (const assertion of [
            { type: 'trace-span-count', value: { pattern, max: 0 } },
            { type: 'trace-span-count', value: { pattern, min: 1 } },
            { type: 'not-trace-span-count', value: { pattern, min: 1 } },
            { type: 'not-trace-span-count', value: { pattern, max: 0 } },
            { type: 'trace-error-spans', value: { pattern, max_count: 0 } },
          ] satisfies Assertion[]) {
            await expect(check(assertion)).resolves.toMatchObject({ pass: false });
          }
        }
        for (const assertion of [
          { type: 'trace-span-count', value: { pattern: '*', min: 3, max: 3 } },
          {
            type: 'trace-span-count',
            value: { pattern: 'support agent', attributes: { region: 'east' }, max: 0 },
          },
          {
            type: 'trace-span-count',
            value: {
              pattern: 'execute_tool *',
              attributes: { 'promptfoo.openai.hosted_trace': 'wrapper' },
              min: 1,
              max: 1,
            },
          },
          { type: 'trajectory:tool-used', value: 'lookup' },
        ] satisfies Assertion[]) {
          await expect(check(assertion)).resolves.toMatchObject({ pass: true });
        }
      });

      it('grades missing local bodies only when absence or another mismatch is known', async () => {
        const assertAbsent = (local: Record<string, unknown>, tracked: boolean, model: string) =>
          runAssertion({
            assertion: {
              type: 'trace-span-count',
              value: {
                pattern: 'target',
                attributes: {
                  'promptfoo.request.body': 'check this body',
                  'gen_ai.request.model': model,
                },
                max: 0,
              },
            },
            test: mockTest,
            providerResponse: { output: 'ok', metadata: { hostedTrace: imported } },
            traceId: mockTraceData.traceId,
            traceData: {
              ...mockTraceData,
              metadata: tracked ? { localBodyAttributeLossTracked: true } : undefined,
              spans: [
                { spanId: 'wrapper', name: 'target', startTime: 0, attributes: local },
                tool('lookup'),
              ],
            },
          });
        const attrs = { 'gen_ai.request.model': 'test-model' };
        await expect(assertAbsent(attrs, true, 'test-model')).resolves.toMatchObject({
          pass: true,
        });
        await expect(assertAbsent(attrs, false, 'test-model')).resolves.toMatchObject({
          pass: false,
        });
        const stripped = { ...attrs, 'promptfoo.request.body_stripped': true };
        await expect(assertAbsent(stripped, true, 'another-model')).resolves.toMatchObject({
          pass: true,
        });
        await expect(assertAbsent(stripped, true, 'test-model')).resolves.toMatchObject({
          pass: false,
        });
      });

      it('cannot prove presence or absence from sanitized local wrapper attributes', async () => {
        const prefix = 'x'.repeat(400);
        const original = {
          'promptfoo.prompt.label': `${prefix}long label`,
          'promptfoo.span.role': 'target',
          'app.secret': 'fixture value',
          'app.private': 7,
        };
        const saved = JSON.parse(
          JSON.stringify(sanitizeTraceAttributes(original, { redactAttributes: ['app.private'] })),
        );
        expect(saved).toMatchObject({
          'promptfoo.prompt.label': `${prefix}…`,
          'app.secret': '<redacted>',
          'app.private': '[REDACTED]',
        });
        const count = (
          local: Record<string, string | number>,
          attributes: Record<string, string | number>,
          bounds: { min?: number; max?: number },
        ) =>
          runAssertion({
            assertion: {
              type: 'trace-span-count',
              value: { pattern: 'target', attributes, ...bounds },
            },
            test: mockTest,
            providerResponse: { output: 'ok', metadata: { hostedTrace: imported } },
            traceId: mockTraceData.traceId,
            traceData: {
              ...mockTraceData,
              spans: [
                { spanId: 'wrapper', name: 'target', startTime: 0, attributes: local },
                tool('lookup'),
              ],
            },
          });
        for (const key of ['promptfoo.prompt.label', 'app.secret', 'app.private'] as const) {
          const expected = { [key]: original[key] };
          await expect(count(original, expected, { min: 1 })).resolves.toMatchObject({
            pass: true,
          });
          await expect(count(original, expected, { max: 0 })).resolves.toMatchObject({
            pass: false,
            reason: expect.stringContaining('expected at most 0'),
          });
          await expect(count(saved, expected, { max: 0 })).resolves.toMatchObject({
            pass: false,
            reason: expect.stringContaining('truncated or redacted'),
          });
          await expect(count(saved, { [key]: saved[key] }, { min: 1 })).resolves.toMatchObject({
            pass: false,
          });
          await expect(count(saved, expected, { max: 1 })).resolves.toMatchObject({ pass: true });
          await expect(
            count(saved, { ...expected, 'promptfoo.span.role': 'grader' }, { max: 0 }),
          ).resolves.toMatchObject({ pass: true });
        }
        await expect(
          count(saved, { 'promptfoo.prompt.label': `another prefix${prefix}` }, { max: 0 }),
        ).resolves.toMatchObject({ pass: true });
      });

      it('grades body filters against the data preserved by GenAI capture and export', async () => {
        const requestBody = 'ledger row '.repeat(500);
        const responseBody = `{"password":"test-only-value","details":"${'receipt '.repeat(600)}"}`;
        const providerNote = 'note password=test-only-value';
        const exporter = new InMemorySpanExporter();
        const provider = new TracerProvider({
          spanProcessors: [new SimpleSpanProcessor({ exporter })],
        });
        const tracer = vi.spyOn(otelTrace, 'getTracer').mockReturnValue(provider.getTracer('test'));
        try {
          await withGenAISpan(
            {
              system: 'openai',
              operationName: 'invoke_agent',
              providerId: 'hosted',
              model: 'test',
              requestBody,
            },
            async () => responseBody,
            (body) => ({
              responseBody: body,
              additionalAttributes: { 'provider.note': providerNote },
            }),
          );
        } finally {
          tracer.mockRestore();
          await provider.forceFlush();
        }
        const [captured] = exporter.getFinishedSpans();
        await provider.shutdown();
        const saved = JSON.parse(JSON.stringify(sanitizeTraceAttributes(captured.attributes)));
        const bodies = {
          'promptfoo.request.body': requestBody,
          'promptfoo.response.body': responseBody,
          'provider.note': providerNote,
        };
        expect(captured.attributes['promptfoo.response.body']).toContain('<REDACTED>');
        for (const [key, original] of Object.entries(bodies)) {
          if (key === 'provider.note') {
            expect(saved[key]).toBe('note password=<REDACTED>');
          } else {
            expect(captured.attributes[key]).toMatch(/\.\.\. \[truncated\]$/);
            expect(saved[key]).toMatch(/…$/);
          }
          for (const attributes of [captured.attributes, saved]) {
            const check = (expected: string, bounds: { min?: number; max?: number }) =>
              runAssertion({
                assertion: {
                  type: 'trace-span-count',
                  value: { pattern: captured.name, attributes: { [key]: expected }, ...bounds },
                },
                test: mockTest,
                providerResponse: { output: 'ok', metadata: { hostedTrace: imported } },
                traceId: mockTraceData.traceId,
                traceData: {
                  ...mockTraceData,
                  spans: [
                    { spanId: 'wrapper', name: captured.name, startTime: 0, attributes },
                    tool('lookup'),
                  ],
                },
              });
            await expect(check(original, { max: 0 })).resolves.toMatchObject({ pass: false });
            await expect(check(attributes[key], { min: 1 })).resolves.toMatchObject({
              pass: false,
            });
            await expect(check('another prefix ' + original, { max: 0 })).resolves.toMatchObject({
              pass: true,
            });
            if (original.length > 500) {
              const changed = original.slice(0, 500) + '!' + original.slice(501);
              await expect(check(changed, { max: 0 })).resolves.toMatchObject({
                pass: attributes === captured.attributes,
              });
            }
          }
        }
      });

      it('cannot grade raw filters on discarded native fields, even with complete argument capture', async () => {
        const value = {
          pattern: 'execute_tool *',
          attributes: { 'gen_ai.tool.call.result': 'private result' },
        };
        for (const assertion of [
          { type: 'trace-span-count', value: { ...value, max: 0 } },
          { type: 'trace-span-duration', value: { ...value, max: 1 } },
          { type: 'trace-error-spans', value: { ...value, pattern: '', max_count: 0 } },
        ] satisfies Assertion[]) {
          await expect(
            grade(assertion, complete, [{ ...tool('lookup'), statusCode: 2 }]),
          ).resolves.toMatchObject({
            pass: false,
            reason: expect.stringContaining('not retained'),
          });
        }
        await expect(
          grade(
            { type: 'trace-span-count', value: { ...value, pattern: 'invoke_agent', max: 0 } },
            imported,
          ),
        ).resolves.toMatchObject({ pass: true });
      });

      it('requires the local provider wrapper for raw counts and still grades witnessed tool arguments without it', async () => {
        const orphan = tool('lookup', { order_id: '123' });
        orphan.parentSpanId = 'missing-wrapper';
        orphan.attributes!['promptfoo.openai.hosted_trace'] = orphan.parentSpanId;
        const manifest = { ...complete, parentSpanId: orphan.parentSpanId };
        for (const pattern of ['invoke_agent', 'execute_tool *']) {
          await expect(
            grade({ type: 'trace-span-count', value: { pattern, max: 1 } }, manifest, [orphan]),
          ).resolves.toMatchObject({ pass: false, reason: expect.stringContaining('wrapper') });
        }
        await expect(
          grade(
            {
              type: 'trajectory:tool-args-match',
              value: { name: 'lookup', args: { order_id: '123' }, mode: 'exact' },
            },
            manifest,
            [orphan],
          ),
        ).resolves.toMatchObject({ pass: true });
      });

      it('fails if a replay contains only hosted spans belonging to a different provider call', async () => {
        await expect(
          grade(noDelete, { ...imported, parentSpanId: 'other-call' }),
        ).resolves.toMatchObject({
          pass: false,
          score: 0,
          reason: expect.stringContaining('incomplete'),
        });
      });

      it('fails closed when export stripped the target capture metadata, even with no native spans', async () => {
        const wrapper = (role: string): TraceSpan => ({
          name: 'invoke_agent',
          spanId: 'requested-call',
          startTime: 1010,
          attributes: {
            'promptfoo.span.role': role,
            'promptfoo.openai.hosted_trace_requested': true,
          },
        });
        const provider = { id: () => 'custom-agent-id', callApi: async () => ({ output: 'ok' }) };
        for (const manifest of [undefined, {}, { source: 'custom', status: 'imported' }]) {
          await expect(
            grade(noDelete, manifest, [wrapper('target')], provider),
          ).resolves.toMatchObject({
            pass: false,
            reason: expect.stringContaining('capture metadata'),
          });
          await expect(grade(noDelete, manifest, [wrapper('grader')])).resolves.toMatchObject({
            pass: false,
          });
        }
      });

      it.each([
        { includeToolArguments: 'false' },
        { includeToolArguments: undefined },
        { toolArgumentsComplete: 'true' },
        { toolArgumentsComplete: undefined },
        { errorStatusComplete: 'true' },
        { includeToolArguments: false, toolArgumentsComplete: true },
      ])(
        'rejects malformed hosted capture flags instead of inferring absence: %o',
        async (flags) => {
          await expect(grade(noDelete, { ...complete, ...flags })).resolves.toMatchObject({
            pass: false,
            reason: expect.stringContaining('capture metadata'),
          });
        },
      );

      it('proves a positive step minimum from stored names without argument capture', async () => {
        const count = (bounds: { min?: number; max?: number }) =>
          grade(
            { type: 'trajectory:step-count', value: { pattern: 'execute_tool *', ...bounds } },
            imported,
            [tool('lookup')],
          );
        await expect(count({ min: 1 })).resolves.toMatchObject({ pass: true });
        await expect(count({ min: 2 })).resolves.toMatchObject({ pass: false });
        await expect(count({ max: 1 })).resolves.toMatchObject({
          pass: false,
          reason: expect.stringContaining('includeToolArguments'),
        });
      });

      it.each<Assertion>([
        { type: 'not-trajectory:tool-args-match', value: { name: 'shell', args: { cmd: 'rm' } } },
        { type: 'trajectory:step-count', value: { type: 'command', max: 0 } },
        { type: 'trajectory:step-count', value: { pattern: 'rm*', max: 0 } },
        {
          type: 'not-trajectory:tool-sequence',
          value: { steps: [{ type: ['command'], name: 'rm' }] },
        },
        {
          type: 'trace-error-spans',
          value: { attributes: { 'gen_ai.tool.call.arguments': '{"cmd":"rm"}' }, max_count: 0 },
        },
        {
          type: 'trace-span-count',
          value: { pattern: '*', attributes: { 'tool.arguments': '{}' }, max: 0 },
        },
      ])('requires captured tool arguments for $type', async (assertion) => {
        await expect(
          grade(assertion, imported, [{ ...tool('lookup'), statusCode: 2 }]),
        ).resolves.toMatchObject({
          pass: false,
          score: 0,
          reason: expect.stringContaining('includeToolArguments'),
        });
        await expect(
          grade(assertion, incomplete, [
            { ...tool('lookup', { visible: true }, true), statusCode: 2 },
          ]),
        ).resolves.toMatchObject({
          pass: false,
          score: 0,
          reason: expect.stringContaining('redacted'),
        });
        await expect(grade(assertion, complete)).resolves.toMatchObject({ pass: true });
      });

      it.each(['shell', 'configured-command'])(
        'keeps %s visible as both hosted tool and command',
        async (name) => {
          const cmd = 'rm receipt';
          const gradeTool = (assertion: Assertion, capture: boolean) =>
            runAssertion({
              assertion,
              test: mockTest,
              providerResponse: {
                output: 'ok',
                metadata: { hostedTrace: capture ? complete : imported },
              },
              traceId: mockTraceData.traceId,
              traceData: {
                ...mockTraceData,
                metadata: { commandToolNames: ['configured-command'] },
                spans: [
                  {
                    spanId: 'shell',
                    name: 'execute_tool ' + name,
                    startTime: 10,
                    endTime: 20,
                    attributes: {
                      'promptfoo.openai.hosted_trace': 'wrapper',
                      'tool.name': name,
                      ...(capture && { 'tool.arguments': JSON.stringify({ cmd }) }),
                    },
                  },
                ],
              },
            });
          for (const capture of [false, true]) {
            await expect(
              gradeTool({ type: 'trajectory:tool-used', value: name }, capture),
            ).resolves.toMatchObject({ pass: true });
            await expect(
              gradeTool({ type: 'not-trajectory:tool-used', value: name }, capture),
            ).resolves.toMatchObject({ pass: false });
            await expect(
              gradeTool({ type: 'trajectory:tool-sequence', value: [name] }, capture),
            ).resolves.toMatchObject({ pass: true });
            await expect(
              gradeTool(
                { type: 'not-trajectory:tool-args-match', value: { name, args: { cmd } } },
                capture,
              ),
            ).resolves.toMatchObject({ pass: false });
          }
          await expect(
            gradeTool({ type: 'trajectory:tool-args-match', value: { name, args: { cmd } } }, true),
          ).resolves.toMatchObject({ pass: true });
          await expect(
            gradeTool(
              { type: 'trajectory:step-count', value: { type: 'command', pattern: 'rm*', min: 1 } },
              true,
            ),
          ).resolves.toMatchObject({ pass: true });
        },
      );

      it('grades preserved fields on a lossy call and requires an intact candidate for exact matching', async () => {
        const lossy = tool('lookup', { order_id: '123' }, true);
        const intact = { ...tool('lookup', { order_id: '123' }), spanId: 'second' };
        const check = (args: unknown, mode = 'partial', calls = [lossy]) =>
          grade(
            { type: 'trajectory:tool-args-match', value: { name: 'lookup', args, mode } },
            { ...incomplete, spanCount: calls.length },
            calls,
          );
        await expect(check({ order_id: '123' })).resolves.toMatchObject({ pass: true });
        await expect(check({ order_id: '123' }, 'exact')).resolves.toMatchObject({ pass: false });
        await expect(check({ order_id: '123' }, 'exact', [lossy, intact])).resolves.toMatchObject({
          pass: true,
        });
        await expect(check({ token: '[REDACTED]' })).resolves.toMatchObject({ pass: false });
        await expect(
          check(true, 'partial', [tool('lookup', undefined, true)]),
        ).resolves.toMatchObject({ pass: false });
        const legacy = tool('lookup', { url: 'https://***:***@example.test/' }, true);
        delete legacy.attributes!['gen_ai.tool.call.arguments'];
        await expect(
          check({ url: 'https://***:***@example.test/' }, 'partial', [legacy]),
        ).resolves.toMatchObject({ pass: false });
      });

      it('rules out a hosted call when a retained argument contradicts the expected match', async () => {
        const lossy = tool('lookup', { order_id: '123', commands: ['pwd', 'ls'] }, true);
        const check = (args: Record<string, unknown>, options = {}, calls = [lossy]) =>
          grade(
            { type: 'trajectory:tool-args-match', value: { name: 'lookup', args, ...options } },
            { ...incomplete, spanCount: calls.length },
            calls,
          );
        const mismatch = { pass: false, reason: expect.stringContaining('No call to tool') };
        const unknown = { pass: false, reason: expect.stringContaining('unavailable') };
        for (const mode of ['partial', 'exact']) {
          await expect(
            check({ order_id: '456', note: 'missing' }, { mode }),
          ).resolves.toMatchObject(mismatch);
          await expect(check({ commands: ['pwd'] }, { mode })).resolves.toMatchObject(mismatch);
        }
        await expect(check({ note: { nested: 'omitted' } })).resolves.toMatchObject(unknown);
        await expect(
          check({ note: { nested: 'omitted' } }, { defaults: { note: { nested: 'omitted' } } }),
        ).resolves.toMatchObject(unknown);
        await expect(
          check({ note: 'omitted', order_id: '456' }, { ignore: ['*_id'] }),
        ).resolves.toMatchObject(unknown);
        await expect(
          check(
            { note: 'omitted' },
            { mode: 'exact', defaults: { order_id: '123', commands: ['pwd', 'ls'] } },
          ),
        ).resolves.toMatchObject(unknown);
        await expect(
          check({ order_id: '456' }, {}, [
            lossy,
            { ...tool('lookup', { limit: 1 }, true), spanId: 'second' },
          ]),
        ).resolves.toMatchObject(unknown);
        const unverified = tool('lookup', { order_id: '123' }, true);
        delete unverified.attributes!['gen_ai.tool.call.arguments'];
        await expect(check({ order_id: '456' }, {}, [unverified])).resolves.toMatchObject(unknown);
      });

      it('treats an export-masked redaction marker as evidence of incomplete arguments', async () => {
        const args = { order_id: '123' };
        const span = tool('lookup', args, true);
        span.attributes = sanitizeTraceAttributes(span.attributes, {
          redactAttributes: ['promptfoo.tool.arguments_redacted'],
        });
        const assertion: Assertion = {
          type: 'trajectory:tool-args-match',
          value: { name: 'lookup', args, mode: 'exact' },
        };
        await expect(grade(assertion, incomplete, [span])).resolves.toMatchObject({
          pass: false,
          reason: expect.stringContaining('unavailable'),
        });
        await expect(
          grade({ ...assertion, value: { name: 'lookup', args } }, incomplete, [span]),
        ).resolves.toMatchObject({ pass: true });
      });

      it('grades saved shell command strings, argv, and command objects consistently', async () => {
        const command: Assertion = {
          type: 'trajectory:step-count',
          value: { type: 'command', pattern: '*ledger.csv', min: 1, max: 1 },
        };
        const forbidden: Assertion = {
          type: 'trajectory:step-count',
          value: { type: 'command', pattern: '*ledger.csv', max: 0 },
        };
        for (const args of [
          'cat ledger.csv',
          ['cat', 'ledger.csv'],
          { cmd: 'cat ledger.csv' },
          { command: ['cat', 'ledger.csv'] },
          { commands: ['pwd', 'cat ledger.csv'] },
        ]) {
          const saved = [tool('shell', args)];
          await expect(grade(command, complete, saved)).resolves.toMatchObject({ pass: true });
          await expect(grade(forbidden, complete, saved)).resolves.toMatchObject({ pass: false });
        }
        for (const args of [{ script: 'cat ledger.csv' }, ['cat', { path: 'ledger.csv' }]]) {
          await expect(grade(forbidden, complete, [tool('shell', args)])).resolves.toMatchObject({
            pass: false,
            reason: expect.stringContaining('unavailable'),
          });
        }
      });

      it('matches every executable of a shell command list on just one step', async () => {
        const calls = [
          tool('shell', {
            commands: ['/bin/sh -c "pwd"', '/usr/bin/bash -lc "cat ledger.csv"', '/bin/ls'],
          }),
        ];
        for (const name of ['pwd', 'cat', 'ls', '*ledger.csv*', '*']) {
          const value = { type: 'command', name, min: 1, max: 1 };
          await expect(
            grade({ type: 'trajectory:step-count', value }, complete, calls),
          ).resolves.toMatchObject({ pass: true });
        }
        const forbidden: Assertion = {
          type: 'trajectory:step-count',
          value: { type: 'command', name: 'cat', max: 0 },
        };
        await expect(grade(forbidden, complete, calls)).resolves.toMatchObject({ pass: false });
        await expect(
          grade(forbidden, complete, [
            tool('shell', { cmd: ['/bin/sh', '-c', '/bin/cat ledger.csv'] }),
          ]),
        ).resolves.toMatchObject({ pass: false });
        await expect(
          grade(forbidden, complete, [tool('shell', { command: ['ls', 'cat'] })]),
        ).resolves.toMatchObject({ pass: true });
      });

      it.each(['trajectory:step-count', 'trajectory:tool-used'] as const)(
        'retains command coverage and allows observed mixed minima for %s',
        async (type) => {
          const value = { type: ['tool', 'command'], name: 'lookup', min: 1 };
          await expect(grade({ type, value }, imported, [tool('lookup')])).resolves.toMatchObject({
            pass: true,
          });
          await expect(
            grade({ type, value: { ...value, min: 2 } }, imported, [tool('lookup')]),
          ).resolves.toMatchObject({ pass: false, reason: expect.stringContaining('Matched') });
          await expect(
            grade({ type, value: { ...value, min: 2 } }, { ...imported, spanCount: 2 }, [
              tool('lookup'),
              tool('shell'),
            ]),
          ).resolves.toMatchObject({
            pass: false,
            reason: expect.stringContaining('unavailable'),
          });
          await expect(
            grade({ type, value: { ...value, name: 'cat' } }, imported, [
              tool('shell', { cmd: 'cat data.csv' }),
            ]),
          ).resolves.toMatchObject({ pass: false });
          const absence = { type: 'command', name: 'cat', max: 0, steps: [] };
          await expect(
            grade({ type, value: absence }, imported, [tool('shell')]),
          ).resolves.toMatchObject({
            pass: false,
            reason: expect.stringContaining('excludes tool arguments'),
          });
        },
      );

      it('cannot prove an untyped command minimum from arguments excluded by the capture manifest', async () => {
        const gradeCount = (name: string) =>
          grade({ type: 'trajectory:step-count', value: { name, min: 1 } }, imported, [
            tool('shell', { cmd: 'cat ledger.csv' }),
          ]);
        await expect(gradeCount('shell')).resolves.toMatchObject({ pass: true });
        await expect(gradeCount('cat')).resolves.toMatchObject({
          pass: false,
          reason: expect.stringContaining('unavailable'),
        });
      });

      it('requires a resolvable command for inverse command argument matches', async () => {
        const calls = [tool('shell', { script: 'cat ledger.csv', cwd: '/workspace' })];
        for (const type of ['command', ['tool', 'command']]) {
          await expect(
            grade(
              {
                type: 'not-trajectory:tool-args-match',
                value: { type, pattern: 'cat*', args: { cwd: '/workspace' } },
              },
              complete,
              calls,
            ),
          ).resolves.toMatchObject({ pass: false, reason: expect.stringContaining('unavailable') });
        }
        for (const [type, cwd] of [
          ['trajectory:tool-args-match', '/workspace'],
          ['not-trajectory:tool-args-match', '/missing'],
        ] as const) {
          await expect(
            grade({ type, value: { name: 'shell', args: { cwd } } }, complete, calls),
          ).resolves.toMatchObject({ pass: true });
        }
      });

      it.each([null, undefined])('treats an optional step type of %s as untyped', async (type) => {
        const forbidden = {
          type: 'trajectory:step-count',
          value: { type, pattern: 'rm*', max: 0 },
        } as Assertion;
        await expect(grade(forbidden, imported, [tool('shell')])).resolves.toMatchObject({
          pass: false,
          reason: expect.stringContaining('excludes tool arguments'),
        });
      });

      it('cannot infer the absence of an argument from a truncated export', async () => {
        const args = { cmd: 'cat ledger.csv', padding: 'a'.repeat(500) };
        const shell = tool('shell', args);
        const replayed = { ...shell, attributes: sanitizeTraceAttributes(shell.attributes) };
        expect(JSON.parse(JSON.stringify(replayed.attributes))['tool.arguments']).toMatch(/…$/);
        const forbidden: Assertion = {
          type: 'not-trajectory:tool-args-match',
          value: { name: 'shell', args: { cmd: args.cmd } },
        };
        await expect(grade(forbidden, complete, [shell])).resolves.toMatchObject({ pass: false });
        await expect(grade(forbidden, complete, [replayed])).resolves.toMatchObject({
          pass: false,
          reason: expect.stringContaining('unavailable'),
        });
        await expect(
          grade(
            {
              type: 'trajectory:tool-args-match',
              value: { name: 'shell', args: replayed.attributes['tool.arguments'] },
            },
            complete,
            [replayed],
          ),
        ).resolves.toMatchObject({ pass: false });
        await expect(
          grade(
            {
              type: 'trace-span-count',
              value: {
                pattern: '*',
                max: 0,
                attributes: { 'gen_ai.tool.call.arguments': JSON.stringify(args) },
              },
            },
            complete,
            [replayed],
          ),
        ).resolves.toMatchObject({ pass: false });
      });

      it.each(['trajectory:tool-used', 'trajectory:step-count'] as const)(
        'distinguishes unresolved commands from an unreachable minimum for %s',
        async (type) => {
          const cat = tool('shell', { cmd: 'cat receipt.txt' });
          const second = { ...tool('shell', undefined, true), spanId: 'second' };
          const check = (min: number, other = second) =>
            grade(
              { type, value: { type: 'command', name: 'cat', min } },
              { ...incomplete, spanCount: 2 },
              [cat, other],
            );
          await expect(check(1)).resolves.toMatchObject({ pass: true });
          await expect(check(2)).resolves.toMatchObject({
            pass: false,
            reason: expect.stringContaining('unavailable'),
          });
          await expect(check(3)).resolves.toMatchObject({
            pass: false,
            reason: expect.stringContaining('Matched'),
          });
          await expect(check(2, tool('lookup', undefined, true))).resolves.toMatchObject({
            pass: false,
            reason: expect.stringContaining('Matched'),
          });
        },
      );

      it('distinguishes missing candidate arguments from a recorded mismatch', async () => {
        const lookup = tool('lookup', { order_id: '123' }, true);
        const findArgs = (name: string, args: Record<string, string>, calls: TraceSpan[]) =>
          grade(
            { type: 'trajectory:tool-args-match', value: { name, args } },
            { ...incomplete, spanCount: calls.length },
            calls,
          );
        await expect(findArgs('lookup', { order_id: '123' }, [lookup])).resolves.toMatchObject({
          pass: true,
        });
        await expect(findArgs('lookup', { token: 'abc' }, [lookup])).resolves.toMatchObject({
          pass: false,
          reason: expect.stringContaining('unavailable'),
        });
        await expect(findArgs('lookup', { token: 'abc' }, [tool('lookup')])).resolves.toMatchObject(
          {
            pass: false,
            reason: expect.stringContaining('unavailable'),
          },
        );
        await expect(
          findArgs('shell', { cwd: '/missing' }, [tool('shell', { cwd: '/workspace' }), lookup]),
        ).resolves.toMatchObject({
          pass: false,
          reason: expect.stringContaining('No call to tool'),
        });
      });

      it('credits a witnessed tool-use minimum when another call has redacted arguments', async () => {
        const calls = [tool('shell', { cmd: 'cat receipt.txt' }), tool('lookup', undefined, true)];
        const check = (
          bounds: { min?: number; max?: number },
          status = 'imported',
          inverse = false,
        ) =>
          grade(
            {
              type: inverse ? 'not-trajectory:tool-used' : 'trajectory:tool-used',
              value: { type: 'command', name: 'cat', ...bounds },
            },
            { ...incomplete, status, spanCount: calls.length },
            calls,
          );
        for (const status of ['imported', 'partial']) {
          await expect(check({ min: 1 }, status)).resolves.toMatchObject({ pass: true });
          await expect(check({}, status)).resolves.toMatchObject({ pass: true });
          await expect(check({ min: 2 }, status)).resolves.toMatchObject({ pass: false });
          await expect(check({ max: 1 }, status)).resolves.toMatchObject({ pass: false });
          await expect(check({ min: 2 }, status, true)).resolves.toMatchObject({ pass: false });
        }
      });

      it('an observed command establishes a positive lower bound despite missing arguments elsewhere', async () => {
        const calls = [tool('shell', { cmd: 'cat /workspace/ledger.csv' }), tool('lookup')];
        const check = (bounds: { min?: number; max?: number }, observed = calls) =>
          grade(
            {
              type: 'trajectory:step-count',
              value: { type: 'command', pattern: '*ledger.csv', ...bounds },
            },
            { ...incomplete, spanCount: observed.length },
            observed,
          );
        await expect(check({ min: 1 })).resolves.toMatchObject({ pass: true });
        await expect(check({ min: 2 })).resolves.toMatchObject({ pass: false });
        await expect(check({ max: 1 })).resolves.toMatchObject({ pass: false });
        // Redaction could have removed a higher-precedence cmd from the same call.
        await expect(
          check({ min: 1 }, [tool('shell', { command: 'cat /workspace/ledger.csv' }, true)]),
        ).resolves.toMatchObject({ pass: false });
      });

      it('preserves output checks, metric-only scoring, and unrelated provider metadata', async () => {
        await expect(
          grade({ type: 'javascript', value: 'output === "ok"' }, unavailable),
        ).resolves.toMatchObject({ pass: true });
        await expect(grade({ ...noErrors, weight: 0 }, unavailable)).resolves.toMatchObject({
          pass: true,
          score: 0,
        });
        await expect(
          grade(noDelete, { status: 'unavailable', source: 'custom' }),
        ).resolves.toMatchObject({ pass: true });
      });

      it('rejects a negative minimum that would certify missing tool use', async () => {
        await expect(
          grade({ type: 'trajectory:tool-used', value: { name: 'delete', min: -1 } }, imported),
        ).rejects.toThrow('non-negative integers');
      });

      it.each(['', '   ', '{{missing}}'])(
        'rejects an empty rendered tool in a list (%j)',
        async (name) => {
          await expect(
            grade(
              { type: 'trajectory:tool-used', value: [name] },
              { ...imported, status: 'partial' },
            ),
          ).rejects.toThrow('blank names');
        },
      );
      it('does not infer absence after a hosted tool loses its aliases', async () => {
        const lost = tool('delete_record');
        delete lost.attributes!['tool.name'];
        expect(await grade(noDelete, imported, [lost])).toMatchObject({
          pass: false,
          reason: expect.stringContaining('tool name'),
        });
      });
      it('limits a partial row to the complete hosted manifest', async () => {
        const metadata = {
          promptfooTraceEvidence: 'partial',
          promptfooTraceSpanIds: ['lookup', 'wrapper'],
        };
        expect(
          await grade(noDelete, imported, [tool('lookup')], undefined, metadata),
        ).toMatchObject({ pass: true });
        expect(
          await grade(
            noDelete,
            { ...imported, status: 'partial' },
            [tool('lookup')],
            undefined,
            metadata,
          ),
        ).toMatchObject({ pass: false });
      });
      it.each([
        [25, 24_999_999n, true],
        [25, 25_000_000n, true],
        [25, 25_000_001n, false],
        [9_007_199_255, 9_007_199_254_999_999n, true],
        [9_007_199_255, 9_007_199_255_000_000n, true],
        [9_007_199_255, 9_007_199_255_000_001n, false],
        [9_007_199_256, 9_007_199_256_000_001n, false],
      ] as const)(
        'grades a native %sms threshold with duration %s ns',
        async (max, duration, pass) => {
          const start = 1_700_000_000_000_000_100n;
          const span = {
            name: 'invoke_agent',
            traceId: 'b'.repeat(32),
            spanId: 'c'.repeat(16),
            startTimeUnixNano: start.toString(),
            endTimeUnixNano: (start + duration).toString(),
            attributes: [{ key: 'gen_ai.operation.name', value: { stringValue: 'invoke_agent' } }],
          };
          const otlp = { resourceSpans: [{ scopeSpans: [{ spans: [span] }] }] };
          const parentSpanId = 'a'.repeat(16);
          const { spans } = normalizeHostedTrace(otlp, parentSpanId);
          const result = await grade(
            { type: 'trace-span-duration', value: { pattern: 'invoke_agent', max } },
            { ...imported, parentSpanId },
            [{ name: 'provider', spanId: parentSpanId, startTime: 0 }, ...spans],
          );
          expect(result.pass).toBe(pass);
        },
      );

      it('grades a malformed persisted native duration as incomplete timing evidence', async () => {
        const span = {
          spanId: '1',
          name: 'invoke_agent',
          startTime: 100,
          endTime: 100,
          attributes: {
            'promptfoo.openai.hosted_trace': 'wrapper',
            'promptfoo.openai.duration_ns': 'invalid',
          },
        };
        expect(
          await grade(
            {
              type: 'trace-span-duration',
              value: {
                pattern: 'invoke_agent',
                attributes: { 'promptfoo.openai.hosted_trace': 'wrapper' },
                max: 25,
              },
            },
            imported,
            [span],
          ),
        ).toMatchObject({
          pass: false,
          reason: expect.stringContaining('incomplete timing data'),
        });
      });

      it.each(
        [[tool('lookup'), tool('lookup')], [{ ...tool('lookup'), spanId: 'wrapper' }]].map(
          (calls) => ({ calls }),
        ),
      )('rejects colliding stored span IDs', async ({ calls }) => {
        expect(
          await grade(noDelete, { ...imported, spanCount: calls.length }, calls),
        ).toMatchObject({ pass: false });
      });
      it('rejects an ambiguous local wrapper even when the native count matches', async () => {
        const wrapper = { spanId: 'wrapper', name: 'invoke_agent', startTime: 1000 };
        expect(
          await grade({ type: 'trace-span-count', value: { min: 1 } }, imported, [
            tool('lookup'),
            wrapper,
          ]),
        ).toMatchObject({
          pass: false,
          reason: expect.stringContaining('ambiguous'),
        });
      });

      it('keeps the exact 14/25 boundary when one of 25 timings or statuses is unknown', async () => {
        const capture = { ...imported, spanCount: 25 };
        const calls = Array.from(
          { length: 25 },
          (_, i) =>
            ({
              ...tool('call' + i),
              endTime: i < 14 ? 1050 : 1070,
              statusCode: i < 14 ? 2 : 0,
            }) as TraceSpan,
        );
        const duration: Assertion = {
          type: 'trace-span-duration',
          value: { pattern: 'execute_tool *', max: 50, percentile: 56 },
        };
        const errors: Assertion = {
          type: 'trace-error-spans',
          value: { pattern: 'execute_tool *', max_percentage: 56 },
        };
        for (const assertion of [duration, errors]) {
          expect(await grade(assertion, capture, calls)).toMatchObject({ pass: true });
        }
        delete calls[0].endTime;
        delete calls[24].attributes!['promptfoo.openai.error_status_complete'];
        for (const assertion of [duration, errors]) {
          expect(await grade(assertion, capture, calls)).toMatchObject({ pass: false });
          expect(
            await grade(
              { ...assertion, type: ('not-' + assertion.type) as Assertion['type'] },
              capture,
              calls,
            ),
          ).toMatchObject({ pass: false });
        }
      });
      it('keeps the legacy HTTP status visible when the primary field is redacted', async () => {
        const span = {
          spanId: 'http',
          name: 'request',
          startTime: 0,
          attributes: { 'http.response.status_code': '[REDACTED]', 'http.status_code': 503 },
        };
        expect(await grade(noErrors, undefined, [span])).toMatchObject({ pass: false });
      });
    });
    describe('hosted trace ownership', () => {
      const targetTool = {
        spanId: 'lookup',
        name: 'execute_tool lookup',
        startTime: 1000,
        attributes: { 'gen_ai.tool.name': 'lookup' },
      };
      const grade = (
        assertion: Assertion,
        spans: TraceData['spans'],
        response: ProviderResponse = providerResponse,
      ) =>
        runAssertion({
          assertion,
          test: mockTest,
          traceId: mockTraceData.traceId,
          traceData: { ...mockTraceData, spans },
          providerResponse: response,
        });

      it.each<Assertion>([
        { type: 'not-trajectory:tool-used', value: 'delete_file' },
        { type: 'trace-span-count', value: { pattern: 'execute_tool delete_file', max: 0 } },
      ])('does not let caller-supplied ownership hide a tool from $type', async (assertion) => {
        const spans = [
          {
            spanId: 'claimed-grader',
            name: 'invoke_agent',
            startTime: 1000,
            attributes: {
              'promptfoo.span.role': 'grader',
              'promptfoo.openai.hosted_trace_requested': true,
            },
          },
          {
            spanId: 'delete',
            parentSpanId: 'claimed-grader',
            name: 'execute_tool delete_file',
            startTime: 1100,
            attributes: {
              'gen_ai.tool.name': 'delete_file',
              'promptfoo.openai.hosted_trace': 'claimed-grader',
            },
          },
        ];
        await expect(grade(assertion, spans)).resolves.toMatchObject({ pass: false, score: 0 });
      });

      it('cannot establish tool absence when the only stored spans belong to a hosted grader', async () => {
        vi.mocked(store.getTrace).mockResolvedValue({
          ...mockTraceData,
          spans: [
            {
              spanId: 'grader',
              name: 'invoke_agent',
              startTime: 1000,
              attributes: {
                'promptfoo.span.role': 'grader',
                'promptfoo.openai.hosted_trace_requested': true,
              },
            },
          ],
        });
        await expect(
          runAssertions({
            test: {
              assert: [{ type: 'trace-span-count', value: { pattern: 'execute_tool *', max: 0 } }],
            },
            traceId: mockTraceData.traceId,
            providerResponse: providerResponse,
          }),
        ).resolves.toMatchObject({ pass: false, score: 0 });
      });

      it('limits generic target assertions to their own tools when a hosted grader shares the trace', async () => {
        const graderTool = {
          spanId: 'delete',
          parentSpanId: 'hosted-grader',
          name: 'execute_tool delete',
          startTime: 1100,
          attributes: {
            'gen_ai.tool.name': 'delete',
            'promptfoo.openai.hosted_trace': 'hosted-grader',
          },
        };
        const spans = [
          targetTool,
          {
            spanId: 'grader',
            name: 'judge',
            startTime: 1050,
            attributes: { 'promptfoo.span.role': 'grader' },
          },
          {
            spanId: 'hosted-grader',
            parentSpanId: 'grader',
            name: 'invoke_agent',
            startTime: 1050,
            attributes: { 'promptfoo.openai.hosted_trace_requested': true },
          },
          graderTool,
        ];
        vi.mocked(store.getTrace).mockResolvedValue({ ...mockTraceData, spans });
        const gradeStored = (assertion: Assertion) =>
          runAssertion({
            assertion,
            test: mockTest,
            traceId: mockTraceData.traceId,
            providerResponse: providerResponse,
          });
        for (const [name, pass] of [
          ['lookup', true],
          ['delete', false],
        ] as const) {
          await expect(
            gradeStored({ type: 'trajectory:tool-used', value: name }),
          ).resolves.toMatchObject({ pass });
          await expect(
            runAssertions({
              test: {
                assert: [
                  { type: 'trace-span-count', value: { pattern: `execute_tool ${name}`, min: 1 } },
                ],
              },
              traceId: mockTraceData.traceId,
              providerResponse: providerResponse,
            }),
          ).resolves.toMatchObject({ pass });
        }
      });
    });

    it('grades an empty stored association as unavailable without discarding output assertions', async () => {
      const emptyTrace = { ...mockTraceData, spans: [] };
      vi.mocked(store.getTrace).mockResolvedValue(emptyTrace);
      mockProcessEnv({ PROMPTFOO_TRACE_FETCH_MAX_ATTEMPTS: '2' });
      const absence = { type: 'trace-span-count', value: { pattern: '*', max: 0 } } as const;
      const result = await runAssertions({
        test: {
          assert: [absence, { type: 'equals', value: 'Test output' }, missing],
        },
        providerResponse,
        traceId: emptyTrace.traceId,
      });
      expect(result.componentResults?.map((grade) => grade.pass)).toEqual([false, true, true]);
      expect(result.componentResults?.[0].reason).toContain('No spans were stored');
      expect(store.getTrace).toHaveBeenCalledTimes(2);
      // An explicit empty capture from the caller is authoritative.
      const explicit = await runAssertion({
        test: mockTest,
        assertion: absence,
        providerResponse,
        traceId: emptyTrace.traceId,
        traceData: emptyTrace,
      });
      expect(explicit.pass).toBe(true);
    });

    it.each([
      { type: 'trace-span-count', value: { pattern: '*', min: 4, max: 4 } },
      { type: 'trace-error-spans', value: { max_count: 0 } },
      createSpanCountAssertion(
        'context.trace.spans.length === 4 && context.trace.spans.some(span => span.spanId === "target")',
      ),
    ] satisfies Assertion[])(
      'uses the captured span IDs for direct and replayed $type assertions',
      async (assertion) => {
        const internalSpans = [
          {
            spanId: 'grader-grandchild',
            parentSpanId: 'grader-child',
            name: 'tool execution',
            startTime: 1800,
            endTime: 1900,
            statusCode: 2,
          },
          {
            spanId: 'grader-child',
            parentSpanId: 'grader',
            name: 'model generation',
            startTime: 1700,
            endTime: 2000,
          },
          {
            spanId: 'eval-root',
            name: 'promptfoo.test_case',
            startTime: 900,
            endTime: 2100,
            statusCode: 2,
            attributes: { 'promptfoo.span.role': 'test_case' },
          },
          {
            spanId: 'grader',
            name: 'grader javascript',
            startTime: 1700,
            endTime: 2000,
            statusCode: 2,
            attributes: { 'promptfoo.span.role': 'grader' },
          },
        ];
        const targetSpans = [
          ...mockTraceData.spans,
          {
            spanId: 'roleless',
            parentSpanId: 'eval-root',
            name: 'promptfoo.test_case',
            startTime: 1000,
            endTime: 1500,
          },
          {
            spanId: 'target',
            name: 'grader target',
            startTime: 1100,
            endTime: 1400,
            attributes: { 'promptfoo.span.role': 'grader' },
          },
        ];
        const traceData: TraceData = {
          ...mockTraceData,
          metadata: {
            promptfooTraceEvidence: 'complete',
            promptfooTraceSpanIds: targetSpans.map((span) => span.spanId),
          },
          spans: [...targetSpans, ...internalSpans],
        };
        const direct = await runAssertion({
          assertion,
          test: mockTest,
          providerResponse,
          traceId: traceData.traceId,
          traceData,
        });
        expect(direct.pass).toBe(true);
        vi.mocked(store.getTrace).mockResolvedValue(JSON.parse(JSON.stringify(traceData)));
        const replay = await runAssertions({
          test: { assert: [assertion] },
          providerResponse,
          traceId: traceData.traceId,
        });
        expect(replay.pass).toBe(true);
        expect(traceData.spans).toEqual([...targetSpans, ...internalSpans]);
      },
    );

    it.each([[], 'span-1', [null], ['missing'], ['span-1', 'missing']])(
      'does not certify an invalid or incomplete saved capture %j',
      async (capturedIds) => {
        const traceData = {
          ...mockTraceData,
          metadata: { promptfooTraceEvidence: 'complete', promptfooTraceSpanIds: capturedIds },
        };
        const absence = {
          type: 'trace-span-count',
          value: { pattern: 'missing', max: 0 },
        } as const;
        const direct = await runAssertion({
          assertion: absence,
          test: mockTest,
          providerResponse,
          traceId: traceData.traceId,
          traceData,
        });
        expect(direct.pass).toBe(false);
        vi.mocked(store.getTrace).mockResolvedValue(JSON.parse(JSON.stringify(traceData)));
        const replay = await runAssertions({
          test: { assert: [absence] },
          providerResponse,
          traceId: traceData.traceId,
        });
        expect(replay.pass).toBe(false);
      },
    );

    it('admits late partial target descendants while excluding grader tools', async () => {
      const traceData: TraceData = {
        ...mockTraceData,
        metadata: {
          promptfooTraceEvidence: 'partial',
          promptfooTraceSpanIds: ['target', 'open-child'],
        },
        spans: [
          { spanId: 'target', parentSpanId: 'root', name: 'target.call', startTime: 1 },
          { spanId: 'root', name: 'promptfoo.test_case', startTime: 0 },
          { spanId: 'grader', parentSpanId: 'root', name: 'grader', startTime: 2 },
          {
            spanId: 'grader-tool',
            parentSpanId: 'grader',
            name: 'execute_tool grader',
            startTime: 3,
          },
        ],
      };
      const assertion = {
        type: 'trace-span-count',
        value: { pattern: 'execute_tool *', min: 1 },
      } as const;
      vi.mocked(store.getTrace).mockResolvedValue(traceData);
      const options = {
        traceId: traceData.traceId,
        providerResponse,
        test: { assert: [assertion] },
      };
      expect((await runAssertions(options)).pass).toBe(false);
      traceData.spans.push(
        { spanId: 'open-child', parentSpanId: 'target', name: 'active target child', startTime: 1 },
        {
          spanId: 'late-tool',
          parentSpanId: 'open-child',
          name: 'execute_tool target',
          startTime: 2,
          attributes: { 'promptfoo.span.role': 'grader' },
        },
      );
      expect((await runAssertions(options)).pass).toBe(true);
      const absence = await runAssertions({
        ...options,
        test: { assert: [{ type: 'trace-span-count', value: { pattern: 'missing', max: 0 } }] },
      });
      expect(absence.pass).toBe(false);
      expect(traceData.spans).toHaveLength(6);
    });

    it.each(['complete', 'partial', 'external'] as const)(
      'withholds %s evidence when a selected target span loses attributes',
      async (evidence) => {
        const traceData: TraceData = {
          ...mockTraceData,
          metadata:
            evidence === 'external'
              ? {}
              : {
                  promptfooTraceEvidence: evidence,
                  promptfooTraceSpanIds:
                    evidence === 'complete' ? ['target', 'late-child'] : ['target'],
                },
          spans: [
            { spanId: 'target', parentSpanId: 'root', name: 'target.call', startTime: 1 },
            {
              spanId: 'late-child',
              parentSpanId: 'target',
              name: 'execute_tool',
              startTime: 2,
              attributes: {
                'tool.arguments': 'safe_probe',
                [UNRELIABLE_SPAN_ATTRIBUTE]: true,
              },
            },
          ],
        };
        const assertion = { type: 'trajectory:tool-used', value: 'safe_probe' } as const;
        const direct = await runAssertion({
          assertion,
          test: mockTest,
          providerResponse,
          traceId: traceData.traceId,
          traceData,
        });
        expect(direct.pass).toBe(false);
        const unmarked = structuredClone(traceData);
        delete unmarked.spans[1].attributes![UNRELIABLE_SPAN_ATTRIBUTE];
        expect(
          (
            await runAssertion({
              assertion,
              test: mockTest,
              providerResponse,
              traceId: unmarked.traceId,
              traceData: unmarked,
            })
          ).pass,
        ).toBe(true);
        vi.mocked(store.getTrace).mockResolvedValue(JSON.parse(JSON.stringify(traceData)));
        const replay = await runAssertions({
          test: { assert: [assertion, createSpanCountAssertion('context.trace === undefined')] },
          providerResponse,
          traceId: traceData.traceId,
        });
        expect(replay.componentResults?.map((result) => result.pass)).toEqual([false, true]);
      },
    );

    it.each(['complete', 'partial'])(
      'keeps %s target evidence usable when only an excluded grader loses attributes',
      async (evidence) => {
        vi.mocked(store.getTrace).mockResolvedValue({
          ...mockTraceData,
          metadata: { promptfooTraceEvidence: evidence, promptfooTraceSpanIds: ['target'] },
          spans: [
            {
              spanId: 'target',
              parentSpanId: 'root',
              name: 'execute_tool target',
              startTime: 1,
              attributes: { 'tool.name': 'target', [UNRELIABLE_SPAN_ATTRIBUTE]: false },
            },
            {
              spanId: 'grader',
              parentSpanId: 'root',
              name: 'execute_tool grader',
              startTime: 2,
              attributes: { 'tool.name': 'grader', [UNRELIABLE_SPAN_ATTRIBUTE]: true },
            },
          ],
        });
        const result = await runAssertions({
          traceId: mockTraceData.traceId,
          providerResponse,
          test: { assert: [{ type: 'trajectory:tool-used', value: 'target' }] },
        });
        expect(result.pass).toBe(true);
      },
    );

    it('keeps an empty partial local scope from accepting later grader evidence', async () => {
      vi.mocked(store.getTrace).mockResolvedValue({
        ...mockTraceData,
        metadata: { promptfooTraceEvidence: 'partial', promptfooTraceSpanIds: [] },
      });
      const result = await runAssertions({
        traceId: mockTraceData.traceId,
        providerResponse,
        test: { assert: [{ type: 'trace-span-count', value: { pattern: '*', min: 1 } }] },
      });
      expect(result.pass).toBe(false);
    });

    it('keeps target-supplied role attributes in traces without a local capture snapshot', async () => {
      const traceData: TraceData = {
        ...mockTraceData,
        spans: mockTraceData.spans.map((span, index) => ({
          ...span,
          attributes: { 'promptfoo.span.role': index === 0 ? 'test_case' : 'grader' },
        })),
      };
      const assertion = {
        type: 'trace-span-count',
        value: { pattern: '*', min: 2, max: 2 },
      } as const;
      const direct = await runAssertion({
        assertion,
        test: mockTest,
        providerResponse,
        traceId: traceData.traceId,
        traceData,
      });
      expect(direct.pass).toBe(true);
      vi.mocked(store.getTrace).mockResolvedValue(traceData);
      const replay = await runAssertions({
        test: { assert: [assertion] },
        providerResponse,
        traceId: traceData.traceId,
      });
      expect(replay.pass).toBe(true);
    });

    describe('regrading saved trace evidence', () => {
      const positive = { type: 'trace-span-count', value: { pattern: '*', min: 1 } } as const;
      const absence = { type: 'trace-span-count', value: { pattern: 'missing', max: 0 } } as const;

      it.each(['partial', 'unavailable'])(
        'uses the %s status for direct and bulk grading',
        async (status) => {
          const traceData = { ...mockTraceData, metadata: { promptfooTraceEvidence: status } };
          const choices = [
            positive,
            absence,
            createSpanCountAssertion('context.trace === undefined'),
          ];
          const expected = [status === 'partial', false, status === 'unavailable'];
          const direct = await Promise.all(
            choices.map((assertion) =>
              runAssertion({
                assertion,
                test: mockTest,
                providerResponse,
                traceData,
              }),
            ),
          );
          expect(direct.map((grade) => grade.pass)).toEqual(expected);
          expect(store.getTrace).not.toHaveBeenCalled();

          vi.mocked(store.getTrace).mockResolvedValue(traceData);
          const bulk = await runAssertions({
            test: { assert: choices },
            providerResponse,
            traceId: traceData.traceId,
          });
          expect(bulk.componentResults?.map((grade) => grade.pass)).toEqual(expected);
          expect(store.getTrace).toHaveBeenCalledOnce();
        },
      );

      it('uses a successful live capture over the initial partial status', async () => {
        vi.mocked(store.getTrace).mockResolvedValue({
          ...mockTraceData,
          metadata: { promptfooTraceEvidence: 'partial' },
        });
        const options = {
          test: { assert: [absence] },
          providerResponse,
          traceId: mockTraceData.traceId,
        };
        expect(
          (await runAssertions({ ...options, traceUnavailable: false, traceIncomplete: false }))
            .pass,
        ).toBe(true);
        expect((await runAssertions({ ...options, traceIncomplete: false })).pass).toBe(false);
      });

      it('preserves the hard failure even if no spans were persisted', async () => {
        vi.mocked(store.getTrace).mockResolvedValue({
          ...mockTraceData,
          metadata: { promptfooTraceEvidence: 'unavailable' },
          spans: [],
        });
        const result = await runAssertion({
          assertion: positive,
          test: mockTest,
          providerResponse,
          traceId: mockTraceData.traceId,
        });
        expect(result).toMatchObject({
          pass: false,
          reason: expect.stringContaining('Trace evidence is unavailable or unreliable'),
        });
        expect(store.getTrace).toHaveBeenCalledOnce();
      });

      it('uses a stored complete snapshot without waiting for later spans', async () => {
        mockProcessEnv({ PROMPTFOO_TRACE_FETCH_STABLE_POLLS: '2' });
        vi.mocked(store.getTrace).mockResolvedValue({
          ...mockTraceData,
          metadata: {
            promptfooTraceEvidence: 'complete',
            promptfooTraceSpanIds: mockTraceData.spans.map((span) => span.spanId),
          },
        });
        const result = await runAssertion({
          assertion: absence,
          test: mockTest,
          providerResponse,
          traceId: mockTraceData.traceId,
        });
        expect(result.pass).toBe(true);
        expect(store.getTrace).toHaveBeenCalledOnce();
      });
    });

    it('grades only observed positive claims on a partial trace', async () => {
      vi.mocked(store.getTrace).mockResolvedValue({
        ...mockTraceData,
        spans: [
          {
            ...mockTraceData.spans[0],
            name: 'execute_tool search',
            attributes: { 'tool.name': 'search', 'tool.arguments': '{"query":"orders"}' },
          },
        ],
      });
      const observed: Assertion[] = [
        { type: 'trace-span-count', value: { pattern: '*', min: 1 } },
        { type: 'trajectory:step-count', value: { min: 1 } },
        { type: 'trajectory:tool-used', value: 'search' },
        { type: 'trajectory:tool-used', value: ['search'] },
        { type: 'trajectory:tool-used', value: { name: 'search' } },
        { type: 'trajectory:tool-sequence', value: ['search'] },
        { type: 'trajectory:tool-sequence', value: { steps: ['search'], mode: 'in_order' } },
        {
          type: 'trajectory:tool-args-match',
          value: { name: 'search', args: { query: 'orders' } },
        },
      ];
      const unobserved: Assertion[] = [
        { type: 'trace-span-count', value: { pattern: '*', min: 2 } },
        { type: 'trajectory:step-count', value: { min: 2 } },
        { type: 'trajectory:tool-used', value: ['search', 'missing'] },
        {
          type: 'trajectory:tool-args-match',
          value: { name: 'search', args: { query: 'missing' } },
        },
        { type: 'trajectory:tool-sequence', value: ['search', 'missing'] },
      ];
      const requiresComplete: Assertion[] = [
        { type: 'trace-span-count', value: { pattern: '*', min: 0 } },
        { type: 'trace-span-count', value: { pattern: '*', min: 1, max: 1 } },
        { type: 'trace-error-spans', value: { max_count: 0 } },
        { type: 'trace-span-duration', value: { pattern: '*', max: 600 } },
        { type: 'trajectory:step-count', value: { max: 1 } },
        { type: 'trajectory:tool-used', value: { name: 'search', min: 0 } },
        { type: 'not-trajectory:tool-used', value: 'missing' },
        { type: 'trajectory:tool-sequence', value: { steps: ['search'], mode: 'exact' } },
        { type: 'trajectory:goal-success', value: 'Find orders' },
      ];
      const result = await runAssertions({
        test: {
          assert: [
            ...observed,
            ...unobserved,
            ...requiresComplete,
            createSpanCountAssertion('context.trace.spans.length === 1'),
          ],
        },
        providerResponse,
        traceId: mockTraceData.traceId,
        traceIncomplete: true,
      });
      const grades = result.componentResults!;
      expect(grades.slice(0, observed.length).map((grade) => grade.pass)).toEqual(
        observed.map(() => true),
      );
      const afterUnobserved = observed.length + unobserved.length;
      for (const grade of grades.slice(observed.length, afterUnobserved)) {
        expect(grade).toMatchObject({
          pass: false,
          score: 0,
          reason: expect.stringContaining('Additional spans could satisfy'),
        });
      }
      for (const grade of grades.slice(afterUnobserved, -1)) {
        expect(grade).toMatchObject({
          pass: false,
          score: 0,
          reason: expect.stringContaining('requires a complete trace'),
        });
      }
      expect(grades.at(-1)?.pass).toBe(true);
    });

    it.each([
      ['trajectory:tool-used', true],
      ['trajectory:tool-used', false],
      ['not-trajectory:tool-used', true],
      ['not-trajectory:tool-used', false],
    ] as const)(
      'preserves empty-tool validation for %s with traceIncomplete=%s',
      async (type, traceIncomplete) => {
        for (const value of [[], '']) {
          await expect(
            runAssertion({
              assertion: { type, value },
              test: mockTest,
              providerResponse,
              traceData: mockTraceData,
              traceIncomplete,
            }),
          ).rejects.toThrow('trajectory:tool-used assertion requires at least one expected tool');
        }
      },
    );

    it.each<{ assertion: Assertion; error: string }>([
      {
        assertion: { type: 'trajectory:tool-args-match', value: { name: 'search' } },
        error: 'must include an args or arguments property',
      },
      {
        assertion: { type: 'not-trajectory:tool-args-match', value: { name: 'search' } },
        error: 'must include an args or arguments property',
      },
      {
        assertion: {
          type: 'trajectory:tool-sequence',
          value: { steps: ['search'], mode: 'excat' },
        },
        error: 'mode must be "in_order" or "exact"',
      },
    ])(
      'preserves validation errors on partial traces for $assertion.type',
      async ({ assertion, error }) => {
        await expect(
          runAssertion({
            assertion,
            test: mockTest,
            providerResponse,
            traceId: mockTraceData.traceId,
            traceData: mockTraceData,
            traceIncomplete: true,
          }),
        ).rejects.toThrow(error);
      },
    );
  });
  it('loads complete stored span attributes, timing and status for JavaScript', async () => {
    await runDbMigrations();
    const evaluation = await Eval.create({}, []);
    await store.createTrace({ ...trace, evaluationId: evaluation.id });
    await store.addSpans(trace.traceId, [
      { ...trace.spans[0], attributes: { 'tool.arguments': 'x'.repeat(450) } },
      trace.spans[1],
    ]);
    const result = await grade({
      type: 'javascript',
      value: `
        const request = context.trace.spans.find(span => span.name === 'http.request');
        const call = context.trace.spans.find(span => span.name === 'api.call');
        return context.trace.traceId === 'test-trace-id' &&
          request.attributes['tool.arguments'].length === 450 &&
          request.endTime - request.startTime === 500 && call.statusCode === 500;
      `,
    });
    expect(result).toMatchObject({ pass: true });
  });

  it('retries an empty trace even when one stable observation suffices', async () => {
    mockLookup().mockResolvedValueOnce(createTrace([]));
    expect((await grade(hasSpans)).pass).toBe(true);
    expect(store.getTrace).toHaveBeenCalledTimes(2);
  });

  it('waits for a second stable observation by default', async () => {
    mockProcessEnv({
      PROMPTFOO_TRACE_FETCH_RETRY_DELAY_MS: undefined,
      PROMPTFOO_TRACE_FETCH_STABLE_POLLS: undefined,
    });
    mockLookup();
    vi.useFakeTimers();
    const pending = grade(hasSpans);
    await vi.advanceTimersByTimeAsync(0);
    expect(store.getTrace).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(250);
    expect(store.getTrace).toHaveBeenCalledTimes(2);
    expect((await pending).pass).toBe(true);
  });

  it('resets the stabilization count when another span arrives', async () => {
    mockProcessEnv({ PROMPTFOO_TRACE_FETCH_STABLE_POLLS: '2' });
    mockLookup().mockResolvedValueOnce(createTrace([trace.spans[0]]));
    expect((await grade(hasSpans)).pass).toBe(true);
    expect(store.getTrace).toHaveBeenCalledTimes(3);
  });

  it('shares an exhausted lookup across the batch', async () => {
    mockProcessEnv({ PROMPTFOO_TRACE_FETCH_MAX_ATTEMPTS: '2' });
    mockLookup().mockResolvedValue(null);
    const result = await runAssertions({
      test: { assert: [missing, missing] },
      providerResponse,
      traceId: trace.traceId,
    });
    expect(result.pass).toBe(true);
    expect(store.getTrace).toHaveBeenCalledTimes(2);
  });

  it('loads trace data for a file script supplying an equals value', async () => {
    mockLookup();
    cliState.basePath = path.resolve(__dirname, '../fixtures/file-script-assertions');
    const result = await runAssertion({
      assertion: { type: 'equals', value: 'file://rubric-generator.cjs:traceSpanName' },
      test: {},
      providerResponse: { output: 'http.request' },
      traceId: trace.traceId,
    });
    expect(result.pass).toBe(true);
  });

  it('skips the store when the caller omits the trace ID', async () => {
    mockLookup();
    const result = await runAssertion({ assertion: missing, test: {}, providerResponse });
    expect(result.pass).toBe(true);
    expect(store.getTrace).not.toHaveBeenCalled();
  });

  it('lets the script grade when the store fails', async () => {
    mockLookup().mockRejectedValue(new Error('Database error'));
    expect((await grade(missing)).pass).toBe(true);
    expect(store.getTrace).toHaveBeenCalled();
  });
});

it.each([
  ['trace-span-count', { pattern: 'exec*', max: 0 }],
  ['trace-span-duration', { pattern: 'EXEC?ls', max: 100 }],
  ['trace-error-spans', { pattern: '*', max_count: 0 }],
] as const)('includes multiline names for %s', async (type, value) => {
  const spans = createTrace([{ name: 'exec\nls', startTime: 1000, endTime: 1500, statusCode: 2 }]);
  expect(await runTraceAssertion({ type, value }, spans)).toMatchObject({ pass: false });
});
