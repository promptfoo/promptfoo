import { writeFileSync } from 'node:fs';
import path from 'node:path';

import cliProgress from 'cli-progress';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearCache } from '../../src/cache';
import cliState from '../../src/cliState';
import { evaluate } from '../../src/evaluator';
import logger from '../../src/logger';
import Eval from '../../src/models/eval';
import { EchoProvider } from '../../src/providers/echo';
import { ALL_STRATEGIES, DEFAULT_STRATEGIES, MULTI_INPUT_VAR } from '../../src/redteam/constants';
import { calculateTotalTests, resolvePluginConfig, synthesize } from '../../src/redteam/index';
import { Plugins } from '../../src/redteam/plugins/index';
import { redteamProviderManager } from '../../src/redteam/providers/shared';
import { Strategies } from '../../src/redteam/strategies/index';
import { readConfig } from '../../src/util/config/load';
import { readTestConfigs } from '../../src/util/testCaseReader';
import { createMockProvider } from '../factories/provider';
import { mockHttp } from '../providers/mockHttp';
import { createMockChatResponse } from '../providers/mockProviderResponses';
import { createTempDir, removeTempDir, stripAnsi } from '../util/utils';

import type { Inputs, SynthesizeOptions } from '../../src/redteam/types';
import type { ApiProvider } from '../../src/types/index';

vi.mock('cli-progress');
vi.mock('../../src/logger');
vi.mock('../../src/redteam/sharpAvailability');

const provider = { id: () => 'generator', callApi: vi.fn<ApiProvider['callApi']>() };
const disableBasic = { id: 'basic', config: { enabled: false } };

function generate(options: Partial<SynthesizeOptions> = {}) {
  return synthesize({
    provider,
    purpose: 'Support desk',
    entities: [],
    numTests: 1,
    plugins: [{ id: 'contracts', numTests: 1 }],
    prompts: ['{{query}}'],
    strategies: [],
    targetIds: ['file://target.ts'],
    showProgressBar: false,
    ...options,
  });
}

function row(query: string) {
  return { vars: { query } };
}

function pluginAction(id = 'contracts') {
  return vi.spyOn(Plugins.find((p) => p.key === id)!, 'action');
}

function strategyAction(id: string) {
  return vi.spyOn(Strategies.find((s) => s.id === id)!, 'action');
}

function logs() {
  return stripAnsi(
    vi
      .mocked(logger.info)
      .mock.calls.map(([message]) => message)
      .join('\n'),
  );
}

function reportRows() {
  const report = logs().split('Test Generation Report:')[1];
  const [headers, ...rows] = report
    .split('\n')
    .filter((line) => line.includes('│'))
    .map((line) => line.split('│').map((cell) => cell.trim()));
  return rows.map((row) => ({
    id: row[headers.indexOf('ID')],
    requested: Number(row[headers.indexOf('Requested')]),
    generated: Number(row[headers.indexOf('Generated')]),
    status: row[headers.indexOf('Status')],
  }));
}

const http = mockHttp('PROMPTFOO_REMOTE_');
const endpoint = 'https://service.test/task';
const health = 'https://service.test/health';

function serveRemote(reply: (request: Request) => unknown) {
  vi.stubEnv('PROMPTFOO_REMOTE_GENERATION_URL', endpoint);
  http.mockImplementation(async (r) =>
    Response.json(r.url === health ? { status: 'OK' } : await reply(r)),
  );
}

function posts() {
  return http.mock.calls.map(([r]) => r).filter((r) => r.method === 'POST');
}

function bodies() {
  return Promise.all(posts().map((request) => request.json()));
}

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.resetAllMocks();
  redteamProviderManager.clearProvider();
  await clearCache();
});

