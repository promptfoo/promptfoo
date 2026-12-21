import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { fetchWithCache } from '../../src/cache';
import logger from '../../src/logger';
import { createDeepSeekProvider } from '../../src/providers/deepseek';
import { mockProcessEnv } from '../util/utils';

import type { OpenAiChatCompletionProvider } from '../../src/providers/openai/chat';
import type { OpenAiCompletionOptions } from '../../src/providers/openai/types';

vi.mock('../../src/cache', async (importOriginal) => ({
  ...(await importOriginal()),
  fetchWithCache: vi.fn(),
}));

let restoreEnv: () => void;
beforeEach(() => {
  vi.mocked(fetchWithCache).mockReset();
  restoreEnv = mockProcessEnv({ DEEPSEEK_API_KEY: 'test-key', OPENAI_MAX_TOKENS: undefined });
});
afterEach(() => restoreEnv());

function provider(config: OpenAiCompletionOptions = {}) {
  return createDeepSeekProvider('deepseek:deepseek-flash', {
    config: { config },
  }) as OpenAiChatCompletionProvider;
}

describe('DeepSeek current models', () => {
  it('forwards reasoning effort and lets DeepSeek choose the output budget', async () => {
    const warnSpy = vi.spyOn(logger, 'warn');
    onTestFinished(() => warnSpy.mockRestore());

    const { body } = await provider({ reasoning_effort: 'max' }).getOpenAiBody('Hello');
    expect(body.reasoning_effort).toBe('max');
    expect(body).not.toHaveProperty('max_tokens');
    expect(body).not.toHaveProperty('max_completion_tokens');
    expect(warnSpy).not.toHaveBeenCalled();
  });
});
