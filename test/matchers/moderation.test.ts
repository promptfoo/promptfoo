import { afterEach, describe, expect, it, vi } from 'vitest';
import { matchesModeration } from '../../src/matchers/moderation';
import { withProviderCleanup } from '../../src/providers/lifecycle';
import { providerRegistry } from '../../src/providers/providerRegistry';
import { ReplicateModerationProvider } from '../../src/providers/replicate';
import { mockProcessEnv } from '../util/utils';

const createConversationInput = () => ({
  userPrompt: 'test prompt',
  assistantResponse: 'test response',
});

describe('matchesModeration', () => {
  const mockModerationResponse = {
    flags: [],
    tokenUsage: { total: 5, prompt: 2, completion: 3 },
  };
  let restoreProcessEnv = () => {};

  function setTestEnv(overrides: Record<string, string | undefined> = {}) {
    restoreProcessEnv();
    restoreProcessEnv = mockProcessEnv({
      OPENAI_API_KEY: undefined,
      REPLICATE_API_KEY: undefined,
      REPLICATE_API_TOKEN: undefined,
      ...overrides,
    });
  }

  afterEach(() => {
    restoreProcessEnv();
    vi.restoreAllMocks();
  });
  it.each([false, true])(
    'releases the Replicate fallback when moderation finishes (throws=%s)',
    async (throws) => {
      setTestEnv({ REPLICATE_API_KEY: 'test-key' });
      const replicateSpy = vi
        .spyOn(ReplicateModerationProvider.prototype, 'callModerationApi')
        .mockResolvedValue(mockModerationResponse);

      const error = new Error('provider unavailable');
      if (throws) {
        replicateSpy.mockRejectedValueOnce(error);
      }
      const shutdown = vi.spyOn(providerRegistry, 'shutdown');
      const result = withProviderCleanup(() => matchesModeration(createConversationInput()));
      if (throws) {
        await expect(result).rejects.toBe(error);
      } else {
        await result;
      }

      expect(shutdown).toHaveBeenCalledExactlyOnceWith(replicateSpy.mock.contexts[0]);
      expect(replicateSpy).toHaveBeenCalledWith('test prompt', 'test response');
    },
  );
});
