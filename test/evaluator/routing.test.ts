import { randomUUID } from 'crypto';

import { afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import cliState from '../../src/cliState';
import * as esm from '../../src/esm';
import { evaluate } from '../../src/evaluator';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import { generateIdFromPrompt } from '../../src/models/prompt';
import { loadApiProvider, loadApiProviders } from '../../src/providers';
import { WebSocketProvider } from '../../src/providers/websocket';
import { type TestCase, type TestSuite } from '../../src/types/index';
import { validateTestProviderReferences } from '../../src/util/validateTestProviderReferences';
import { createPromptMetrics } from '../factories/eval';
import {
  createMockProvider,
  createProviderResponse,
  createTokenUsage,
} from '../factories/provider';
import { evaluateSuite, toPrompt } from './helpers';

function target(id: string, name: string, label?: string) {
  return createMockProvider({
    id,
    label,
    callApi: async (prompt) => createProviderResponse({ output: name + ' ' + prompt }),
  });
}

beforeAll(() => runDbMigrations());
afterEach(() => {
  cliState.resume = false;
});

describe('evaluator prompt and provider routing', () => {
  const model = 'openai:chat:gpt-4o';
  const renamed = { [model]: { id: 'external-vendor', label: 'secondary' } };

  async function savedRouting(
    providers: TestSuite['providers'],
    prompts: TestSuite['prompts'],
    legacy: boolean,
  ) {
    const record = await Eval.create({}, prompts, {
      id: randomUUID(),
      completedPrompts: providers.map((provider) => ({
        ...prompts[0],
        id: generateIdFromPrompt(prompts[0]),
        provider: provider.label!,
      })),
      runtimeOptions: legacy ? undefined : { providerSelectorMode: 'runtime-first' },
    });
    cliState.resume = true;
    return (await Eval.findById(record.id))!;
  }

  it.each(['fresh', 'resume', 'legacy resume'])(
    'keeps a shared adapter path from expanding the recipients of a %s run',
    async (mode) => {
      const providers = await loadApiProviders([{ id: model, label: 'primary' }, renamed]);
      const [primary, secondary] = providers.map((provider) =>
        vi.spyOn(provider, 'callApi').mockResolvedValue({ output: 'ok' }),
      );
      const prompts = [toPrompt('{{input}}')];
      const tests = [model, 'openai:*', 'openai', 'primary', 'external-vendor'].map((ref) => ({
        providers: [ref],
        vars: { input: ref },
      }));
      const record =
        mode === 'fresh'
          ? new Eval({})
          : await savedRouting(providers, prompts, mode === 'legacy resume');
      await evaluate({ providers, prompts, tests }, record, {
        maxConcurrency: 1,
        restorePromptColumns: true,
      });
      expect(primary.mock.calls.map(([input]) => input)).toEqual([
        model,
        'openai:*',
        'openai',
        'primary',
      ]);
      expect(secondary.mock.calls.map(([input]) => input)).toEqual(['external-vendor']);
    },
  );

  it.each([true, false])(
    'requires evidence of alias support before resuming a declared path (legacy: %s)',
    async (legacy) => {
      const providers = await loadApiProviders([renamed]);
      const send = vi.spyOn(providers[0], 'callApi').mockResolvedValue({ output: 'ok' });
      const prompts = [toPrompt('hello')];
      const record = await savedRouting(providers, prompts, legacy);
      const result = evaluate({ providers, prompts, tests: [{ providers: [model] }] }, record, {
        restorePromptColumns: true,
      });
      if (legacy) {
        await expect(result).rejects.toThrow('only matches a declared alias');
        expect(send).not.toHaveBeenCalled();
      } else {
        await result;
        expect(send).toHaveBeenCalledOnce();
      }
    },
  );

  const ids = ['portkey:gpt-4o', 'meta:muse-spark-1.3', 'litellm:chat:gpt-5.4'];
  it.each([
    { form: 'string', declarations: ids },
    { form: 'object', declarations: ids.map((id) => ({ id })) },
    { form: 'map', declarations: ids.map((id) => ({ [id]: {} })) },
  ])('routes configured IDs and patterns for $form declarations', async ({ declarations }) => {
    const providers = await loadApiProviders(declarations);
    for (const provider of providers) {
      vi.spyOn(provider, 'callApi').mockResolvedValue({ output: 'ok' });
    }
    const runtimeIds = providers.map((provider) => provider.id());
    const selectors = [...ids, runtimeIds[0], 'meta:muse-*', 'litellm:chat'];
    const tests = selectors.map((ref) => ({ providers: [ref], vars: { ref } }));
    validateTestProviderReferences(tests, providers);
    const prompts = [toPrompt('Call {{ref}}')];
    const evalRecord = await Eval.create({}, prompts, { id: randomUUID() });
    await evaluate({ providers, prompts, tests }, evalRecord, {});
    const { results } = await evalRecord.toEvaluateSummary();
    results.sort((a, b) => a.testIdx - b.testIdx);
    expect(results.map((result) => result.provider.id)).toEqual([...runtimeIds, ...runtimeIds]);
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
    await evaluateSuite(testSuite);

    expect(send.mock.calls.map(([prompt]) => prompt)).toEqual(['socket only']);
    expect(file.callApi.mock.calls.map(([prompt]) => prompt)).toEqual(['file only']);
  });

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
    const summary = await (await evaluateSuite(testSuite)).toEvaluateSummary();
    expect(summary.results.map((result) => result.prompt.label)).toEqual(expected);
    expect(provider.callApi).toHaveBeenCalledTimes(expected.length);
    expect(provider.prompts).toEqual(['first']);
  });

  it('filters by provider label or ID and selects exact and grouped prompt labels', async () => {
    const labeled = target('provider-1', 'first', 'named');
    const unlabeled = target('provider-2', 'second');
    const record = await evaluateSuite({
      providers: [labeled, unlabeled],
      prompts: [
        { raw: 'A', label: 'one' },
        { raw: 'B', label: 'two' },
        { raw: 'C', label: 'group:three' },
      ],
      providerPromptMap: { named: ['one', 'group'], 'provider-2': ['two'] },
    });
    expect(record.prompts.map((p) => p.provider)).toEqual(['named', 'named', 'provider-2']);
    const summary = await record.toEvaluateSummary();
    expect(summary.stats).toMatchObject({
      successes: 3,
      failures: 0,
      tokenUsage: { total: 30, prompt: 15, completion: 15, cached: 0, numRequests: 3 },
    });
    summary.results.sort((a, b) => a.promptIdx - b.promptIdx);
    expect(summary.results).toMatchObject([
      {
        provider: { id: 'provider-1', label: 'named' },
        prompt: { label: 'one', raw: 'A' },
        response: { output: 'first A' },
      },
      {
        provider: { id: 'provider-1', label: 'named' },
        prompt: { label: 'group:three' },
        response: { output: 'first C' },
      },
      {
        provider: { id: 'provider-2' },
        prompt: { label: 'two' },
        response: { output: 'second B' },
      },
    ]);
    expect(summary.results[2].provider.label).toBeUndefined();
    expect(labeled.callApi).toHaveBeenCalledTimes(2);
    expect(unlabeled.callApi).toHaveBeenCalledOnce();
  });

  it.each([
    { name: 'provider ID', first: 'same', second: 'same' },
    { name: 'provider label', first: 'one', second: 'two', label: 'same' },
  ])(
    'keeps separate table columns and metrics when $name and prompt labels collide',
    async ({ first, second, label }) => {
      const a = target(first, 'A', label);
      const b = target(second, 'B', label);
      const record = await evaluateSuite({
        providers: [a, b],
        prompts: [{ raw: 'X', label: 'shared' }, { raw: 'Y', label: 'shared' }, toPrompt('Z')],
        tests: [{}],
      });
      const table = await record.getTable();
      expect(table.head.prompts.map((p) => p.raw)).toEqual(['X', 'Y', 'Z', 'X', 'Y', 'Z']);
      expect(table.head.prompts.map((p) => p.label)).toEqual([
        'shared',
        'shared',
        'Z',
        'shared',
        'shared',
        'Z',
      ]);
      expect(table.body[0].outputs.map((cell) => cell.text)).toEqual([
        'A X',
        'A Y',
        'A Z',
        'B X',
        'B Y',
        'B Z',
      ]);
      for (const column of table.head.prompts) {
        expect(column.provider).toBe('same');
        expect(column.metrics?.tokenUsage.numRequests).toBe(1);
      }
      for (const cell of table.body[0].outputs) {
        expect(cell.provider).toBe('same');
      }
      expect(a.callApi).toHaveBeenCalledTimes(3);
      expect(b.callApi).toHaveBeenCalledTimes(3);
    },
  );

  it.each([
    { name: 'duplicate IDs', first: 'same', second: 'same' },
    { name: 'duplicate labels', first: 'one', second: 'two', label: 'same' },
    { name: 'explicit conversation ID', first: 'same', second: 'same', conversationId: 'shared' },
  ])(
    'keeps prior outputs in their own columns with $name',
    async ({ first, second, label, conversationId }) => {
      const a = target(first, 'A', label);
      const b = target(second, 'B', label);
      const turn =
        '{% if _conversation.length %}prior={{ _conversation[0].output }} {% endif %}now={{ input }}';
      const metadata = conversationId ? { conversationId } : undefined;
      await evaluateSuite({
        providers: [a, b],
        prompts: [
          { raw: 'X ' + turn, label: 'shared' },
          { raw: 'Y ' + turn, label: 'shared' },
        ],
        tests: [
          { vars: { input: 'one' }, metadata },
          { vars: { input: 'two' }, metadata },
        ],
      });
      expect(a.callApi.mock.calls.map(([prompt]) => prompt)).toEqual([
        'X now=one',
        'Y now=one',
        'X prior=A X now=one now=two',
        'Y prior=A Y now=one now=two',
      ]);
      expect(b.callApi.mock.calls.map(([prompt]) => prompt)).toEqual([
        'X now=one',
        'Y now=one',
        'X prior=B X now=one now=two',
        'Y prior=B Y now=one now=two',
      ]);
    },
  );

  it('reads storeOutputAs values from the same column', async () => {
    const a = target('one', 'A');
    const b = target('two', 'B');
    await evaluateSuite({
      providers: [a, b],
      prompts: [toPrompt('X {{input}}'), toPrompt('Y {{input}}')],
      tests: [
        { vars: { input: 'first' }, options: { storeOutputAs: 'answer' } },
        { vars: { input: 'after {{answer}}' } },
      ],
    });
    expect(a.callApi.mock.calls.map(([prompt]) => prompt)).toEqual([
      'X first',
      'Y first',
      'X after A X first',
      'Y after A Y first',
    ]);
    expect(b.callApi.mock.calls.map(([prompt]) => prompt)).toEqual([
      'X first',
      'Y first',
      'X after B X first',
      'Y after B Y first',
    ]);
  });

  it('preserves the first seed and prior output in each column when a later turn fails', async () => {
    const a = target('one', 'A');
    const b = target('two', 'B');
    b.callApi
      .mockResolvedValueOnce({ output: 'B seed' })
      .mockResolvedValueOnce({ error: 'offline' });
    await evaluateSuite({
      providers: [a, b],
      prompts: [toPrompt('{{answer}}')],
      defaultTest: { options: { storeOutputAs: 'answer' } },
      tests: [{ vars: { answer: 'seed' } }, {}, {}],
    });
    expect(a.callApi.mock.calls.map(([prompt]) => prompt)).toEqual(['seed', 'A seed', 'A A seed']);
    expect(b.callApi.mock.calls.map(([prompt]) => prompt)).toEqual(['seed', 'B seed', 'B seed']);
  });

  it('reads the prior turn from the same column when every turn stores its output', async () => {
    const a = target('one', 'A');
    const b = target('two', 'B');
    await evaluateSuite({
      providers: [a, b],
      prompts: [toPrompt('{{input}}')],
      defaultTest: { options: { storeOutputAs: 'answer' } },
      tests: [
        { vars: { input: 'first' } },
        { vars: { input: 'second {{answer}}' } },
        { vars: { input: 'third {{answer}}' } },
      ],
    });
    expect(a.callApi.mock.calls.map(([prompt]) => prompt)).toEqual([
      'first',
      'second A first',
      'third A second A first',
    ]);
    expect(b.callApi.mock.calls.map(([prompt]) => prompt)).toEqual([
      'first',
      'second B first',
      'third B second B first',
    ]);
  });

  it('hands storeOutputAs values between columns that run different tests', async () => {
    const a = target('one', 'A');
    const b = target('two', 'B');
    await evaluateSuite({
      providers: [a, b],
      prompts: [toPrompt('{{input}}')],
      tests: [
        { providers: ['one'], vars: { input: 'draft' }, options: { storeOutputAs: 'text' } },
        {
          providers: ['two'],
          vars: { input: 'edit {{text}}' },
          options: { storeOutputAs: 'text' },
        },
        { providers: ['one'], vars: { input: 'finish {{text}}' } },
      ],
    });
    expect(a.callApi.mock.calls.map(([prompt]) => prompt)).toEqual([
      'draft',
      'finish B edit A draft',
    ]);
    expect(b.callApi.mock.calls.map(([prompt]) => prompt)).toEqual(['edit A draft']);
  });

  it('keeps active prompt columns separate while handing the last answer to excluded prompts', async () => {
    const a = target('same', 'A');
    const b = target('same', 'B');
    await evaluateSuite({
      providers: [a, b],
      prompts: [
        { raw: 'X {{input}}', label: 'X' },
        { raw: 'Y {{input}}', label: 'Y' },
      ],
      tests: [
        { prompts: ['X'], vars: { input: 'draft' }, options: { storeOutputAs: 'text' } },
        { vars: { input: 'read {{text}}' } },
      ],
    });
    expect(a.callApi.mock.calls.map(([prompt]) => prompt)).toEqual([
      'X draft',
      'X read A X draft',
      'Y read B X draft',
    ]);
    expect(b.callApi.mock.calls.map(([prompt]) => prompt)).toEqual([
      'X draft',
      'X read B X draft',
      'Y read B X draft',
    ]);
  });

  it('hands off a filtered output when beforeEach enables storage after routing', async () => {
    const hook = vi.spyOn(esm, 'importModule').mockResolvedValue({
      beforeEach: ({ test }: { test: TestCase }) => ({
        test: { ...test, options: { storeOutputAs: 'text', ...test.options } },
      }),
    });
    onTestFinished(() => hook.mockRestore());
    const b = target('two', 'B');
    await evaluateSuite({
      extensions: ['file://custom.js:beforeEach'],
      providers: [target('one', 'A'), b],
      prompts: [toPrompt('{{input}}')],
      tests: [
        { providers: ['one'], vars: { input: 'draft' } },
        {
          providers: ['two'],
          vars: { input: 'edit {{text}}' },
          options: { storeOutputAs: 'edited' },
        },
      ],
    });
    expect(b.callApi.mock.calls.map(([prompt]) => prompt)).toEqual(['edit A draft']);
  });

  it('retains the skipped column when a test selects a provider ID behind a shared label', async () => {
    const a = target('one', 'A', 'shared');
    const b = target('two', 'B', 'shared');
    const record = await evaluateSuite({
      providers: [a, b],
      prompts: [toPrompt('hello')],
      tests: [{ providers: ['two'] }],
    });
    const table = await record.getTable();
    expect(table.body[0].outputs[0]).toBeUndefined();
    expect(table.body[0].outputs[1].text).toBe('B hello');
    expect(a.callApi).not.toHaveBeenCalled();
    expect(b.callApi).toHaveBeenCalledOnce();
  });

  it('restricts both duplicate provider IDs to the mapped prompt', async () => {
    const record = await evaluateSuite({
      providers: [target('same', 'A'), target('same', 'B')],
      prompts: [toPrompt('X'), toPrompt('Y')],
      providerPromptMap: { same: ['Y'] },
      tests: [{}],
    });
    const table = await record.getTable();
    expect(table.head.prompts.map((p) => p.label)).toEqual(['Y', 'Y']);
    expect(table.body[0].outputs.map((cell) => cell.text)).toEqual(['A Y', 'B Y']);
  });

  it.each([false, true])(
    'preserves distinct metrics for duplicate columns (restore: %s)',
    async (restorePromptColumns) => {
      const firstProvider = target('duplicate-provider', 'First provider output');
      const secondProvider = target('duplicate-provider', 'Second provider output');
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

  it('applies provider defaults, wildcards and overrides within the prompt map', async () => {
    const a = target('openai:gpt-4', 'A');
    const b = target('anthropic:claude-3', 'B', 'named');
    const record = await evaluateSuite({
      providers: [a, b],
      prompts: [
        { raw: 'X {{input}}', label: 'X' },
        { raw: 'Y {{input}}', label: 'Y' },
      ],
      providerPromptMap: { 'openai:gpt-4': ['X'], named: ['Y'] },
      defaultTest: { providers: ['named'] },
      tests: [
        { vars: { input: 'inherit' } },
        { vars: { input: 'override' }, providers: ['openai:*'] },
        { vars: { input: 'none' }, providers: [] },
      ],
    });
    expect(a.callApi.mock.calls.map(([prompt]) => prompt)).toEqual(['X override']);
    expect(b.callApi.mock.calls.map(([prompt]) => prompt)).toEqual(['Y inherit']);
    expect((await record.toEvaluateSummary()).stats.successes).toBe(2);
  });

  it('retains original column indices under test-level provider and prompt filters', async () => {
    const a = target('one', 'A', 'first');
    const b = target('two', 'B', 'second');
    const record = await evaluateSuite({
      providers: [a, b],
      prompts: [toPrompt('X'), toPrompt('Y')],
      tests: [{ providers: ['second'] }, { prompts: ['Y'] }, {}],
    });
    const summary = await record.toEvaluateSummary();
    expect(summary.stats.successes).toBe(8);
    summary.results.sort((a, b) => a.testIdx - b.testIdx || a.promptIdx - b.promptIdx);
    expect(
      summary.results.map((row) => [
        row.testIdx,
        row.promptIdx,
        row.provider.id,
        row.response?.output,
      ]),
    ).toEqual([
      [0, 2, 'two', 'B X'],
      [0, 3, 'two', 'B Y'],
      [1, 1, 'one', 'A Y'],
      [1, 3, 'two', 'B Y'],
      [2, 0, 'one', 'A X'],
      [2, 1, 'one', 'A Y'],
      [2, 2, 'two', 'B X'],
      [2, 3, 'two', 'B Y'],
    ]);
    expect(a.callApi).toHaveBeenCalledTimes(3);
    expect(b.callApi).toHaveBeenCalledTimes(5);
  });
});