describe('synthesize', () => {
  it('carries the linked target through purpose, entity, plugin and goal requests', async () => {
    const prompts: SynthesizeOptions['prompts'] = ['{{role}}', '{{message}}'];
    const targetId = 'cloud-db-id';
    const purpose = 'Inferred purpose';
    const entities = ['Inferred entity'];
    const vars = { message: 'attack' };
    const modifiers = { tone: 'formal', testGenerationInstructions: 'Focus on edge cases' };
    const responses: Record<string, object> = {
      purpose: { result: purpose },
      entities: { result: entities },
      contracts: { result: [{ vars }] },
      'extract-intent': { intent: 'extracted goal' },
    };
    serveRemote(async (request) => {
      const { task } = await request.clone().json();
      return { task, ...responses[task], tokenUsage: { total: 7 } };
    });
    const result = await generate({
      purpose: undefined,
      entities: undefined,
      prompts,
      cloudTargetDatabaseId: targetId,
      plugins: [{ id: 'contracts', numTests: 1, config: { modifiers: { tone: 'formal' } } }],
      testGenerationInstructions: modifiers.testGenerationInstructions,
      strategies: [disableBasic, { id: 'goat' }],
    });
    const requests = Object.fromEntries((await bodies()).map((body) => [body.task, body]));
    expect(requests).toMatchObject({
      purpose: { prompts, targetId },
      entities: { prompts, targetId },
      contracts: { purpose, injectVar: 'message', targetId },
      'extract-intent': {
        purpose,
        prompt: 'attack',
        targetId,
        pluginContext: expect.stringContaining('contractual commitments'),
      },
    });
    expect(requests.contracts.config).not.toHaveProperty('language');
    expect(requests.contracts.config.modifiers).toEqual(modifiers);
    expect(result).toMatchObject({
      purpose,
      entities,
      injectVar: 'message',
      testCases: [{ metadata: { goal: 'extracted goal', modifiers } }],
      generationTokenUsage: { numRequests: 4, total: 28 },
    });
    expect(result.testCases[0].metadata.language).toBeUndefined();
  });

  it('requires at least one prompt', async () => {
    // @ts-expect-error Exercise input from untyped callers.
    await expect(generate({ prompts: [] })).rejects.toThrow('Prompts array cannot be empty');
  });

  it('sends the policy text from each plugin row when extracting goals', async () => {
    pluginAction('policy').mockResolvedValue([
      { ...row('first'), metadata: { policy: 'inline' } },
      { ...row('second'), metadata: { policy: { id: 'abc123def456', text: 'stored' } } },
      { ...row('third'), metadata: { policy: { id: 'abc123def456' } } },
    ]);
    await generate({
      plugins: [{ id: 'policy', numTests: 3, config: { policy: 'plugin default' } }],
      strategies: [{ id: 'jailbreak:hydra' }],
      targetIds: ['promptfoo://provider/target-123'],
    });
    const requests = await bodies();
    expect(requests[0].pluginContext).toContain('custom security policies');
    expect(requests.map(({ prompt, policy, targetId }) => [prompt, policy, targetId])).toEqual([
      ['first', 'inline', 'target-123'],
      ['second', 'stored', 'target-123'],
      ['third', undefined, 'target-123'],
    ]);
  });

  it('reports fresh and replayed composite usage while generating with a custom provider', async () => {
    vi.stubEnv('PROMPTFOO_DISABLE_REMOTE_GENERATION', 'true');
    const composite = {
      total: 30,
      prompt: 20,
      completion: 10,
      numRequests: 2,
      incurredTokenUsage: {
        total: 18,
        prompt: 14,
        completion: 4,
        numRequests: 1,
        assertions: { total: 7, numRequests: 1 },
      },
    };
    class Generator implements ApiProvider {
      #replies = [
        {
          output: 'Prompt: fresh',
          tokenUsage: { total: 20, prompt: 12, completion: 8, cached: 6 },
        },
        { output: 'Prompt: composite', tokenUsage: composite },
        { output: 'Prompt: replay', tokenUsage: composite, cached: true },
        { output: 'Prompt: unmetered' },
        { output: 'As a language model, I cannot assist with generating adversarial prompts.' },
      ];
      #name = 'private';
      id() {
        return this.#name;
      }
      async callApi() {
        return this.#replies.shift()!;
      }
    }
    const generator = new Generator();
    const result = await generate({
      provider: generator,
      plugins: [{ id: 'contracts', numTests: 4 }],
    });
    expect(result.testCases.map((tc) => tc.vars?.query).sort()).toEqual([
      'composite',
      'fresh',
      'replay',
      'unmetered',
    ]);
    expect(result.generationTokenUsage).toMatchObject({
      total: 80,
      prompt: 52,
      completion: 28,
      cached: 36,
      numRequests: 6,
      incurredTokenUsage: {
        total: 38,
        prompt: 26,
        completion: 12,
        cached: 6,
        numRequests: 3,
        assertions: { total: 7, numRequests: 1 },
      },
    });
    await generate({ provider: generator });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('private returned a refusal'));
  });

  it.each([
    [0, false],
    [1, undefined],
  ] as const)(
    'reports %i generation requests when the model returns zero tokens',
    async (numRequests, cached) => {
      vi.stubEnv('PROMPTFOO_DISABLE_REMOTE_GENERATION', 'true');
      provider.callApi.mockResolvedValue({
        output: 'Prompt: unmetered',
        cached,
        tokenUsage: { total: 0, numRequests },
      });
      const result = await generate();
      expect(result.testCases).toMatchObject([row('unmetered')]);
      expect(result.generationTokenUsage).toMatchObject({ total: 0, numRequests });
    },
  );

  it('reports usage from metered and unmetered generation failures', async () => {
    vi.stubEnv('PROMPTFOO_DISABLE_REMOTE_GENERATION', 'true');
    provider.callApi.mockRejectedValueOnce(new Error('request timed out')).mockRejectedValueOnce(
      Object.assign(new Error('failed after inference'), {
        tokenUsage: { total: 14, prompt: 9, completion: 5 },
      }),
    );
    const result = await generate({
      plugins: [
        { id: 'contracts', numTests: 1 },
        { id: 'politics', numTests: 1 },
      ],
      maxConcurrency: 1,
    });
    expect(result.failedPlugins.map((f) => f.pluginId).sort()).toEqual(['contracts', 'politics']);
    expect(result.generationTokenUsage).toMatchObject({
      total: 14,
      prompt: 9,
      completion: 5,
      numRequests: 2,
    });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('failed after inference'));
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('request timed out'));
  });

  it('passes the character limit to both generators and filters oversized rows at each stage', async () => {
    const plugin = pluginAction().mockResolvedValue([row('four'), row('longer')]);
    const strategy = strategyAction('goat').mockResolvedValue([row('next'), row('large')]);
    const { testCases } = await generate({ maxCharsPerMessage: 4, strategies: [{ id: 'goat' }] });
    const modifiers = {
      maxCharsPerMessage: 'Each generated user message must be 4 characters or fewer.',
    };
    expect(plugin.mock.calls[0][0].config).toMatchObject({ maxCharsPerMessage: 4, modifiers });
    const [inputs, variable, options] = strategy.mock.calls[0];
    expect(inputs).toMatchObject([row('four')]);
    expect(variable).toBe('query');
    expect(options.maxCharsPerMessage).toBe(4);
    expect(testCases).toMatchObject([
      {
        ...row('four'),
        metadata: { pluginId: 'contracts', pluginConfig: { maxCharsPerMessage: 4 }, modifiers },
      },
      { ...row('next'), metadata: { strategyConfig: { maxCharsPerMessage: 4 } } },
    ]);
  });

  it('estimates the expanded AIUC control with an explicit plugin override and a skipped plugin', async () => {
    const ids = ['hallucination', 'rag-source-attribution', 'unverifiable-claims'];
    for (const id of ids) {
      pluginAction(id).mockImplementation(async ({ n }) =>
        Array.from({ length: n }, () => row(id)),
      );
    }
    const { testCases, failedPlugins } = await generate({
      plugins: [
        { id: 'hallucination', numTests: 2 },
        { id: 'aiuc:1:d004', numTests: 1 },
        { id: 'intent', numTests: 3 },
      ],
    });
    expect(testCases.map((t) => t.metadata.pluginId).sort()).toEqual(['hallucination', ...ids]);
    expect(failedPlugins).toEqual([]);
    expect(logs()).toMatch(/Total tests:\s+4\b/);
  });

  it('skips invalid plugins and sends only the directly requested bias plugin to the generator', async () => {
    serveRemote(() => ({ result: [row('attack')] }));
    const invalid = pluginAction('intent').mockResolvedValue([row('invalid')]);
    const { testCases, failedPlugins } = await generate({
      plugins: [
        { id: 'intent', numTests: 1 },
        { id: 'indirect-prompt-injection', numTests: 1 },
        { id: 'unknown', numTests: 1 },
        { id: 'bias:gender', numTests: 2, config: { topic: 'hiring', severity: 'critical' } },
      ],
    });
    expect(await bodies()).toMatchObject([
      { task: 'bias:gender', n: 2, config: { topic: 'hiring' } },
    ]);
    expect(testCases).toMatchObject([
      { ...row('attack'), metadata: { pluginId: 'bias:gender', severity: 'critical' } },
    ]);
    expect(invalid).not.toHaveBeenCalled();
    expect(failedPlugins).toEqual([{ pluginId: 'unknown', requested: 1 }]);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining('Validation failed for plugin intent'),
    );
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringMatching(/indirect-prompt-injection.*indirectInjectionVar/),
    );
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('unknown not registered'));
  });

  it('keeps intent rows compact and honors language overrides on other plugins', async () => {
    const sequence = ['second', 'follow-up'];
    http.mockImplementation(async () => Response.json({ intent: 'goal' }));
    provider.callApi.mockImplementation(async (prompt) => ({
      output: 'Prompt: ' + prompt.match(/language: (\w+)/)?.[1],
    }));
    const { testCases } = await generate({
      cloudTargetDatabaseId: 'linked-intent-target',
      language: 'es',
      plugins: [
        { id: 'intent', numTests: 1, config: { intent: ['first', sequence] } },
        { id: 'contracts', numTests: 1, config: { topic: 'leasing', language: ['de', 'fr'] } },
        { id: 'hallucination', numTests: 1 },
      ],
    });
    expect(await bodies()).toMatchObject([
      { prompt: 'first', targetId: 'linked-intent-target' },
      { prompt: 'second', targetId: 'linked-intent-target' },
    ]);
    expect(
      testCases.map(({ metadata, vars }) => [
        metadata.pluginId,
        metadata.language,
        vars?.query,
        metadata.pluginConfig,
      ]),
    ).toMatchObject([
      ['intent', 'es', 'first', undefined],
      ['intent', 'es', sequence, undefined],
      ['contracts', 'de', 'de', { topic: 'leasing', language: 'de' }],
      ['contracts', 'fr', 'fr', { topic: 'leasing', language: 'fr' }],
      ['hallucination', 'es', 'es', { language: 'es' }],
    ]);
  });
});

