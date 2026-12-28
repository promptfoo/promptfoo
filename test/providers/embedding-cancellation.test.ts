import { afterEach, aroundEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AzureEmbeddingProvider } from '../../src/providers/azure/embedding';
import { AwsBedrockEmbeddingProvider } from '../../src/providers/bedrock';
import { CohereEmbeddingProvider } from '../../src/providers/cohere';
import { DMREmbeddingProvider } from '../../src/providers/docker';
import { AIStudioEmbeddingProvider } from '../../src/providers/google/ai.studio';
import { VertexEmbeddingProvider } from '../../src/providers/google/vertex';
import { HuggingfaceFeatureExtractionProvider } from '../../src/providers/huggingface';
import { createLiteLLMProvider } from '../../src/providers/litellm';
import { LocalAiEmbeddingProvider } from '../../src/providers/localai';
import { MistralEmbeddingProvider } from '../../src/providers/mistral';
import { OllamaEmbeddingProvider } from '../../src/providers/ollama';
import { OpenAiEmbeddingProvider } from '../../src/providers/openai/embedding';
import { SageMakerEmbeddingProvider } from '../../src/providers/sagemaker';
import { TrueFoundryEmbeddingProvider } from '../../src/providers/truefoundry';
import { VoyageEmbeddingProvider } from '../../src/providers/voyage';
import { createDeferred } from '../util/utils';
import { withoutCache } from './openai/shared';

import type { CancellableEmbeddingProvider } from '../../src/types/providers';

