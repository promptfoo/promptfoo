import { randomUUID } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { FILE_METADATA_KEY } from '../../src/constants';
import * as esm from '../../src/esm';
import { evaluate } from '../../src/evaluator';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import { createMockProvider } from '../factories/provider';
import { mockProcessEnv } from '../util/utils';
import { evaluateSuite, toPrompt } from './helpers';

import type { AfterEachExtensionHookContext } from '../../src/evaluatorHelpers';
import type { ApiProvider, TestSuite } from '../../src/types/index';

beforeAll(() => runDbMigrations());
afterEach(() => vi.restoreAllMocks());

it('persists response metadata over test metadata and keeps the original media path', async () => {
  const video = `file://${join(__dirname, '../fixtures/google-media/matroska.mkv')}`;
  const provider = createMockProvider({
    response: { output: 'answer', metadata: { source: 'provider', request: 'r1' } },
  });
  const record = await evaluateSuite({
    providers: [provider],
    prompts: [toPrompt('{{video}}')],
    tests: [{ vars: { video }, metadata: { source: 'test', author: 'user' } }],
  });

  const [result] = await record.getResults();
  expect(result.metadata).toMatchObject({
    source: 'provider',
    author: 'user',
    request: 'r1',
    [FILE_METADATA_KEY]: { video: { path: video, type: 'video', format: 'mkv' } },
  });
});

it('persists native conversation output and rendered history without changing display output', async () => {
  const parts = [
    { inlineData: { mimeType: 'image/png', data: 'aW1hZ2U=' }, thoughtSignature: 'signed-image' },
  ];
  const provider = createMockProvider({
    response: { output: 'Display image', conversationOutput: structuredClone(parts) },
  });
  const record = await evaluateSuite({
    providers: [provider],
    prompts: [toPrompt('{{ step }} {{ _conversation | dump }}')],
    tests: [{ vars: { step: 'first' } }, { vars: { step: 'second' } }],
  });
  const reloaded = (await Eval.findById(record.id))!;
  const { results } = await reloaded.toEvaluateSummary();
  expect(results).toHaveLength(2);
  expect(results[0].response?.output).toBe('Display image');
  expect(results[0].response?.conversationOutput).toEqual(parts);
  expect(results[1].vars).not.toHaveProperty('_conversation');
  expect(results[1].prompt.raw).toContain('signed-image');
});

it('renders prior input and output from the same conversation across interleaved turns', async () => {
  const metadata = { conversationId: 'second' };
  const provider = createMockProvider({
    callApi: async (prompt) => ({ output: prompt.toLowerCase() }),
  });
  const record = await evaluateSuite({
    providers: [provider],
    prompts: [
      toPrompt(
        '{% for turn in _conversation %}{{turn.input}}:{{turn.output}} {% endfor %}{{question}}',
      ),
    ],
    tests: [
      { vars: { question: 'A' } },
      { vars: { question: 'B' }, metadata },
      { vars: { question: 'Again' } },
      { vars: { question: 'Continue' }, metadata },
    ],
  });
  expect(provider.callApi.mock.calls.map(([input]) => input)).toEqual([
    'A',
    'B',
    'A:a Again',
    'B:b Continue',
  ]);
  const { results, stats } = await record.toEvaluateSummary();
  expect(results.map((row) => row.response?.output)).toEqual([
    'a',
    'b',
    'a:a again',
    'b:b continue',
  ]);
  expect(stats).toMatchObject({ successes: 4, failures: 0 });
});

const vars = { sessionId: 'from vars' };
const response = { sessionId: 'response' };
const nested = { sessionId: 'nested' };
const authored = { sessionId: 'authored' };
const iterative = { sessionIds: ['first', 'second'] };
const empty = { sessionIds: [] };

