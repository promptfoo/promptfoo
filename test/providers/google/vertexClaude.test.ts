import { randomUUID } from 'node:crypto';

import { expect, it, vi } from 'vitest';
import { withCacheEnabled } from '../../../src/cache';
import { VertexChatProvider } from '../../../src/providers/google/vertex';

it('returns Claude refusal details on fresh and cached partial answers', async () => {
  const send = vi.fn<typeof fetch>().mockResolvedValue(
    Response.json({
      content: [{ type: 'text', text: 'Partial response' }],
      stop_reason: 'refusal',
      stop_details: { type: 'refusal', category: 'general_harms', explanation: 'Fixture reason' },
      usage: { input_tokens: 10, output_tokens: 5 },
    }),
  );
  const provider = new VertexChatProvider('claude-sonnet-4-6', {
    config: {
      region: 'global',
      projectId: 'local-project',
      googleAuthOptions: {
        projectId: 'local-project',
        apiKey: 'local-key',
        clientOptions: { transporterOptions: { fetchImplementation: send } },
      },
    },
  });
  const prompt = randomUUID();
  const expected = {
    output: 'Partial response',
    finishReason: 'content_filter',
    isRefusal: true,
    guardrails: {
      flagged: true,
      reason:
        'Content refused by Anthropic safety filters — category: general_harms — explanation: Fixture reason',
    },
  };

  await withCacheEnabled(true, async () => {
    await expect(provider.callApi(prompt)).resolves.toMatchObject(expected);
    await expect(provider.callApi(prompt)).resolves.toMatchObject({ ...expected, cached: true });
  });
  expect(send).toHaveBeenCalledOnce();
});