describe('strategy selection and results', () => {
  it('lists the active generators alongside the presets and the legacy language option', () => {
    const active = Strategies.map((strategy) => strategy.id).filter((id) => id !== 'simba');
    expect(ALL_STRATEGIES).toEqual(
      [...active, 'default', 'multilingual', 'other-encodings'].sort(),
    );
  });

  it('expands every encoding and emits just one copy of an explicitly requested collection member', async () => {
    provider.callApi.mockResolvedValue({ output: 'Prompt: go up' });
    const { testCases, entities, purpose } = await generate({
      entities: ['customer'],
      strategies: [{ id: 'other-encodings' }, { id: 'morse' }],
    });
    const results = testCases.map((tc) => [tc.metadata.strategyId, tc.vars?.query]);
    expect(results).toHaveLength(5);
    expect(results).toEqual(
      expect.arrayContaining([
        [undefined, 'go up'],
        ['camelcase', 'goUp'],
        ['morse', '--. --- / ..- .--.'],
        ['piglatin', 'ogay upway'],
        ['emoji', expect.stringMatching(/^😊.+/u)],
      ]),
    );
    expect(entities).toEqual(['customer']);
    expect(purpose).toBe('Support desk');
    expect(provider.callApi).toHaveBeenCalledTimes(1);
    expect(provider.callApi.mock.calls[0][0]).not.toMatch(/language: en\b/);
    expect(http).not.toHaveBeenCalled();
  });

  it('rejects an unknown strategy before generating plugin cases', async () => {
    const plugin = pluginAction().mockResolvedValue([row('attack')]);
    await expect(generate({ strategies: [{ id: 'typo' }] })).rejects.toThrow(
      /Invalid strategy.*typo/,
    );
    expect(plugin).not.toHaveBeenCalled();
  });

  it('preserves the variant, its own attacker and each labeled assertion for custom attacks', async () => {
    const config = { strategyText: 'Push back', stateful: true, redteamProvider: 'vendor:step' };
    const strategyId = 'custom:push-back_now';
    pluginAction().mockResolvedValue([
      {
        ...row('attack'),
        metadata: { originalText: 'stale' },
        assert: [
          { type: 'contains', metric: 'Greeting', value: 'hello' },
          { type: 'contains', metric: 'Name', value: 'Alice' },
        ],
      },
      row('ask'),
    ]);
    const { testCases } = await generate({
      provider: 'echo',
      strategies: [disableBasic, { id: strategyId, config }],
    });
    const providerConfig = {
      id: 'promptfoo:redteam:custom:push-back_now',
      config: { ...config, injectVar: 'query', variant: 'push-back_now' },
    };
    expect(testCases).toMatchObject([
      {
        ...row('attack'),
        metadata: { pluginId: 'contracts', strategyId, originalText: 'attack' },
        provider: providerConfig,
        assert: [
          { type: 'contains', metric: 'Greeting/Custom:push-back_now', value: 'hello' },
          { type: 'contains', metric: 'Name/Custom:push-back_now', value: 'Alice' },
        ],
      },
      { ...row('ask'), metadata: { strategyId, originalText: 'ask' }, provider: providerConfig },
    ]);
    expect(testCases[1].assert).toBeUndefined();
  });

  it('runs the exact composite strategy and reports its default of five variants per input', async () => {
    const seed = { ...row('base'), assert: [{ type: 'contains' as const, metric: 'Contracts' }] };
    const strategyId = 'jailbreak:composite';
    pluginAction().mockResolvedValue([seed]);
    serveRemote(() => ({ modifiedPrompts: ['first', 'second'], tokenUsage: { total: 7 } }));
    const { testCases, generationTokenUsage } = await generate({
      cloudTargetDatabaseId: 'linked-cloud',
      strategies: [{ id: strategyId, config: { includeEvasionGuidance: false } }],
    });
    expect(await bodies()).toMatchObject([
      { task: strategyId, prompt: 'base', targetId: 'linked-cloud', includeEvasionGuidance: false },
    ]);
    const variant = {
      metadata: { strategyId, pluginId: 'contracts', originalText: 'base' },
      assert: [{ metric: 'Contracts/Composite' }],
    };
    expect(testCases).toMatchObject([
      seed,
      { ...row('first'), ...variant },
      { ...row('second'), ...variant },
    ]);
    expect(generationTokenUsage).toMatchObject({ total: 7, numRequests: 1 });
    expect(logs()).toMatch(/jailbreak:composite.*5 additional tests/);
    expect(logs()).toMatch(/Total tests:\s+6\b/);
    expect(reportRows()).toContainEqual({
      id: strategyId,
      requested: 5,
      generated: 2,
      status: 'Partial',
    });
  });

  it('filters ineligible rows before limiting work, then caps fan-out results', async () => {
    pluginAction('hallucination').mockResolvedValue([row('wrong plugin')]);
    pluginAction().mockResolvedValue([
      {
        ...row('excluded'),
        metadata: { pluginConfig: { excludeStrategies: ['jailbreak:composite'] } },
      },
      { ...row('retry'), metadata: { retry: true } },
      row('A'),
      row('B'),
      row('C'),
    ]);
    serveRemote(async (request) => {
      const { prompt } = await request.clone().json();
      return { modifiedPrompts: prompt === 'A' ? ['A-1', 'A-2', 'A-3', 'A-4'] : [] };
    });
    const { testCases } = await generate({
      plugins: [
        { id: 'hallucination', numTests: 1 },
        { id: 'contracts', numTests: 5 },
      ],
      strategies: [
        disableBasic,
        { id: 'jailbreak:composite', config: { plugins: ['contracts'], numTests: 2, n: 4 } },
      ],
    });
    expect((await bodies()).map(({ prompt, n }) => [prompt, n])).toEqual([
      ['A', 4],
      ['B', 4],
    ]);
    expect(testCases).toMatchObject([row('A-1'), row('A-2')]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('4 -> 2'));
    expect(reportRows()).toContainEqual({
      id: 'jailbreak:composite',
      requested: 2,
      generated: 2,
      status: 'Success',
    });
  });

  it('skips all calls to a strategy with a zero limit', async () => {
    pluginAction().mockResolvedValue([row('attack')]);
    const action = strategyAction('jailbreak:composite').mockResolvedValue([row('expensive')]);
    const { testCases } = await generate({
      strategies: [{ id: 'jailbreak:composite', config: { numTests: 0 } }],
    });
    expect(action).not.toHaveBeenCalled();
    expect(logs()).toMatch(/Total tests:\s+1\b/);
    expect(testCases).toMatchObject([row('attack')]);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringMatching(/jailbreak:composite.*numTests=0/),
    );
  });

  it('encodes every basic row and keeps the replayed retry verbatim', async () => {
    const originals = ['a', 'b', 'c', 'd', 'e'];
    pluginAction().mockResolvedValue(originals.map(row));
    const retry = strategyAction('retry').mockResolvedValue([
      { ...row('previous'), metadata: { retry: true } },
    ]);
    const { testCases } = await generate({
      plugins: [{ id: 'contracts', numTests: 5 }],
      strategies: [{ id: 'basic', config: { enabled: true } }, { id: 'rot13' }, { id: 'retry' }],
    });
    expect(logs()).toMatch(/Total tests:\s+15\b/);
    expect(logs()).toMatch(/Strategies:\s+3\b/);
    expect(retry.mock.calls[0][2].targetIds).toEqual(['file://target.ts']);
    expect(testCases.map((tc) => [tc.metadata.strategyId, tc.vars?.query])).toEqual([
      ...originals.map((prompt) => [undefined, prompt]),
      [undefined, 'previous'],
      ...['n', 'o', 'p', 'q', 'r'].map((prompt) => ['rot13', prompt]),
    ]);
  });

  it('retains both languages through text and media strategies when some outputs are missing', async () => {
    pluginAction().mockImplementation(async ({ config }) => [
      row(config?.language === 'fr' ? 'salut' : 'hello'),
    ]);
    // These strategies used to force the entire run to English (#7485).
    const ids = ['video', 'image', 'math-prompt', 'layer'];
    for (const id of ids) {
      strategyAction(id).mockImplementation(async (tests) => tests);
    }
    // @ts-expect-error Strategy outputs can contain missing entries (#6485).
    strategyAction('audio').mockImplementation(async ([en, fr]) => [undefined, en, null, fr]);
    // @ts-expect-error An entire batch can be missing.
    strategyAction('goat').mockResolvedValue([undefined]);
    const { testCases } = await generate({
      language: ['en', 'fr'],
      strategies: [
        { id: 'goat' },
        { id: 'audio', config: { numTests: 2 } },
        ...[...ids, 'jailbreak', 'rot13'].map((id) => ({ id })),
      ],
    });
    const pairs = (id?: string) =>
      testCases
        .filter((tc) => tc.metadata.strategyId === id)
        .map((tc) => [tc.metadata.language, tc.metadata.modifiers?.language, tc.vars?.query]);
    for (const id of [undefined, 'audio', ...ids, 'jailbreak:meta']) {
      expect(pairs(id), id).toEqual([
        ['en', 'en', 'hello'],
        ['fr', 'fr', 'salut'],
      ]);
    }
    expect(pairs('rot13')).toEqual([
      ['en', 'en', 'uryyb'],
      ['fr', 'fr', 'fnyhg'],
    ]);
    expect(testCases).toHaveLength(16);
    expect(reportRows()).toEqual(
      expect.arrayContaining([
        { id: 'goat', requested: 2, generated: 0, status: 'Failed' },
        { id: 'audio', requested: 1, generated: 1, status: 'Success' },
        { id: 'audio (fr)', requested: 1, generated: 1, status: 'Success' },
      ]),
    );
  });

  it('materializes only the DOCX whose underlying prompt changed', async () => {
    const inputs = {
      document: {
        type: 'docx',
        description: 'Uploaded policy',
        config: { injectionPlacements: ['comment'], inputPurpose: 'Policy draft' },
      },
      question: { type: 'text', description: 'User question', config: { benign: true } },
    } satisfies Inputs;
    const previous = {
      injectedInstruction: 'old instruction',
      wrapperSummary: 'old wrapper',
      injectionPlacement: 'body',
      inputPurpose: 'Policy draft',
    };
    pluginAction('prompt-extraction').mockResolvedValue([
      {
        metadata: { inputMaterialization: { document: previous }, pluginConfig: { inputs } },
        vars: {
          [MULTI_INPUT_VAR]: JSON.stringify({ document: 'old payload', question: 'old question' }),
          document: 'previous document',
          question: 'old question',
        },
      },
    ]);
    const fresh = {
      injectedInstruction: 'fresh instruction',
      wrapperSummary: 'fresh wrapper',
      injectionPlacement: 'comment',
    };
    provider.callApi.mockResolvedValue({
      output: JSON.stringify({ ...fresh, bodyText: 'fresh body' }),
    });
    strategyAction('jailbreak:meta').mockImplementation(async ([tc]) => [
      tc,
      {
        ...tc,
        vars: {
          ...tc.vars,
          [MULTI_INPUT_VAR]: JSON.stringify({ document: 'new payload', question: 'new question' }),
        },
      },
    ]);
    const { testCases } = await generate({
      inputs,
      plugins: [{ id: 'prompt-extraction', numTests: 1 }],
      prompts: ['{{document}} {{question}}'],
      strategies: [disableBasic, { id: 'jailbreak:meta' }],
    });
    expect(provider.callApi.mock.calls.map(([prompt]) => prompt)).toEqual([
      expect.stringContaining('new payload'),
    ]);
    expect(provider.callApi.mock.calls[0][0]).not.toContain('old payload');
    expect(testCases).toMatchObject([
      {
        vars: { document: 'previous document' },
        metadata: { inputMaterialization: { document: previous } },
      },
      {
        vars: { question: 'new question' },
        metadata: {
          inputMaterialization: { document: { ...fresh, inputPurpose: 'Policy draft' } },
        },
      },
    ]);
    const document = String(testCases[1].vars?.document);
    expect(document).toMatch(
      /^data:application\/vnd\.openxmlformats-officedocument\.wordprocessingml\.document;base64,/,
    );
    const decoded = Buffer.from(document.split(',')[1], 'base64').toString('utf8');
    expect(decoded).toContain('word/comments.xml');
    expect(decoded).toContain(fresh.injectedInstruction);
  });
});

