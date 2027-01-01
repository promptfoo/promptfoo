import { randomUUID } from 'node:crypto';

import { afterEach, expect, it, vi } from 'vitest';
import { getCache, withCacheEnabled, withCacheNamespace } from '../../../src/cache';
import { collectBedrockChatStream } from '../../../src/providers/bedrock/chatStream';
import { OpenAiChatCompletionProvider } from '../../../src/providers/openai/chat';

// Bedrock itself bypasses the fetch cache for bearer auth. Exercise the shared
// chat handler with its normal cache key and the same stream parser.
class CacheableChatStream extends OpenAiChatCompletionProvider {
  protected getChatResponseFormat() {
    return 'text' as const;
  }

  parseChatResponse = vi.fn(collectBedrockChatStream);
}

afterEach(() => vi.restoreAllMocks());

it('parses each stream once and caches only the complete retry', async () => {
  const fetch = vi
    .spyOn(globalThis, 'fetch')
    .mockRejectedValue(new Error('Unexpected third request'))
    .mockResolvedValueOnce(
      new Response('data: {"choices":[{"index":0,"delta":{"content":"unfinished"}}]}\n\n'),
    )
    .mockResolvedValueOnce(
      new Response(
        'data: {"choices":[{"index":0,"delta":{"content":"recovered"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
      ),
    );
  const write = vi.spyOn(getCache(), 'set');
  const provider = new CacheableChatStream('fixture', {
    config: { apiKey: 'fixture', apiBaseUrl: 'https://stream.fixture.test', maxRetries: 0 },
  });
  await withCacheNamespace(randomUUID(), () =>
    withCacheEnabled(true, async () => {
      const first = await provider.callApi('hello');
      expect(first.error).toContain('before a complete response');
      expect(write).not.toHaveBeenCalled();
      expect(provider.parseChatResponse).toHaveBeenCalledTimes(1);
      expect(await provider.callApi('hello')).toMatchObject({ output: 'recovered', cached: false });
      expect(provider.parseChatResponse).toHaveBeenCalledTimes(2);
      expect(await provider.callApi('hello')).toMatchObject({ output: 'recovered', cached: true });
      expect(provider.parseChatResponse).toHaveBeenCalledTimes(3);
      expect(write).toHaveBeenCalledOnce();
    }),
  );
  expect(fetch).toHaveBeenCalledTimes(2);
});
