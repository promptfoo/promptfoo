import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import crypto from 'crypto';

import {
  type InvokeEndpointCommandInput,
  SageMakerRuntimeClient,
  type SageMakerRuntimeClientConfig,
} from '@aws-sdk/client-sagemaker-runtime';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { importModule } from '../../src/esm';
import logger from '../../src/logger';
import type { Cache } from 'cache-manager';

// Use vi.hoisted to create mock functions that can be used in vi.mock factories
const createCustomModelOptions = () => ({
  config: {
    region: 'us-east-1',
    modelType: 'custom' as const,
  },
});

const createOpenAiModelOptions = () => ({
  config: { region: 'us-east-1', modelType: 'openai' as const },
});

const { mockSend, mockCacheGet, mockCacheSet, mockCacheDel, mockIsCacheEnabled } = vi.hoisted(
  () => ({
    mockSend: vi.fn(),
    mockCacheGet: vi.fn(),
    mockCacheSet: vi.fn(),
    mockCacheDel: vi.fn(),
    mockIsCacheEnabled: vi.fn(),
  }),
);

// Create a mock cache object that uses the hoisted mock functions
const makeMockCache = () => ({
  get: mockCacheGet,
  set: mockCacheSet,
  del: mockCacheDel,
  ttl: vi.fn(),
});
let mockCacheObject = makeMockCache();

beforeEach(() => {
  vi.resetAllMocks();
  mockCacheObject = makeMockCache();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

// Mock the cache module - this will be used by the dynamic import
vi.mock('../../src/cache', () => ({
  getCache: vi.fn(() => mockCacheObject),
  isCacheEnabled: mockIsCacheEnabled,
}));
vi.mock('../../src/telemetry', () => ({ default: { record: vi.fn() } }));

// Mock AWS SDK
vi.mock('@aws-sdk/client-sagemaker-runtime', () => ({
  SageMakerRuntimeClient: vi.fn(function ({ region, credentials }: SageMakerRuntimeClientConfig) {
    return {
      config: {
        credentials: typeof credentials === 'function' ? credentials : async () => credentials,
      },
      send: (command: unknown) => mockSend(command, region),
      destroy: vi.fn(),
    };
  }),
  InvokeEndpointCommand: vi.fn(function (params: InvokeEndpointCommandInput) {
    return params;
  }),
}));

vi.mock('@smithy/core/config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@smithy/core/config')>();
  return {
    ...actual,
    // Keep the mocked SDK fixture from resolving auto defaults through IMDS.
    resolveDefaultsModeConfig: () => async () => 'legacy' as const,
  };
});

import {
  SageMakerCompletionProvider,
  SageMakerEmbeddingProvider,
} from '../../src/providers/sagemaker';

const useStaticIdentity = () => {
  vi.stubEnv('AWS_PROFILE', undefined);
  vi.stubEnv('AWS_ACCESS_KEY_ID', 'SYNTHETIC_CACHE_FIXTURE');
  vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'synthetic-cache-fixture-secret');
  mockIsCacheEnabled.mockReturnValue(false);
};

describe('SageMaker runtime cache bounds', () => {
  it('reloads rollback snapshots after concurrent publications drain', async () => {
    class CacheProbe extends SageMakerCompletionProvider {
      write(cache: Cache, key: string) {
        return this.writeRuntimeCache(cache, key, `response:${key}`, new AbortController().signal);
      }
    }
    const provider = new CacheProbe('cache-probe', { config: { modelType: 'custom' } });
    let release!: () => void;
    let allEntered!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const entered = new Promise<void>((resolve) => {
      allEntered = resolve;
    });
    const get = vi.fn(async () => undefined);
    let writes = 0;
    const set = vi.fn(async () => {
      if (++writes === 300) {
        allEntered();
      }
      await gate;
    });
    const cache = { get, set, del: vi.fn(), ttl: vi.fn() } as unknown as Cache;
    const keys = Array.from({ length: 300 }, (_, index) => `key-${index}`);
    const pending = keys.map((key) => provider.write(cache, key));
    try {
      await entered;
      expect(get).toHaveBeenCalledTimes(300);
      release();
      await Promise.all(pending);
      await Promise.resolve();

      get.mockClear();
      await Promise.all(keys.map((key) => provider.write(cache, key)));
      expect(get).toHaveBeenCalledTimes(keys.length);
    } finally {
      release();
      await Promise.allSettled(pending);
      provider.cleanup();
    }
  });
});

