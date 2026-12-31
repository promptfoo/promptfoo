import { afterEach, describe, expect, it, vi } from 'vitest';
import { withCacheEnabled } from '../../src/cache';
import { GoogleInteractionsProvider } from '../../src/providers/google/interactions';
import { LlamaProvider } from '../../src/providers/llama';
import { withProviderCallExecutionContext } from '../../src/scheduler/providerCallExecutionContext';

afterEach(() => {
  vi.restoreAllMocks();
});

const completed = {
  status: 'completed',
  steps: [{ type: 'model_output', content: [{ type: 'text', text: 'answer' }] }],
  usage: { total_input_tokens: 2, total_output_tokens: 3 },
};

describe.each([
  {
    name: 'llama',
    provider: new LlamaProvider('model'),
    body: { content: 'answer', tokens_evaluated: 2, tokens_predicted: 3 },
  },
  {
    name: 'interactions',
    provider: new GoogleInteractionsProvider('gemini-3.8-flash', {
      config: { apiKey: 'test-key' },
    }),
    body: completed,
  },
])('$name target delivery', ({ provider, body }) => {
  it.each(['before', 'after', 'auxiliary'] as const)(
    'handles a pause at body fulfillment (%s)',
    async (timing) => {
      const controller = new AbortController();
      const pause = () => controller.abort(new Error('paused'));
      const response = Response.json(body);
      vi.spyOn(response, 'text').mockImplementation(
        () =>
          new Promise<string>((resolve) => {
            queueMicrotask(() => {
              if (timing === 'before') {
                pause();
              }
              resolve(JSON.stringify(body));
              if (timing !== 'before') {
                pause();
              }
            });
          }),
      );
      const send = vi.spyOn(globalThis, 'fetch').mockResolvedValue(response);
      const onTargetResponse = vi.fn();
      const result = withCacheEnabled(false, () =>
        withProviderCallExecutionContext(
          { targetProvider: timing === 'auxiliary' ? undefined : provider, onTargetResponse },
          () => provider.callApi('question', undefined, { abortSignal: controller.signal }),
        ),
      );
      await expect(result).rejects.toThrow('paused');
      expect(send).toHaveBeenCalledTimes(1);
      expect(onTargetResponse).toHaveBeenCalledTimes(timing === 'after' ? 1 : 0);
      if (timing === 'after') {
        expect(onTargetResponse).toHaveBeenCalledWith(
          'question',
          expect.objectContaining({
            output: 'answer',
            tokenUsage: expect.objectContaining({ total: 5 }),
          }),
        );
      }
    },
  );
});
