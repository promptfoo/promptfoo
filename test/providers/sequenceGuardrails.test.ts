import { afterEach, describe, expect, it, vi } from 'vitest';
import { SequenceProvider } from '../../src/providers/sequence';

import type { ProviderResponse } from '../../src/types/index';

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

describe('SequenceProvider guardrails', () => {
  afterEach(() => {
    vi.resetAllMocks();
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

  it('keeps an earlier block on a later error without reporting a clean reason', async () => {
    const { provider, context, callApi } = createSequenceCall([
      { output: 'ok', guardrails: { flagged: false, reason: 'clean' } },
      { output: 'blocked', guardrails: { flagged: true } },
      { error: 'failed', guardrails: { flagged: true, reason: 'blocked' } },
      { output: 'never sent' },
    ]);

    const result = await provider.callApi('prompt', context);
    expect(result).toMatchObject({
      error: 'failed',
      guardrails: { flagged: true, reason: 'blocked' },
    });
    expect(callApi).toHaveBeenCalledTimes(3);
  });
});