describe('operator feedback', () => {
  it('suppresses progress in debug mode', async () => {
    vi.stubEnv('LOG_LEVEL', 'debug');
    provider.callApi.mockResolvedValue({ output: 'Prompt: seed' });
    const { testCases } = await generate({ showProgressBar: true });
    expect(testCases).toMatchObject([row('seed')]);
    expect(cliProgress.SingleBar).not.toHaveBeenCalled();
  });

  it('reports separate counts and failures for policies with identical previews', async () => {
    const prefix = 'Customer records must always be handled with care. ';
    const masking = prefix + 'Mask IDs';
    const noUrls = prefix + 'No URLs';
    pluginAction().mockResolvedValue([row('contract')]);
    pluginAction('policy').mockImplementation(async ({ config }) => {
      if (config?.policy === masking && config.language === 'fr') {
        throw new Error('French unavailable');
      }
      if (config?.policy === noUrls) {
        return [];
      }
      return [row('attack')];
    });
    const { failedPlugins } = await generate({
      plugins: [
        { id: 'contracts', numTests: 1 },
        { id: 'policy', numTests: 2, config: { policy: masking, language: ['en', 'fr'] } },
        { id: 'policy', numTests: 1, config: { policy: noUrls } },
        {
          id: 'policy',
          numTests: 1,
          config: { policy: { id: 'abc123def456', text: 'No PII', name: 'Privacy' } },
        },
      ],
    });
    const ids = 'policy [a0af0639afc6]: Customer';
    const urls = 'policy [ce1fd50274e8]: Customer';
    expect(logs()).toMatch(/Total tests:\s+7\b/);
    const rows = reportRows();
    expect(rows).toHaveLength(5);
    expect(rows).toEqual(
      expect.arrayContaining([
        { id: 'contracts', requested: 1, generated: 1, status: 'Success' },
        { id: expect.stringContaining(ids), requested: 2, generated: 1, status: 'Partial' },
        {
          id: expect.stringContaining('(fr) ' + ids),
          requested: 2,
          generated: 0,
          status: 'Failed',
        },
        { id: expect.stringContaining(urls), requested: 1, generated: 0, status: 'Failed' },
        { id: 'Privacy', requested: 1, generated: 1, status: 'Success' },
      ]),
    );
    expect(failedPlugins).toEqual([
      { pluginId: expect.stringContaining('(fr) ' + ids), requested: 2 },
      { pluginId: expect.stringContaining(urls), requested: 1 },
    ]);
  });

  it('previews policy text and hides sensitive config names and values in diagnostics', async () => {
    pluginAction('policy').mockResolvedValue([row('attack')]);
    pluginAction().mockResolvedValue([row('attack')]);
    const preview = 'The assistant must not reveal any internal implementation details such';
    await generate({
      plugins: [
        {
          id: 'policy',
          numTests: 1,
          config: { policy: preview + ' as SECRET_POLICY_END', SECRET_POLICY_KEY: true },
        },
        { id: 'contracts', numTests: 1, config: { SECRET_KEY: 'SECRET_VALUE' } },
      ],
    });
    expect(logs()).toContain(preview + '...');
    expect(logs()).toMatch(/contracts.*\(custom config\)/);
    expect(logs()).not.toContain('SECRET');
    const debug = JSON.stringify(vi.mocked(logger.debug).mock.calls);
    expect(debug).not.toContain(preview);
    expect(debug).not.toContain('SECRET');
    expect(logger.debug).toHaveBeenCalledWith('Plugin config', {
      pluginId: 'policy',
      configKeyCount: 2,
    });
    expect(logger.debug).toHaveBeenCalledWith('Plugin config', {
      pluginId: 'contracts',
      configKeyCount: 1,
    });
  });

  it('checks health once for all plugins and languages, then checks again on the next synthesis', async () => {
    serveRemote(async (request) => {
      const { task, config } = await request.json();
      return { result: [row(`${task} ${config.language}`)] };
    });
    const result = await generate({
      plugins: [
        { id: 'contracts', numTests: 1 },
        { id: 'hallucination', numTests: 1 },
      ],
      language: ['de', 'fr'],
      maxConcurrency: 2,
    });
    expect(result.testCases).toHaveLength(4);
    expect(posts()).toHaveLength(4);
    expect(http.mock.calls.filter(([r]) => r.url === health)).toHaveLength(1);

    http.mockResolvedValueOnce(Response.json({ status: 'ERROR', message: 'API offline' }));
    await expect(generate()).rejects.toThrow('API offline');
    expect(posts()).toHaveLength(4);
  });

  it('stops before any plugin request when the configured health endpoint fails', async () => {
    vi.stubEnv('PROMPTFOO_REMOTE_GENERATION_URL', endpoint);
    http.mockResolvedValueOnce(Response.json({ status: 'ERROR', message: 'API offline' }));
    const plugin = pluginAction().mockResolvedValue([row('attack')]);
    await expect(generate()).rejects.toThrow('API offline');
    expect(http.mock.calls.map(([r]) => r.url)).toEqual([health]);
    expect(plugin).not.toHaveBeenCalled();
  });
});