it.each([
  { name: 'vars fallback', vars, expected: vars },
  { name: 'response precedence', vars, response, expected: response },
  { name: 'response alone', response, expected: response },
  { name: 'response metadata over vars', vars, response: { metadata: nested }, expected: nested },
  { name: 'test metadata', metadata: authored, expected: authored },
  {
    name: 'iterative response metadata',
    vars,
    response: { metadata: iterative },
    expected: iterative,
  },
  { name: 'iterative sessions', vars, metadata: iterative, expected: iterative },
  { name: 'empty iterative sessions', vars, metadata: empty, expected: empty },
])(
  'passes session metadata to afterEach: $name',
  async ({ response, vars, metadata, expected }) => {
    const hook = vi.fn<(ctx: AfterEachExtensionHookContext) => void>();
    vi.spyOn(esm, 'importModule').mockResolvedValue({ afterEach: hook });
    const record = await evaluateSuite({
      providers: [createMockProvider({ response: { output: 'ok', ...structuredClone(response) } })],
      prompts: [toPrompt('input')],
      tests: [structuredClone({ vars, metadata })],
      extensions: ['file://extension.js:afterEach'],
    });
    const [result] = await record.getResults();
    for (const actual of [hook.mock.calls[0][0].result.metadata, result.metadata]) {
      expect(actual).toMatchObject(expected);
      if ('sessionIds' in expected) {
        expect(actual).not.toHaveProperty('sessionId');
      } else {
        expect(actual?.sessionIds).toBeUndefined();
      }
    }
  },
);

it('discards partial afterEach mutations when the extension throws', async () => {
  const provider = createMockProvider({
    response: { output: 'answer', metadata: { source: 'provider' } },
  });
  const failure = new Error('Hook exploded');
  const hook = vi.fn(({ result }: AfterEachExtensionHookContext) => {
    result.namedScores.accuracy = 0;
    result.metadata!.source = 'partial';
    result.response!.metadata!.source = 'partial';
    throw failure;
  });
  vi.spyOn(esm, 'importModule').mockResolvedValue({ afterEach: hook });
  const record = await evaluateSuite({
    providers: [provider],
    prompts: [toPrompt('input')],
    tests: [{ assert: [{ type: 'equals', value: 'answer', metric: 'accuracy' }] }],
    extensions: ['file://extension.js:afterEach'],
  });
  const { results, stats } = await record.toEvaluateSummary();
  expect(hook.mock.results[0].value).toBe(failure);
  expect(results).toMatchObject([
    {
      success: true,
      namedScores: { accuracy: 1 },
      metadata: { source: 'provider' },
      response: { metadata: { source: 'provider' } },
    },
  ]);
  expect(stats.successes).toBe(1);
});

it('drops stale provider headers when afterEach replaces response metadata', async () => {
  const outputPath = join(tmpdir(), `promptfoo-evaluator-${randomUUID()}.jsonl`);
  const provider = createMockProvider({
    response: {
      output: 'answer',
      metadata: {
        headers: { authorization: 'Bearer provider-secret', 'x-safe-debug': 'provider-debug' },
      },
    },
  });
  const suite = {
    providers: [provider],
    prompts: [toPrompt('input')],
    extensions: [
      `
      if (output === 'afterEach') {
        context.result.response.metadata = { hook_key: 'hook_value' };
      }
    `,
    ],
  };
  try {
    const record = await Eval.create({ outputPath }, suite.prompts, { id: randomUUID() });
    await evaluate(suite, record, {});
    const [result] = await record.getResults();
    const artifact = JSON.parse(readFileSync(outputPath, 'utf8'));
    for (const row of [result, artifact]) {
      expect(row.metadata?.headers).toBeUndefined();
      expect(row.response?.metadata).toEqual({ hook_key: 'hook_value' });
      expect(JSON.stringify(row)).not.toContain('provider-secret');
    }
  } finally {
    rmSync(outputPath, { force: true });
  }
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
    const outputPath = join(tmpdir(), `promptfoo-history-${randomUUID()}.jsonl`);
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
      const artifactText = readFileSync(outputPath, 'utf8');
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
      rmSync(outputPath, { force: true });
    }
  },
);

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
    const outputPath = join(tmpdir(), `promptfoo-hook-metadata-${randomUUID()}.jsonl`);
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
    vi.spyOn(esm, 'importModule').mockResolvedValue({
      afterEach: (context: AfterEachExtensionHookContext) => {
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
      },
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
      const artifactText = readFileSync(outputPath, 'utf8');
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
      rmSync(outputPath, { force: true });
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
    const outputPath = join(tmpdir(), `promptfoo-media-ownership-${randomUUID()}.jsonl`);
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
    let hookCompletions = 0;
    vi.spyOn(esm, 'importModule').mockResolvedValue({
      afterEach: (context: AfterEachExtensionHookContext) => {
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
      },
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
      const artifactText = readFileSync(outputPath, 'utf8');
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
      rmSync(outputPath, { force: true });
    }
  },
);
