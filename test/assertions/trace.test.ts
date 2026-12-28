import * as path from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runAssertion, runAssertions } from '../../src/assertions/index';
import cliState from '../../src/cliState';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import { withProviderCallTracingContext } from '../../src/scheduler/providerCallExecutionContext';
import { getTraceStore, UNRELIABLE_SPAN_ATTRIBUTE } from '../../src/tracing/store';
import { createTrace, runTraceAssertion } from '../factories/trace';
import { mockProcessEnv } from '../util/utils';

import type { Assertion, AtomicTestCase, ProviderResponse } from '../../src/types/index';
import type { TraceData } from '../../src/types/tracing';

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

      const hostedResponse: ProviderResponse = {
        ...providerResponse,
        metadata: {
          hostedTrace: {
            source: 'openai:agents-api',
            status: 'imported',
            parentSpanId: 'wrapper',
            spanCount: 1,
            includeToolArguments: false,
            toolArgumentsComplete: false,
          },
        },
      };
      const imported = [
        { spanId: 'wrapper', name: 'invoke_agent', startTime: 1000 },
        {
          ...targetTool,
          parentSpanId: 'wrapper',
          attributes: { ...targetTool.attributes, 'promptfoo.openai.hosted_trace': 'wrapper' },
        },
      ];

      it.each<Assertion>([
        { type: 'trace-span-count', value: { pattern: 'execute_tool lookup', min: 1 } },
        { type: 'not-trace-span-count', value: { pattern: 'execute_tool delete', min: 1 } },
        { type: 'trajectory:tool-used', value: 'lookup' },
        { type: 'not-trajectory:tool-used', value: 'delete' },
      ])('declines $type on a declared hosted capture', async (assertion) => {
        await expect(grade(assertion, imported, hostedResponse)).resolves.toMatchObject({
          pass: false,
          score: 0,
          reason: 'Hosted trace evidence is unavailable for this assertion.',
        });
      });

      it('still grades an ordinary output assertion on a declared hosted capture', async () => {
        await expect(
          grade({ type: 'contains', value: 'Test' }, imported, hostedResponse),
        ).resolves.toMatchObject({ pass: true, score: 1 });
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
        { type: 'trajectory:tool-used', value: '' },
        { type: 'not-trajectory:tool-used', value: '' },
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
        await expect(
          runAssertion({
            assertion: { type, value: [] },
            test: mockTest,
            providerResponse,
            traceData: mockTraceData,
            traceIncomplete,
          }),
        ).rejects.toThrow('trajectory:tool-used assertion requires at least one expected tool');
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