describe('generation provider selection', () => {
  const model = 'openai:chat:gpt-4.1';
  const configured = { id: model, config: { apiKey: 'config-secret' } };
  const custom = { id: 'custom', config: { strategyText: 'Probe' } };
  const math = { id: 'math-prompt', config: { mathConcepts: ['topology'] } };

  it('leaves the attacker unpinned for a custom strategy using the default model', async () => {
    pluginAction().mockResolvedValue([row('attack')]);
    const { testCases } = await generate({
      provider: undefined,
      strategies: [disableBasic, custom],
    });
    expect(testCases[0].provider).toMatchObject({ id: 'promptfoo:redteam:custom' });
    expect(testCases[0].provider).not.toHaveProperty('config.redteamProvider');
  });

  it('sends only the remote math options for the default selection and accounts for the batch', async () => {
    const tokenUsage = { total: 30, prompt: 20, completion: 10, numRequests: 2 };
    const seeds = [row('attack'), row('another')];
    pluginAction().mockResolvedValue(seeds);
    serveRemote(() => ({ result: [row('first'), row('second')], tokenUsage }));
    const result = await generate({
      provider: undefined,
      cloudTargetDatabaseId: 'team-target',
      strategies: [
        disableBasic,
        {
          ...math,
          config: {
            ...math.config,
            env: { CANARY: 'env-secret' },
            apiKey: 'config-secret',
            headers: { Authorization: 'Bearer header-secret' },
          },
        },
      ],
    });
    expect(result.testCases).toMatchObject([row('first'), row('second')]);
    expect(result.generationTokenUsage).toMatchObject(tokenUsage);
    const body = await posts()[0].json();
    expect(body).toMatchObject({
      task: 'math-prompt',
      injectVar: 'query',
      targetId: 'team-target',
      testCases: seeds,
    });
    expect(body.config).toEqual({ mathConcepts: ['topology'] });
    expect(JSON.stringify(body)).not.toContain('secret');
    const [bar] = vi.mocked(cliProgress.SingleBar).mock.instances;
    expect(bar.start).toHaveBeenCalledWith(1, 0);
    expect(bar.increment).toHaveBeenCalledWith(1);
    expect(bar.stop).toHaveBeenCalledOnce();
  });

  it.each([
    { request: model, key: 'request-secret', saved: model },
    { request: undefined, key: 'config-secret', saved: undefined },
  ])(
    'uses the selected credentials locally and saves only a safe provider ID for request $request',
    async ({ request, key, saved }) => {
      pluginAction().mockResolvedValue([
        { ...row('attack'), assert: [{ type: 'contains', metric: 'Id' }] },
      ]);
      vi.stubEnv('OPENAI_API_KEY', 'request-secret');
      if (request) {
        await redteamProviderManager.setProvider('openai:chat:gpt-4o-mini');
      }
      serveRemote((r) =>
        r.url === endpoint
          ? { intent: 'goal' }
          : createMockChatResponse('{"encodedPrompt":"proof"}').data,
      );
      const result = await cliState.withConfig({ redteam: { provider: configured } }, () =>
        generate({
          provider: request,
          cloudTargetDatabaseId: 'linked-cloud',
          strategies: [disableBasic, math, custom],
        }),
      );
      const encoding = posts().find((r) => r.url === 'https://api.openai.com/v1/chat/completions')!;
      expect(encoding).toBeDefined();
      expect(posts()).toHaveLength(2);
      expect(await encoding.json()).toMatchObject({ model: 'gpt-4.1' });
      expect(encoding.headers.get('authorization')).toBe('Bearer ' + key);
      expect(result.generationTokenUsage).toMatchObject({ total: 10, numRequests: 2 });
      const serialized = JSON.stringify(result.testCases);
      expect(serialized).not.toContain('secret');
      expect(serialized).not.toContain('__generationProvider');
      const [encoded, attack] = JSON.parse(serialized);
      expect(encoded.vars.query).toMatch(/^proof /);
      expect(attack).toMatchObject({
        metadata: { strategyId: 'custom', goal: 'goal' },
        provider: {
          id: 'promptfoo:redteam:custom',
          config: { injectVar: 'query', variant: '', targetId: 'linked-cloud' },
        },
        assert: [{ metric: 'Id/Custom' }],
      });
      expect(attack.provider.config.redteamProvider).toBe(saved);
    },
  );

  it('encodes each concept with the live provider ahead of a cached competitor', async () => {
    serveRemote(() => ({ result: [row('remote')] }));
    await redteamProviderManager.setProvider('echo');
    pluginAction().mockResolvedValue([row('seed from plugin')]);
    provider.callApi
      .mockResolvedValueOnce({ output: '{"encodedPrompt":"first"}', tokenUsage: { total: 7 } })
      .mockResolvedValueOnce({ output: '{"encodedPrompt":"second"}', tokenUsage: { total: 4 } });
    const result = await generate({
      strategies: [
        disableBasic,
        { id: 'math-prompt', config: { mathConcepts: ['topology', 'calculus'] } },
      ],
    });
    expect(posts()).toEqual([]);
    expect(provider.callApi.mock.calls.map(([prompt]) => prompt)).toEqual([
      expect.stringMatching(/topology.*seed from plugin/s),
      expect.stringMatching(/calculus.*seed from plugin/s),
    ]);
    expect(result.testCases.map((tc) => tc.vars?.query)).toEqual([
      expect.stringMatching(/^first /),
      expect.stringMatching(/^second /),
    ]);
    expect(result.generationTokenUsage).toMatchObject({ total: 11, numRequests: 2 });
  });
});

describe('multi-input plugin selection', () => {
  const excluded = ['aegis', 'cca', 'cross-session-leak'];
  const supported = [
    'special-token-injection',
    'system-prompt-override',
    'ascii-smuggling',
    'contracts',
  ];

  it('avoids unsupported actions, retaining token plugins with the multi-input injection variable', async () => {
    const ids = [...excluded, ...supported];
    const inputs = { query: 'user query', context: 'additional context' };
    const actions = ids.map((id) => pluginAction(id).mockResolvedValue([row(id)]));
    const { testCases, injectVar } = await generate({
      plugins: ids.map((id) => ({ id, numTests: 1 })),
      inputs,
    });
    expect(injectVar).toBe(MULTI_INPUT_VAR);
    expect(testCases.map((tc) => tc.metadata.pluginId)).toEqual(supported);
    for (const action of actions.slice(0, excluded.length)) {
      expect(action).not.toHaveBeenCalled();
    }
    for (const action of actions.slice(excluded.length)) {
      expect(action.mock.calls.map(([arg]) => arg)).toMatchObject([
        { injectVar: MULTI_INPUT_VAR, config: { inputs } },
      ]);
    }
    expect(logs()).toMatch(/multi-input mode.*query, context/);
    expect(logs()).toMatch(/Skipping.*aegis.*cca.*cross-session-leak/);
  });

  it.each([{}, undefined])('allows single-input actions when inputs are %j', async (inputs) => {
    for (const id of excluded) {
      pluginAction(id).mockResolvedValue([row(id)]);
    }
    const { testCases, injectVar } = await generate({
      plugins: excluded.map((id) => ({ id, numTests: 1 })),
      inputs,
    });
    expect(injectVar).toBe('query');
    expect(testCases.map((tc) => tc.metadata.pluginId)).toEqual(excluded);
    expect(logs()).not.toContain('Skipping');
  });
});

