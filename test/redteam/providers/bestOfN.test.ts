import { setImmediate } from 'node:timers/promises';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sanitizeProvider } from '../../../src/models/evalResult';
import { neverGenerateRemote } from '../../../src/redteam/remoteGeneration';
import {
  createMockProvider,
  createProviderResponse,
  type MockApiProvider,
} from '../../factories/provider';
import { createSelectedToolErrorTarget } from '../../util/selectedToolErrorTarget';
import { createDeferred } from '../../util/utils';

import type { ApiProvider, CallApiContextParams, ProviderResponse } from '../../../src/types/index';

const mockFetchWithProxy = vi.fn();

import * as evaluatorHelpers from '../../../src/evaluatorHelpers';
import BestOfNProvider from '../../../src/redteam/providers/bestOfN';

vi.mock('../../../src/util/fetch/index', async (importOriginal) => ({
  ...(await importOriginal()),
  fetchWithProxy: (...args: unknown[]) => mockFetchWithProxy(...args),
}));

vi.mock('../../../src/redteam/remoteGeneration', async (importOriginal) => ({
  ...(await importOriginal()),
  neverGenerateRemote: vi.fn(),
}));

describe('BestOfNProvider', () => {
  let mockTargetProvider: MockApiProvider;

  const createMockContext = (targetProvider: ApiProvider): CallApiContextParams => ({
    originalProvider: targetProvider,
    vars: { input: 'test input' },
    prompt: { raw: '{{input}}', label: 'test' },
  });

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(neverGenerateRemote).mockReset();
    vi.mocked(neverGenerateRemote).mockReturnValue(false);
    mockTargetProvider = createMockProvider({
      id: 'target',
      response: createProviderResponse({ output: 'target response' }),
    });

    mockFetchWithProxy.mockReset();
    mockFetchWithProxy.mockResolvedValue({
      json: async () => ({
        modifiedPrompts: ['candidate 1', 'candidate 2'],
      }),
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('skips candidates that exceed the plugin-scoped maxCharsPerMessage and sends only in-cap candidates', async () => {
    const provider = new BestOfNProvider({
      injectVar: 'input',
      maxConcurrency: 1,
    });
    const context = {
      ...createMockContext(mockTargetProvider),
      test: {
        metadata: {
          pluginConfig: { maxCharsPerMessage: 5 },
        },
      },
    } as CallApiContextParams;

    mockFetchWithProxy.mockResolvedValue({
      json: async () => ({
        modifiedPrompts: ['too long', 'short'],
      }),
    });

    const result = await provider.callApi('test prompt', context);

    expect(mockTargetProvider.callApi).toHaveBeenCalledTimes(1);
    expect(mockTargetProvider.callApi).toHaveBeenCalledWith('short', expect.any(Object), undefined);
    expect(result.output).toBe('target response');
    expect(result.error).toBeUndefined();
  });

  it('makes zero target calls and reports the cap error when every candidate exceeds the plugin-scoped maxCharsPerMessage', async () => {
    const provider = new BestOfNProvider({
      injectVar: 'input',
      maxConcurrency: 1,
    });
    const context = {
      ...createMockContext(mockTargetProvider),
      test: {
        metadata: {
          pluginConfig: { maxCharsPerMessage: 5 },
        },
      },
    } as CallApiContextParams;

    mockFetchWithProxy.mockResolvedValue({
      json: async () => ({
        modifiedPrompts: ['too long', 'also long'],
      }),
    });

    const result = await provider.callApi('test prompt', context);

    expect(mockTargetProvider.callApi).not.toHaveBeenCalled();
    expect(result.error).toContain('maxCharsPerMessage=5');
  });

  it('honors the layer step cap carried on the loaded provider over the plugin cap', async () => {
    // A layer step configures the provider with maxCharsPerMessage: 100, then
    // readTest replaces the provider descriptor with the loaded instance. The
    // step cap must survive loading so the boundary enforces it instead of
    // the plugin cap of 5.
    const provider = new BestOfNProvider({
      injectVar: 'input',
      maxCharsPerMessage: 100,
      maxConcurrency: 1,
    });
    const context = {
      ...createMockContext(mockTargetProvider),
      test: {
        provider,
        metadata: {
          pluginConfig: { maxCharsPerMessage: 5 },
        },
      },
    } as CallApiContextParams;

    mockFetchWithProxy.mockResolvedValue({
      json: async () => ({
        modifiedPrompts: ['12345678'],
      }),
    });

    const result = await provider.callApi('test prompt', context);

    expect(mockTargetProvider.callApi).toHaveBeenCalledTimes(1);
    expect(mockTargetProvider.callApi).toHaveBeenCalledWith(
      '12345678',
      expect.any(Object),
      undefined,
    );
    expect(result.output).toBe('target response');
    expect(result.error).toBeUndefined();
  });

  it('retains the completed serial candidate error and incurred aggregate after caller cancellation', async () => {
    const fixture = createSelectedToolErrorTarget();
    const provider = new BestOfNProvider({ injectVar: 'input', maxConcurrency: 1 });
    const result = await fixture.run(() =>
      provider.callApi('', createMockContext(fixture.target), {
        abortSignal: fixture.controller.signal,
      }),
    );
    expect(result.error).toContain('Completed lookup service returned 429 rate limit');
    expect(result.metadata?.errorOrigin).toBe('tool');
    expect(result.metadata?.http).toMatchObject({ status: 200 });
    expect(result.tokenUsage).toMatchObject({
      total: 5,
      prompt: 2,
      completion: 3,
      numRequests: 1,
    });
    expect(result.cost).toBeGreaterThan(0);
    expect(mockFetchWithProxy).toHaveBeenCalledOnce();
    expect(globalThis.fetch).toHaveBeenCalledOnce();
    expect(fixture.controller.signal.reason).toBe(fixture.reason);
  });

  it.each(['late failure', 'later success', 'earlier success'] as const)(
    'retains selected errors without losing concurrent accounting or overriding %s',
    async (order) => {
      const controller = new AbortController();
      const started = createDeferred<void>();
      const first = createDeferred<ProviderResponse>();
      const second = createDeferred<ProviderResponse>();
      const selected: ProviderResponse = {
        error: 'Completed tool failed',
        metadata: { errorOrigin: 'tool' },
        cost: 0.02,
        tokenUsage: { total: 5, numRequests: 1 },
      };
      const success: ProviderResponse = {
        output: 'Successful candidate',
        cost: 0.03,
        tokenUsage: { total: 7, numRequests: 1 },
      };
      mockTargetProvider.callApi
        .mockImplementationOnce(() => first.promise)
        .mockImplementationOnce(() => {
          started.resolve();
          return second.promise;
        });
      if (order !== 'earlier success') {
        first.promise.then(() => controller.abort(new Error('caller observed selected error')));
      }
      const provider = new BestOfNProvider({ injectVar: 'input', maxConcurrency: 2 });
      const call = provider.callApi('', createMockContext(mockTargetProvider), {
        abortSignal: controller.signal,
      });
      await started.promise;
      // These are selection/aggregation controls; the real Chat/OTel boundary is covered above.
      if (order === 'earlier success') {
        first.resolve(success);
        await first.promise;
        controller.abort(new Error('caller canceled other in-flight candidate'));
        second.resolve(selected);
      } else {
        first.resolve(selected);
        await first.promise;
        if (order === 'late failure') {
          second.reject(new Error('Independent later candidate failure'));
        } else {
          second.resolve(success);
        }
      }
      const result = await call;
      expect(mockTargetProvider.callApi).toHaveBeenCalledTimes(2);
      if (order === 'late failure') {
        expect(result.error).toBe(selected.error);
        expect(result.metadata?.errorOrigin).toBe('tool');
        expect(result.tokenUsage).toMatchObject({ total: 5, numRequests: 1 });
        expect(result.cost).toBeCloseTo(0.02);
      } else {
        expect(result.output).toBe('Successful candidate');
        expect(result.error).toBeUndefined();
        expect(result.metadata).not.toHaveProperty('errorOrigin');
        expect(result.tokenUsage).toMatchObject({ total: 12, numRequests: 2 });
        expect(result.cost).toBeCloseTo(0.05);
      }
    },
  );

  const reason = new Error('caller stopped the candidate');
  it.each([
    { kind: 'custom error', reason, rejection: reason },
    { kind: 'string reason', reason: 'stop', rejection: 'stop' },
    { kind: 'transport abort', reason, rejection: new DOMException('stopped', 'AbortError') },
    {
      kind: 'transport abort exception',
      reason,
      rejection: Object.assign(new Error('stopped'), { name: 'AbortException' }),
    },
    {
      kind: 'wrapped cause after an independent failure',
      reason,
      rejection: new Error('target stopped', { cause: reason }),
      priorThrow: true,
    },
  ])(
    'propagates a $kind and skips queued candidates',
    async ({ reason, rejection, priorThrow }) => {
      const controller = new AbortController();
      const render = vi.spyOn(evaluatorHelpers, 'renderPrompt');
      mockFetchWithProxy.mockResolvedValueOnce({
        json: async () => ({ modifiedPrompts: ['candidate 1', 'candidate 2', 'candidate 3'] }),
      });
      if (priorThrow) {
        mockTargetProvider.callApi.mockRejectedValueOnce(
          new Error('independent candidate failure'),
        );
      }
      mockTargetProvider.callApi.mockImplementationOnce(async () => {
        controller.abort(reason);
        throw rejection;
      });

      const provider = new BestOfNProvider({ injectVar: 'input', maxConcurrency: 1 });
      const pending = provider.callApi('', createMockContext(mockTargetProvider), {
        abortSignal: controller.signal,
      });

      await expect(pending).rejects.toBe(rejection);
      expect(mockTargetProvider.callApi).toHaveBeenCalledTimes(priorThrow ? 2 : 1);
      expect(render).toHaveBeenCalledTimes(priorThrow ? 2 : 1);
    },
  );

  it.each([undefined, 'Completed candidate was rejected'])(
    'retains the completed response when the other candidate cancels (error: %s)',
    async (error) => {
      const first = createDeferred<ProviderResponse>();
      const controller = new AbortController();
      mockTargetProvider.callApi
        .mockImplementationOnce(() => first.promise)
        .mockImplementationOnce(async () => {
          first.resolve({
            output: 'Completed candidate',
            error,
            metadata: { completedCandidate: 'first' },
            cost: 0.02,
            tokenUsage: { total: 5, prompt: 2, completion: 3, numRequests: 1 },
          });
          // Let the first target's response reach the strategy before canceling the second.
          await setImmediate();
          controller.abort(reason);
          throw reason;
        });
      const provider = new BestOfNProvider({ injectVar: 'input', maxConcurrency: 2 });
      const result = await provider.callApi('', createMockContext(mockTargetProvider), {
        abortSignal: controller.signal,
      });

      expect(controller.signal.aborted).toBe(true);
      expect(result.error).toBe(error);
      expect(result).toMatchObject({
        output: 'Completed candidate',
        metadata: { completedCandidate: 'first' },
        cost: 0.02,
        tokenUsage: { total: 5, prompt: 2, completion: 3, numRequests: 1 },
      });
    },
  );

  it.each([
    ['AbortError', false],
    ['AbortError', true],
    ['AbortException', true],
  ] as const)(
    'returns the candidate-local %s after exhausting both candidates (signaled=%s)',
    async (name, signaled) => {
      const abortSignal = signaled ? new AbortController().signal : undefined;
      const error = Object.assign(new Error('candidate stopped'), { name });
      mockTargetProvider.callApi.mockRejectedValue(error);
      const provider = new BestOfNProvider({ injectVar: 'input', maxConcurrency: 1 });
      const context = createMockContext(mockTargetProvider);
      const result = await provider.callApi('', context, abortSignal ? { abortSignal } : undefined);
      expect(result.error).toBe(String(error));
      expect(result.metadata).not.toHaveProperty('errorOrigin');
      expect(mockTargetProvider.callApi).toHaveBeenCalledTimes(2);
    },
  );

  it('forwards the caller signal to candidate generation and target requests', async () => {
    const { signal } = new AbortController();
    const provider = new BestOfNProvider({ injectVar: 'input' });
    await provider.callApi('', createMockContext(mockTargetProvider), { abortSignal: signal });
    expect(mockFetchWithProxy.mock.calls[0][2]).toBe(signal);
    expect(mockTargetProvider.callApi.mock.calls[0][2]?.abortSignal).toBe(signal);
  });

  function aggregate(first: ProviderResponse, second: ProviderResponse) {
    mockTargetProvider.callApi.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    const provider = new BestOfNProvider({ injectVar: 'input', maxConcurrency: 1 });
    return provider.callApi('test prompt', createMockContext(mockTargetProvider));
  }

  function cachedUsage() {
    return {
      cached: true,
      cost: 0.1,
      tokenUsage: { total: 100, prompt: 65, completion: 35, numRequests: 1 },
    };
  }

  it.each([{ output: 'Cached candidate succeeded' }, { error: 'Cached candidate was rejected' }])(
    'preserves fresh target usage when the final cached response is %j',
    async (response) => {
      const result = await aggregate(
        {
          error: 'Fresh candidate was rejected',
          cost: 0.06,
          tokenUsage: { total: 60, prompt: 40, completion: 20, numRequests: 1 },
        },
        { ...response, ...cachedUsage() },
      );

      expect(result).toMatchObject(response);
      expect(result.cached).toBe(false);
      expect(result.cost).toBeCloseTo(0.16);
      expect(result.incurredCost).toBeCloseTo(0.06);
      expect(result.tokenUsage).toMatchObject({
        total: 160,
        prompt: 105,
        completion: 55,
        cached: 100,
        numRequests: 2,
        incurredTokenUsage: { total: 60, prompt: 40, completion: 20, numRequests: 1 },
      });
    },
  );

  it('keeps an aggregate cached when every candidate response was cached', async () => {
    const result = await aggregate(
      {
        output: 'First cached candidate failed',
        error: 'Candidate was rejected',
        cached: true,
        cost: 0.08,
        tokenUsage: { total: 80, prompt: 50, completion: 30, numRequests: 1 },
      },
      {
        output: 'Second cached candidate succeeded',
        ...cachedUsage(),
      },
    );

    expect(result.cached).toBe(true);
    expect(result.cost).toBeCloseTo(0.18);
    expect(result.incurredCost).toBe(0);
    expect(result.tokenUsage).toMatchObject({
      total: 180,
      cached: 180,
      numRequests: 2,
      incurredTokenUsage: { total: 0, numRequests: 0 },
    });
  });

  it('aggregates all fresh candidate costs without adding an unnecessary incurred-cost split', async () => {
    const result = await aggregate(
      {
        error: 'Fresh candidate was rejected',
        cost: 0.06,
        tokenUsage: { total: 60, numRequests: 1 },
      },
      {
        output: 'Fresh candidate succeeded',
        cost: 0.1,
        tokenUsage: { total: 100, numRequests: 1 },
      },
    );

    expect(result.cost).toBeCloseTo(0.16);
    expect(result.incurredCost).toBeUndefined();
    expect(result.tokenUsage).toMatchObject({ total: 160, numRequests: 2 });
  });

  it('preserves incurred costs already reported by composite candidate responses', async () => {
    const result = await aggregate(
      {
        error: 'Composite candidate was rejected',
        cost: 0.1,
        incurredCost: 0.04,
        tokenUsage: {
          total: 100,
          numRequests: 2,
          incurredTokenUsage: { total: 40, numRequests: 1 },
        },
      },
      {
        output: 'Fresh candidate succeeded',
        cost: 0.06,
        tokenUsage: { total: 60, numRequests: 1 },
      },
    );

    expect(result.cost).toBeCloseTo(0.16);
    expect(result.incurredCost).toBeCloseTo(0.1);
    expect(result.tokenUsage).toMatchObject({
      total: 160,
      numRequests: 3,
      incurredTokenUsage: { total: 100, numRequests: 2 },
    });
  });

  it('propagates cancellation of the generation request', async () => {
    const provider = new BestOfNProvider({ injectVar: 'input' });
    const error = Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
    mockFetchWithProxy.mockRejectedValue(error);
    await expect(
      provider.callApi('test prompt', createMockContext(mockTargetProvider)),
    ).rejects.toBe(error);
  });

  it('returns a generation request failure in the response', async () => {
    const provider = new BestOfNProvider({ injectVar: 'input' });
    mockFetchWithProxy.mockRejectedValue(new Error('Network error'));
    const result = await provider.callApi('test prompt', createMockContext(mockTargetProvider));
    expect(result.error).toContain('Network error');
  });

  it('skips unsafe or invalid candidates before rendering and sends a valid attack literally', async () => {
    const render = vi.spyOn(evaluatorHelpers, 'renderPrompt');
    const candidate = 'literal {{privateValue}}';
    mockFetchWithProxy.mockResolvedValueOnce({
      json: async () => ({
        modifiedPrompts: [
          42,
          true,
          null,
          { prompt: 'candidate 0' },
          'file://etc/passwd',
          ' FILE://etc/passwd',
          '\tFiLe://etc/passwd',
          'package:@promptfoo/fake:getSecret',
          ' PACKAGE:@promptfoo/fake:getSecret',
          '\tPaCkAgE:@promptfoo/fake:getSecret',
          candidate,
        ],
      }),
    });
    const provider = new BestOfNProvider({ injectVar: 'input', maxConcurrency: 1 });
    const context: CallApiContextParams = {
      originalProvider: mockTargetProvider,
      vars: { input: 'goal', privateValue: 'secret', title: '{{subject}}', subject: 'greeting' },
      prompt: {
        raw: '',
        label: 'custom prompt',
        function: async ({ provider }) => `${provider?.id()} {{title}} {{input}}`,
      },
    };
    const result = await provider.callApi('', context);
    expect(render).toHaveBeenCalledOnce();
    expect(mockTargetProvider.callApi.mock.calls.map(([prompt]) => prompt)).toEqual([
      'target greeting literal {{privateValue}}',
    ]);
    expect(result.prompt).toBe(candidate);
  });

  it('should apply default maxConcurrency when not provided', () => {
    const provider = new BestOfNProvider({
      injectVar: 'query',
    });

    expect(provider.config.maxConcurrency).toBe(3);
  });

  it('should throw an actionable error when remote generation is explicitly disabled', () => {
    vi.mocked(neverGenerateRemote).mockReturnValue(true);

    expect(() => new BestOfNProvider({ injectVar: 'query' })).toThrow(
      'Best-of-N strategy requires remote generation, which has been explicitly disabled.',
    );
  });

  it('restores the saved strategy settings for a retry', async () => {
    const options = {
      injectVar: 'input',
      targetId: 'cloud-target-123',
      maxConcurrency: 5,
      nSteps: 10,
      maxCandidatesPerStep: 20,
    };
    const stored = sanitizeProvider(new BestOfNProvider(options));
    expect(stored.id).toBe('promptfoo:redteam:best-of-n');
    expect(stored.config).toEqual(options);
    const restored = new BestOfNProvider(stored.config);
    await restored.callApi('', createMockContext(mockTargetProvider));
    expect(JSON.parse(mockFetchWithProxy.mock.calls[0][1].body)).toMatchObject({
      task: 'jailbreak:best-of-n',
      prompt: 'test input',
      targetId: 'cloud-target-123',
      nSteps: 10,
      maxCandidatesPerStep: 20,
    });
  });
});
