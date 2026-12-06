import { afterEach, describe, expect, it, vi } from 'vitest';
import { runAssertion } from '../../src/assertions/index';
import { getCache, withCacheNamespace } from '../../src/cache';
import { AI21ChatCompletionProvider } from '../../src/providers/ai21';
import { CohereChatCompletionProvider } from '../../src/providers/cohere';
import { DMREmbeddingProvider } from '../../src/providers/docker';
import { AIStudioEmbeddingProvider } from '../../src/providers/google/ai.studio';
import { createLiteLLMProvider } from '../../src/providers/litellm';
import { LocalAiChatProvider, LocalAiCompletionProvider } from '../../src/providers/localai';
import {
  OllamaChatProvider,
  OllamaCompletionProvider,
  OllamaEmbeddingProvider,
} from '../../src/providers/ollama';
import { OpenAiEmbeddingProvider } from '../../src/providers/openai/embedding';
import { TrueFoundryEmbeddingProvider } from '../../src/providers/truefoundry';
import { fetchWithRetries } from '../../src/util/fetch/index';

import type { CallApiContextParams, CancellableEmbeddingProvider } from '../../src/types/providers';

vi.mock('../../src/util/fetch/index', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/util/fetch/index')>()),
  fetchWithRetries: vi.fn(),
}));

const send = vi.mocked(fetchWithRetries);
const context = { prompt: { raw: 'question', label: 'question' }, vars: {} };
const namespace = 'provider-cache-context';
const options = { config: { apiKey: 'fixture-key' } };

afterEach(async () => {
  await withCacheNamespace(namespace, () => getCache().clear());
  send.mockReset();
});

const chat = (content: string) => ({ choices: [{ message: { content } }] });
const ollama = { done: true, prompt_eval_count: 10, eval_count: 2 };

describe.each([
  ['AI21', new AI21ChatCompletionProvider('jamba-mini', options), chat],
  ['LocalAI chat', new LocalAiChatProvider('model'), chat],
  [
    'LocalAI completion',
    new LocalAiCompletionProvider('model'),
    (text: string) => ({ choices: [{ text }] }),
  ],
  [
    'Ollama chat',
    new OllamaChatProvider('model'),
    (content: string) => ({ message: { content }, ...ollama }),
  ],
  [
    'Ollama completion',
    new OllamaCompletionProvider('model'),
    (response: string) => ({ response, ...ollama }),
  ],
] as const)('%s cache policy', (_name, provider, body) => {
  const call = (ctx?: CallApiContextParams) =>
    withCacheNamespace(namespace, () => provider.callApi('question', ctx));

  it('replays the original response after bypass and respects bustCache over debug', async () => {
    send.mockImplementation(async () => Response.json(body(String(send.mock.calls.length))));
    expect((await call()).output).toBe('1');
    expect((await call(context)).output).toBe('1');
    expect((await call({ ...context, debug: true })).output).toBe('2');
    expect((await call({ ...context, debug: false })).output).toBe('1');
    expect((await call({ ...context, bustCache: true, debug: false })).output).toBe('3');
    expect((await call({ ...context, bustCache: false, debug: true })).output).toBe('1');
    expect(send).toHaveBeenCalledTimes(3);
  });

  it('returns a bypass failure and preserves the previous cached success', async () => {
    send
      .mockResolvedValueOnce(Response.json(body('first')))
      .mockRejectedValue(new Error('unavailable'));
    expect((await call()).output).toBe('first');
    expect((await call({ ...context, bustCache: true })).error).toContain('unavailable');
    expect((await call({ ...context, debug: true })).error).toContain('unavailable');
    expect((await call()).output).toBe('first');
    expect(send).toHaveBeenCalledTimes(3);
  });
});

it('keeps Cohere uncached even when a call explicitly permits replay', async () => {
  send
    .mockResolvedValueOnce(Response.json({ text: 'first' }))
    .mockRejectedValueOnce(new Error('unavailable'))
    .mockResolvedValueOnce(Response.json({ text: 'third' }));
  const provider = new CohereChatCompletionProvider('command-r', options);
  const call = () =>
    withCacheNamespace(namespace, () =>
      provider.callApi('question', { ...context, bustCache: false, debug: false }),
    );
  expect(await call()).toMatchObject({ output: 'first', cached: false });
  expect((await call()).error).toContain('unavailable');
  expect(await call()).toMatchObject({ output: 'third', cached: false });
});

