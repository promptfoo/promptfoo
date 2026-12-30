import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchWithCache } from '../../src/cache';
import { HuggingfaceTextGenerationProvider } from '../../src/providers/huggingface';

import type { CallApiContextParams } from '../../src/types/index';

const { callChat } = vi.hoisted(() => ({ callChat: vi.fn() }));
vi.mock('../../src/cache', () => ({ fetchWithCache: vi.fn() }));
vi.mock('../../src/providers/openai/chat', () => ({
  OpenAiChatCompletionProvider: class {
    callApi = callChat;
  },
}));

beforeEach(() => {
  callChat.mockReset();
});

afterEach(() => vi.resetAllMocks());

function successfulResponse() {
  return {
    data: [{ generated_text: 'answer' }],
    cached: false,
    status: 200,
    statusText: 'OK',
    headers: {},
  };
}

describe('Hugging Face generation cancellation', () => {
  it('does not start inference when the caller has already cancelled', async () => {
    vi.mocked(fetchWithCache).mockResolvedValue(successfulResponse());
    const controller = new AbortController();
    controller.abort('cancelled eval');
    const provider = new HuggingfaceTextGenerationProvider('fixture/model');

    await expect(
      provider.callApi('hello', undefined, { abortSignal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError', message: 'cancelled eval' });
    expect(fetchWithCache).not.toHaveBeenCalled();
  });

  it('forwards the signal to an in-flight inference request and propagates cancellation', async () => {
    let onStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      onStarted = resolve;
    });
    vi.mocked(fetchWithCache).mockImplementation(async (_url, request) => {
      onStarted();
      const signal = request?.signal;
      if (!signal) {
        return successfulResponse();
      }
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), {
          once: true,
        });
      });
    });
    const controller = new AbortController();
    const provider = new HuggingfaceTextGenerationProvider('fixture/model');
    const result = provider.callApi('hello', undefined, { abortSignal: controller.signal });
    const rejected = expect(result).rejects.toMatchObject({
      name: 'AbortError',
      message: 'evaluation stopped',
    });
    await started;
    controller.abort(new Error('evaluation stopped'));

    await rejected;
    expect(vi.mocked(fetchWithCache).mock.calls[0][1]?.signal).toBe(controller.signal);
  });

  it('does not convert a wrapped cancellation into a provider error response', async () => {
    const controller = new AbortController();
    vi.mocked(fetchWithCache).mockImplementation(async () => {
      controller.abort('stop reading');
      throw new Error('body read failed');
    });
    const provider = new HuggingfaceTextGenerationProvider('fixture/model');

    await expect(
      provider.callApi('hello', undefined, { abortSignal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError', message: 'stop reading' });
  });

  it.each([
    { chatCompletion: true },
    { apiEndpoint: 'https://fixture.invalid/v1/chat/completions' },
  ])('forwards call options when delegating to chat: %j', async (config) => {
    callChat.mockResolvedValue({ output: 'chat answer' });
    const context: CallApiContextParams = {
      vars: { language: 'en' },
      prompt: { raw: 'hello', label: 'test' },
    };
    const options = { abortSignal: new AbortController().signal, includeLogProbs: true };
    const provider = new HuggingfaceTextGenerationProvider('fixture/model', { config });

    expect(await provider.callApi('hello', context, options)).toEqual({ output: 'chat answer' });
    expect(callChat).toHaveBeenCalledWith('hello', context, options);
    expect(fetchWithCache).not.toHaveBeenCalled();
  });

  it('does not start delegated chat when the caller has already cancelled', async () => {
    const controller = new AbortController();
    controller.abort();
    const provider = new HuggingfaceTextGenerationProvider('fixture/model', {
      config: { chatCompletion: true },
    });

    await expect(
      provider.callApi('hello', undefined, { abortSignal: controller.signal }),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(callChat).not.toHaveBeenCalled();
  });

  it('keeps successful inference output unchanged', async () => {
    vi.mocked(fetchWithCache).mockResolvedValue(successfulResponse());
    const provider = new HuggingfaceTextGenerationProvider('fixture/model');
    expect(await provider.callApi('hello')).toEqual({ output: 'answer', cached: false });
  });

  it('retains ordinary transport errors as provider errors', async () => {
    vi.mocked(fetchWithCache).mockRejectedValue(new Error('fixture unavailable'));
    const provider = new HuggingfaceTextGenerationProvider('fixture/model');
    expect(await provider.callApi('hello')).toMatchObject({
      error: expect.stringContaining('fixture unavailable'),
    });
  });
});

it('does not deliver a late successful response after cancellation', async () => {
  const controller = new AbortController();
  vi.mocked(fetchWithCache).mockImplementationOnce(async () => {
    controller.abort();
    return successfulResponse();
  });
  const provider = new HuggingfaceTextGenerationProvider('fixture/model');
  await expect(
    provider.callApi('hello', undefined, { abortSignal: controller.signal }),
  ).rejects.toMatchObject({ name: 'AbortError' });
});
