import fs from 'fs/promises';
import os from 'os';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { providerRegistry } from '../../src/providers/providerRegistry';
import { PythonProvider } from '../../src/providers/pythonCompletion';
import { RubyProvider } from '../../src/providers/rubyCompletion';
import {
  accumulateResponseTokenUsage,
  createEmptyTokenUsage,
} from '../../src/util/tokenUsageUtils';

const mocks = vi.hoisted(() => ({
  python: vi.fn(),
  ruby: vi.fn(),
  get: vi.fn(),
  set: vi.fn(),
}));

vi.mock('../../src/cache', () => ({
  getCache: async () => ({ get: mocks.get, set: mocks.set }),
  isCacheEnabled: () => true,
}));

vi.mock('../../src/python/workerPool', () => ({
  PythonWorkerPool: class {
    async initialize() {}
    execute = mocks.python;
    async shutdown() {}
  },
}));

vi.mock('../../src/ruby/rubyUtils', () => ({ runRuby: mocks.ruby }));
vi.mock('../../src/util/index', () => import('../../src/util/file'));

describe.each([
  { language: 'Python', Provider: PythonProvider, extension: 'py', execute: mocks.python },
  { language: 'Ruby', Provider: RubyProvider, extension: 'rb', execute: mocks.ruby },
])('$language script result contract', ({ language, Provider, extension, execute }) => {
  let directory: string;
  let provider: PythonProvider | RubyProvider;

  beforeEach(async () => {
    vi.resetAllMocks();
    const entries = new Map<string, string>();
    mocks.get.mockImplementation(async (key: string) => entries.get(key));
    mocks.set.mockImplementation(async (key: string, value: string) => entries.set(key, value));
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'script-result-contract-'));
    const script = path.join(directory, `provider.${extension}`);
    await fs.writeFile(script, '# script execution is replaced at the transport boundary');
    provider = new Provider(script, { config: { workers: 1 } });
  });

  afterEach(async () => {
    await providerRegistry.shutdownAll();
    await fs.rm(directory, { recursive: true, force: true });
    vi.resetAllMocks();
  });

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
    expect(JSON.parse(mocks.set.mock.calls[0][1]).tokenUsage).toEqual(tokenUsage);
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

  it.each([undefined, 0])(
    'keeps fresh and persisted numRequests distinct for %s',
    async (numRequests) => {
      execute.mockResolvedValue({ output: 'ok', tokenUsage: { total: 9, numRequests } });

      const fresh = await provider.callApi('hello');
      const cached = await provider.callApi('hello');

      expect(fresh).toEqual({
        output: 'ok',
        cached: false,
        tokenUsage: { total: 9, numRequests: language === 'Python' ? 1 : numRequests },
      });
      expect(JSON.parse(mocks.set.mock.calls[0][1])).toEqual({
        output: 'ok',
        tokenUsage: numRequests === undefined ? { total: 9 } : { total: 9, numRequests },
      });
      expect(cached).toEqual({
        output: 'ok',
        cached: true,
        tokenUsage: { total: 9, cached: 9, numRequests: 0, incurredTokenUsage: {} },
      });
      expect(execute).toHaveBeenCalledTimes(1);
      const args = execute.mock.calls[0][language === 'Python' ? 1 : 2];
      expect(args).toHaveLength(3);
      expect(args[2]).toBeUndefined();
    },
  );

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
    expect(mocks.set).not.toHaveBeenCalled();
  });

  it.each(['', false, 0, null])('preserves a falsy output %s through the cache', async (output) => {
    execute.mockResolvedValue({ output });

    expect(await provider.callApi('hello')).toEqual({ output, cached: false });
    expect(await provider.callApi('hello')).toEqual({ output, cached: true });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it.each(['', null])('caches a successful result with error %s', async (error) => {
    execute.mockResolvedValue({ output: 'ok', error });

    expect(await provider.callApi('hello')).toEqual({ output: 'ok', error, cached: false });
    expect(await provider.callApi('hello')).toEqual({ output: 'ok', error, cached: true });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it.each([
    { method: 'callEmbeddingApi', result: { embedding: [] }, functionName: 'call_embedding_api' },
    {
      method: 'callClassificationApi',
      result: { classification: {} },
      functionName: 'call_classification_api',
    },
  ] as const)(
    'preserves $method results through the cache and passes two arguments',
    async ({ method, result, functionName }) => {
      const expected = { ...result, tokenUsage: { total: 9, numRequests: 0 } };
      execute.mockResolvedValue(structuredClone(expected));

      expect(await provider[method]('hello')).toEqual(expected);
      expect(await provider[method]('hello')).toEqual(expected);
      expect(execute).toHaveBeenCalledTimes(1);
      const call = execute.mock.calls[0];
      expect(call[language === 'Python' ? 0 : 1]).toBe(functionName);
      expect(call[language === 'Python' ? 1 : 2]).toEqual(['hello', { config: { workers: 1 } }]);
    },
  );
});
