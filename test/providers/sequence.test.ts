import { afterEach, describe, expect, it, vi } from 'vitest';
import { SequenceProvider } from '../../src/providers/sequence';

import type { CallApiContextParams, ProviderResponse } from '../../src/types/index';

function createSequenceCall(responses: ProviderResponse[]) {
  const callApi = vi.fn(async () => responses.shift()!);
  const originalProvider = { id: () => 'test-provider', callApi };
  const provider = new SequenceProvider({
    id: 'sequence',
    config: { inputs: responses.map((_, index) => `step ${index + 1}`) },
  });

  return {
    callApi,
    provider,
    context: { originalProvider, prompt: { raw: 'prompt', label: 'prompt' }, vars: {} },
  };
}

describe('SequenceProvider', () => {
  afterEach(() => {
    vi.resetAllMocks();
  });

  it('should apply context filters to prompt and variable inputs before sending each request', async () => {
    const provider = new SequenceProvider({
      config: {
        inputs: ['{{ prompt | shout }}', 'Follow up: {{ topic | shout }}'],
        separator: ' | ',
      },
    });
    const callApi = vi
      .fn()
      .mockResolvedValueOnce({ output: 'First response' })
      .mockResolvedValueOnce({ output: 'Second response' });
    const context: CallApiContextParams = {
      prompt: { raw: 'hello', label: 'test prompt' },
      vars: { topic: 'robotics' },
      filters: { shout: (text: string) => text.toUpperCase() },
      originalProvider: { id: () => 'test-provider', callApi },
    };

    const result = await provider.callApi('hello', context);

    expect(callApi).toHaveBeenCalledTimes(2);
    expect(callApi).toHaveBeenNthCalledWith(1, 'HELLO', context, undefined);
    expect(callApi).toHaveBeenNthCalledWith(2, 'Follow up: ROBOTICS', context, undefined);
    expect(result.output).toBe('First response | Second response');
  });

  it('should render built-in filters and variables without custom context filters', async () => {
    const provider = new SequenceProvider({
      config: { inputs: ['{{ prompt | upper }}: {{ topic }}'] },
    });
    const callApi = vi.fn().mockResolvedValue({ output: 'Response' });
    const context: CallApiContextParams = {
      prompt: { raw: 'hello', label: 'test prompt' },
      vars: { topic: 'robotics' },
      originalProvider: { id: () => 'test-provider', callApi },
    };

    const result = await provider.callApi('hello', context);

    expect(callApi).toHaveBeenCalledTimes(1);
    expect(callApi).toHaveBeenCalledWith('HELLO: robotics', context, undefined);
    expect(result.output).toBe('Response');
  });

  it('should keep guardrail flags from all steps and retain the first flagged reason', async () => {
    const { provider, context } = createSequenceCall([
      {
        output: 'first response',
        guardrails: { flagged: true, flaggedInput: true, reason: 'input blocked' },
      },
      {
        output: 'second response',
        guardrails: { flagged: true, flaggedOutput: true, reason: 'output blocked' },
      },
      { output: 'final response', guardrails: { flagged: false } },
    ]);

    const response = await provider.callApi('prompt', context);

    expect(response).toMatchObject({
      output: 'first response\n---\nsecond response\n---\nfinal response',
      guardrails: {
        flagged: true,
        flaggedInput: true,
        flaggedOutput: true,
        reason: 'input blocked',
      },
    });
  });

  it('should retain guardrails stored in the final redteam history entry', async () => {
    const { provider, context } = createSequenceCall([
      {
        output: 'first response',
        metadata: { redteamHistory: [{ guardrails: { flagged: true, reason: 'blocked' } }] },
      },
      { output: 'second response', guardrails: { flagged: false } },
    ]);

    const response = await provider.callApi('prompt', context);

    expect(response.guardrails).toMatchObject({ flagged: true, reason: 'blocked' });
  });

  it('should sum reported costs and exclude cached calls from incurred cost', async () => {
    const { provider, context } = createSequenceCall([
      { output: 'cached response', cached: true, cost: 0.02 },
      { output: 'fresh response', cost: 0.03, incurredCost: 0.01 },
    ]);

    const response = await provider.callApi('prompt', context);

    expect(response.cached).toBe(false);
    expect(response.cost).toBeCloseTo(0.05);
    expect(response.incurredCost).toBeCloseTo(0.01);
  });

  it.each([false, true])(
    'accounts for a cached error after a first step with cached=%s',
    async (cached) => {
      const { provider, context } = createSequenceCall([
        {
          output: 'first response',
          cached,
          cost: 0.02,
          tokenUsage: { prompt: 2, completion: 3, total: 5, numRequests: 1 },
        },
        {
          error: 'second step failed',
          cached: true,
          cost: 0.03,
          tokenUsage: { prompt: 1, completion: 1, total: 2, numRequests: 1 },
        },
      ]);

      const response = await provider.callApi('prompt', context);

      expect(response).toMatchObject({
        error: 'second step failed',
        cached,
        cost: 0.05,
        incurredCost: cached ? 0 : 0.02,
        tokenUsage: { total: 7, cached: cached ? 7 : 2, numRequests: 2 },
      });
    },
  );

  it('marks a successful sequence cached only when every step was replayed', async () => {
    const { provider, context } = createSequenceCall([
      { output: 'first', cached: true, cost: 0.02 },
      { output: 'second', cached: true, cost: 0.03 },
    ]);

    expect(await provider.callApi('prompt', context)).toMatchObject({
      cached: true,
      cost: 0.05,
      incurredCost: 0,
    });
  });

  it('should ignore negative and non-finite reported costs', async () => {
    const { provider, context } = createSequenceCall([
      { output: 'first response', cost: 0.02 },
      { output: 'second response', cost: Number.POSITIVE_INFINITY },
      { error: 'failed', cost: -1, incurredCost: -2 },
    ]);

    const response = await provider.callApi('prompt', context);

    expect(response).toMatchObject({ error: 'failed', cost: 0.02, incurredCost: 0.02 });
  });

  it('does not expose overflowing totals', async () => {
    const { provider, context } = createSequenceCall([
      { output: 'first', cost: Number.MAX_VALUE },
      { output: 'second', cost: Number.MAX_VALUE },
    ]);

    const response = await provider.callApi('prompt', context);

    expect(response.cost).toBeUndefined();
    expect(response.incurredCost).toBeUndefined();
  });
});