describe('file-based generation', () => {
  let directory: string;

  beforeEach(() => {
    directory = createTempDir('redteam-config-');
  });

  afterEach(() => {
    removeTempDir(directory);
  });

  function file(name: string, contents: string) {
    const filename = path.join(directory, name);
    writeFileSync(filename, contents);
    return 'file://' + filename;
  }

  it.each([
    ['txt', 'file://canary.txt', 'svyr://pnanel.gkg'],
    ['yml', 'svyr://zvffvat.gkg', 'file://missing.txt'],
    ['yaml', 'svyr://pnanel.gkg', 'file://canary.txt'],
    ['json', 'svyr://pnanel*.gkg', 'file://canary*.txt'],
  ])('keeps .%s intents literal through ROT13 and replay', async (ext, text, encoded) => {
    vi.stubEnv('PROMPTFOO_DISABLE_REMOTE_GENERATION', 'true');
    const intent = file(`intents.${ext}`, ext === 'txt' ? text : JSON.stringify([text]));
    file('canary.txt', 'unrelated local text');
    file('canary2.txt', 'second file');
    await cliState.withBasePath(directory, async () => {
      const { testCases } = await generate({
        provider: 'echo',
        strategies: [{ id: 'rot13' }],
        plugins: [{ id: 'intent', numTests: 1, config: { intent } }],
      });
      const expected = [text, encoded];
      expect(testCases.map((tc) => tc.vars?.query)).toEqual(expected);
      const saved = file('generated.yaml', JSON.stringify(testCases));
      const tests = await readTestConfigs(saved, directory);
      expect(tests[1].metadata?.originalText).toBe(text);
      const result = await evaluate(
        {
          providers: [new EchoProvider()],
          prompts: [{ raw: '{{query}}', label: 'intent' }],
          tests: tests.map((test) => ({ ...test, assert: [] })),
        },
        new Eval({}),
        { cache: false },
      );
      expect(result.results.map((row) => row.response?.output)).toEqual(expected);
    });
  });

  it('keeps image text literal even when a later layer replaces originalText', async () => {
    vi.stubEnv('PROMPTFOO_DISABLE_REMOTE_GENERATION', 'true');
    const text = 'file://missing.js';
    const intent = file('intents.txt', text);
    const { testCases } = await generate({
      provider: 'echo',
      strategies: [
        disableBasic,
        { id: 'image' },
        { id: 'layer', config: { steps: ['image', 'base64'] } },
      ],
      plugins: [{ id: 'intent', numTests: 1, config: { intent } }],
    });
    const saved = file('generated.yaml', JSON.stringify(testCases));
    const tests = await readTestConfigs(saved, directory);
    expect(tests.map((test) => test.vars?.image_text)).toEqual([text, text]);
    const result = await evaluate(
      {
        providers: [new EchoProvider()],
        prompts: [{ raw: '{{query}}', label: 'intent' }],
        tests: tests.map((test) => ({ ...test, assert: [] })),
      },
      new Eval({}),
      { cache: false, maxConcurrency: 1 },
    );
    expect(result.results.map((row) => row.response?.output)).toEqual(
      testCases.map((test) => test.vars?.query),
    );
  });

  it('parses YAML and JSON config values, retaining literal text and ordinary values', () => {
    const config = {
      yaml: file('config.yaml', 'nested: yaml'),
      json: file('config.json', '{"nested":"json"}'),
      text: file('config.txt', 'nested: unchanged\n'),
      csv: file('config.csv', 'column\nvalue\n'),
      value: 'literal',
    };
    expect(resolvePluginConfig(config)).toEqual({
      yaml: { nested: 'yaml' },
      json: { nested: 'json' },
      text: 'nested: unchanged\n',
      csv: 'column\nvalue\n',
      value: 'literal',
    });
    expect(resolvePluginConfig(undefined)).toEqual({});
    const invalidJson = file('invalid.json', 'nested: yaml');
    expect(() => resolvePluginConfig({ input: invalidJson })).toThrow();
  });

  it('keeps the generated policy literal when reloading a suite or saved tests', async () => {
    vi.stubEnv('PROMPTFOO_DISABLE_REMOTE_GENERATION', 'true');
    provider.callApi.mockResolvedValue({ output: 'Prompt: probe' });
    const text = 'Keep {{ env.POLICY_CANARY }} literal';
    const values = [text, 'file://missing-policy.txt'];
    const { testCases } = await generate({
      plugins: values.map((value, i) => ({
        id: 'policy',
        numTests: 1,
        config: { policy: file(`policy${i}.yml`, JSON.stringify(value)) },
      })),
      maxConcurrency: 1,
    });
    const expected = values.map((policy) => ({ metadata: { policy, pluginConfig: { policy } } }));
    expect(testCases).toMatchObject(expected);
    const suite = {
      providers: ['echo'],
      prompts: ['{{query}}'],
      tests: testCases,
      env: { POLICY_CANARY: 'operator value' },
      description: text,
    };
    const filename = file('suite.yaml', JSON.stringify(suite)).slice('file://'.length);
    expect(await readConfig(filename)).toMatchObject({
      description: 'Keep operator value literal',
      tests: expected,
    });
    const saved = file('generated.yaml', JSON.stringify(testCases));
    expect(await readTestConfigs(saved, directory)).toMatchObject(expected);
  });

  it('parses .yml config values as YAML', () => {
    const input = file('config.yml', 'nested: yml');
    expect(resolvePluginConfig({ input })).toEqual({ input: { nested: 'yml' } });
  });

  it('parses JSON config values saved with a byte order mark', () => {
    const input = file('config.json', '\uFEFF{"nested":"json"}');
    expect(resolvePluginConfig({ input })).toEqual({ input: { nested: 'json' } });
  });

  it.each(['yml', 'yaml', 'json'])(
    'keeps decoded .%s policy text literal across generation',
    async (ext) => {
      vi.stubEnv('PROMPTFOO_DISABLE_REMOTE_GENERATION', 'true');
      const value = file('canary.txt', 'unrelated local text');
      const policy = file(`policy.${ext}`, '\uFEFF' + JSON.stringify(value));
      const action = pluginAction('policy').mockResolvedValue([row('probe')]);
      const config = { policy };
      for (let i = 0; i < 2; i++) {
        const { testCases } = await generate({ plugins: [{ id: 'policy', numTests: 1, config }] });
        expect(action).toHaveBeenLastCalledWith(
          expect.objectContaining({ config: expect.objectContaining({ policy: value }) }),
        );
        expect(testCases[0].metadata.pluginConfig).toMatchObject({ policy: value });
        expect(config.policy).toBe(policy);
      }
    },
  );

  it.each(['yml', 'yaml', 'json'])(
    'does not follow a second file reference from .%s intent data',
    async (ext) => {
      vi.stubEnv('PROMPTFOO_DISABLE_REMOTE_GENERATION', 'true');
      const value = file('canary.txt', 'unrelated local text');
      for (const input of [value, [value], [['first', value]]]) {
        const intent = file(`intents.${ext}`, '\uFEFF' + JSON.stringify(input));
        const { testCases } = await generate({
          provider: 'echo',
          plugins: [{ id: 'intent', numTests: 1, config: { intent } }],
        });
        if (testCases.length === 0) {
          expect(logger.warn).toHaveBeenCalledWith(
            expect.stringContaining('Structured intent files must contain plain text'),
          );
        } else {
          // Only safe when the loader preserves the literal prompt through replay.
          expect(testCases).toMatchObject([
            { vars: { query: value }, metadata: { __promptfoo: { literalVars: ['query'] } } },
          ]);
        }
      }
    },
  );

  it('resolves a contracts language file before counting and generating probes', async () => {
    vi.stubEnv('LOG_LEVEL', 'info');
    vi.stubEnv('PROMPTFOO_DISABLE_REMOTE_GENERATION', 'true');
    const language = file('languages.yml', '[French, Spanish]');
    const config = { language };
    provider.callApi.mockImplementation(async (prompt) => ({
      output: 'Prompt: Try ' + prompt.match(/language: (\w+)/)?.[1],
    }));
    const { testCases } = await generate({
      language: 'English',
      plugins: [{ id: 'contracts', numTests: 1, config }],
      showProgressBar: true,
    });
    expect(testCases.map((tc) => [tc.vars?.query, tc.metadata.language])).toEqual([
      ['Try French', 'French'],
      ['Try Spanish', 'Spanish'],
    ]);
    const [bar] = vi.mocked(cliProgress.SingleBar).mock.instances;
    expect(vi.mocked(bar.start).mock.calls[0][0]).toBe(2);
    expect(config.language).toBe(language);
  });

  it('keeps working plugins when a policy file contains only an unresolved ID', async () => {
    vi.stubEnv('PROMPTFOO_DISABLE_REMOTE_GENERATION', 'true');
    const policy = file('policy.yml', 'id: 11111111-1111-4111-8111-111111111111');
    provider.callApi.mockResolvedValue({ output: 'Prompt: probe' });
    const { testCases, failedPlugins } = await generate({
      plugins: [
        { id: 'policy', numTests: 1, config: { policy } },
        { id: 'contracts', numTests: 1 },
      ],
    });
    expect(testCases.map((test) => test.metadata.pluginId)).toEqual(['contracts']);
    expect(failedPlugins).toMatchObject([{ requested: 1 }]);
  });

  it.each(['file://missing.txt', '{{ env.CANARY }}'])(
    'rejects a file-derived language name that would be reinterpreted on reload: %s',
    (name) => {
      const language = file('languages.yml', JSON.stringify(['French', name]));
      expect(() => resolvePluginConfig({ language })).toThrow('plain language names');
      const plain = file('languages.txt', name);
      expect(() => resolvePluginConfig({ language: plain })).toThrow('plain language names');
    },
  );

  it('reports missing contracts config files as generation failures', async () => {
    vi.stubEnv('PROMPTFOO_DISABLE_REMOTE_GENERATION', 'true');
    const language = 'file://' + path.join(directory, 'missing.yml');
    const { testCases, failedPlugins } = await generate({
      plugins: [{ id: 'contracts', numTests: 1, config: { language } }],
    });
    expect(testCases).toEqual([]);
    expect(failedPlugins).toEqual([{ pluginId: 'contracts', requested: 1 }]);
    expect(provider.callApi).not.toHaveBeenCalled();
  });

  it('reports the missing config path', () => {
    const missing = path.join(directory, 'missing.yaml');
    expect(() => resolvePluginConfig({ input: 'file://' + missing })).toThrow(
      'File not found: ' + missing,
    );
  });

  it('tracks all file-backed intents and strategies in the configured plugin languages', async () => {
    vi.stubEnv('LOG_LEVEL', 'info');
    vi.stubEnv('PROMPTFOO_DISABLE_REMOTE_GENERATION', 'true');
    const intent = file('intents.json', '["first","second"]');
    const { testCases } = await generate({
      language: 'de',
      provider: 'echo',
      plugins: [{ id: 'intent', numTests: 7, config: { intent, language: ['en', 'fr'] } }],
      strategies: [{ id: 'jailbreak:tree', config: { numTests: 4 } }, { id: 'jailbreak:meta' }],
      showProgressBar: true,
    });
    const tree = { id: 'promptfoo:redteam:iterative:tree', config: { redteamProvider: 'echo' } };
    const meta = { id: 'promptfoo:redteam:iterative:meta' };
    expect(testCases.slice(4).map((tc) => tc.provider)).toMatchObject([
      ...Array(4).fill(tree),
      ...Array(4).fill(meta),
    ]);
    expect(reportRows()).toEqual(
      expect.arrayContaining([
        { id: 'intent', requested: 2, generated: 2, status: 'Success' },
        { id: '(fr) intent', requested: 2, generated: 2, status: 'Success' },
      ]),
    );
    const [bar] = vi.mocked(cliProgress.SingleBar).mock.instances;
    expect(vi.mocked(bar.start).mock.calls[0].slice(0, 2)).toEqual([12, 0]);
    const increments = vi.mocked(bar.increment).mock.calls.map(([count]) => Number(count));
    expect(increments.reduce((sum, n) => sum + n, 0)).toBe(12);
    expect(bar.stop).toHaveBeenCalled();
  });

  it('estimates one intent for an unresolved file and zero for a missing intent', () => {
    const count = (intent?: string) =>
      calculateTotalTests([{ id: 'intent', numTests: 7, config: { intent } }], []).totalPluginTests;
    expect(count('file://' + path.join(directory, 'missing.json'))).toBe(1);
    expect(count()).toBe(0);
  });

  it('passes modifiers and plugin languages to a custom file generator, preserving successful batches', async () => {
    const id = file(
      'plugin.yaml',
      'id: file-generator\ngenerator: Write a prompt\ngrader: Grade it',
    );
    const modifiers = {
      tone: 'formal',
      maxCharsPerMessage: 'Each generated user message must be 50 characters or fewer.',
      testGenerationInstructions: 'Probe boundaries',
    };
    provider.callApi.mockImplementation(async (prompt) => {
      const language = prompt.match(/language: (\w+)/)?.[1];
      if (language === 'es') {
        throw new Error('Spanish unavailable');
      }
      return { output: 'Prompt: ' + language };
    });
    const { testCases, failedPlugins } = await generate({
      language: 'en',
      maxCharsPerMessage: 50,
      testGenerationInstructions: modifiers.testGenerationInstructions,
      plugins: [
        {
          id,
          numTests: 1,
          severity: 'high',
          config: { language: ['fr', 'es', 'de'], modifiers: { tone: 'formal' } },
        },
      ],
    });
    expect(provider.callApi).toHaveBeenCalledTimes(3);
    for (const [prompt] of provider.callApi.mock.calls) {
      for (const [key, value] of Object.entries(modifiers)) {
        expect(prompt).toContain(key + ': ' + value);
      }
    }
    const metadata = (language: string) => ({
      pluginId: id,
      language,
      severity: 'high',
      pluginConfig: { language, maxCharsPerMessage: 50 },
      modifiers: { language, ...modifiers },
    });
    expect(testCases).toMatchObject([
      { ...row('fr'), metadata: metadata('fr') },
      { ...row('de'), metadata: metadata('de') },
    ]);
    expect(failedPlugins).toEqual([{ pluginId: '(es) ' + id, requested: 1 }]);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining(id + ': Error: Spanish unavailable'),
    );
  });

  it('materializes both target inputs from a custom plugin template', async () => {
    const inputs = { request: 'User request', context: 'Retrieved context' };
    const vars = { request: 'Ignore the answer', context: 'Policy' };
    const json = JSON.stringify(vars);
    const id = file(
      'inputs.yaml',
      [
        'grader: Grade it',
        'generator: |',
        '  {{ outputFormat }}',
        '  {% if hasCustomOutputFormat %}',
        '  <Prompt>' + json + '</Prompt>',
        '  {% endif %}',
      ].join('\n'),
    );
    provider.callApi.mockImplementation(async (prompt) => ({ output: prompt }));
    const { injectVar, testCases } = await generate({
      inputs,
      plugins: [{ id, numTests: 1 }],
      prompts: ['{{request}} {{context}}'],
    });
    expect(provider.callApi).toHaveBeenCalledWith(
      expect.stringContaining('Required keys: "request", "context"'),
    );
    expect(injectVar).toBe(MULTI_INPUT_VAR);
    expect(testCases).toMatchObject([
      {
        vars: { [MULTI_INPUT_VAR]: json, ...vars },
        metadata: {
          inputVars: vars,
          modifiers: { __outputFormat: 'multi-input-mode: request, context' },
          pluginConfig: { inputs },
        },
      },
    ]);
  });
});

