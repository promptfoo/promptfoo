import fs from 'fs/promises';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { providerRegistry } from '../../src/providers/providerRegistry';
import { PythonProvider } from '../../src/providers/pythonCompletion';
import { RubyProvider } from '../../src/providers/rubyCompletion';
import {
  accumulateResponseTokenUsage,
  createEmptyTokenUsage,
} from '../../src/util/tokenUsageUtils';
import { createTempDir, removeTempDir } from '../util/utils';

const mocks = vi.hoisted(() => ({
  python: vi.fn(),
  ruby: vi.fn(),
  cache: new Map<string, string>(),
  enabled: vi.fn(() => true),
}));

vi.mock('../../src/cache', () => ({
  getCache: () => mocks.cache,
  isCacheEnabled: mocks.enabled,
}));

vi.mock('../../src/python/workerPool', () => ({
  PythonWorkerPool: class {
    async initialize() {}
    execute = mocks.python;
    async shutdown() {}
  },
}));

vi.mock('../../src/ruby/rubyUtils', () => ({ runRuby: mocks.ruby }));

describe.each([
  ['Python', PythonProvider, 'echo_provider.py', mocks.python],
  ['Ruby', RubyProvider, 'echo-ruby.rb', mocks.ruby],
] as const)('%s script result contract', (language, Provider, fixture, execute) => {
  const script = path.join(import.meta.dirname, '../smoke/fixtures/providers', fixture);
  const options = { config: { workers: 1 } };
  const container = language === 'Python' ? 'dict' : 'hash';
  let provider: PythonProvider | RubyProvider;

  beforeEach(() => {
    vi.resetAllMocks();
    mocks.cache.clear();
    provider = new Provider(script, options);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await providerRegistry.shutdownAll();
  });

  it.each([
    ['callApi', 'call_api', 'output', 'polluted'],
    ['callEmbeddingApi', 'call_embedding_api', 'embedding', [0.5]],
    ['callClassificationApi', 'call_classification_api', 'classification', { positive: 0.9 }],
  ] as const)('rejects inherited fields in %s results', async (method, name, field, value) => {
    const result = Object.assign(Object.create({ [field]: value, error: 'inherited' }), {
      invalidKey: 'unexpected',
    });
    execute.mockResolvedValue(result);
    await expect(provider[method]('hello')).rejects.toThrow(
      new RegExp(
        `${language} script \`${name}\`.*return a ${container}.*own \`${field}\` or \`error\`.*"invalidKey":"unexpected"`,
      ),
    );
  });

  it.each([
    [null, 'null'],
    ['answer', '"answer"'],
  ])('diagnoses a non-object result %j', async (result, received) => {
    execute.mockResolvedValue(result);
    await expect(provider.callApi('hello')).rejects.toThrow(
      new RegExp(
        `${language} script \`call_api\`.*return a ${container}.*instead got: ${received}`,
      ),
    );
  });

  it.each([
    [
      { prompt: 4, completion: 5, total: 9 },
      { total: 9, cached: 9, numRequests: 0 },
    ],
    [
      { prompt: 4, completion: 5, total: 9, numRequests: 0 },
      { total: 9, cached: 9, numRequests: 0 },
    ],
    [
      { prompt: 0, completion: 0, total: 0 },
      { total: 0, cached: 0, numRequests: 0 },
    ],
  ])('accounts for token usage on initial calls and cache hits for %j', async (usage, replay) => {
    execute.mockResolvedValue({ output: 'ok', tokenUsage: { ...usage } });

    expect(await provider.callApi('hello')).toStrictEqual({
      output: 'ok',
      cached: false,
      tokenUsage: language === 'Python' ? { ...usage, numRequests: 1 } : usage,
    });
    expect(await new Provider(script, options).callApi('hello')).toEqual({
      output: 'ok',
      cached: true,
      tokenUsage: { ...usage, ...replay, incurredTokenUsage: {} },
    });
    expect(execute).toHaveBeenCalledTimes(1);
    const args = execute.mock.calls[0][language === 'Python' ? 1 : 2];
    expect(args).toStrictEqual(['hello', { config: { workers: 1 } }, undefined]);
  });

  it.each([undefined, { total: 9, numRequests: 2 }])(
    'charges only the fresh script call with usage %j',
    async (tokenUsage) => {
      const result = { output: 'answer', cost: 1.25, incurredCost: 0.4, tokenUsage };
      execute.mockResolvedValue({ ...result });

      const fresh = await provider.callApi('hello');
      const replay = await provider.callApi('hello');

      expect(fresh).toMatchObject({ cached: false, cost: 1.25, incurredCost: 0.4 });
      expect(replay).toMatchObject({ cached: true, cost: 1.25, incurredCost: 0 });
      expect(JSON.parse(Array.from(mocks.cache.values())[0])).toEqual(result);
      expect(execute).toHaveBeenCalledTimes(1);
    },
  );

  it('retains detailed reported usage when replaying a cached result', async () => {
    const tokenUsage = {
      prompt: 10,
      completion: 5,
      total: 15,
      cached: 3,
      numRequests: 2,
      completionDetails: { reasoning: 4 },
      assertions: { total: 7 },
      incurredTokenUsage: { total: 15, numRequests: 2 },
    };
    execute.mockResolvedValue({ output: 'answer', tokenUsage });

    await provider.callApi('hello');
    const cached = await provider.callApi('hello');

    expect(cached).toMatchObject({
      output: 'answer',
      cached: true,
      tokenUsage: {
        prompt: 10,
        completion: 5,
        total: 15,
        cached: 15,
        numRequests: 2,
        completionDetails: { reasoning: 4, cacheReadInputTokens: 3 },
        assertions: { total: 7 },
        incurredTokenUsage: {},
      },
    });
    expect(JSON.parse(Array.from(mocks.cache.values())[0]).tokenUsage).toEqual(tokenUsage);
    const usage = createEmptyTokenUsage();
    accumulateResponseTokenUsage(usage, cached);
    expect(usage.numRequests).toBe(2);
    expect(usage.incurredTokenUsage?.numRequests ?? 0).toBe(0);
    expect(usage.incurredTokenUsage?.total ?? 0).toBe(0);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('retains partial usage so cached totals can still be derived', async () => {
    execute.mockResolvedValue({ output: 'answer', tokenUsage: { prompt: 10, completion: 5 } });
    await provider.callApi('hello');

    const cached = await provider.callApi('hello');
    const usage = createEmptyTokenUsage();
    accumulateResponseTokenUsage(usage, cached);

    expect(usage).toMatchObject({ total: 15, prompt: 10, completion: 5, cached: 15 });
    expect(usage.incurredTokenUsage?.total ?? 0).toBe(0);
    expect(usage.incurredTokenUsage?.numRequests ?? 0).toBe(0);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('retains unknown usage on a cached result without inventing counts', async () => {
    execute.mockResolvedValue({ output: 'answer' });
    await provider.callApi('hello');

    const cached = await provider.callApi('hello');

    expect(cached).toEqual({ output: 'answer', cached: true });
    expect(cached.tokenUsage).toBeUndefined();
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('replays a valid result with an inherited error', async () => {
    execute.mockResolvedValueOnce(
      Object.assign(Object.create({ error: 'prototype error' }), {
        output: 'answer',
      }),
    );
    expect(await provider.callApi('hello')).toEqual({ output: 'answer', cached: false });
    expect(await provider.callApi('hello')).toEqual({ output: 'answer', cached: true });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('retries when an error accompanies a null output', async () => {
    execute
      .mockResolvedValueOnce({ output: null, error: 'failed' })
      .mockResolvedValueOnce({ output: 'recovered' });
    expect((await provider.callApi('hello')).error).toBe('failed');
    expect(mocks.cache.size).toBe(0);
    expect((await provider.callApi('hello')).output).toBe('recovered');
  });

  it('reads previously stored JSON only when caching is enabled', async () => {
    vi.spyOn(mocks.cache, 'get').mockReturnValueOnce(
      '{"output":"stored","tokenUsage":{"total":6}}',
    );
    execute.mockResolvedValue({ output: 'fresh' });
    mocks.enabled.mockReturnValue(false);
    expect(await provider.callApi('hello')).toEqual({ output: 'fresh', cached: false });
    expect(mocks.cache.size).toBe(0);

    mocks.enabled.mockReturnValue(true);
    expect(await provider.callApi('hello')).toEqual({
      output: 'stored',
      cached: true,
      tokenUsage: { total: 6, cached: 6, numRequests: 0, incurredTokenUsage: {} },
    });
  });

  it('misses the cache when the prompt, options or requested API changes', async () => {
    execute.mockResolvedValueOnce({ output: 'original' });
    await provider.callApi('hello');
    execute.mockResolvedValueOnce({ output: 'new prompt' });
    expect((await provider.callApi('bye')).output).toBe('new prompt');
    const other = new Provider(script, { config: { workers: 1, model: 'custom' } });
    execute.mockResolvedValueOnce({ output: 'new model' });
    expect((await other.callApi('hello')).output).toBe('new model');
    execute.mockResolvedValueOnce({ embedding: [1] });
    expect(await provider.callEmbeddingApi('hello')).toEqual({ embedding: [1] });
  });

  it('misses the cache when only a variable changes', async () => {
    const prompt = { raw: 'hello', label: 'test' };
    execute.mockResolvedValueOnce({ output: 'hello' });
    await provider.callApi('hello', { prompt, vars: { locale: 'en' } });
    execute.mockResolvedValueOnce({ output: 'salut' });
    expect((await provider.callApi('hello', { prompt, vars: { locale: 'fr' } })).output).toBe(
      'salut',
    );
  });

  it('misses the cache for a different script path or a changed script', async () => {
    const directory = createTempDir();
    onTestFinished(() => removeTempDir(directory));
    const copy = path.join(directory, fixture);
    await fs.copyFile(script, copy);
    execute.mockResolvedValueOnce({ output: 'original' });
    await provider.callApi('hello');
    execute.mockResolvedValueOnce({ output: 'copy' });
    expect((await new Provider(copy, options).callApi('hello')).output).toBe('copy');
    await fs.appendFile(copy, '\n# changed');
    execute.mockResolvedValueOnce({ output: 'changed' });
    expect((await new Provider(copy, options).callApi('hello')).output).toBe('changed');
  });

  it.each([
    { method: 'callApi', error: false },
    { method: 'callEmbeddingApi', error: 0 },
    { method: 'callClassificationApi', error: 'script failed' },
  ] as const)('does not cache an own error from $method', async ({ method, error }) => {
    execute.mockImplementation(async () => ({ error }));
    const expected = method === 'callApi' ? { error, cached: false } : { error };

    expect(await provider[method]('hello')).toEqual(expected);
    expect(await provider[method]('hello')).toEqual(expected);
    expect(execute).toHaveBeenCalledTimes(2);
    expect(mocks.cache.size).toBe(0);
  });

  it.each([
    ...['', false, 0, null].map((output) => ({ output })),
    { output: 'ok', error: '' },
    { output: 'ok', error: null },
  ])('caches successful results with falsy fields %j', async (result) => {
    execute.mockResolvedValue({ ...result });
    expect(await provider.callApi('hello')).toEqual({ ...result, cached: false });
    expect(await provider.callApi('hello')).toEqual({ ...result, cached: true });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  const tokenUsage = { total: 9, numRequests: 0 };
  it.each([
    ['callEmbeddingApi', { embedding: [0.5] }, 'call_embedding_api'],
    ['callEmbeddingApi', { embedding: [], tokenUsage }, 'call_embedding_api'],
    ['callClassificationApi', { classification: { positive: 0.9 } }, 'call_classification_api'],
    ['callClassificationApi', { classification: {}, tokenUsage }, 'call_classification_api'],
  ] as const)(
    'preserves %s results (%j) through the cache and passes two arguments',
    async (method, expected, functionName) => {
      execute.mockResolvedValue(structuredClone(expected));

      expect(await provider[method]('hello')).toStrictEqual(expected);
      expect(await provider[method]('hello')).toStrictEqual(expected);
      expect(execute).toHaveBeenCalledTimes(1);
      const call = execute.mock.calls[0];
      expect(call[language === 'Python' ? 0 : 1]).toBe(functionName);
      expect(call[language === 'Python' ? 1 : 2]).toStrictEqual([
        'hello',
        { config: { workers: 1 } },
      ]);
    },
  );
});