const embeddingBody = (n: number) => ({
  data: [{ embedding: [n] }],
  usage: { total_tokens: 1000, prompt_tokens: 1000 },
});
const model = 'text-embedding-3-small';
const fresh = { tokenUsage: { prompt: 1000, total: 1000, numRequests: 1 } };
const replay = {
  tokenUsage: { prompt: 1000, total: 1000, cached: 1000, numRequests: 0, incurredTokenUsage: {} },
};

it.each([
  [
    'OpenAI',
    new OpenAiEmbeddingProvider(model, options),
    embeddingBody,
    { ...fresh, cost: 0.00002 },
    { ...replay, cost: 0.00002 },
  ],
  ['TrueFoundry', new TrueFoundryEmbeddingProvider(model, options), embeddingBody, fresh, replay],
  ['Docker', new DMREmbeddingProvider(model, options), embeddingBody, fresh, replay],
  [
    'LiteLLM',
    createLiteLLMProvider(`litellm:embedding:${model}`, {
      providerOptions: options,
    }) as CancellableEmbeddingProvider,
    embeddingBody,
    fresh,
    replay,
  ],
  [
    'AI Studio',
    new AIStudioEmbeddingProvider('text-embedding-004', options),
    (n: number) => ({ embedding: { values: [n] } }),
    { tokenUsage: { numRequests: 1 } },
    { tokenUsage: { numRequests: 0, incurredTokenUsage: {} } },
  ],
  ['Ollama', new OllamaEmbeddingProvider('model'), (n: number) => ({ embeddings: [[n]] }), {}, {}],
] as const)(
  '%s embeddings preserve the original vector and account for replays across cache overrides',
  async (name, provider, body, usage, storedUsage) => {
    let requests = 0;
    const controller = new AbortController();
    const signals: Array<AbortSignal | null | undefined> = [];
    send.mockImplementation(async (url, init) => {
      if (String(url).endsWith('/models')) {
        return Response.json({ data: [{ id: model }] });
      }
      signals.push(init?.signal);
      requests++;
      return Response.json(body(requests));
    });
    const call = (ctx?: CallApiContextParams) =>
      withCacheNamespace(namespace, () =>
        provider.callEmbeddingApi('question', ctx, { abortSignal: controller.signal }),
      );
    const live = await call();
    const stored = await call();
    expect(live).toMatchObject({ embedding: [1], cached: false, ...usage });
    expect(stored).toMatchObject({ embedding: [1], cached: true, ...storedUsage });
    expect(live.error).toBeUndefined();
    expect(stored.error).toBeUndefined();
    if (name === 'Ollama') {
      expect(live.tokenUsage).toBeUndefined();
      expect(stored.tokenUsage).toBeUndefined();
    }
    expect(await call({ ...context, bustCache: true })).toMatchObject({
      embedding: [2],
      cached: false,
    });
    expect(await call({ ...context, debug: true })).toMatchObject({
      embedding: [3],
      cached: false,
    });
    expect(await call({ ...context, bustCache: false, debug: true })).toMatchObject({
      embedding: [1],
      cached: true,
    });
    expect(signals).toHaveLength(3);
    for (const signal of signals) {
      expect(signal).toBe(controller.signal);
    }
  },
);

it.each(['reference', 'answer'])(
  'charges similarity only for the fresh embedding after caching %s',
  async (warm) => {
    const provider = new OpenAiEmbeddingProvider('text-embedding-3-small', options);
    for (const tokens of [12, 3]) {
      send.mockResolvedValueOnce(
        Response.json({
          data: [{ embedding: [1] }],
          usage: { prompt_tokens: tokens, total_tokens: tokens },
        }),
      );
    }
    const result = await withCacheNamespace(namespace, async () => {
      await provider.callEmbeddingApi(warm);
      return runAssertion({
        assertion: { type: 'similar', value: 'reference' },
        providerResponse: { output: 'answer' },
        test: { options: { provider } },
      });
    });
    expect(result).toMatchObject({
      pass: true,
      tokensUsed: {
        total: 15,
        prompt: 15,
        cached: 12,
        numRequests: 1,
        incurredTokenUsage: { total: 3, prompt: 3, numRequests: 1 },
      },
    });
    expect(send).toHaveBeenCalledTimes(2);
  },
);