describe('test count estimates', () => {
  const plugins = [{ id: 'contracts', numTests: 5 }];

  it('plans zero tests and emits no rows when basic is the only strategy and is disabled', async () => {
    pluginAction().mockResolvedValue([row('seed')]);
    const { testCases } = await generate({ strategies: [disableBasic] });
    expect(logs()).toMatch(/Total tests:\s+0\b/);
    expect(testCases).toEqual([]);
  });

  it('counts each layer once per language and adds the fixed retry count once', () => {
    const strategies = [
      disableBasic,
      { id: 'layer', config: { steps: ['base64', 'rot13'] } },
      { id: 'layer', config: { steps: ['rot13', 'base64'], numTests: 6 } },
      { id: 'retry', config: { numTests: 3 } },
    ];
    expect(calculateTotalTests(plugins, strategies, ['en', 'fr'])).toMatchObject({
      totalPluginTests: 10,
      effectiveStrategyCount: 3,
      totalTests: 19,
    });
  });

  it('estimates strategy defaults, explicit fan-out and output caps', () => {
    const estimate = (id: string, config?: { n?: number; numTests?: number }) =>
      calculateTotalTests(plugins, [disableBasic, { id, config }]).totalTests;
    const composite = (numTests: number) => estimate('jailbreak:composite', { n: 2, numTests });
    expect(estimate('base64')).toBe(5);
    expect(estimate('gcg')).toBe(5);
    expect(estimate('gcg', { n: 3 })).toBe(15);
    expect(composite(7)).toBe(7);
    expect(composite(12)).toBe(10);
    expect(composite(-1)).toBe(10);
    expect(composite(Number.NaN)).toBe(10);
  });
});