describe('SageMakerCompletionProvider', () => {
  beforeEach(useStaticIdentity);

  it.each(['no later request', 'newer same-key result', 'uncanceled result'])(
    'guards completion caching across an async file transform with %s',
    async (scenario) => {
      const directory = await mkdtemp(path.join(tmpdir(), 'sagemaker-response-transform-'));
      const transformPath = path.join(directory, 'transform.cjs');
      await writeFile(
        transformPath,
        `let entered, release, exited;
const started = new Promise(resolve => { entered = resolve; });
const gate = new Promise(resolve => { release = resolve; });
const finished = new Promise(resolve => { exited = resolve; });
async function transform(data) {
  if (data.output === 'A') { entered(); await gate; exited(); }
  return data.output;
}
Object.assign(transform, { started, release, finished });
module.exports = transform;
`,
      );
      const fixture: { started: Promise<void>; release: () => void; finished: Promise<void> } =
        await importModule(transformPath);
      const entries = new Map<string, string>();
      mockIsCacheEnabled.mockReturnValue(true);
      mockCacheGet.mockImplementation(async (key: string) => entries.get(key));
      mockCacheSet.mockImplementation(async (key: string, value: string) => {
        entries.set(key, value);
      });
      mockCacheDel.mockImplementation(async (key: string) => entries.delete(key));
      mockSend
        .mockResolvedValueOnce({ Body: new TextEncoder().encode('{"output":"A"}') })
        .mockResolvedValueOnce({ Body: new TextEncoder().encode('{"output":"B"}') });
      const provider = new SageMakerCompletionProvider('async-transform', {
        config: {
          accessKeyId: 'SYNTHETIC_TRANSFORM',
          secretAccessKey: 'synthetic-transform-secret',
          region: 'us-east-1',
          modelType: 'custom',
          responseFormat: { path: `file://${transformPath}` },
        },
      });
      const controller = new AbortController();
      const request = provider.callApi('same request', undefined, {
        abortSignal: controller.signal,
      });
      void request.catch(() => {});
      try {
        await Promise.race([
          fixture.started,
          request.then(() => {
            throw new Error('Request completed without entering the file transform');
          }),
        ]);
        if (scenario !== 'uncanceled result') {
          const reason = new Error('Synthetic response-transform cancellation');
          controller.abort(reason);
          await expect(request).rejects.toBe(reason);
        }
        if (scenario === 'newer same-key result') {
          expect(await provider.callApi('same request')).toMatchObject({ output: 'B' });
          expect(mockCacheSet).toHaveBeenCalledTimes(1);
        }
        fixture.release();
        await fixture.finished;
        // Drain the actual parse/cache continuation after the file transform returns.
        await new Promise<void>((resolve) => setImmediate(resolve));
        if (scenario === 'no later request') {
          expect(mockCacheSet).not.toHaveBeenCalled();
          expect(entries.size).toBe(0);
        } else {
          const output = scenario === 'newer same-key result' ? 'B' : 'A';
          if (scenario === 'uncanceled result') {
            expect(await request).toMatchObject({ output });
          }
          expect(mockCacheSet).toHaveBeenCalledTimes(1);
          expect(await provider.callApi('same request')).toMatchObject({ output, cached: true });
          expect(mockSend).toHaveBeenCalledTimes(scenario === 'newer same-key result' ? 2 : 1);
        }
      } finally {
        fixture.release();
        await Promise.allSettled([request]);
        provider.cleanup();
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  describe('cache flag behavior', () => {
    it('should set cached flag when returning cached response from callApi', async () => {
      const mockCachedResponse = {
        output: 'cached sagemaker response',
        tokenUsage: { total: 50, prompt: 20, completion: 30 },
      };

      mockCacheGet.mockResolvedValue(JSON.stringify(mockCachedResponse));
      mockIsCacheEnabled.mockReturnValue(true);

      const provider = new SageMakerCompletionProvider('test-endpoint', createCustomModelOptions());

      const result = await provider.callApi('test prompt');

      expect(result.cached).toBe(true);
      expect(result.output).toBe('cached sagemaker response');
      expect(mockCacheGet).toHaveBeenCalled();
      // Verify tokenUsage.cached is set for cached results
      expect(result.tokenUsage?.cached).toBe(50);
      // Verify API was not called
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('removes original input from an older cache entry on a direct request', async () => {
      const mockCachedResponse = {
        output: 'cached response with metadata',
        tokenUsage: { total: 100 },
        metadata: {
          transformed: true,
          originalPrompt: 'original prompt',
        },
      };

      mockCacheGet.mockResolvedValue(JSON.stringify(mockCachedResponse));
      mockIsCacheEnabled.mockReturnValue(true);

      const provider = new SageMakerCompletionProvider('test-endpoint', createCustomModelOptions());

      const result = await provider.callApi('test prompt');

      expect(result.cached).toBe(true);
      expect(result.metadata?.transformed).toBe(false);
      expect(result.metadata?.originalPrompt).toBeUndefined();
    });
  });

  describe('cache identity', () => {
    beforeEach(() => {
      const entries = new Map<string, string>();
      mockIsCacheEnabled.mockReturnValue(true);
      mockCacheGet.mockImplementation(async (key: string) => entries.get(key));
      mockCacheSet.mockImplementation(async (key: string, value: string) => {
        entries.set(key, value);
      });
      mockCacheDel.mockImplementation(async (key: string) => entries.delete(key));
    });

    it.each(['cache lookup', 'credential loading'])(
      'keeps the runtime region bound to its request during %s',
      async (stage) => {
        const provider = new SageMakerCompletionProvider(
          'test-endpoint',
          createCustomModelOptions(),
        );
        const getCached = mockCacheGet.getMockImplementation()!;
        mockCacheGet.mockImplementation(async (key: string) => {
          const cached = await getCached(key);
          if (stage === 'cache lookup' && mockCacheGet.mock.calls.length === 1) {
            provider.config.region = 'us-west-2';
          }
          return cached;
        });
        const credentials = vi.spyOn(provider, 'getCredentials').mockImplementation(async () => {
          if (stage === 'credential loading') {
            provider.config.region = 'us-west-2';
          }
          return undefined;
        });
        mockSend.mockImplementation(async (_command, region) => ({
          Body: new TextEncoder().encode(JSON.stringify({ output: region })),
        }));

        expect(await provider.callApi('A quiet garden')).toMatchObject({ output: 'us-east-1' });
        expect(await provider.callApi('A quiet garden')).toMatchObject({ output: 'us-west-2' });
        expect(await provider.callApi('A second garden')).toMatchObject({ output: 'us-west-2' });
        expect(await provider.callApi('A quiet garden')).toMatchObject({
          output: 'us-west-2',
          cached: true,
        });
        provider.config.region = 'us-east-1';
        expect(await provider.callApi('A quiet garden')).toMatchObject({
          output: 'us-east-1',
          cached: true,
        });
        expect(mockSend).toHaveBeenCalledTimes(3);
        expect(SageMakerRuntimeClient).toHaveBeenCalledTimes(3);
        // A new transport in the same region retains its credential provider.
        expect(credentials).toHaveBeenCalledTimes(2);
      },
    );

    it('preserves an injected runtime without loading credentials', async () => {
      const provider = new SageMakerCompletionProvider('test-endpoint', createCustomModelOptions());
      const send = vi
        .fn()
        .mockResolvedValue({ Body: new TextEncoder().encode('{"output":"injected"}') });
      provider.sagemakerRuntime = { send };
      const credentials = vi.spyOn(provider, 'getCredentials');
      for (const region of ['us-east-1', 'us-west-2']) {
        provider.config.region = region;
        expect(await provider.callApi('A quiet garden')).toMatchObject({ output: 'injected' });
      }
      expect(send).toHaveBeenCalledTimes(2);
      expect(mockCacheGet).not.toHaveBeenCalled();
      expect(mockCacheSet).not.toHaveBeenCalled();
      expect(SageMakerRuntimeClient).not.toHaveBeenCalled();
      expect(credentials).not.toHaveBeenCalled();
    });

    it.each([
      { cacheEnabled: false, bustCache: false },
      { cacheEnabled: true, bustCache: true },
    ])('does not hash unused cache keys for %j', async ({ cacheEnabled, bustCache }) => {
      mockIsCacheEnabled.mockReturnValue(cacheEnabled);
      mockSend.mockResolvedValue({ Body: new TextEncoder().encode('{"output":"A garden"}') });
      const provider = new SageMakerCompletionProvider('test-endpoint', createCustomModelOptions());
      const createHash = vi.spyOn(crypto, 'createHash');

      expect(
        await provider.callApi('A quiet garden', {
          vars: {},
          prompt: { raw: 'A quiet garden', label: 'Garden' },
          bustCache,
        }),
      ).toMatchObject({
        output: 'A garden',
      });
      expect(createHash).not.toHaveBeenCalled();
      expect(mockCacheGet).not.toHaveBeenCalled();
      expect(mockCacheSet).not.toHaveBeenCalled();
    });

    it.each(['configuration', 'environment'] as const)(
      'does not fingerprint the credential-process environment for static %s credentials',
      async (source) => {
        const environmentKey = 'PROMPTFOO_TEST_SAGEMAKER_PROCESS_FINGERPRINT';
        vi.stubEnv(environmentKey, 'first-process-value');
        if (source === 'environment') {
          vi.stubEnv('AWS_PROFILE', undefined);
          vi.stubEnv('AWS_ACCESS_KEY_ID', 'STATIC_KEY');
          vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'static-secret');
        }
        mockIsCacheEnabled.mockReturnValue(false);
        mockSend.mockResolvedValue({ Body: new TextEncoder().encode('{"output":"A garden"}') });
        const provider = new SageMakerCompletionProvider('test-endpoint', {
          config: {
            region: 'us-east-1',
            modelType: 'custom',
            ...(source === 'configuration' && {
              accessKeyId: 'STATIC_KEY',
              secretAccessKey: 'static-secret',
            }),
          },
        });
        const fingerprint = vi.spyOn(crypto, 'hash');

        expect(await provider.callApi('A quiet garden')).toMatchObject({ output: 'A garden' });
        vi.stubEnv(environmentKey, 'second-process-value');
        expect(await provider.callApi('A quiet garden')).toMatchObject({ output: 'A garden' });
        for (const [, input] of fingerprint.mock.calls) {
          expect(String(input)).not.toContain(environmentKey);
          expect(String(input)).not.toContain('first-process-value');
          expect(String(input)).not.toContain('second-process-value');
        }
      },
    );
  });

  describe('payload formatting', () => {
    it('reports invalid configuration without logging configured credential values', () => {
      const warn = vi.spyOn(logger, 'warn');
      new SageMakerCompletionProvider('endpoint', {
        config: {
          modelType: 'custom',
          accessKeyId: 'SENTINEL_ACCESS_KEY',
          secretAccessKey: 'SENTINEL_SECRET_KEY',
          sessionToken: 'SENTINEL_SESSION_TOKEN',
          maxTokens: 'invalid-number' as unknown as number,
        },
      });
      const warnings = JSON.stringify(warn.mock.calls);
      expect(warnings).toContain('maxTokens');
      expect(warnings).toContain('number');
      for (const sentinel of [
        'SENTINEL_ACCESS_KEY',
        'SENTINEL_SECRET_KEY',
        'SENTINEL_SESSION_TOKEN',
      ]) {
        expect(warnings).not.toContain(sentinel);
      }
    });
  });
});

describe('SageMakerEmbeddingProvider', () => {
  beforeEach(useStaticIdentity);

  it.each(['cache lookup', 'SDK response'])(
    'keeps embedding request, parsing and cache identity stable across %s',
    async (stage) => {
      mockIsCacheEnabled.mockReturnValue(true);
      const cache = new Map<string, string>();
      let started!: () => void;
      let finish!: () => void;
      const held = new Promise<void>((resolve) => {
        started = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        finish = resolve;
      });
      let firstLookup = true;
      mockCacheGet.mockImplementation(async (key: string) => {
        if (firstLookup && stage === 'cache lookup') {
          firstLookup = false;
          started();
          await gate;
        }
        return cache.get(key);
      });
      mockCacheSet.mockImplementation(async (key: string, value: string) => {
        cache.set(key, value);
      });
      mockCacheDel.mockImplementation(async (key: string) => cache.delete(key));
      mockSend.mockImplementation(async (command, region) => {
        if (mockSend.mock.calls.length === 1 && stage === 'SDK response') {
          started();
          await gate;
        }
        const first = command.EndpointName === 'endpoint-A';
        expect(region).toBe(first ? 'us-east-1' : 'us-west-2');
        expect(command.ContentType).toBe(first ? 'application/a' : 'application/b');
        expect(command.Accept).toBe(first ? 'application/a' : 'application/b');
        expect(JSON.parse(command.Body)).toEqual(
          first ? { inputs: 'same text' } : { input: 'same text', model: 'embedding' },
        );
        return {
          Body: new TextEncoder().encode(JSON.stringify({ first: [1, 0], second: [0, 1] })),
        };
      });
      const provider = new SageMakerEmbeddingProvider('endpoint-A', {
        config: {
          region: 'us-east-1',
          modelType: 'huggingface',
          contentType: 'application/a',
          acceptType: 'application/a',
          responseFormat: { path: 'json.first' },
        },
      });
      const responseFormat = provider.config.responseFormat;
      if (!responseFormat) {
        throw new Error('Missing embedding fixture response format');
      }
      const requestA = provider.callEmbeddingApi('same text');
      void requestA.catch(() => {});
      try {
        await Promise.race([
          held,
          requestA.then(() => {
            throw new Error('Request completed before the hold');
          }),
        ]);
        Object.assign(provider.config, {
          endpoint: 'endpoint-B',
          region: 'us-west-2',
          modelType: 'openai',
          contentType: 'application/b',
          acceptType: 'application/b',
        });
        responseFormat.path = 'json.second';
        finish();
        expect(await requestA).toMatchObject({ embedding: [1, 0], tokenUsage: { numRequests: 1 } });
        expect(mockCacheSet.mock.calls[0][0]).toBe(mockCacheGet.mock.calls[0][0]);
        expect(await provider.callEmbeddingApi('same text')).toMatchObject({ embedding: [0, 1] });
        expect(mockSend).toHaveBeenCalledTimes(2);
        expect(await provider.callEmbeddingApi('same text')).toMatchObject({
          embedding: [0, 1],
          cached: true,
        });
        expect(mockSend).toHaveBeenCalledTimes(2);
        Object.assign(provider.config, {
          endpoint: 'endpoint-A',
          region: 'us-east-1',
          modelType: 'huggingface',
          contentType: 'application/a',
          acceptType: 'application/a',
        });
        responseFormat.path = 'json.first';
        expect(await provider.callEmbeddingApi('same text')).toMatchObject({
          embedding: [1, 0],
          cached: true,
        });
        expect(mockSend).toHaveBeenCalledTimes(2);
        expect(cache.size).toBe(2);
      } finally {
        finish();
        await Promise.allSettled([requestA]);
        provider.cleanup();
      }
    },
  );

  it('does not cache a late embedding response after caller cancellation', async () => {
    mockIsCacheEnabled.mockReturnValue(true);
    mockCacheGet.mockResolvedValue(undefined);
    let started!: () => void;
    let finish!: () => void;
    const held = new Promise<void>((resolve) => {
      started = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    mockSend.mockImplementation(async () => {
      started();
      await gate;
      // Deliberately ignore SDK cancellation to exercise the late-result guard.
      return { Body: new TextEncoder().encode(JSON.stringify({ embedding: [1, 0] })) };
    });
    const provider = new SageMakerEmbeddingProvider('abort-endpoint', {
      config: { region: 'us-east-1', modelType: 'custom' },
    });
    const controller = new AbortController();
    const request = provider.callEmbeddingApi('text', undefined, {
      abortSignal: controller.signal,
    });
    void request.catch(() => {});
    try {
      await Promise.race([
        held,
        request.then(() => {
          throw new Error('Request was not held');
        }),
      ]);
      const error = new Error('Synthetic embedding cancellation');
      controller.abort(error);
      await expect(request).rejects.toBe(error);
      finish();
      await mockSend.mock.results[0].value;
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(mockCacheSet).not.toHaveBeenCalled();
    } finally {
      finish();
      await Promise.allSettled([request]);
      provider.cleanup();
    }
  });

  it('uses one endpoint snapshot for embedding cache lookup and write', async () => {
    mockIsCacheEnabled.mockReturnValue(true);
    mockCacheGet.mockResolvedValue(undefined);
    const provider = new SageMakerEmbeddingProvider('first-endpoint', {
      config: { region: 'us-east-1', modelType: 'custom' },
    });
    let release!: () => void;
    const sent = new Promise<void>((resolve) => {
      mockSend.mockImplementationOnce(async () => {
        resolve();
        await new Promise<void>((done) => {
          release = done;
        });
        return { Body: new TextEncoder().encode('{"embedding":[0.1,0.2]}') };
      });
    });
    vi.spyOn(provider, 'getEndpointName')
      .mockReturnValueOnce('first-endpoint')
      .mockReturnValue('later-endpoint');
    vi.spyOn(provider, 'getContentType')
      .mockReturnValueOnce('application/json')
      .mockReturnValue('text/plain');
    vi.spyOn(provider, 'getAcceptType')
      .mockReturnValueOnce('application/json')
      .mockReturnValue('text/plain');
    vi.spyOn(provider, 'getRegion').mockReturnValueOnce('us-east-1').mockReturnValue('us-west-2');

    const result = provider.callEmbeddingApi('text');
    await sent;
    release();
    expect(await result).toMatchObject({ embedding: [0.1, 0.2] });
    const configHash = crypto
      .createHash('sha256')
      .update(
        JSON.stringify({
          text: 'text',
          endpoint: 'first-endpoint',
          modelType: 'custom',
          contentType: 'application/json',
          acceptType: 'application/json',
          region: 'us-east-1',
        }),
      )
      .digest('hex');
    const key = mockCacheGet.mock.calls[0][0];
    expect(key).toMatch(/^sagemaker:embedding:[a-f0-9]{64}:/);
    expect(key.endsWith(`:${configHash}`)).toBe(true);
    expect(mockCacheSet.mock.calls[0][0]).toBe(key);
    expect(mockSend).toHaveBeenCalledWith(
      expect.objectContaining({
        EndpointName: 'first-endpoint',
        ContentType: 'application/json',
        Accept: 'application/json',
      }),
      'us-east-1',
    );
  });

  describe('cache flag behavior', () => {
    it('should set cached flag when returning cached response from callEmbeddingApi', async () => {
      const mockCachedResponse = {
        embedding: [0.1, 0.2, 0.3, 0.4, 0.5],
        tokenUsage: { prompt: 10, total: 10 },
      };

      mockCacheGet.mockResolvedValue(JSON.stringify(mockCachedResponse));
      mockIsCacheEnabled.mockReturnValue(true);

      const provider = new SageMakerEmbeddingProvider(
        'test-embedding-endpoint',
        createOpenAiModelOptions(),
      );

      const result = await provider.callEmbeddingApi('test input');

      expect(result.cached).toBe(true);
      expect(result.embedding).toEqual([0.1, 0.2, 0.3, 0.4, 0.5]);
      expect(mockCacheGet).toHaveBeenCalled();
      // Verify tokenUsage.cached is set for cached results
      expect(result.tokenUsage?.cached).toBe(10);
      // Verify API was not called
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('should preserve all embedding response fields when returning cached response', async () => {
      const mockCachedResponse = {
        embedding: [0.1, 0.2],
        tokenUsage: { prompt: 5, total: 5 },
        cost: 0.0001,
        latencyMs: 150,
      };

      mockCacheGet.mockResolvedValue(JSON.stringify(mockCachedResponse));
      mockIsCacheEnabled.mockReturnValue(true);

      const provider = new SageMakerEmbeddingProvider(
        'test-embedding-endpoint',
        createOpenAiModelOptions(),
      );

      const result = await provider.callEmbeddingApi('test input');

      expect(result.cached).toBe(true);
      expect(result.embedding).toEqual([0.1, 0.2]);
      expect(result.cost).toBe(0.0001);
      expect(result.latencyMs).toBe(150);
    });
  });
});

describe.each(['completion', 'embedding'] as const)(
  'SageMaker %s runtime input snapshot',
  (kind) => {
    beforeEach(() => {
      mockIsCacheEnabled.mockReturnValue(true);
    });

    function createProvider(config: SageMakerCompletionProvider['config']) {
      return kind === 'completion'
        ? new SageMakerCompletionProvider('snapshot-endpoint', {
            config: { modelType: 'custom', ...config },
          })
        : new SageMakerEmbeddingProvider('snapshot-endpoint', { config });
    }

    function call(provider: ReturnType<typeof createProvider>) {
      return 'callEmbeddingApi' in provider
        ? provider.callEmbeddingApi('same snapshot input')
        : provider.callApi('same snapshot input');
    }

    it.each(['cache lookup', 'delay'] as const)(
      'keeps configured credentials and transport with the serving request across %s',
      async (boundary) => {
        const config = {
          endpoint: 'deployment-a',
          region: 'us-east-1',
          modelType: 'custom' as const,
          accessKeyId: 'CONFIGURED_A',
          secretAccessKey: 'synthetic-secret-a',
          sessionToken: 'synthetic-token-a',
          delay: boundary === 'delay' ? 1000 : undefined,
        };
        const provider = createProvider(config);
        const credentials = vi.spyOn(provider, 'getCredentials');
        const entries = new Map<string, string>();
        let enter!: () => void;
        let release!: () => void;
        const entered = new Promise<void>((resolve) => {
          enter = resolve;
        });
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        let paused = false;
        mockCacheGet.mockImplementation(async (key: string) => {
          if (boundary === 'cache lookup' && !paused) {
            paused = true;
            enter();
            await gate;
          }
          return entries.get(key);
        });
        mockCacheSet.mockImplementation(async (key: string, value: string) => {
          entries.set(key, value);
        });
        mockCacheDel.mockImplementation(async (key: string) => entries.delete(key));
        mockSend.mockResolvedValue({
          Body: new TextEncoder().encode('{"output":"captured A","embedding":[1,2,3]}'),
        });
        vi.stubEnv('AWS_ENDPOINT_URL_SAGEMAKER_RUNTIME', 'https://runtime-a.invalid');
        vi.stubEnv('AWS_SAGEMAKER_MAX_RETRIES', '2');
        if (boundary === 'delay') {
          vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
          const schedule = globalThis.setTimeout;
          vi.spyOn(globalThis, 'setTimeout').mockImplementation(
            (handler, milliseconds, ...args) => {
              const timer = schedule(handler, milliseconds, ...args);
              if (milliseconds === 1000) {
                enter();
              }
              return timer;
            },
          );
        }
        const first = call(provider);
        try {
          await Promise.race([
            entered,
            first.then(() => {
              throw new Error('Request completed before the selected cache/delay boundary');
            }),
          ]);
          provider.config = {
            ...config,
            endpoint: 'deployment-b',
            region: 'us-west-2',
            accessKeyId: 'CONFIGURED_B',
            secretAccessKey: 'synthetic-secret-b',
            sessionToken: 'synthetic-token-b',
          };
          vi.stubEnv('AWS_ENDPOINT_URL_SAGEMAKER_RUNTIME', 'https://runtime-b.invalid');
          vi.stubEnv('AWS_SAGEMAKER_MAX_RETRIES', '4');
          release();
          if (boundary === 'delay') {
            await vi.advanceTimersByTimeAsync(1000);
          }
          const expected =
            kind === 'completion' ? { output: 'captured A' } : { embedding: [1, 2, 3] };
          expect(await first).toMatchObject(expected);
          expect(SageMakerRuntimeClient).toHaveBeenCalledTimes(1);
          expect(vi.mocked(SageMakerRuntimeClient).mock.calls[0][0]).toMatchObject({
            region: 'us-east-1',
            endpoint: 'https://runtime-a.invalid',
            maxAttempts: 2,
            credentials: {
              accessKeyId: 'CONFIGURED_A',
              secretAccessKey: 'synthetic-secret-a',
              sessionToken: 'synthetic-token-a',
            },
          });
          expect(mockSend.mock.calls[0][0].EndpointName).toBe('deployment-a');
          expect(mockSend.mock.calls[0][1]).toBe('us-east-1');
          expect(credentials).toHaveBeenCalledTimes(1);
          expect(mockCacheSet).toHaveBeenCalledTimes(1);

          provider.config = {
            ...provider.config,
            endpoint: config.endpoint,
            region: config.region,
            delay: undefined,
          };
          provider.delay = undefined;
          const second = await call(provider);
          expect(second).toMatchObject(expected);
          expect(second.cached).not.toBe(true);
          const keys = mockCacheSet.mock.calls.map(([key]) => key as string);
          expect(keys[1]).not.toBe(keys[0]);
          for (const key of keys) {
            expect(key).not.toMatch(/CONFIGURED_[AB]|synthetic-(?:secret|token)-[ab]|runtime-[ab]/);
          }
          expect(credentials).toHaveBeenCalledTimes(2);
          expect(SageMakerRuntimeClient).toHaveBeenCalledTimes(2);
          expect(vi.mocked(SageMakerRuntimeClient).mock.calls[1][0]).toMatchObject({
            region: 'us-east-1',
            endpoint: 'https://runtime-b.invalid',
            credentials: {
              accessKeyId: 'CONFIGURED_B',
              secretAccessKey: 'synthetic-secret-b',
              sessionToken: 'synthetic-token-b',
            },
          });
          expect(mockSend).toHaveBeenCalledTimes(2);
          expect(mockCacheSet).toHaveBeenCalledTimes(2);
          expect(await call(provider)).toMatchObject({ ...expected, cached: true });
          expect(mockSend).toHaveBeenCalledTimes(2);
        } finally {
          release();
          if (boundary === 'delay') {
            await vi.runAllTimersAsync();
          }
          await Promise.allSettled([first]);
          provider.cleanup();
        }
      },
    );

    it.each([
      { accessKeyId: 'synthetic-id' },
      { accessKeyId: 'synthetic-id', secretAccessKey: '' },
      { sessionToken: 'synthetic-token' },
      { profile: ' ' },
    ])('rejects incomplete credentials before cache or ambient SDK lookup (%#)', async (config) => {
      vi.stubEnv('AWS_ACCESS_KEY_ID', 'SYNTHETIC_AMBIENT');
      vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'synthetic-secret');
      const provider = createProvider(config);
      await expect(call(provider)).rejects.toThrow('requires both accessKeyId and secretAccessKey');
      expect(mockCacheGet).not.toHaveBeenCalled();
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('keeps pre-transform input out of cache records and diagnostics', async () => {
      const provider = createProvider({
        region: 'us-east-1',
        accessKeyId: 'SYNTHETIC_KEY',
        secretAccessKey: 'synthetic-private-key',
        transform: () => 'shared',
      });
      const query = (value: string) =>
        'callEmbeddingApi' in provider ? provider.callEmbeddingApi(value) : provider.callApi(value);
      mockSend.mockResolvedValueOnce({
        Body: new TextEncoder().encode('{"output":"ok","embedding":[1]}'),
      });
      const debug = vi.spyOn(logger, 'debug');
      try {
        const result = await query('original-fixture');
        expect(result.metadata?.transformed).toBe(true);
        if (kind === 'embedding') {
          expect(result.tokenUsage?.prompt).toBe(2);
        }
        const record = mockCacheSet.mock.calls[0][1];
        expect(record).not.toContain('original-fixture');
        mockCacheGet.mockResolvedValue(record);
        const replay = await query('shared');
        expect(replay).toMatchObject({ cached: true, metadata: { transformed: false } });
        expect(replay.tokenUsage?.prompt).toBe(result.tokenUsage?.prompt);
        expect(JSON.stringify(replay)).not.toContain('original-fixture');
        expect(JSON.stringify(debug.mock.calls)).not.toContain('original-fixture');
        expect(mockSend).toHaveBeenCalledOnce();
      } finally {
        provider.cleanup();
      }
    });

    it.each(['configuration', 'environment', 'shared profile'] as const)(
      'reuses a %s cache entry across provider instances without sharing another credential scope',
      async (source) => {
        const directory = await mkdtemp(path.join(tmpdir(), 'sagemaker-cache-scope-'));
        const credentialsFile = path.join(directory, 'credentials');
        const configFile = path.join(directory, 'config');
        await Promise.all([writeFile(credentialsFile, ''), writeFile(configFile, '')]);
        vi.stubEnv('AWS_CONFIG_FILE', configFile);
        vi.stubEnv('AWS_SHARED_CREDENTIALS_FILE', credentialsFile);
        vi.stubEnv('AWS_PROFILE', undefined);
        vi.stubEnv('AWS_ACCESS_KEY_ID', undefined);
        vi.stubEnv('AWS_SECRET_ACCESS_KEY', undefined);
        vi.stubEnv('AWS_SESSION_TOKEN', undefined);
        const entries = new Map<string, string>();
        mockCacheGet.mockImplementation(async (key: string) => entries.get(key));
        mockCacheSet.mockImplementation(async (key: string, value: string) =>
          entries.set(key, value),
        );
        mockCacheDel.mockImplementation(async (key: string) => entries.delete(key));
        mockSend
          .mockResolvedValueOnce({
            Body: new TextEncoder().encode('{"output":"first","embedding":[1]}'),
          })
          .mockResolvedValue({
            Body: new TextEncoder().encode('{"output":"second","embedding":[2]}'),
          });
        const providers: ReturnType<typeof createProvider>[] = [];
        const withIdentity = async (change?: 'id' | 'secret' | 'token') => {
          const accessKeyId = change === 'id' ? 'SYNTHETIC_SECOND' : 'SYNTHETIC_FIRST';
          const secretAccessKey = change === 'secret' ? 'second-private-key' : 'first-private-key';
          const sessionToken = change === 'token' ? 'second-session-token' : 'first-session-token';
          const config: SageMakerCompletionProvider['config'] = { region: 'us-east-1' };
          if (source === 'configuration') {
            Object.assign(config, { accessKeyId, secretAccessKey, sessionToken });
          } else if (source === 'environment') {
            vi.stubEnv('AWS_ACCESS_KEY_ID', accessKeyId);
            vi.stubEnv('AWS_SECRET_ACCESS_KEY', secretAccessKey);
            vi.stubEnv('AWS_SESSION_TOKEN', sessionToken);
          } else {
            config.profile = 'cache-proof';
            await writeFile(
              credentialsFile,
              `[cache-proof]\naws_access_key_id = ${accessKeyId}\naws_secret_access_key = ${secretAccessKey}\naws_session_token = ${sessionToken}\n`,
            );
          }
          const provider = createProvider(config);
          providers.push(provider);
          return provider;
        };
        const firstResult = kind === 'completion' ? { output: 'first' } : { embedding: [1] };
        const secondResult = kind === 'completion' ? { output: 'second' } : { embedding: [2] };
        try {
          const first = await withIdentity();
          expect(await call(first)).toMatchObject(firstResult);
          first.cleanup();
          const freshInstance = await withIdentity();
          const credentials = vi.spyOn(freshInstance, 'getCredentials');
          const runtime = vi.spyOn(freshInstance, 'getSageMakerRuntimeInstance');
          expect(await call(freshInstance)).toMatchObject({ ...firstResult, cached: true });
          expect(credentials).not.toHaveBeenCalled();
          expect(runtime).not.toHaveBeenCalled();
          for (const change of ['id', 'secret', 'token'] as const) {
            const second = await call(await withIdentity(change));
            expect(second).toMatchObject(secondResult);
            expect(second.cached).not.toBe(true);
          }
          expect(await call(await withIdentity())).toMatchObject({
            ...firstResult,
            cached: true,
          });
          expect(mockSend).toHaveBeenCalledTimes(4);
          const keys = new Set(mockCacheGet.mock.calls.map(([key]) => key as string));
          expect(keys.size).toBe(4);
          for (const key of keys) {
            expect(key.split(':')[2]).toMatch(/^[a-f0-9]{64}$/);
            expect(key).not.toMatch(/SYNTHETIC|private-key|session-token|cache-proof/);
          }
        } finally {
          for (const provider of providers) {
            provider.cleanup();
          }
          await rm(directory, { recursive: true, force: true });
        }
      },
    );

    it.each([
      'https://user:password@example.invalid/',
      'https://example.invalid/?token=secret',
      'https://example.invalid/private-routing-token',
    ])('skips persistent caching for a sensitive custom runtime endpoint %s', async (endpoint) => {
      vi.stubEnv('AWS_ENDPOINT_URL_SAGEMAKER_RUNTIME', endpoint);
      vi.stubEnv('AWS_IGNORE_CONFIGURED_ENDPOINT_URLS', 'false');
      const provider = createProvider({
        region: 'us-east-1',
        accessKeyId: 'SYNTHETIC_ROUTE',
        secretAccessKey: 'synthetic-route-secret',
      });
      mockCacheGet.mockResolvedValue(
        JSON.stringify({ output: 'should not be reused', embedding: [0] }),
      );
      mockSend.mockResolvedValue({
        Body: new TextEncoder().encode('{"output":"fresh","embedding":[1]}'),
      });
      try {
        const result = await call(provider);
        expect(result).toMatchObject(
          kind === 'completion' ? { output: 'fresh' } : { embedding: [1] },
        );
        expect(result.cached).not.toBe(true);
        expect(mockCacheGet).not.toHaveBeenCalled();
        expect(mockCacheSet).not.toHaveBeenCalled();
      } finally {
        provider.cleanup();
      }
    });

    it.each(['unknown default', 'role'] as const)(
      'does not read or write shared cache entries when the %s credentials cannot be pinned',
      async (source) => {
        const directory = await mkdtemp(path.join(tmpdir(), 'sagemaker-dynamic-cache-'));
        const credentialsFile = path.join(directory, 'credentials');
        const configFile = path.join(directory, 'config');
        await Promise.all([
          writeFile(
            credentialsFile,
            '[base]\naws_access_key_id = SYNTHETIC_BASE\naws_secret_access_key = synthetic-base-secret\n',
          ),
          writeFile(
            configFile,
            '[profile rotating]\nrole_arn = arn:aws:iam::123456789012:role/rotating\nsource_profile = base\n',
          ),
        ]);
        vi.stubEnv('AWS_CONFIG_FILE', configFile);
        vi.stubEnv('AWS_SHARED_CREDENTIALS_FILE', credentialsFile);
        vi.stubEnv('AWS_PROFILE', undefined);
        vi.stubEnv('AWS_ACCESS_KEY_ID', undefined);
        vi.stubEnv('AWS_SECRET_ACCESS_KEY', undefined);
        const providers = Array.from({ length: 2 }, () =>
          createProvider({
            region: 'us-east-1',
            ...(source === 'role' && { profile: 'rotating' }),
          }),
        );
        mockCacheGet.mockResolvedValue(
          JSON.stringify({ output: 'wrong identity', embedding: [0] }),
        );
        mockSend.mockResolvedValue({
          Body: new TextEncoder().encode('{"output":"fresh","embedding":[1]}'),
        });
        try {
          for (const provider of providers) {
            const result = await call(provider);
            expect(result).toMatchObject(
              kind === 'completion' ? { output: 'fresh' } : { embedding: [1] },
            );
            expect(result.cached).not.toBe(true);
          }
          expect(mockCacheGet).not.toHaveBeenCalled();
          expect(mockCacheSet).not.toHaveBeenCalled();
          expect(mockSend).toHaveBeenCalledTimes(2);
        } finally {
          for (const provider of providers) {
            provider.cleanup();
          }
          await rm(directory, { recursive: true, force: true });
        }
      },
    );

    it('does not initialize credentials or a runtime for a cache hit', async () => {
      const provider = createProvider({
        region: 'us-east-1',
        profile: 'must-not-load',
        accessKeyId: 'SYNTHETIC_CACHE_KEY',
        secretAccessKey: 'synthetic-cache-secret',
      });
      const credentials = vi.spyOn(provider, 'getCredentials');
      const runtime = vi.spyOn(provider, 'getSageMakerRuntimeInstance');
      const expected = kind === 'completion' ? { output: 'cached' } : { embedding: [1, 2, 3] };
      mockCacheGet.mockResolvedValue(JSON.stringify(expected));
      try {
        expect(await call(provider)).toMatchObject({ ...expected, cached: true });
        expect(credentials).not.toHaveBeenCalled();
        expect(runtime).not.toHaveBeenCalled();
        expect(SageMakerRuntimeClient).not.toHaveBeenCalled();
        expect(mockSend).not.toHaveBeenCalled();
      } finally {
        provider.cleanup();
      }
    });

    it.each(['no later request', 'newer same-key request', 'newer provider instance'] as const)(
      'rolls back a cancelled pending cache write with %s',
      async (scenario) => {
        const provider = createProvider({
          modelType: 'custom',
          region: 'us-east-1',
          accessKeyId: 'SYNTHETIC_CACHE_KEY',
          secretAccessKey: 'synthetic-cache-secret',
        });
        const secondProvider =
          scenario === 'newer provider instance'
            ? createProvider({ ...provider.config })
            : provider;
        const entries = new Map<string, string>();
        let enter!: () => void;
        let release!: () => void;
        let rolledBack!: () => void;
        const entered = new Promise<void>((resolve) => {
          enter = resolve;
        });
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        const rollback = new Promise<void>((resolve) => {
          rolledBack = resolve;
        });
        mockCacheGet.mockImplementation(async (key: string) => entries.get(key));
        mockCacheSet.mockImplementation(async (key: string, value: string) => {
          entries.set(key, value);
          if (mockCacheSet.mock.calls.length === 1) {
            enter();
            await gate;
          }
        });
        mockCacheDel.mockImplementation(async (key: string) => {
          const removed = entries.delete(key);
          rolledBack();
          return removed;
        });
        mockSend
          .mockResolvedValueOnce({
            Body: new TextEncoder().encode('{"output":"stale","embedding":[1]}'),
          })
          .mockResolvedValueOnce({
            Body: new TextEncoder().encode('{"output":"fresh","embedding":[2]}'),
          });
        const controller = new AbortController();
        const stale =
          provider instanceof SageMakerEmbeddingProvider
            ? provider.callEmbeddingApi('same snapshot input', undefined, {
                abortSignal: controller.signal,
              })
            : provider.callApi('same snapshot input', undefined, {
                abortSignal: controller.signal,
              });
        void stale.catch(() => {});
        let newer: ReturnType<typeof call> | undefined;
        try {
          await entered;
          expect(entries.size).toBe(1);
          const reason = new Error('synthetic cancellation during cache publication');
          controller.abort(reason);
          await expect(stale).rejects.toBe(reason);
          if (scenario !== 'no later request') {
            newer = call(secondProvider);
          }
          release();
          await rollback;
          const expected = kind === 'completion' ? { output: 'fresh' } : { embedding: [2] };
          if (newer) {
            const fresh = await newer;
            expect(fresh).toMatchObject(expected);
            expect(fresh.cached).not.toBe(true);
            expect(await call(provider)).toMatchObject({ ...expected, cached: true });
            expect(mockSend).toHaveBeenCalledTimes(2);
            expect(entries.size).toBe(1);
          } else {
            expect(entries.size).toBe(0);
            expect(mockSend).toHaveBeenCalledTimes(1);
          }
          expect(mockCacheDel).toHaveBeenCalledTimes(1);
        } finally {
          release();
          await Promise.allSettled([stale, ...(newer ? [newer] : [])]);
          provider.cleanup();
          if (secondProvider !== provider) {
            secondProvider.cleanup();
          }
        }
      },
    );
  },
);
