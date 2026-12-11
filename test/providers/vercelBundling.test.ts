import { afterEach, expect, it, vi } from 'vitest';
import { withConsumerBundle } from '../helpers/consumerBundle';

import type { loadAiSdk } from '../../src/providers/vercelSdk';

afterEach(() => {
  vi.resetAllMocks();
});

it.each(['webpack', 'esbuild'] as const)(
  'loads the optional AI SDK at runtime after %s bundling',
  async (bundler) => {
    const fetch = vi.fn(async () =>
      Response.json({
        content: [{ type: 'text', text: 'bundled fixture response' }],
        finishReason: { unified: 'stop', raw: 'stop' },
        usage: {
          inputTokens: { total: 7, noCache: 7, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 3, text: 3, reasoning: 0 },
        },
        warnings: [],
      }),
    );
    await withConsumerBundle<{ loadAiSdk: typeof loadAiSdk }>(
      bundler,
      new URL('../../src/providers/vercelSdk.ts', import.meta.url),
      async ({ loadAiSdk }) => {
        const { createGateway, generateText } = await loadAiSdk();
        const gateway = createGateway({
          apiKey: 'fixture-key',
          baseURL: 'https://gateway.example.test/v1/ai',
          fetch,
        });
        const result = await generateText({
          model: gateway('fixture/model'),
          prompt: 'hello',
          maxRetries: 0,
        });
        expect(result.text).toBe('bundled fixture response');
        expect(fetch).toHaveBeenCalledOnce();
      },
      ['ai', 'ai/package.json'],
    );
  },
);