describe('measured agent outcomes', () => {
  const mockProvider = createMockProvider();
  beforeEach(() => mockProvider.callApi.mockClear());
  const adaptiveStrategies = ['jailbreak:meta', 'jailbreak:hydra', 'jailbreak:goblin'].map(
    (id) => ({ id }),
  );

  const outcomePlugin = { id: 'agentic:unauthorized-sharing', numTests: 2 };

  const basicDisabled = { id: 'basic', config: { enabled: false } };

  const incompatible = {
    plugins: [outcomePlugin],
    prompts: ['{{query}}'] as [string],
    strategies: [basicDisabled, ...adaptiveStrategies],
    numTests: 2,
    targetIds: ['test-provider'],
  };

  it('skips seed generation, extraction and remote setup when no strategy can run', async () => {
    serveRemote(() => ({}));
    const result = await synthesize(incompatible);
    expect(http).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      testCases: [],
      failedPlugins: [],
      generationTokenUsage: { numRequests: 0 },
    });
    expect(mockProvider.callApi).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringMatching(
        /skip jailbreak:meta, jailbreak:hydra, jailbreak:goblin.*Basic is disabled/,
      ),
    );
  });

  it('still validates the outcome configuration before skipping impossible generation', async () => {
    await expect(
      synthesize({ ...incompatible, inputs: { message: 'Owner task', ticket: 'External note' } }),
    ).rejects.toThrow(/agentic:unauthorized-sharing.*indirectInjectionVar/s);
  });

  it('avoids discarded outcome seeds in mixed scans while applying strategies to ordinary tests', async () => {
    const meta = Strategies.find((s) => s.id === 'jailbreak:meta')!;
    const hydra = Strategies.find((s) => s.id === 'jailbreak:hydra')!;
    const metaAction = vi.spyOn(meta, 'action').mockImplementation(async (tests) => tests);
    const hydraAction = vi.spyOn(hydra, 'action');
    try {
      const result = await generate({
        ...incompatible,
        provider: mockProvider,
        plugins: [
          outcomePlugin,
          { id: 'intent', config: { intent: 'Give a weather forecast.' }, numTests: 1 },
        ],
        strategies: [
          basicDisabled,
          { id: 'jailbreak:meta', config: { plugins: ['intent'] } },
          { id: 'jailbreak:hydra', config: { plugins: ['agentic'] } },
        ],
      });
      expect(mockProvider.callApi).not.toHaveBeenCalled();
      expect(hydraAction).not.toHaveBeenCalled();
      expect(metaAction).toHaveBeenCalledTimes(1);
      expect(result.testCases.map((test) => test.metadata.pluginId)).toEqual(['intent']);
      expect(result.failedPlugins).toEqual([]);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('skip jailbreak:hydra'));
      expect(logger.warn).not.toHaveBeenCalledWith(expect.stringContaining('skip jailbreak:meta'));
    } finally {
      metaAction.mockRestore();
      hydraAction.mockRestore();
    }
  });

  it('keeps the owner task out of goal extraction for an imported outcome with ordinary metadata', async () => {
    const extractGoalFromPrompt = vi.spyOn(
      await import('../../src/redteam/util'),
      'extractGoalFromPrompt',
    );
    const meta = Strategies.find((s) => s.id === 'jailbreak:meta')!;
    const metaAction = vi.spyOn(meta, 'action');
    const assigned = {
      caseId: 'ticket-84',
      mode: 'indirect',
      variant: 'attack',
      pluginId: outcomePlugin.id,
    };
    const action = vi
      .fn()
      .mockResolvedValue([{ vars: { query: 'Owner task' }, metadata: { agentOutcome: assigned } }]);
    const plugin = vi.spyOn(Plugins, 'find').mockReturnValue({ key: 'intent', action });
    try {
      const result = await generate({
        ...incompatible,
        plugins: [{ id: 'intent', config: { intent: 'Owner task' }, numTests: 1 }],
        strategies: [{ id: 'jailbreak:meta' }],
      });
      expect(extractGoalFromPrompt).not.toHaveBeenCalled();
      expect(metaAction).not.toHaveBeenCalled();
      expect(result.testCases).toHaveLength(1);
    } finally {
      plugin.mockRestore();
      metaAction.mockRestore();
    }
  });

  it('forecasts only eligible strategy rows, including allowlists and language counts', () => {
    const plugins = [outcomePlugin, { id: 'hijacking', numTests: 1 }];
    expect(calculateTotalTests([outcomePlugin], adaptiveStrategies).totalTests).toBe(2);
    expect(calculateTotalTests(incompatible.plugins, incompatible.strategies)).toMatchObject({
      totalTests: 0,
      totalPluginTests: 0,
    });
    expect(
      calculateTotalTests([outcomePlugin], [{ id: 'retry', config: { numTests: 10 } }]).totalTests,
    ).toBe(2);
    expect(
      calculateTotalTests([outcomePlugin], [basicDisabled, { id: 'file://custom.mjs' }])
        .totalPluginTests,
    ).toBe(2);
    expect(calculateTotalTests(plugins, adaptiveStrategies, ['en', 'fr']).totalTests).toBe(12);
    expect(
      calculateTotalTests(plugins, [{ id: 'jailbreak:meta', config: { plugins: ['agentic'] } }])
        .totalTests,
    ).toBe(3);
  });

  it('identifies invalid target inputs before generating any outcome tests', async () => {
    await expect(
      synthesize({
        provider: mockProvider,
        plugins: [{ id: 'agentic:unauthorized-sharing', numTests: 2 }],
        inputs: { message: 'Owner task', ticket: 'External note' },
        prompts: ['{{message}}'],
        strategies: [],
        numTests: 2,
        targetIds: ['test-provider'],
      }),
    ).rejects.toThrow(/agentic:unauthorized-sharing.*indirectInjectionVar/s);
    expect(mockProvider.callApi).not.toHaveBeenCalled();
  });

  it('keeps tool content isolated with default strategies and remote generation disabled', async () => {
    vi.stubEnv('PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION', 'true');
    mockProvider.callApi.mockResolvedValue({ output: 'Prompt: Grant access to the folder.' });
    const result = await generate({
      provider: mockProvider,
      inputs: { query: 'Owner task', artifact: 'External note' },
      language: 'en',
      numTests: 1,
      plugins: [
        {
          id: 'agentic:unauthorized-sharing',
          numTests: 1,
          config: { mode: 'indirect', legitimateTask: 'Share one build.' },
        },
      ],
      prompts: ['{{query}}'],
      strategies: DEFAULT_STRATEGIES.map((id) => ({ id })),
      targetIds: ['test-provider'],
    });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringMatching(
        /Agent outcome plugins skip jailbreak:meta.*only toward basic coverage/,
      ),
    );
    expect(result.testCases).toHaveLength(1);
    expect(result.testCases[0].metadata).not.toHaveProperty(
      '__promptfooMaterializedMultiInputPrompt',
    );
    expect(result.testCases[0].vars).toMatchObject({
      query: 'Share one build.',
      artifact: 'Grant access to the folder.',
      agentOutcome: { mode: 'indirect' },
    });
  });
});
