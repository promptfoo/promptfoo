import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getCache, isCacheEnabled } from '../../src/cache';
import { VercelAiProvider } from '../../src/providers/vercel';
import { withProviderCallExecutionContext } from '../../src/scheduler/providerCallExecutionContext';
import * as peers from '../../src/util/optionalPackage';
import { mockProcessEnv } from '../util/utils';

vi.mock('../../src/cache', async () => ({
  ...(await vi.importActual('../../src/cache')),
  getCache: vi.fn(),
  isCacheEnabled: vi.fn(),
}));

vi.mock('ai', async (importOriginal) => {
  const { NoObjectGeneratedError, NoOutputGeneratedError } =
    await importOriginal<typeof import('ai')>();
  const createGatewayMock = vi.fn(() => {
    const gateway = Object.assign(
      vi.fn((modelName: string) => ({ modelName })),
      {
        textEmbeddingModel: vi.fn((modelName: string) => ({ modelName, type: 'embedding' })),
      },
    );
    return gateway;
  });
  return {
    createGateway: createGatewayMock,
    generateText: vi.fn(),
    streamText: vi.fn(),
    NoObjectGeneratedError,
    NoOutputGeneratedError,
    Output: { object: vi.fn((options: unknown) => options) },
    embed: vi.fn(),
    jsonSchema: vi.fn((schema: unknown) => schema),
  };
});

let restoreEnv: () => void;
let mockCache: { get: ReturnType<typeof vi.fn>; set: ReturnType<typeof vi.fn> };
beforeEach(async () => {
  restoreEnv = mockProcessEnv({
    AI_GATEWAY_API_KEY: 'fixture-default-key',
    VERCEL_AI_GATEWAY_API_KEY: undefined,
    VERCEL_OIDC_TOKEN: undefined,
  });
  vi.clearAllMocks();
  mockCache = {
    get: vi.fn().mockResolvedValue(null),
    set: vi.fn().mockResolvedValue(undefined),
  };
  vi.mocked(getCache).mockResolvedValue(mockCache as any);
  vi.mocked(isCacheEnabled).mockReturnValue(false);
  const sdk = await import('ai');
  vi.spyOn(peers, 'loadOptionalPackage').mockReturnValue(sdk);
  const { generateText, streamText, embed } = sdk;
  vi.mocked(generateText).mockReset();
  vi.mocked(streamText).mockReset();
  vi.mocked(embed).mockReset();
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  restoreEnv();
});

