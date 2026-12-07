import { createTokenOutput } from '../factories/literalFixtures';

import './setup';

import { randomUUID } from 'crypto';

import { expect, it, vi } from 'vitest';
import cliState from '../../src/cliState';
import { evaluate } from '../../src/evaluator';
import Eval from '../../src/models/eval';
import { generateIdFromPrompt } from '../../src/models/prompt';
import { loadApiProvider } from '../../src/providers';
import { WebSocketProvider } from '../../src/providers/websocket';
import { type ApiProvider, type Prompt, type TestSuite } from '../../src/types/index';
import { createPromptMetrics } from '../factories/eval';
import {
  createMockProvider,
  createProviderResponse,
  createTokenUsage,
} from '../factories/provider';
import { mockApiProvider, toPrompt } from './helpers';
import { describeEvaluator } from './lifecycle';

const createVariableTest = () => ({
  vars: { var1: 'value1', var2: 'value2' },
});
function duplicateProvider(id: string, output: string, label?: string): ApiProvider {
  return createMockProvider({ id, label, response: createProviderResponse({ output }) });
}

describeEvaluator('evaluator prompt and provider routing', () => {
  it.each<{
    name: string;
    map: NonNullable<TestSuite['providerPromptMap']>;
    expected: string[];
  }>([
    {
      name: 'unrelated map falls back to instance',
      map: { other: ['second'] },
      expected: ['first'],
    },
    { name: 'ID fallback', map: { 'stable-id': ['second'] }, expected: ['second'] },
    {
      name: 'label precedence',
      map: { named: ['first'], 'stable-id': ['second'] },
      expected: ['first'],
    },
    { name: 'empty label override', map: { named: [], 'stable-id': ['second'] }, expected: [] },
    { name: 'empty ID override', map: { 'stable-id': [] }, expected: [] },
  ])('honors explicit overrides for labeled providers: $name', async ({ map, expected }) => {
    const provider = createMockProvider({ id: 'stable-id', label: 'named', prompts: ['first'] });
    const testSuite: TestSuite = {
      providers: [provider],
      prompts: [toPrompt('first'), toPrompt('second')],
      providerPromptMap: map,
      tests: [{ vars: {} }],
    };
    const evalRecord = await Eval.create({}, testSuite.prompts, { id: randomUUID() });

    await evaluate(testSuite, evalRecord, {});

    const summary = await evalRecord.toEvaluateSummary();
    expect(summary.results.map((result) => result.prompt.label)).toEqual(expected);
    expect(provider.callApi).toHaveBeenCalledTimes(expected.length);
    expect(provider.prompts).toEqual(['first']);
  });

  it('evaluate with providerPromptMap', async () => {
    const testSuite: TestSuite = {
      providers: [mockApiProvider],
      prompts: [toPrompt('Test prompt 1'), toPrompt('Test prompt 2')],
      providerPromptMap: {
        'test-provider': ['Test prompt 1'],
      },
      tests: [createVariableTest()],
    };
    const evalRecord = await Eval.create({}, testSuite.prompts, { id: randomUUID() });
    await evaluate(testSuite, evalRecord, {});
    const summary = await evalRecord.toEvaluateSummary();

    expect(mockApiProvider.callApi).toHaveBeenCalledTimes(1);
    expect(summary.stats.successes).toBe(1);
    expect(summary.stats.failures).toBe(0);
    expect(summary.stats.tokenUsage).toEqual({
      total: 10,
      prompt: 5,
      completion: 5,
      cached: 0,
      numRequests: 1,
      completionDetails: {
        reasoning: 0,
        acceptedPrediction: 0,
        rejectedPrediction: 0,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
      },
      assertions: {
        total: 0,
        prompt: 0,
        completion: 0,
        cached: 0,
        numRequests: 0,
        completionDetails: {
          reasoning: 0,
          acceptedPrediction: 0,
          rejectedPrediction: 0,
          cacheReadInputTokens: 0,
          cacheCreationInputTokens: 0,
        },
      },
    });
    expect(summary.results[0].prompt.raw).toBe('Test prompt 1');
    expect(summary.results[0].prompt.label).toBe('Test prompt 1');
    expect(summary.results[0].response?.output).toBe('Test output');
  });

  it('evaluate with allowed prompts filtering', async () => {
    const mockApiProvider: ApiProvider = {
      id: vi.fn().mockReturnValue('test-provider'),
      callApi: vi.fn().mockResolvedValue({
        output: 'Test output',
        tokenUsage: { total: 10, prompt: 5, completion: 5, cached: 0, numRequests: 1 },
      }),
    };

    const testSuite: TestSuite = {
      providers: [mockApiProvider],
      prompts: [
        { raw: 'Test prompt 1', label: 'prompt1' },
        { raw: 'Test prompt 2', label: 'prompt2' },
        { raw: 'Test prompt 3', label: 'group1:prompt3' },
      ],
      providerPromptMap: {
        'test-provider': ['prompt1', 'group1'],
      },
      tests: [createVariableTest()],
    };
    const evalRecord = await Eval.create({}, testSuite.prompts, { id: randomUUID() });
    await evaluate(testSuite, evalRecord, {});
    const summary = await evalRecord.toEvaluateSummary();

    expect(mockApiProvider.callApi).toHaveBeenCalledTimes(2);
    expect(summary).toMatchObject({
      stats: {
        successes: 2,
        failures: 0,
      },
      results: [{ prompt: { label: 'prompt1' } }, { prompt: { label: 'group1:prompt3' } }],
    });
  });

  it('evaluate with labeled and unlabeled providers and providerPromptMap', async () => {
    const mockLabeledProvider: ApiProvider = {
      id: () => 'labeled-provider-id',
      label: 'Labeled Provider',
      callApi: vi.fn().mockResolvedValue({
        output: 'Labeled Provider Output',
        tokenUsage: { total: 10, prompt: 5, completion: 5, cached: 0, numRequests: 1 },
      }),
    };

    const mockUnlabeledProvider: ApiProvider = {
      id: () => 'unlabeled-provider-id',
      callApi: vi.fn().mockResolvedValue({
        output: 'Unlabeled Provider Output',
        tokenUsage: { total: 10, prompt: 5, completion: 5, cached: 0, numRequests: 1 },
      }),
    };

    const testSuite: TestSuite = {
      providers: [mockLabeledProvider, mockUnlabeledProvider],
      prompts: [
        {
          raw: 'Prompt 1',
          label: 'prompt1',
        },
        {
          raw: 'Prompt 2',
          label: 'prompt2',
        },
      ],
      providerPromptMap: {
        'Labeled Provider': ['prompt1'],
        'unlabeled-provider-id': ['prompt2'],
      },
    };
    const evalRecord = await Eval.create({}, testSuite.prompts, { id: randomUUID() });
    await evaluate(testSuite, evalRecord, {});
    const summary = await evalRecord.toEvaluateSummary();
    expect(summary).toMatchObject({
      stats: expect.objectContaining({
        successes: 2,
        failures: 0,
      }),
      results: [
        expect.objectContaining({
          provider: expect.objectContaining({
            id: 'labeled-provider-id',
            label: 'Labeled Provider',
          }),
          response: expect.objectContaining({
            output: 'Labeled Provider Output',
          }),
        }),
        expect.objectContaining({
          provider: expect.objectContaining({
            id: 'unlabeled-provider-id',
            label: undefined,
          }),
          response: expect.objectContaining({
            output: 'Unlabeled Provider Output',
          }),
        }),
      ],
    });
    expect(evalRecord.prompts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          provider: 'Labeled Provider',
        }),
        expect.objectContaining({
          provider: 'unlabeled-provider-id',
        }),
      ]),
    );

    expect(mockLabeledProvider.callApi).toHaveBeenCalledTimes(1);
    expect(mockUnlabeledProvider.callApi).toHaveBeenCalledTimes(1);
  });

  it('keeps duplicate provider ids in separate prompt columns', async () => {
    const firstProvider = duplicateProvider('duplicate-provider', 'First provider output');
    const secondProvider = duplicateProvider('duplicate-provider', 'Second provider output');

    const testSuite: TestSuite = {
      providers: [firstProvider, secondProvider],
      prompts: [toPrompt('Test prompt')],
      tests: [{ vars: { input: 'value' } }],
    };

    const evalRecord = await Eval.create({}, testSuite.prompts, { id: randomUUID() });
    await evaluate(testSuite, evalRecord, {});

    const table = await evalRecord.getTable();

    expect(firstProvider.callApi).toHaveBeenCalledTimes(1);
    expect(secondProvider.callApi).toHaveBeenCalledTimes(1);
    expect(table.head.prompts).toEqual([
      expect.objectContaining({ provider: 'duplicate-provider' }),
      expect.objectContaining({ provider: 'duplicate-provider' }),
    ]);
    expect(table.body[0].outputs).toMatchObject([
      { text: 'First provider output', provider: 'duplicate-provider' },
      { text: 'Second provider output', provider: 'duplicate-provider' },
    ]);
    // Each column accumulates only its own provider's metrics.
    expect(table.head.prompts.map((prompt) => prompt.metrics?.tokenUsage?.numRequests)).toEqual([
      1, 1,
    ]);
  });

  it('keeps providers that share a label in separate prompt columns', async () => {
    const firstProvider = duplicateProvider('provider-1', 'First provider output', 'shared-label');
    const secondProvider = duplicateProvider(
      'provider-2',
      'Second provider output',
      'shared-label',
    );

    const testSuite: TestSuite = {
      providers: [firstProvider, secondProvider],
      prompts: [toPrompt('Test prompt')],
      tests: [{ vars: { input: 'value' } }],
    };

    const evalRecord = await Eval.create({}, testSuite.prompts, { id: randomUUID() });
    await evaluate(testSuite, evalRecord, {});

    const table = await evalRecord.getTable();

    expect(table.body[0].outputs).toMatchObject([
      { text: 'First provider output', provider: 'shared-label' },
      { text: 'Second provider output', provider: 'shared-label' },
    ]);
  });

  it.each([
    {
      description: 'duplicate provider ids',
      firstId: 'duplicate-provider',
      secondId: 'duplicate-provider',
    },
    {
      description: 'shared provider labels',
      firstId: 'provider-1',
      secondId: 'provider-2',
      label: 'shared-label',
    },
    {
      description: 'duplicate provider ids with an explicit conversation id',
      firstId: 'duplicate-provider',
      secondId: 'duplicate-provider',
      conversationId: 'shared-conversation',
    },
  ])(
    'isolates conversation histories for $description',
    async ({ firstId, secondId, label, conversationId }) => {
      const firstProvider = duplicateProvider(firstId, 'First provider output', label);
      const secondProvider = duplicateProvider(secondId, 'Second provider output', label);
      const metadata = conversationId ? { conversationId } : undefined;

      const testSuite: TestSuite = {
        providers: [firstProvider, secondProvider],
        prompts: [
          toPrompt(
            '{% if _conversation.length %}prior={{ _conversation[0].output }} {% endif %}now={{ input }}',
          ),
        ],
        tests: [
          { vars: { input: 'first' }, metadata },
          { vars: { input: 'second' }, metadata },
        ],
      };

      const evalRecord = await Eval.create({}, testSuite.prompts, { id: randomUUID() });
      await evaluate(testSuite, evalRecord, {});

      expect(firstProvider.callApi).toHaveBeenNthCalledWith(
        1,
        'now=first',
        expect.anything(),
        expect.any(Object),
      );
      expect(secondProvider.callApi).toHaveBeenNthCalledWith(
        1,
        'now=first',
        expect.anything(),
        expect.any(Object),
      );
      expect(firstProvider.callApi).toHaveBeenNthCalledWith(
        2,
        'prior=First provider output now=second',
        expect.anything(),
        expect.any(Object),
      );
      expect(secondProvider.callApi).toHaveBeenNthCalledWith(
        2,
        'prior=Second provider output now=second',
        expect.anything(),
        expect.any(Object),
      );
    },
  );

  it('isolates conversation histories for prompts that share a label', async () => {
    const provider = createMockProvider({
      id: 'test-provider',
      callApi: async (prompt) => createProviderResponse({ output: prompt }),
    });

    const testSuite: TestSuite = {
      providers: [provider],
      prompts: [
        {
          raw: 'first {% if _conversation.length %}prior={{ _conversation[0].output }} {% endif %}now={{ input }}',
          label: 'shared-prompt-label',
        },
        {
          raw: 'second {% if _conversation.length %}prior={{ _conversation[0].output }} {% endif %}now={{ input }}',
          label: 'shared-prompt-label',
        },
      ],
      tests: [{ vars: { input: 'one' } }, { vars: { input: 'two' } }],
    };

    const evalRecord = await Eval.create({}, testSuite.prompts, { id: randomUUID() });
    await evaluate(testSuite, evalRecord, {});

    expect(provider.callApi.mock.calls.map(([prompt]) => prompt)).toEqual([
      'first now=one',
      'second now=one',
      'first prior=first now=one now=two',
      'second prior=second now=one now=two',
    ]);
  });

  it('routes every prompt of every duplicate provider to its own column', async () => {
    const firstProvider = duplicateProvider('duplicate-provider', 'First provider output');
    const secondProvider = duplicateProvider('duplicate-provider', 'Second provider output');

    const testSuite: TestSuite = {
      providers: [firstProvider, secondProvider],
      prompts: [toPrompt('Test prompt 1'), toPrompt('Test prompt 2')],
      tests: [{ vars: { input: 'value' } }],
    };

    const evalRecord = await Eval.create({}, testSuite.prompts, { id: randomUUID() });
    await evaluate(testSuite, evalRecord, {});

    const table = await evalRecord.getTable();

    expect(firstProvider.callApi).toHaveBeenCalledTimes(2);
    expect(secondProvider.callApi).toHaveBeenCalledTimes(2);
    expect(table.head.prompts.map((prompt) => prompt.label)).toEqual([
      'Test prompt 1',
      'Test prompt 2',
      'Test prompt 1',
      'Test prompt 2',
    ]);
    expect(table.body[0].outputs.map((output) => output.text)).toEqual([
      'First provider output',
      'First provider output',
      'Second provider output',
      'Second provider output',
    ]);
  });

  it('routes prompts that share a prompt id to separate columns', async () => {
    // Prompt ids are derived from the label, so distinct prompts can collide.
    const firstPrompt: Prompt = { raw: 'First raw prompt', label: 'shared-prompt-label' };
    const secondPrompt: Prompt = { raw: 'Second raw prompt', label: 'shared-prompt-label' };
    const firstProvider = duplicateProvider('duplicate-provider', 'First provider output');
    const secondProvider = duplicateProvider('duplicate-provider', 'Second provider output');

    const testSuite: TestSuite = {
      providers: [firstProvider, secondProvider],
      prompts: [firstPrompt, secondPrompt],
      tests: [{ vars: { input: 'value' } }],
    };

    const evalRecord = await Eval.create({}, testSuite.prompts, { id: randomUUID() });
    await evaluate(testSuite, evalRecord, {});

    const table = await evalRecord.getTable();

    expect(table.head.prompts.map((prompt) => prompt.raw)).toEqual([
      'First raw prompt',
      'Second raw prompt',
      'First raw prompt',
      'Second raw prompt',
    ]);
    expect(table.body[0].outputs.map((output) => output.text)).toEqual([
      'First provider output',
      'First provider output',
      'Second provider output',
      'Second provider output',
    ]);
  });

  it('keeps column alignment for duplicate providers when a test filters providers', async () => {
    const firstProvider = duplicateProvider('provider-1', 'First provider output', 'shared-label');
    const secondProvider = duplicateProvider(
      'provider-2',
      'Second provider output',
      'shared-label',
    );

    const testSuite: TestSuite = {
      providers: [firstProvider, secondProvider],
      prompts: [toPrompt('Test prompt')],
      tests: [{ vars: { input: 'value' }, providers: ['provider-2'] }],
    };

    const evalRecord = await Eval.create({}, testSuite.prompts, { id: randomUUID() });
    await evaluate(testSuite, evalRecord, {});

    const table = await evalRecord.getTable();

    expect(firstProvider.callApi).not.toHaveBeenCalled();
    expect(secondProvider.callApi).toHaveBeenCalledTimes(1);
    // The filtered-out provider still owns column 0.
    expect(table.body[0].outputs[0]).toBeUndefined();
    expect(table.body[0].outputs[1]).toMatchObject({ text: 'Second provider output' });
  });

  it('keeps duplicate providers aligned when providerPromptMap filters prompts', async () => {
    const firstProvider = duplicateProvider('duplicate-provider', 'First provider output');
    const secondProvider = duplicateProvider('duplicate-provider', 'Second provider output');

    const testSuite: TestSuite = {
      providers: [firstProvider, secondProvider],
      prompts: [toPrompt('Test prompt 1'), toPrompt('Test prompt 2')],
      providerPromptMap: { 'duplicate-provider': ['Test prompt 2'] },
      tests: [{ vars: { input: 'value' } }],
    };

    const evalRecord = await Eval.create({}, testSuite.prompts, { id: randomUUID() });
    await evaluate(testSuite, evalRecord, {});

    const table = await evalRecord.getTable();

    expect(table.head.prompts.map((prompt) => prompt.label)).toEqual([
      'Test prompt 2',
      'Test prompt 2',
    ]);
    expect(table.body[0].outputs.map((output) => output.text)).toEqual([
      'First provider output',
      'Second provider output',
    ]);
  });

  it.each([false, true])(
    'preserves distinct metrics for duplicate columns (restore: %s)',
    async (restorePromptColumns) => {
      const firstProvider = duplicateProvider('duplicate-provider', 'First provider output');
      const secondProvider = duplicateProvider('duplicate-provider', 'Second provider output');
      const prompt = toPrompt('Test prompt');

      const testSuite: TestSuite = {
        providers: [firstProvider, secondProvider],
        prompts: [prompt],
        tests: [{ vars: { input: 'value' } }],
      };

      const evalRecord = await Eval.create({}, testSuite.prompts, { id: randomUUID() });
      // Saved columns retain both providers, even though their identities are equal.
      evalRecord.prompts = [firstProvider, secondProvider].map((_, index) => ({
        ...prompt,
        id: generateIdFromPrompt(prompt),
        provider: 'duplicate-provider',
        metrics: createPromptMetrics({
          testPassCount: 5 + index * 6,
          tokenUsage: createTokenUsage({ numRequests: 3 + index * 4 }),
        }),
      }));
      evalRecord.persisted = true;

      cliState.resume = true;
      await evaluate(testSuite, evalRecord, { restorePromptColumns });

      const table = await evalRecord.getTable();

      // Each column resumes from the stored totals and adds only its own result, rather
      // than both accumulating into one shared metrics object.
      expect(table.head.prompts.map((prompt) => prompt.metrics?.testPassCount)).toEqual([6, 12]);
      expect(table.head.prompts.map((prompt) => prompt.metrics?.tokenUsage?.numRequests)).toEqual([
        4, 8,
      ]);
    },
  );

  it.each([false, true])(
    'resumes redacted columns with live credentials and positional metrics (restore: %s)',
    async (restorePromptColumns) => {
      const provider = createMockProvider({ id: 'https://example.test/?api_key=target-fixture' });
      const prompts = [0, 1].map((temperature) => ({
        ...toPrompt('Test prompt'),
        config: { apiKey: 'prompt-fixture', temperature },
      }));
      const record = await Eval.create({}, prompts, {
        id: randomUUID(),
        completedPrompts: prompts.map((prompt, index) => ({
          ...prompt,
          id: generateIdFromPrompt(prompt),
          provider: provider.id(),
          metrics: createPromptMetrics({ testPassCount: index + 1 }),
        })),
      });
      const saved = (await Eval.findById(record.id))!;
      expect(JSON.stringify(saved.prompts)).not.toContain('-fixture');

      cliState.resume = true;
      await evaluate({ providers: [provider], prompts, tests: [{}] }, saved, {
        restorePromptColumns,
        maxConcurrency: 1,
      });

      expect(provider.callApi.mock.calls.map(([, context]) => context?.prompt.config)).toEqual(
        prompts.map((prompt) => prompt.config),
      );
      const reloaded = (await Eval.findById(record.id))!;
      expect(reloaded.prompts.map((prompt) => prompt.metrics?.testPassCount)).toEqual([2, 3]);
      expect(JSON.stringify(reloaded.prompts)).not.toContain('-fixture');
    },
  );

  it.each(['provider', 'prompt'])('rejects ambiguous redacted %s columns', async (kind) => {
    const providers = (kind === 'provider' ? ['first', 'second'] : ['first']).map((key) =>
      createMockProvider({ id: `https://example.test/?api_key=${key}` }),
    );
    const prompts = (kind === 'prompt' ? ['first', 'second'] : ['first']).map((apiKey) => ({
      ...toPrompt('same'),
      config: { apiKey },
    }));
    const record = await Eval.create({}, prompts, {
      id: randomUUID(),
      completedPrompts: providers.flatMap((provider) =>
        prompts.map((prompt) => ({ ...prompt, provider: provider.id() })),
      ),
    });
    const saved = (await Eval.findById(record.id))!;
    cliState.resume = true;

    await expect(
      evaluate({ providers, prompts, tests: [{}] }, saved, { restorePromptColumns: true }),
    ).rejects.toThrow(/ambiguous after redaction/);
    for (const provider of providers) {
      expect(provider.callApi).not.toHaveBeenCalled();
    }
  });

  it('evaluate with test-level providers filter', async () => {
    const mockProvider1: ApiProvider = {
      id: () => 'provider-1',
      label: 'fast-model',
      callApi: vi.fn().mockResolvedValue({
        output: 'Fast Output',
        tokenUsage: { total: 5, prompt: 2, completion: 3, cached: 0, numRequests: 1 },
      }),
    };

    const mockProvider2: ApiProvider = {
      id: () => 'provider-2',
      label: 'smart-model',
      callApi: vi.fn().mockResolvedValue({
        output: 'Smart Output',
        tokenUsage: { total: 10, prompt: 5, completion: 5, cached: 0, numRequests: 1 },
      }),
    };

    const testSuite: TestSuite = {
      providers: [mockProvider1, mockProvider2],
      prompts: [{ raw: 'Test prompt', label: 'prompt1' }],
      tests: [
        {
          description: 'fast test',
          vars: { input: 'simple' },
          providers: ['fast-model'], // Only run on fast-model
        },
        {
          description: 'smart test',
          vars: { input: 'complex' },
          providers: ['smart-model'], // Only run on smart-model
        },
        {
          description: 'all providers test',
          vars: { input: 'general' },
          // No providers filter - runs on both
        },
      ],
    };

    const evalRecord = await Eval.create({}, testSuite.prompts, { id: randomUUID() });
    await evaluate(testSuite, evalRecord, {});
    const summary = await evalRecord.toEvaluateSummary();

    // 1 test on fast-model + 1 test on smart-model + 2 tests (1 on each provider) = 4 total
    expect(summary.stats.successes).toBe(4);
    expect(mockProvider1.callApi).toHaveBeenCalledTimes(2); // fast test + all providers test
    expect(mockProvider2.callApi).toHaveBeenCalledTimes(2); // smart test + all providers test
  });

  it('evaluate with test-level providers filter using wildcard', async () => {
    const openaiProvider: ApiProvider = {
      id: () => 'openai:gpt-4',
      callApi: vi.fn().mockResolvedValue({
        output: 'OpenAI Output',
        tokenUsage: { total: 10, prompt: 5, completion: 5, cached: 0, numRequests: 1 },
      }),
    };

    const anthropicProvider: ApiProvider = {
      id: () => 'anthropic:claude-3',
      callApi: vi.fn().mockResolvedValue({
        output: 'Anthropic Output',
        tokenUsage: { total: 10, prompt: 5, completion: 5, cached: 0, numRequests: 1 },
      }),
    };

    const testSuite: TestSuite = {
      providers: [openaiProvider, anthropicProvider],
      prompts: [{ raw: 'Test prompt', label: 'prompt1' }],
      tests: [
        {
          vars: { input: 'test' },
          providers: ['openai:*'], // Wildcard - only run on openai providers
        },
      ],
    };

    const evalRecord = await Eval.create({}, testSuite.prompts, { id: randomUUID() });
    await evaluate(testSuite, evalRecord, {});
    const summary = await evalRecord.toEvaluateSummary();

    expect(summary.stats.successes).toBe(1);
    expect(openaiProvider.callApi).toHaveBeenCalledTimes(1);
    expect(anthropicProvider.callApi).toHaveBeenCalledTimes(0);
  });

  it.each([
    { url: 'ws://example.test/echo.js' },
    { url: 'wss://example.test/chat?module=echo.ts' },
    { url: 'ws{{ "s" if secure else "" }}://example.test/echo.js' },
    { url: '{{ endpoint }}/echo.mjs' },
    { url: '{{ env.ENDPOINT }}', endpoint: 'http://127.0.0.1:8080/echo.js' },
    { url: '{{ env.ENDPOINT }}', endpoint: 'https://example.test/echo.js' },
  ])('keeps file-only tests off the WebSocket endpoint %j', async ({ url, endpoint }) => {
    const socket = await loadApiProvider('websocket', {
      env: { ENDPOINT: endpoint },
      options: { config: { url, messageTemplate: '{{ prompt }}' } },
    });
    const socketId = endpoint ?? url;
    expect(socket).toBeInstanceOf(WebSocketProvider);
    expect(socket.id()).toBe(socketId);

    const send = vi.spyOn(socket, 'callApi').mockResolvedValue({ output: 'ok' });
    const file = createMockProvider({ id: './echo.js' });
    const testSuite: TestSuite = {
      providers: [socket, file],
      prompts: [toPrompt('{{ input }}')],
      tests: [
        { providers: ['file:*'], vars: { input: 'file only' } },
        { providers: [socketId], vars: { input: 'socket only' } },
      ],
    };
    const evalRecord = await Eval.create({}, testSuite.prompts, { id: randomUUID() });

    await evaluate(testSuite, evalRecord, {});

    expect(send.mock.calls.map(([prompt]) => prompt)).toEqual(['socket only']);
    expect(file.callApi.mock.calls.map(([prompt]) => prompt)).toEqual(['file only']);
  });

  it('evaluate inherits providers filter from defaultTest', async () => {
    const provider1: ApiProvider = {
      id: () => 'provider-1',
      label: 'default-provider',
      callApi: vi.fn().mockResolvedValue(createTokenOutput('Output 1', 5, 2, 3)),
    };

    const provider2: ApiProvider = {
      id: () => 'provider-2',
      label: 'other-provider',
      callApi: vi.fn().mockResolvedValue(createTokenOutput('Output 2', 5, 2, 3)),
    };

    const testSuite: TestSuite = {
      providers: [provider1, provider2],
      prompts: [{ raw: 'Test prompt', label: 'prompt1' }],
      defaultTest: {
        providers: ['default-provider'], // Default to only default-provider
      },
      tests: [
        {
          vars: { input: 'test1' },
          // Inherits providers filter from defaultTest
        },
        {
          vars: { input: 'test2' },
          providers: ['other-provider'], // Override defaultTest
        },
      ],
    };

    const evalRecord = await Eval.create({}, testSuite.prompts, { id: randomUUID() });
    await evaluate(testSuite, evalRecord, {});
    const summary = await evalRecord.toEvaluateSummary();

    expect(summary.stats.successes).toBe(2);
    expect(provider1.callApi).toHaveBeenCalledTimes(1); // test1 only
    expect(provider2.callApi).toHaveBeenCalledTimes(1); // test2 only
  });

  it('evaluate with empty providers array blocks all providers', async () => {
    const mockProvider: ApiProvider = {
      id: () => 'test-provider',
      callApi: vi.fn().mockResolvedValue({
        output: 'Output',
        tokenUsage: { total: 5, prompt: 2, completion: 3, cached: 0, numRequests: 1 },
      }),
    };

    const testSuite: TestSuite = {
      providers: [mockProvider],
      prompts: [{ raw: 'Test prompt', label: 'prompt1' }],
      tests: [
        {
          vars: { input: 'test' },
          providers: [], // Empty array = block all
        },
      ],
    };

    const evalRecord = await Eval.create({}, testSuite.prompts, { id: randomUUID() });
    await evaluate(testSuite, evalRecord, {});
    const summary = await evalRecord.toEvaluateSummary();

    expect(summary.stats.successes).toBe(0);
    expect(mockProvider.callApi).toHaveBeenCalledTimes(0);
  });

  it('evaluate with providers filter and providerPromptMap combined', async () => {
    const provider1: ApiProvider = {
      id: () => 'provider-1',
      label: 'provider-one',
      callApi: vi.fn().mockResolvedValue(createTokenOutput('Output 1', 5, 2, 3)),
    };

    const provider2: ApiProvider = {
      id: () => 'provider-2',
      label: 'provider-two',
      callApi: vi.fn().mockResolvedValue(createTokenOutput('Output 2', 5, 2, 3)),
    };

    const testSuite: TestSuite = {
      providers: [provider1, provider2],
      prompts: [
        { raw: 'Prompt A', label: 'prompt-a' },
        { raw: 'Prompt B', label: 'prompt-b' },
      ],
      providerPromptMap: {
        'provider-one': ['prompt-a'], // provider-one only runs prompt-a
        'provider-two': ['prompt-b'], // provider-two only runs prompt-b
      },
      tests: [
        {
          vars: { input: 'test' },
          providers: ['provider-one'], // Only run on provider-one
        },
      ],
    };

    const evalRecord = await Eval.create({}, testSuite.prompts, { id: randomUUID() });
    await evaluate(testSuite, evalRecord, {});
    const summary = await evalRecord.toEvaluateSummary();

    // providers filter limits to provider-one
    // providerPromptMap limits provider-one to prompt-a
    // Result: 1 test case (provider-one + prompt-a)
    expect(summary.stats.successes).toBe(1);
    expect(provider1.callApi).toHaveBeenCalledTimes(1);
    expect(provider2.callApi).toHaveBeenCalledTimes(0);
  });

  it('promptIdx aligns with prompts array when test-level providers filter skips providers', async () => {
    // This test verifies that promptIdx correctly maps to the prompts array
    // even when test-level provider filtering causes some providers to be skipped.
    // Before the fix, promptIdx was a sequential counter that could misalign with
    // the prompts array when filters caused gaps.
    const provider1: ApiProvider = {
      id: () => 'provider-1',
      label: 'model-a',
      callApi: vi.fn().mockResolvedValue(createTokenOutput('Output from model-a', 5, 2, 3)),
    };

    const provider2: ApiProvider = {
      id: () => 'provider-2',
      label: 'model-b',
      callApi: vi.fn().mockResolvedValue(createTokenOutput('Output from model-b')),
    };

    const testSuite: TestSuite = {
      providers: [provider1, provider2],
      prompts: [toPrompt('Prompt X'), toPrompt('Prompt Y')],
      tests: [
        {
          vars: { input: 'test' },
          providers: ['model-b'], // Only run on provider2, skip provider1
        },
      ],
    };

    // prompts array should be: [model-a+PromptX(0), model-a+PromptY(1), model-b+PromptX(2), model-b+PromptY(3)]
    // With provider filter, only model-b runs, so promptIdx should be 2 and 3 (not 0 and 1)
    const evalRecord = await Eval.create({}, testSuite.prompts, { id: randomUUID() });
    await evaluate(testSuite, evalRecord, {});
    const summary = await evalRecord.toEvaluateSummary();

    expect(summary.stats.successes).toBe(2);
    expect(provider1.callApi).toHaveBeenCalledTimes(0);
    expect(provider2.callApi).toHaveBeenCalledTimes(2);

    // Verify promptIdx values map to the correct provider in the prompts array
    const results = summary.results.sort((a, b) => a.promptIdx - b.promptIdx);
    expect(results).toHaveLength(2);
    // Both results should have promptIdx >= 2 (mapping to provider2's entries)
    for (const result of results) {
      expect(result.promptIdx).toBeGreaterThanOrEqual(2);
      expect(result.provider.id).toBe('provider-2');
    }
  });

  it('promptIdx aligns with prompts array when test-level prompts filter skips prompts', async () => {
    const provider1: ApiProvider = {
      id: () => 'provider-1',
      label: 'model-a',
      callApi: vi.fn().mockResolvedValue(createTokenOutput('Output from model-a', 5, 2, 3)),
    };

    const provider2: ApiProvider = {
      id: () => 'provider-2',
      label: 'model-b',
      callApi: vi.fn().mockResolvedValue(createTokenOutput('Output from model-b')),
    };

    const testSuite: TestSuite = {
      providers: [provider1, provider2],
      prompts: [
        { raw: 'Prompt X', label: 'promptX' },
        { raw: 'Prompt Y', label: 'promptY' },
      ],
      tests: [
        {
          vars: { input: 'test' },
          prompts: ['promptY'], // Only run with Prompt Y, skip Prompt X
        },
      ],
    };

    // prompts array: [model-a+promptX(0), model-a+promptY(1), model-b+promptX(2), model-b+promptY(3)]
    // With prompt filter, only promptY runs, so promptIdx should be 1 and 3 (not 0 and 1)
    const evalRecord = await Eval.create({}, testSuite.prompts, { id: randomUUID() });
    await evaluate(testSuite, evalRecord, {});
    const summary = await evalRecord.toEvaluateSummary();

    expect(summary.stats.successes).toBe(2);
    expect(provider1.callApi).toHaveBeenCalledTimes(1);
    expect(provider2.callApi).toHaveBeenCalledTimes(1);

    // Verify promptIdx values map to the correct prompt entries (odd indices for promptY)
    const results = summary.results.sort((a, b) => a.promptIdx - b.promptIdx);
    expect(results).toHaveLength(2);
    // promptIdx should be 1 (model-a+promptY) and 3 (model-b+promptY)
    expect(results[0].promptIdx).toBe(1);
    expect(results[1].promptIdx).toBe(3);
  });
});
