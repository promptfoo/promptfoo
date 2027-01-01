import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleWebhook } from '../../src/assertions/webhook';
import { mockProcessEnv } from '../util/utils';

import type { AssertionParams } from '../../src/types/index';

const transport = vi.hoisted(() => vi.fn());
vi.mock('../../src/util/fetch/monkeyPatchFetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/util/fetch/monkeyPatchFetch')>()),
  monkeyPatchFetch: transport,
}));

beforeEach(() => {
  transport.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
});

function webhookParams(): AssertionParams {
  const url = 'https://example.test/webhook';
  const providerResponse = { output: 'Expected output' };
  return {
    assertion: { type: 'webhook', value: url },
    baseType: 'webhook',
    assertionValueContext: {
      prompt: 'Some prompt',
      vars: {},
      test: {},
      logProbs: undefined,
      provider: undefined,
      providerResponse,
    },
    inverse: false,
    output: 'Expected output',
    outputString: 'Expected output',
    prompt: 'Some prompt',
    providerResponse,
    renderedValue: url,
    test: {},
  };
}

describe('handleWebhook', () => {
  it('reads a completed webhook response body', async () => {
    transport.mockResolvedValue(Response.json({ pass: true, reason: 'ok' }));

    await expect(handleWebhook(webhookParams())).resolves.toMatchObject({
      pass: true,
      score: 1,
      reason: 'ok',
    });
  });

  it.each([
    ['an error status', () => new Response('', { status: 404 }), 'Webhook response status: 404'],
    [
      'no verdict',
      () => Response.json({ ok: true }),
      'must be a JSON object with a boolean "pass"',
    ],
  ])('fails on %s, and marks that as no verdict on the output', async (_name, respond, reason) => {
    transport.mockImplementation(async () => respond());
    for (const inverse of [false, true]) {
      await expect(handleWebhook({ ...webhookParams(), inverse })).resolves.toMatchObject({
        pass: false,
        score: 0,
        reason: expect.stringContaining(reason),
        metadata: { graderError: true },
      });
    }
  });

  it('times out a webhook response whose body stalls after the headers', async () => {
    vi.useFakeTimers();
    const restoreEnv = mockProcessEnv({ WEBHOOK_TIMEOUT: '1000' });
    // Send a partial body and never close it: the deadline must cover the body
    // read rather than only the header exchange.
    const stalledBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"pass":'));
      },
    });
    transport.mockResolvedValue(
      new Response(stalledBody, {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    try {
      const resultPromise = handleWebhook(webhookParams());
      await vi.runAllTimersAsync();
      const result = await resultPromise;

      expect(result.pass).toBe(false);
      expect(result.reason).toBe('Webhook error: Request timed out after 1000 ms');
    } finally {
      restoreEnv();
    }
  });
});
