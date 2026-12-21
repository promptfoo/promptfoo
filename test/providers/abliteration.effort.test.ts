import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { disableCache, enableCache } from '../../src/cache';
import logger from '../../src/logger';
import { AbliterationProvider } from '../../src/providers/abliteration';
import { mockProcessEnv } from '../util/utils';

vi.mock('../../src/cache', async (original) => ({
  ...(await original()),
  fetchWithCache: vi.fn(),
}));

let restoreEnv: (() => void) | undefined;

function mockAbliterationEnv(overrides: Record<string, string | undefined> = {}) {
  restoreEnv?.();
  restoreEnv = mockProcessEnv({
    ABLIT_API_BASE_URL: undefined,
    ABLIT_KEY: 'test-ablit-key',
    OPENAI_API_KEY: undefined,
    OPENAI_ORGANIZATION: undefined,
    ...overrides,
  });
}

describe('AbliterationProvider', () => {
  beforeEach(() => {
    disableCache();
    mockAbliterationEnv();
  });

  afterEach(() => {
    enableCache();
    restoreEnv?.();
    restoreEnv = undefined;
    vi.resetAllMocks();
  });

  it.each(['abliterated-model', 'abliterated-model-large', 'abliterated-model-large-v2'])(
    'forwards reasoning effort without changing sampling or token limits for %s',
    async (modelName) => {
      const provider = new AbliterationProvider(modelName, {
        config: { reasoning_effort: 'high', max_tokens: 16384, temperature: 0.2 },
      });
      const warnSpy = vi.spyOn(logger, 'warn');
      onTestFinished(() => warnSpy.mockRestore());

      const { body } = await provider.getOpenAiBody('Test prompt');

      expect(body).toMatchObject({
        model: modelName,
        reasoning_effort: 'high',
        max_tokens: 16384,
        temperature: 0.2,
      });
      expect(body).not.toHaveProperty('max_completion_tokens');
      expect(warnSpy).not.toHaveBeenCalled();
    },
  );
});
