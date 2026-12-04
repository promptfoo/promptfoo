import { createTestOutput } from '../factories/literalFixtures';
import './setup';

import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { expect, it, vi } from 'vitest';
import { FILE_METADATA_KEY } from '../../src/constants';
import { evaluate } from '../../src/evaluator';
import { type AfterEachExtensionHookContext, runExtensionHook } from '../../src/evaluatorHelpers';
import Eval from '../../src/models/eval';
import { type ApiProvider, type EvaluateSummaryV3, type TestSuite } from '../../src/types/index';
import { transform } from '../../src/util/transform';
import { mockProcessEnv } from '../util/utils';
import { mockApiProvider, toPrompt } from './helpers';
import { describeEvaluator } from './lifecycle';

const createEqualityTest = () => ({
  vars: {},
  assert: [{ type: 'equals' as const, value: 'Test output' }],
});

describeEvaluator('evaluator metadata', () => {
  it('evaluate with metadata passed to test transform', async () => {
    const mockApiProviderWithMetadata: ApiProvider = {
      id: vi.fn().mockReturnValue('test-provider-metadata'),
      callApi: vi.fn().mockResolvedValue({
        output: 'Test output',
        metadata: { responseTime: 123, modelVersion: 'v1.0' },
        tokenUsage: { total: 10, prompt: 5, completion: 5, cached: 0, numRequests: 1 },
      }),
    };

    const testSuite: TestSuite = {
      providers: [mockApiProviderWithMetadata],
      prompts: [toPrompt('Test prompt')],
      tests: [
        {
          assert: [
            {
              type: 'equals',
              value: 'Output: Test output, Metadata: {"responseTime":123,"modelVersion":"v1.0"}',
            },
          ],
          options: {
            transform:
              'context?.metadata ? `Output: ${output}, Metadata: ${JSON.stringify(context.metadata)}` : output',
          },
        },
      ],
    };
    const evalRecord = await Eval.create({}, testSuite.prompts, { id: randomUUID() });
    await evaluate(testSuite, evalRecord, {});
    const summary = await evalRecord.toEvaluateSummary();

    expect(mockApiProviderWithMetadata.callApi).toHaveBeenCalledTimes(1);
    expect(summary.stats.successes).toBe(1);
    expect(summary.stats.failures).toBe(0);
    expect(summary.results[0].response?.output).toBe(
      'Output: Test output, Metadata: {"responseTime":123,"modelVersion":"v1.0"}',
    );
  });

  it('evaluate with metadata passed to test transform - no metadata case', async () => {
    const mockApiProviderNoMetadata: ApiProvider = {
      id: vi.fn().mockReturnValue('test-provider-no-metadata'),
      callApi: vi.fn().mockResolvedValue({
        output: 'Test output',
        tokenUsage: { total: 10, prompt: 5, completion: 5, cached: 0, numRequests: 1 },
      }),
    };

    const testSuite: TestSuite = {
      providers: [mockApiProviderNoMetadata],
      prompts: [toPrompt('Test prompt')],
      tests: [
        {
          assert: [
            {
              type: 'equals',
              value: 'No metadata: Test output',
            },
          ],
          options: {
            transform: 'context?.metadata ? `Has metadata: ${output}` : `No metadata: ${output}`',
          },
        },
      ],
    };
    const evalRecord = await Eval.create({}, testSuite.prompts, { id: randomUUID() });
    await evaluate(testSuite, evalRecord, {});
    const summary = await evalRecord.toEvaluateSummary();

    expect(mockApiProviderNoMetadata.callApi).toHaveBeenCalledTimes(1);
    expect(summary.stats.successes).toBe(1);
    expect(summary.stats.failures).toBe(0);
    expect(summary.results[0].response?.output).toBe('No metadata: Test output');
  });

  it('evaluate with metadata passed to test transform - empty metadata', async () => {
    const mockApiProviderEmptyMetadata: ApiProvider = {
      id: vi.fn().mockReturnValue('test-provider-empty-metadata'),
      callApi: vi.fn().mockResolvedValue({
        output: 'Test output',
        metadata: {},
        tokenUsage: { total: 10, prompt: 5, completion: 5, cached: 0, numRequests: 1 },
      }),
    };

    const testSuite: TestSuite = {
      providers: [mockApiProviderEmptyMetadata],
      prompts: [toPrompt('Test prompt')],
      tests: [
        {
          assert: [
            {
              type: 'equals',
              value: 'Empty metadata: Test output',
            },
          ],
          options: {
            transform:
              '(context?.metadata && Object.keys(context.metadata).length === 0) ? `Empty metadata: ${output}` : output',
          },
        },
      ],
    };
    const evalRecord = await Eval.create({}, testSuite.prompts, { id: randomUUID() });
    await evaluate(testSuite, evalRecord, {});
    const summary = await evalRecord.toEvaluateSummary();

    expect(mockApiProviderEmptyMetadata.callApi).toHaveBeenCalledTimes(1);
    expect(summary.stats.successes).toBe(1);
    expect(summary.stats.failures).toBe(0);
    expect(summary.results[0].response?.output).toBe('Empty metadata: Test output');
  });

  it('evaluate with metadata preserved alongside other context properties', async () => {
    const mockApiProviderWithMetadata: ApiProvider = {
      id: vi.fn().mockReturnValue('test-provider-metadata-context'),
      callApi: vi.fn().mockResolvedValue({
        output: 'Test output',
        metadata: { modelInfo: 'gpt-4' },
        tokenUsage: { total: 10, prompt: 5, completion: 5, cached: 0, numRequests: 1 },
      }),
    };

    const testSuite: TestSuite = {
      providers: [mockApiProviderWithMetadata],
      prompts: [toPrompt('Test {{ var }}')],
      tests: [
        {
          vars: { var: 'value' },
          assert: [
            {
              type: 'equals',
              value: 'All context: Test output',
            },
          ],
          options: {
            transform:
              '(Boolean(context?.vars) && Boolean(context?.prompt) && Boolean(context?.metadata)) ? `All context: ${output}` : `Missing context: ${output}`',
          },
        },
      ],
    };
    const evalRecord = await Eval.create({}, testSuite.prompts, { id: randomUUID() });
    await evaluate(testSuite, evalRecord, {});
    const summary = await evalRecord.toEvaluateSummary();

    expect(mockApiProviderWithMetadata.callApi).toHaveBeenCalledTimes(1);
    expect(summary.stats.successes).toBe(1);
    expect(summary.stats.failures).toBe(0);
    expect(summary.results[0].response?.output).toBe('All context: Test output');
  });

  it('merges metadata correctly for regular tests', async () => {
    const testSuite: TestSuite = {
      providers: [mockApiProvider],
      prompts: [toPrompt('Test prompt')],
      defaultTest: {
        metadata: { defaultKey: 'defaultValue' },
      },
      tests: [
        {
          metadata: { testKey: 'testValue' },
        },
      ],
    };
    const evalRecord = await Eval.create({}, testSuite.prompts, { id: randomUUID() });
    await evaluate(testSuite, evalRecord, {});
    const results = await evalRecord.getResults();
    expect(results[0].testCase.metadata).toEqual({
      defaultKey: 'defaultValue',
      testKey: 'testValue',
    });
  });

  it('merges response metadata with test metadata', async () => {
    const mockProviderWithMetadata: ApiProvider = {
      id: vi.fn().mockReturnValue('test-provider-with-metadata'),
      callApi: vi.fn().mockResolvedValue({
        output: 'Test output',
        tokenUsage: { total: 10, prompt: 5, completion: 5, cached: 0, numRequests: 1 },
        metadata: { responseKey: 'responseValue' },
      }),
    };

    const testSuite: TestSuite = {
      providers: [mockProviderWithMetadata],
      prompts: [toPrompt('Test prompt')],
      tests: [
        {
          metadata: { testKey: 'testValue' },
        },
      ],
    };
    const evalRecord = await Eval.create({}, testSuite.prompts, { id: randomUUID() });
    await evaluate(testSuite, evalRecord, {});
    const results = await evalRecord.getResults();

    // Check that both test metadata and response metadata are present in the result
    expect(results[0].metadata).toEqual({
      testKey: 'testValue',
      responseKey: 'responseValue',
      [FILE_METADATA_KEY]: {},
    });
  });

  it('persists native conversation output and rendered history without changing display output', async () => {
    const parts = [
      { inlineData: { mimeType: 'image/png', data: 'aW1hZ2U=' }, thoughtSignature: 'signed-image' },
    ];
    const provider: ApiProvider = {
      id: () => 'native-history-persisted',
      callApi: vi.fn().mockResolvedValue({ output: 'Display image', conversationOutput: parts }),
    };
    const suite: TestSuite = {
      providers: [provider],
      prompts: [toPrompt('{{ step }} {{ _conversation | dump }}')],
      tests: [{ vars: { step: 'first' } }, { vars: { step: 'second' } }],
    };
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    await evaluate(suite, record, { maxConcurrency: 1 });
    const reloaded = await Eval.findById(record.id);
    expect(reloaded).toBeDefined();
    const summary = await reloaded!.toEvaluateSummary();
    expect(summary.results).toHaveLength(2);
    expect(summary.results[0].response?.output).toBe('Display image');
    expect(summary.results[0].response?.conversationOutput).toEqual(parts);
    expect(summary.results[1].vars).not.toHaveProperty('_conversation');
    expect(JSON.stringify(summary.results[1].prompt)).toContain('signed-image');
    expect(JSON.stringify(summary)).toContain('signed-image');
  });

  it.each(
    [false, true].flatMap((strip) =>
      ['{{ _conversation | length }}', '{{ _conversation | dump }}'].map((historyTemplate) => ({
        strip,
        historyTemplate,
      })),
    ),
  )(
    'keeps retained grading calls out of conversation history (strip: $strip, prompt: $historyTemplate)',
    async ({ strip, historyTemplate }) => {
      const outputPath = path.join(os.tmpdir(), `promptfoo-history-${randomUUID()}.jsonl`);
      const functionToolCalls = [
        {
          type: 'function',
          function: { name: 'lookup', arguments: '{"query":"private-history-arguments"}' },
        },
      ];
      const completedTargetResponses = [
        {
          prompt: 'Nested target prompt',
          response: { output: 'Target completed', metadata: { functionToolCalls } },
        },
      ];
      const response = {
        output: 'Callback completed',
        metadata: {
          functionToolCalls,
          completedTargetResponses,
          note: 'ordinary conversation metadata',
        },
      };
      const histories: unknown[] = [];
      const provider: ApiProvider = {
        id: () => 'retained-call-history',
        config: {
          tools: [
            {
              type: 'function',
              function: {
                name: 'lookup',
                parameters: {
                  type: 'object',
                  properties: { query: { type: 'string' } },
                  required: ['query'],
                },
              },
            },
          ],
        },
        callApi: vi.fn().mockImplementation(async (_prompt, context) => {
          histories.push(structuredClone(context.vars._conversation));
          return response;
        }),
      };
      const env = {
        PROMPTFOO_STRIP_RESPONSE_OUTPUT: String(strip),
        PROMPTFOO_STRIP_TEST_VARS: 'false',
        PROMPTFOO_STRIP_PROMPT_TEXT: 'false',
      };
      const suite: TestSuite = {
        providers: [provider],
        prompts: [toPrompt(`{{ step }} ${historyTemplate}`)],
        tests: ['first', 'second'].map((step) => ({
          vars: { step },
          assert: [{ type: 'is-valid-openai-tools-call' }],
        })),
      };
      const restoreEnv = mockProcessEnv(env);
      try {
        const record = await Eval.create({ env, outputPath }, suite.prompts, { id: randomUUID() });
        await evaluate(suite, record, { maxConcurrency: 1 });
        const reloaded = await Eval.findById(record.id);
        const summary = await reloaded!.toEvaluateSummary();
        const artifactText = fs.readFileSync(outputPath, 'utf8');
        const artifactRows = artifactText
          .split(/\r?\n/)
          .filter(Boolean)
          .map((line) => JSON.parse(line));

        expect(summary.stats.successes).toBe(2);
        expect(summary.stats.failures).toBe(0);
        expect(artifactRows).toHaveLength(2);
        expect(artifactRows.every((row) => row.success && row.score === 1)).toBe(true);
        expect(histories[0]).toEqual([]);
        expect(histories[1]).toEqual([
          expect.objectContaining({
            output: 'Callback completed',
            metadata: { note: 'ordinary conversation metadata' },
          }),
        ]);
        expect(JSON.stringify(histories)).not.toContain('private-history-arguments');
        const secondPrompt = vi.mocked(provider.callApi).mock.calls[1][0];
        expect(secondPrompt).not.toContain('private-history-arguments');
        if (historyTemplate.includes('dump')) {
          expect(secondPrompt).toContain('ordinary conversation metadata');
        }
        for (const rows of [summary.results, artifactRows]) {
          expect(rows[0].response?.metadata?.note).toBe('ordinary conversation metadata');
          expect(rows[0].response?.metadata?.functionToolCalls).toEqual(
            strip ? undefined : functionToolCalls,
          );
          expect(
            rows[0].response?.metadata?.completedTargetResponses[0].response.metadata
              .functionToolCalls,
          ).toEqual(strip ? undefined : functionToolCalls);
        }
        if (strip) {
          expect(JSON.stringify(summary)).not.toContain('private-history-arguments');
          expect(artifactText).not.toContain('private-history-arguments');
        } else {
          expect(JSON.stringify(summary)).toContain('private-history-arguments');
          expect(artifactText).toContain('private-history-arguments');
        }
        expect(response.metadata).toEqual({
          functionToolCalls,
          completedTargetResponses,
          note: 'ordinary conversation metadata',
        });
      } finally {
        restoreEnv();
        fs.rmSync(outputPath, { force: true });
      }
    },
  );

  it('evaluate with _conversation variable', async () => {
    const mockApiProvider: ApiProvider = {
      id: vi.fn().mockReturnValue('test-provider'),
      callApi: vi.fn().mockImplementation((prompt) =>
        Promise.resolve({
          output: prompt,
          tokenUsage: { total: 10, prompt: 5, completion: 5, cached: 0, numRequests: 1 },
        }),
      ),
    };

    const testSuite: TestSuite = {
      providers: [mockApiProvider],
      prompts: [toPrompt('{{ var1 }} {{ _conversation[0].output }}')],
      tests: [
        {
          vars: { var1: 'First run' },
        },
        {
          vars: { var1: 'Second run' },
        },
      ],
    };
    const evalRecord = await Eval.create({}, testSuite.prompts, { id: randomUUID() });
    await evaluate(testSuite, evalRecord, {});
    const summary = await evalRecord.toEvaluateSummary();

    expect(mockApiProvider.callApi).toHaveBeenCalledTimes(2);
    expect(summary.stats.successes).toBe(2);
    expect(summary.stats.failures).toBe(0);
    expect(summary.results[0].response?.output).toBe('First run ');
    expect(summary.results[1].response?.output).toBe('Second run First run ');
  });

  it('should maintain separate conversation histories based on metadata.conversationId', async () => {
    const mockApiProvider = {
      id: () => 'test-provider',
      callApi: vi.fn().mockImplementation((_prompt) => createTestOutput()),
    };

    const testSuite: TestSuite = {
      providers: [mockApiProvider],
      prompts: [
        {
          raw: '{% for completion in _conversation %}User: {{ completion.input }}\nAssistant: {{ completion.output }}\n{% endfor %}User: {{ question }}',
          label: 'Conversation test',
        },
      ],
      tests: [
        // First conversation
        {
          vars: { question: 'Question 1A' },
          metadata: { conversationId: 'conversation1' },
        },
        {
          vars: { question: 'Question 1B' },
          metadata: { conversationId: 'conversation1' },
        },
        // Second conversation
        {
          vars: { question: 'Question 2A' },
          metadata: { conversationId: 'conversation2' },
        },
        {
          vars: { question: 'Question 2B' },
          metadata: { conversationId: 'conversation2' },
        },
      ],
    };

    const evalRecord = await Eval.create({}, testSuite.prompts, { id: randomUUID() });
    await evaluate(testSuite, evalRecord, {});

    // Check that the API was called with the correct prompts
    expect(mockApiProvider.callApi).toHaveBeenCalledTimes(4);

    // First conversation, first question
    expect(mockApiProvider.callApi).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining('User: Question 1A'),
      expect.anything(),
      expect.any(Object),
    );

    // First conversation, second question (should include history)
    expect(mockApiProvider.callApi).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining('User: Question 1A\nAssistant: Test output\nUser: Question 1B'),
      expect.anything(),
      expect.any(Object),
    );

    // Second conversation, first question (should NOT include first conversation)
    expect(mockApiProvider.callApi).toHaveBeenNthCalledWith(
      3,
      expect.stringContaining('User: Question 2A'),
      expect.anything(),
      expect.any(Object),
    );

    // Second conversation, second question (should only include second conversation history)
    expect(mockApiProvider.callApi).toHaveBeenNthCalledWith(
      4,
      expect.stringContaining('User: Question 2A\nAssistant: Test output\nUser: Question 2B'),
      expect.anything(),
      expect.any(Object),
    );
  });

  it('should include sessionId in metadata for afterEach hook', async () => {
    const mockApiProvider = {
      id: () => 'test-provider',
      callApi: vi.fn().mockResolvedValue({
        output: 'Test output',
        sessionId: 'test-session-123',
      }),
    };

    const mockExtension = 'file://test-extension.js';
    let capturedContext: any;

    const mockedRunExtensionHook = vi.mocked(runExtensionHook);
    mockedRunExtensionHook.mockImplementation(async (_extensions, hookName, context) => {
      if (hookName === 'afterEach') {
        capturedContext = context;
      }
      return context;
    });

    const testSuite: TestSuite = {
      providers: [mockApiProvider],
      prompts: [toPrompt('Test prompt')],
      tests: [
        {
          vars: { var1: 'value1' },
        },
      ],
      extensions: [mockExtension],
    };

    const evalRecord = await Eval.create({}, testSuite.prompts, { id: randomUUID() });
    await evaluate(testSuite, evalRecord, {});

    expect(capturedContext).toBeDefined();
    expect(capturedContext.result.metadata.sessionId).toBe('test-session-123');
  });

  it('should include sessionIds array from test metadata for iterative providers', async () => {
    const mockApiProvider = {
      id: () => 'test-provider',
      callApi: vi.fn().mockResolvedValue(createTestOutput()),
    };

    const mockExtension = 'file://test-extension.js';
    let capturedContext: any;

    const mockedRunExtensionHook = vi.mocked(runExtensionHook);
    mockedRunExtensionHook.mockImplementation(async (_extensions, hookName, context) => {
      if (hookName === 'afterEach') {
        capturedContext = context;
      }
      return context;
    });

    const testSuite: TestSuite = {
      providers: [mockApiProvider],
      prompts: [toPrompt('Test prompt')],
      tests: [
        {
          vars: { var1: 'value1' },
          metadata: {
            sessionIds: ['iter-session-1', 'iter-session-2', 'iter-session-3'],
          },
        },
      ],
      extensions: [mockExtension],
    };

    const evalRecord = await Eval.create({}, testSuite.prompts, { id: randomUUID() });
    await evaluate(testSuite, evalRecord, {});

    expect(capturedContext).toBeDefined();
    expect(capturedContext.result.metadata.sessionIds).toEqual([
      'iter-session-1',
      'iter-session-2',
      'iter-session-3',
    ]);
    expect(capturedContext.result.metadata.sessionId).toBeUndefined();
  });

  it.each([true, false])('retains afterEach results (persisted: %s)', async (persisted) => {
    const mockExtension = 'file://test-extension.js:afterEach';

    const mockedRunExtensionHook = vi.mocked(runExtensionHook);
    mockedRunExtensionHook.mockImplementation(async (_extensions, hookName, context) => {
      if (hookName === 'afterEach') {
        const ctx = context as { test: any; result: any };
        return {
          ...ctx,
          result: {
            ...ctx.result,
            namedScores: {
              ...ctx.result.namedScores,
              hook_metric: 42,
            },
            metadata: {
              ...ctx.result.metadata,
              hook_key: 'hook_value',
            },
            response: {
              ...ctx.result.response,
              metadata: {
                ...ctx.result.response?.metadata,
                session_url: 'https://example.com/session/123',
              },
            },
          },
        };
      }
      return context;
    });

    const testSuite: TestSuite = {
      providers: [mockApiProvider],
      prompts: [toPrompt('Test prompt')],
      tests: [createEqualityTest()],
      extensions: [mockExtension],
    };

    const evalRecord = persisted
      ? await Eval.create({}, testSuite.prompts, { id: randomUUID() })
      : new Eval({});
    await evaluate(testSuite, evalRecord, {});
    const summary = (await evalRecord.toEvaluateSummary()) as EvaluateSummaryV3;

    // Verify hook's namedScores flowed into prompt metrics
    expect(summary.prompts[0].metrics?.namedScores).toHaveProperty('hook_metric', 42);

    // Verify hook's metadata and namedScores are in the result
    const result = summary.results[0];
    expect(result.metadata).toHaveProperty('hook_key', 'hook_value');
    expect(result.namedScores).toHaveProperty('hook_metric', 42);
    expect(result.response?.metadata).toHaveProperty(
      'session_url',
      'https://example.com/session/123',
    );
  });

  it('should persist row without hook modifications when afterEach hook throws', async () => {
    const mockExtension = 'file://test-extension.js:afterEach';

    const mockedRunExtensionHook = vi.mocked(runExtensionHook);
    mockedRunExtensionHook.mockImplementation(async (_extensions, hookName, _context) => {
      if (hookName === 'afterEach') {
        throw new Error('Hook exploded');
      }
      return _context;
    });

    const testSuite: TestSuite = {
      providers: [mockApiProvider],
      prompts: [toPrompt('Test prompt')],
      tests: [createEqualityTest()],
      extensions: [mockExtension],
    };

    const evalRecord = await Eval.create({}, testSuite.prompts, { id: randomUUID() });
    await evaluate(testSuite, evalRecord, {});
    const summary = (await evalRecord.toEvaluateSummary()) as EvaluateSummaryV3;

    // Row should still be persisted despite hook failure
    expect(summary.results).toHaveLength(1);
    expect(summary.results[0].success).toBe(true);
    expect(summary.stats.successes).toBe(1);
  });

  it.each(
    ['functionToolCalls', 'completedTargetResponses'].flatMap((field) =>
      [
        'provider-removed',
        'provider-replaced',
        'test-owned',
        'hook-owned',
        'hook-mutated',
        'hook-owned-retained',
        'hook-roundtrip',
      ].flatMap((ownership) =>
        [false, true].flatMap((persisted) =>
          [false, true].map((strip) => ({ field, ownership, persisted, strip })),
        ),
      ),
    ),
  )(
    'reconciles retained $field after real hooks ($ownership, persisted: $persisted, strip: $strip)',
    async ({ field, ownership, persisted, strip }) => {
      const outputPath = path.join(os.tmpdir(), `promptfoo-hook-metadata-${randomUUID()}.jsonl`);
      const functionToolCalls = [
        {
          type: 'function',
          function: { name: 'lookup', arguments: '{"query":"private-hook-arguments"}' },
        },
      ];
      const replacementCalls = [
        { type: 'function', function: { name: 'lookup', arguments: '{"query":"public"}' } },
      ];
      const snapshot = (calls: typeof functionToolCalls) => [
        {
          prompt: 'Target prompt',
          response: { output: 'Callback completed', metadata: { functionToolCalls: calls } },
        },
      ];
      const providerValue =
        field === 'functionToolCalls' ? functionToolCalls : snapshot(functionToolCalls);
      const replacementValue =
        field === 'functionToolCalls' ? replacementCalls : snapshot(replacementCalls);
      const hookCalls = ['intentional hook metadata'];
      const retainsProvider = ['hook-owned-retained', 'hook-roundtrip'].includes(ownership);
      const testMetadata = {
        note: 'intentional test metadata',
        ...(ownership === 'test-owned' && { [field]: providerValue }),
      };
      const provider: ApiProvider = {
        id: () => 'hook-metadata-provider',
        callApi: vi.fn().mockResolvedValue({
          output: 'Callback completed',
          metadata: { [field]: providerValue },
        }),
      };
      const actualHelpers = await vi.importActual<typeof import('../../src/evaluatorHelpers')>(
        '../../src/evaluatorHelpers',
      );
      vi.mocked(runExtensionHook).mockImplementation(actualHelpers.runExtensionHook);
      vi.mocked(transform).mockImplementationOnce(async (_code, input) => {
        const context = input as AfterEachExtensionHookContext;
        if (ownership === 'hook-roundtrip') {
          return JSON.parse(JSON.stringify(context));
        }
        if (ownership === 'hook-owned-retained') {
          context.result.metadata = { ...context.result.metadata, [field]: hookCalls };
          return context;
        }
        // Returned metadata is shallow-merged by the real runner. Replacing it in place
        // exercises the hook path that removes the provider's original metadata.
        context.result.response!.metadata = {
          hook_note: 'ordinary hook metadata',
          ...(ownership === 'provider-replaced' && { [field]: replacementValue }),
        };
        if (ownership === 'hook-owned') {
          context.result.metadata = { ...context.result.metadata, [field]: hookCalls };
        } else if (ownership === 'hook-mutated') {
          const retainedCalls =
            field === 'functionToolCalls'
              ? context.result.metadata!.functionToolCalls
              : context.result.metadata!.completedTargetResponses[0].response.metadata
                  .functionToolCalls;
          retainedCalls[0].function.arguments = replacementCalls[0].function.arguments;
        }
        return context;
      });
      const suite: TestSuite = {
        providers: [provider],
        prompts: [toPrompt('Test prompt')],
        tests: [{ metadata: testMetadata }],
        extensions: ['file://hooks.js:afterEach'],
      };
      const env = { PROMPTFOO_STRIP_RESPONSE_OUTPUT: String(strip) };
      const restoreEnv = mockProcessEnv(env);
      try {
        const record = persisted
          ? await Eval.create({ env, outputPath }, suite.prompts, { id: randomUUID() })
          : new Eval({ env, outputPath });
        await evaluate(suite, record, {});
        const loaded = persisted ? await Eval.findById(record.id) : record;
        const summary = await loaded!.toEvaluateSummary();
        const artifactText = fs.readFileSync(outputPath, 'utf8');
        const artifactRows = artifactText
          .split(/\r?\n/)
          .filter(Boolean)
          .map((line) => JSON.parse(line));
        const expectedValues: Record<string, unknown> = {
          'test-owned': providerValue,
          'hook-owned': hookCalls,
          'provider-replaced': replacementValue,
          'hook-mutated': replacementValue,
          'hook-owned-retained': hookCalls,
          'hook-roundtrip': providerValue,
        };
        const expectedCalls = expectedValues[ownership];
        const strippedValue =
          field === 'functionToolCalls'
            ? undefined
            : [
                {
                  prompt: 'Target prompt',
                  response: { output: 'Callback completed', metadata: {} },
                },
              ];
        const projectedCalls =
          strip && (ownership === 'provider-replaced' || ownership === 'hook-roundtrip')
            ? strippedValue
            : expectedCalls;
        const responseValue = retainsProvider ? providerValue : replacementValue;
        const projectedResponseValue = strip ? strippedValue : responseValue;

        expect(summary.stats.successes).toBe(1);
        expect(artifactRows).toHaveLength(1);
        expect(loaded!.results[0].metadata[field]).toEqual(expectedCalls);
        for (const result of [summary.results[0], artifactRows[0]]) {
          expect(result).toMatchObject({ success: true, score: 1 });
          expect(result.metadata?.[field]).toEqual(projectedCalls);
          expect(result.metadata?.note).toBe('intentional test metadata');
          expect(result.testCase.metadata).toEqual(testMetadata);
          expect(result.response?.metadata).toEqual({
            ...(!retainsProvider && { hook_note: 'ordinary hook metadata' }),
            ...((ownership === 'provider-replaced' || retainsProvider) &&
              projectedResponseValue !== undefined && { [field]: projectedResponseValue }),
          });
          expect(result.response?.output).toBe(strip ? '[output stripped]' : 'Callback completed');
        }
        const retainsPrivateArguments = ownership === 'test-owned' || (!strip && retainsProvider);
        expect(JSON.stringify(summary).includes('private-hook-arguments')).toBe(
          retainsPrivateArguments,
        );
        expect(artifactText.includes('private-hook-arguments')).toBe(retainsPrivateArguments);
      } finally {
        restoreEnv();
        fs.rmSync(outputPath, { force: true });
      }
    },
  );

  it.each(
    ['image/png', 'audio/wav'].flatMap((media) =>
      [false, true].flatMap((strip) =>
        ['unchanged', 'clone', 'json', 'hook-owned'].map((ownership) => ({
          media,
          strip,
          ownership,
        })),
      ),
    ),
  )(
    'keeps copied snapshot ownership after evaluator media extraction ($media, $ownership, strip: $strip)',
    async ({ media, ownership, strip }) => {
      const outputPath = path.join(os.tmpdir(), `promptfoo-media-ownership-${randomUUID()}.jsonl`);
      const functionToolCalls = [
        {
          type: 'function',
          function: { name: 'lookup', arguments: '{"query":"private-normal-media-arguments"}' },
        },
      ];
      const response = {
        output: 'Callback completed',
        metadata: {
          functionToolCalls,
          completedTargetResponses: [
            {
              prompt: 'Target prompt',
              response: {
                output: `data:${media};base64,${Buffer.alloc(2048, 0x61).toString('base64')}`,
                metadata: { functionToolCalls },
              },
            },
          ],
        },
      };
      const original = structuredClone(response);
      const provider: ApiProvider = {
        id: () => 'media-ownership-provider',
        config: {
          tools: [
            {
              type: 'function',
              function: {
                name: 'lookup',
                parameters: {
                  type: 'object',
                  properties: { query: { type: 'string' } },
                  required: ['query'],
                },
              },
            },
          ],
        },
        callApi: vi.fn().mockResolvedValue(response),
      };
      const actualHelpers = await vi.importActual<typeof import('../../src/evaluatorHelpers')>(
        '../../src/evaluatorHelpers',
      );
      vi.mocked(runExtensionHook).mockImplementation(actualHelpers.runExtensionHook);
      let hookCompletions = 0;
      vi.mocked(transform).mockImplementationOnce(async (_code, input) => {
        const context = input as AfterEachExtensionHookContext;
        if (ownership === 'clone') {
          const cloned = structuredClone(context);
          hookCompletions++;
          return cloned;
        }
        if (ownership === 'json') {
          const cloned = JSON.parse(JSON.stringify(context));
          hookCompletions++;
          return cloned;
        }
        if (ownership === 'hook-owned') {
          context.result.metadata!.completedTargetResponses = [
            { response: { metadata: { functionToolCalls: ['intentional hook calls'] } } },
          ];
        }
        hookCompletions++;
        return context;
      });
      const suite: TestSuite = {
        providers: [provider],
        prompts: [toPrompt('Test prompt')],
        tests: [{ assert: [{ type: 'is-valid-openai-tools-call' }] }],
        extensions: ['file://hooks.js:afterEach'],
      };
      const env = { PROMPTFOO_STRIP_RESPONSE_OUTPUT: String(strip) };
      const restoreEnv = mockProcessEnv(env);
      try {
        const record = await Eval.create({ env, outputPath }, suite.prompts, { id: randomUUID() });
        await evaluate(suite, record, {});
        const loaded = await Eval.findById(record.id);
        const summary = await loaded!.toEvaluateSummary();
        const artifactText = fs.readFileSync(outputPath, 'utf8');
        const rows = artifactText
          .trim()
          .split(/\r?\n/)
          .map((line) => JSON.parse(line));
        expect(summary.stats.successes).toBe(1);
        expect(hookCompletions).toBe(1);
        expect(loaded!.results[0].response?.metadata?.functionToolCalls).toEqual(functionToolCalls);
        expect(rows).toHaveLength(1);
        for (const result of [summary.results[0], rows[0]]) {
          expect(result).toMatchObject({ success: true, score: 1 });
          expect(JSON.stringify(result).includes('private-normal-media-arguments')).toBe(!strip);
          if (ownership === 'hook-owned') {
            expect(
              result.metadata?.completedTargetResponses[0].response.metadata.functionToolCalls,
            ).toEqual(['intentional hook calls']);
          }
        }
        expect(artifactText.includes('private-normal-media-arguments')).toBe(!strip);
        expect(response).toEqual(original);
      } finally {
        restoreEnv();
        fs.rmSync(outputPath, { force: true });
      }
    },
  );

  it('drops stale provider headers when afterEach replaces response metadata', async () => {
    const outputPath = path.join(os.tmpdir(), `promptfoo-evaluator-${randomUUID()}.jsonl`);
    const mockExtension = 'file://test-extension.js:afterEach';
    const provider: ApiProvider = {
      id: vi.fn().mockReturnValue('metadata-provider'),
      callApi: vi.fn().mockResolvedValue({
        output: 'Test output',
        metadata: {
          headers: {
            authorization: 'Bearer provider-secret',
            'x-safe-debug': 'provider-debug',
          },
        },
        tokenUsage: { total: 10, prompt: 5, completion: 5, cached: 0, numRequests: 1 },
      }),
    };

    vi.mocked(runExtensionHook).mockImplementation(async (_extensions, hookName, context) => {
      if (hookName !== 'afterEach') {
        return context;
      }
      const ctx = context as { test: any; result: any };
      return {
        ...ctx,
        result: {
          ...ctx.result,
          response: {
            ...ctx.result.response,
            metadata: {
              hook_key: 'hook_value',
            },
          },
        },
      };
    });

    const testSuite: TestSuite = {
      providers: [provider],
      prompts: [toPrompt('Test prompt')],
      tests: [{}],
      extensions: [mockExtension],
    };

    try {
      const evalRecord = await Eval.create({ outputPath }, testSuite.prompts, {
        id: randomUUID(),
      });
      await evaluate(testSuite, evalRecord, {});
      const summary = (await evalRecord.toEvaluateSummary()) as EvaluateSummaryV3;
      const [result] = summary.results;
      const [artifactResult] = fs
        .readFileSync(outputPath, 'utf8')
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => JSON.parse(line));

      // The hook replaced response.metadata, so the legacy top-level metadata.headers copied
      // from the original transport is stale and must be dropped (not persisted).
      expect(result.metadata?.headers).toBeUndefined();
      expect(result.response?.metadata).toEqual({ hook_key: 'hook_value' });
      expect(artifactResult.metadata.headers).toBeUndefined();
      expect(artifactResult.response.metadata).toEqual({ hook_key: 'hook_value' });
      expect(JSON.stringify({ artifactResult, result })).not.toContain('provider-secret');
    } finally {
      fs.rmSync(outputPath, { force: true });
    }
  });
});
