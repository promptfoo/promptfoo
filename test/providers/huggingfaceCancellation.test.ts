import { aroundEach, expect, it, vi } from 'vitest';
import {
  HuggingfaceChatCompletionProvider,
  HuggingfaceTextGenerationProvider,
} from '../../src/providers/huggingface';
import { withFetchRetryContext } from '../../src/util/fetch/retryContext';
import { mockHttp } from './mockHttp';
import { holdRequest, withCompletedCache } from './openai/shared';

const http = mockHttp('HF_');
aroundEach(withCompletedCache);

it.each([false, true])(
  'stops cancelled generation before dispatch (chat=%s)',
  async (chatCompletion) => {
    const provider = new HuggingfaceTextGenerationProvider('fixture/model', {
      config: { chatCompletion },
    });
    using chat = vi.spyOn(HuggingfaceChatCompletionProvider.prototype, 'callApi');
    await expect(
      provider.callApi('hello', undefined, { abortSignal: AbortSignal.abort('cancelled eval') }),
    ).rejects.toMatchObject({ name: 'AbortError', message: 'cancelled eval' });
    expect(chat).not.toHaveBeenCalled();
    expect(http).not.toHaveBeenCalled();
  },
);

it('cancels a pending inference request', async () => {
  const request = holdRequest(http);
  const controller = new AbortController();
  const provider = new HuggingfaceTextGenerationProvider('fixture/model');
  const result = provider.callApi('hello', undefined, { abortSignal: controller.signal });
  const signal = await request.started;
  controller.abort(new Error('evaluation stopped'));
  request.reply([{ generated_text: 'late' }]);
  expect(signal.aborted).toBe(true);
  await expect(result).rejects.toMatchObject({ name: 'AbortError', message: 'evaluation stopped' });
});

it.each([{ chatCompletion: true }, { apiEndpoint: 'https://fixture.invalid/v1/chat/completions' }])(
  'forwards caller options to chat for %j',
  async (config) => {
    using chat = vi
      .spyOn(HuggingfaceChatCompletionProvider.prototype, 'callApi')
      .mockResolvedValue({ output: 'chat answer' });
    const context = { vars: { language: 'en' }, prompt: { raw: 'hello', label: 'test' } };
    const options = { abortSignal: new AbortController().signal, includeLogProbs: true };
    const provider = new HuggingfaceTextGenerationProvider('fixture/model', { config });
    expect(await provider.callApi('hello', context, options)).toEqual({ output: 'chat answer' });
    expect(chat).toHaveBeenCalledWith('hello', context, options);
    expect(http).not.toHaveBeenCalled();
  },
);

it('reports unrelated transport failures', async () => {
  http.mockRejectedValueOnce(new Error('fixture unavailable'));
  const provider = new HuggingfaceTextGenerationProvider('fixture/model');
  const response = await withFetchRetryContext(0, () => provider.callApi('hello'));
  expect(response.error).toContain('fixture unavailable');
});

it.each(['success', 'uncached success', 'aborted read', 'API error', 'invalid JSON', 'malformed'])(
  'handles cancellation at body completion with %s',
  async (stage) => {
    const controller = new AbortController();
    const response = new Response(null, { status: stage === 'API error' ? 400 : 200 });
    response.text = async () => {
      controller.abort('stop reading');
      if (stage === 'aborted read') {
        throw controller.signal.reason;
      }
      if (stage === 'invalid JSON') {
        return '{';
      }
      if (stage === 'malformed') {
        return '{}';
      }
      return JSON.stringify(
        stage === 'API error' ? { error: 'rejected' } : [{ generated_text: 'answer' }],
      );
    };
    http.mockResolvedValueOnce(response);
    const provider = new HuggingfaceTextGenerationProvider('fixture/model');
    const context = {
      prompt: { raw: 'hello', label: 'hello' },
      vars: {},
      bustCache: stage === 'uncached success',
    };
    const result = provider.callApi('hello', context, { abortSignal: controller.signal });
    if (stage === 'malformed') {
      await expect(result).resolves.toMatchObject({ error: expect.stringContaining('Malformed') });
      http.mockResolvedValueOnce(Response.json([{ generated_text: 'retry' }]));
      await expect(provider.callApi('hello')).resolves.toMatchObject({ output: 'retry' });
    } else if (stage === 'API error' || stage === 'invalid JSON') {
      const diagnostic = stage === 'API error' ? 'rejected' : 'Error parsing response';
      await expect(result).resolves.toMatchObject({ error: expect.stringContaining(diagnostic) });
    } else {
      await expect(result).rejects.toMatchObject({ name: 'AbortError', message: 'stop reading' });
    }
  },
);