describe('embedding transport cancellation', () => {
  const openAiConfig = { apiKey: 'test-key', apiBaseUrl: 'https://models.example/v1' };
  const mistral = () => new MistralEmbeddingProvider({ config: { apiKey: 'test-key' } });
  const reason = new Error('evaluation cancelled');
  let controller: AbortController;
  let received: AbortSignal | null | undefined;
  function cancelRequest(signal?: AbortSignal | null): never {
    received = signal;
    controller.abort(reason);
    throw new Error('transport interrupted');
  }

  aroundEach(withoutCache);
  beforeEach(() => {
    controller = new AbortController();
    received = undefined;
    const active = controller;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, options) => {
      if (active !== controller) {
        throw new Error('Unexpected fetch from a previous request');
      }
      cancelRequest(options?.signal);
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each<[string, () => unknown]>([
    [
      'OpenAI',
      () => new OpenAiEmbeddingProvider('text-embedding-3-small', { config: openAiConfig }),
    ],
    ['Azure', () => new AzureEmbeddingProvider('model', { config: openAiConfig })],
    ['Cohere', () => new CohereEmbeddingProvider('model', { apiKey: 'test-key' })],
    [
      'AI Studio',
      () =>
        new AIStudioEmbeddingProvider('gemini-embedding-001', { config: { apiKey: 'test-key' } }),
    ],
    ['Hugging Face', () => new HuggingfaceFeatureExtractionProvider('model')],
    ['LiteLLM', () => createLiteLLMProvider('litellm:embedding:model')],
    ['LocalAI', () => new LocalAiEmbeddingProvider('model')],
    ['Mistral', mistral],
    ['Ollama', () => new OllamaEmbeddingProvider('model')],
    ['TrueFoundry', () => new TrueFoundryEmbeddingProvider('model', { config: openAiConfig })],
    [
      'SageMaker',
      () => {
        // Only the SDK transport may abort this request, not an unrelated background fetch.
        vi.mocked(fetch).mockRejectedValue(new Error('Unexpected fetch'));
        const provider = new SageMakerEmbeddingProvider('endpoint', {
          config: { modelType: 'custom' },
        });
        vi.spyOn(provider, 'getSageMakerRuntimeInstance').mockResolvedValue({
          send: (_command: unknown, options?: { abortSignal?: AbortSignal }) =>
            cancelRequest(options?.abortSignal),
        } as never);
        return provider;
      },
    ],
    ['Voyage', () => new VoyageEmbeddingProvider('model', { apiKey: 'test-key' })],
    [
      'Bedrock',
      () => {
        const provider = new AwsBedrockEmbeddingProvider('amazon.titan-embed-text-v1');
        vi.spyOn(provider, 'getBedrockInstance').mockResolvedValue({
          invokeModel: (_command: unknown, options?: { abortSignal?: AbortSignal }) =>
            cancelRequest(options?.abortSignal),
        } as never);
        return provider;
      },
    ],
  ])('passes cancellation to the %s request and rejects with its reason', async (_name, create) => {
    const provider = create() as CancellableEmbeddingProvider;
    expect(provider.supportsEmbeddingCancellation).toBe(true);
    await expect(
      provider.callEmbeddingApi('text', undefined, { abortSignal: controller.signal }),
    ).rejects.toBe(reason);
    expect(received?.aborted).toBe(true);
    expect(received?.reason).toBe(reason);
  });

  it.each(['gemini-embedding-001', 'gemini-embedding-2'])(
    'does not authenticate %s when the evaluation is already cancelled',
    async (model) => {
      const provider = new VertexEmbeddingProvider(model);
      const request = vi.fn();
      const credentials = vi.spyOn(provider, 'getClientWithCredentials').mockResolvedValue({
        request,
        transporter: { defaults: {} },
      } as never);
      const project = vi.spyOn(provider, 'getProjectId').mockResolvedValue('fixture-project');
      const reason = new Error('evaluation cancelled');

      expect(provider.supportsEmbeddingCancellation).toBe(true);
      await expect(
        provider.callEmbeddingApi('text', undefined, { abortSignal: AbortSignal.abort(reason) }),
      ).rejects.toBe(reason);
      expect(credentials).not.toHaveBeenCalled();
      expect(project).not.toHaveBeenCalled();
      expect(request).not.toHaveBeenCalled();
    },
  );

  it('does not probe Docker models when the evaluation is already cancelled', async () => {
    const provider = new DMREmbeddingProvider('model', { config: openAiConfig });
    const reason = new Error('evaluation cancelled');
    await expect(
      provider.callEmbeddingApi('text', undefined, { abortSignal: AbortSignal.abort(reason) }),
    ).rejects.toBe(reason);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(['probe', 'embedding'])('passes cancellation to the Docker %s', async (stage) => {
    const provider = new DMREmbeddingProvider('model', { config: openAiConfig });
    if (stage === 'embedding') {
      vi.mocked(fetch).mockResolvedValueOnce(Response.json({ data: [{ id: 'model' }] }));
    }
    await expect(
      provider.callEmbeddingApi('text', undefined, { abortSignal: controller.signal }),
    ).rejects.toBe(reason);
    expect(received?.aborted).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(stage === 'embedding' ? 2 : 1);
  });

  it('discards a SageMaker response delivered after cancellation', async () => {
    const controller = new AbortController();
    const provider = new SageMakerEmbeddingProvider('endpoint', {
      config: { modelType: 'custom' },
    });
    const send = vi.fn(() => {
      controller.abort(reason);
      return { Body: Buffer.from('[1]') };
    });
    vi.mocked(fetch).mockRejectedValue(new Error('Unexpected fetch'));
    vi.spyOn(provider, 'getSageMakerRuntimeInstance').mockResolvedValue({ send } as never);
    await expect(
      provider.callEmbeddingApi('text', undefined, { abortSignal: controller.signal }),
    ).rejects.toBe(reason);
    expect(send).toHaveBeenCalledOnce();
  });

  it('cancels the SageMaker request delay before calling the endpoint', async () => {
    const provider = new SageMakerEmbeddingProvider('endpoint', {
      config: { modelType: 'custom', delay: 60_000 },
    });
    const runtime = vi.spyOn(provider, 'getSageMakerRuntimeInstance');
    const reason = new Error('evaluation cancelled');

    await expect(
      provider.callEmbeddingApi('text', undefined, { abortSignal: AbortSignal.abort(reason) }),
    ).rejects.toBe(reason);
    expect(runtime).not.toHaveBeenCalled();
  });

  it('shares identical Mistral requests only between callers with the same signal', async () => {
    const response = createDeferred<Response>();
    vi.mocked(fetch).mockImplementation((_url, options) => {
      const signal = options!.signal!;
      return Promise.race([
        response.promise,
        new Promise<Response>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        }),
      ]);
    });
    const provider = mistral();
    const first = new AbortController();
    const second = new AbortController();
    const embed = ({ signal }: AbortController) =>
      provider.callEmbeddingApi('same text', undefined, { abortSignal: signal });
    const shared = Promise.allSettled([embed(first), embed(first)]);
    const independent = embed(second);
    void independent.catch(() => {});

    try {
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
      const reason = new Error('first evaluation cancelled');
      first.abort(reason);
      await expect(shared).resolves.toEqual([
        { status: 'rejected', reason },
        { status: 'rejected', reason },
      ]);
      response.resolve(Response.json({ data: [{ embedding: [1, 0] }] }));
      await expect(independent).resolves.toMatchObject({ embedding: [1, 0] });
    } finally {
      first.abort();
      second.abort();
      response.resolve(Response.json({}));
      await Promise.allSettled([shared, independent]);
    }
  });
});