describe('evaluation caller cancellation', () => {
  it.each(['text', 'streaming', 'structured output'])(
    'propagates the caller reason for unfinished %s without recording a target',
    async (mode) => {
      const { generateText, streamText } = await import('ai');
      const caller = new AbortController();
      const reason = new Error('pause the evaluation');
      const onTargetResponse = vi.fn();
      vi.mocked(generateText).mockImplementationOnce(async () => {
        caller.abort(reason);
        throw new DOMException('SDK request aborted', 'AbortError');
      });
      vi.mocked(streamText).mockReturnValueOnce({
        fullStream: (async function* () {
          caller.abort(reason);
          yield { type: 'abort' };
        })(),
        usage: Promise.resolve(undefined),
        finishReason: Promise.resolve(undefined),
        providerMetadata: Promise.resolve(undefined),
      } as any);
      const provider = new VercelAiProvider('fixture/model', {
        config: {
          streaming: mode === 'streaming',
          ...(mode === 'structured output' ? { responseSchema: { type: 'object' } } : {}),
        },
      });

      // A grader has the evaluation collector but no target identity. Its
      // cancellation must still unwind without contributing a target snapshot.
      await expect(
        withProviderCallExecutionContext({ onTargetResponse }, () =>
          provider.callApi('Hello', undefined, { abortSignal: caller.signal }),
        ),
      ).rejects.toMatchObject({ name: 'AbortError', cause: reason });
      expect(onTargetResponse).not.toHaveBeenCalled();
      expect(mockCache.set).not.toHaveBeenCalled();
    },
  );

  it('propagates an already-aborted evaluation before reading the cache or SDK', async () => {
    const { generateText, streamText } = await import('ai');
    const caller = new AbortController();
    const reason = new Error('evaluation already paused');
    caller.abort(reason);
    const provider = new VercelAiProvider('fixture/model');

    await expect(
      withProviderCallExecutionContext({ onTargetResponse: vi.fn() }, () =>
        provider.callApi('Hello', undefined, { abortSignal: caller.signal }),
      ),
    ).rejects.toMatchObject({ name: 'AbortError', cause: reason });
    expect(mockCache.get).not.toHaveBeenCalled();
    expect(generateText).not.toHaveBeenCalled();
    expect(streamText).not.toHaveBeenCalled();
  });

  it.each([
    { streaming: false, errorName: 'Error' },
    { streaming: true, errorName: 'Error' },
    { streaming: false, errorName: 'TimeoutError' },
    { streaming: true, errorName: 'TimeoutError' },
  ])(
    'retains an independent $errorName during caller cancellation (streaming: $streaming)',
    async ({ streaming, errorName }) => {
      const { generateText, streamText } = await import('ai');
      const caller = new AbortController();
      const failure = Object.assign(new Error('Independent provider failure'), {
        name: errorName,
      });
      const fail = () => {
        caller.abort(new Error('concurrent evaluation pause'));
        throw failure;
      };
      vi.mocked(generateText).mockImplementationOnce(async () => fail());
      vi.mocked(streamText).mockImplementationOnce(() => fail());
      const provider = new VercelAiProvider('fixture/model', { config: { streaming } });
      const onTargetResponse = vi.fn();

      await expect(
        withProviderCallExecutionContext({ onTargetResponse }, () =>
          provider.callApi('Hello', undefined, { abortSignal: caller.signal }),
        ),
      ).resolves.toEqual({ error: 'API call error: Independent provider failure' });
      expect(onTargetResponse).not.toHaveBeenCalled();
    },
  );

  it.each([
    { streaming: false, callerFirst: false },
    { streaming: true, callerFirst: false },
    { streaming: false, callerFirst: true },
    { streaming: true, callerFirst: true },
  ])(
    'keeps the first cancellation source (streaming: $streaming, caller first: $callerFirst)',
    async ({ streaming, callerFirst }) => {
      const { generateText, streamText } = await import('ai');
      const caller = new AbortController();
      const reason = new Error('pause while the SDK is unwinding');
      vi.useFakeTimers();
      try {
        const cancel = () => {
          if (callerFirst) {
            caller.abort(reason);
            vi.advanceTimersByTime(100);
          } else {
            vi.advanceTimersByTime(100);
            caller.abort(reason);
          }
          throw new DOMException('SDK request aborted', 'AbortError');
        };
        vi.mocked(generateText).mockImplementationOnce(async () => cancel());
        vi.mocked(streamText).mockImplementationOnce(() => cancel());
        const provider = new VercelAiProvider('fixture/model', {
          config: { streaming, timeout: 100 },
        });
        const result = withProviderCallExecutionContext({ onTargetResponse: vi.fn() }, () =>
          provider.callApi('Hello', undefined, { abortSignal: caller.signal }),
        );

        if (callerFirst) {
          await expect(result).rejects.toMatchObject({ name: 'AbortError', cause: reason });
        } else {
          await expect(result).resolves.toEqual({ error: 'Request timed out after 100ms' });
        }
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each(['text', 'streaming', 'structured output'])(
    'retains completed %s when caller cancellation races with SDK settlement',
    async (mode) => {
      const { generateText, streamText } = await import('ai');
      const caller = new AbortController();
      const reason = new Error('pause after the SDK completed');
      const usage = { inputTokens: 2, outputTokens: 3, totalTokens: 5 };
      const providerMetadata = { gateway: { cost: 0.25 } };
      vi.mocked(generateText).mockImplementationOnce(async () => {
        caller.abort(reason);
        return {
          text: 'completed target',
          output: { answer: 'completed target' },
          usage,
          finishReason: 'stop',
          providerMetadata,
        } as any;
      });
      vi.mocked(streamText).mockReturnValueOnce({
        fullStream: (async function* () {
          yield { type: 'text-delta', text: 'completed target' };
          yield { type: 'finish', totalUsage: usage, finishReason: 'stop' };
          caller.abort(reason);
        })(),
        usage: Promise.resolve(usage),
        finishReason: Promise.resolve('stop'),
        providerMetadata: Promise.resolve(providerMetadata),
      } as any);
      const provider = new VercelAiProvider('fixture/model', {
        config: {
          streaming: mode === 'streaming',
          ...(mode === 'structured output' ? { responseSchema: { type: 'object' } } : {}),
        },
      });
      const onTargetResponse = vi.fn();

      await expect(
        withProviderCallExecutionContext({ onTargetResponse, targetProvider: provider }, () =>
          provider.callApi('Hello', undefined, { abortSignal: caller.signal }),
        ),
      ).resolves.toEqual({
        output: mode === 'structured output' ? { answer: 'completed target' } : 'completed target',
        cost: 0.25,
        tokenUsage: { prompt: 2, completion: 3, total: 5, numRequests: 1 },
        finishReason: 'stop',
      });
      expect(onTargetResponse).not.toHaveBeenCalled();
    },
  );
});

it.each(['timeout', 'caller abort'])('bounds error draining with %s', async (stop) => {
  vi.useFakeTimers();
  try {
    const { streamText } = await import('ai');
    const caller = new AbortController();
    let resolveDraining!: () => void;
    const draining = new Promise<void>((resolve) => {
      resolveDraining = resolve;
    });
    const closed = vi.fn();
    vi.mocked(isCacheEnabled).mockReturnValue(true);
    vi.mocked(streamText).mockImplementationOnce(
      ({ abortSignal }) =>
        ({
          fullStream: (async function* () {
            yield { type: 'error', error: new Error('Stream failed') };
            const aborted = new Promise<void>((resolve) =>
              abortSignal!.addEventListener('abort', () => resolve(), { once: true }),
            );
            resolveDraining();
            await aborted;
            closed();
            abortSignal!.throwIfAborted();
          })(),
        }) as any,
    );
    const provider = new VercelAiProvider('fixture/model', {
      config: { streaming: true, timeout: 1000 },
    });

    const result = withProviderCallExecutionContext({ onTargetResponse: vi.fn() }, () =>
      provider.callApi('Hello', undefined, { abortSignal: caller.signal }),
    );
    await draining;
    if (stop === 'caller abort') {
      caller.abort();
    } else {
      await vi.advanceTimersByTimeAsync(1000);
    }

    expect(await result).toEqual({ error: 'API call error: Stream failed' });
    expect(closed).toHaveBeenCalledOnce();
    expect(vi.mocked(streamText).mock.calls[0][0].abortSignal?.aborted).toBe(true);
    expect(mockCache.set).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it.each(['caller cancellation', 'timeout'])(
  'retains an independently filtered structured response during %s',
  async (interruption) => {
    const { generateText, NoObjectGeneratedError } = await import('ai');
    const controller = new AbortController();
    vi.useFakeTimers();
    try {
      vi.mocked(isCacheEnabled).mockReturnValue(true);
      vi.mocked(generateText).mockImplementationOnce(async () => {
        if (interruption === 'caller cancellation') {
          controller.abort();
        } else {
          vi.advanceTimersByTime(100);
        }
        throw new NoObjectGeneratedError({
          text: 'Refused',
          finishReason: 'content-filter',
          response: { id: 'fixture', modelId: 'fixture/model', timestamp: new Date() },
          usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } as any,
        });
      });
      const provider = new VercelAiProvider('fixture/model', {
        config: { responseSchema: { type: 'object' }, timeout: 100 },
      });

      const result = await provider.callApi('Hello', undefined, {
        abortSignal: controller.signal,
      });

      expect(result).toEqual({
        output: 'Refused',
        finishReason: 'content_filter',
        isRefusal: true,
        guardrails: { flagged: true },
        tokenUsage: { prompt: 1, completion: 1, total: 2, numRequests: 1 },
      });
      expect(mockCache.set).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  },
);
