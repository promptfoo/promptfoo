import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearCache } from '../../src/cache';
import {
  __resetPromptConversationCacheForTests,
  promptUsesConversationVariable,
} from '../../src/evaluator/runEval';
import { mockProcessEnv } from '../util/utils';

describe('runEval', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    await clearCache();
  });

  afterAll(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it('keys conversation analysis by the JSON rendering mode', () => {
    const prompt = { raw: '{"{{_conversation|length}}":"x"}' };
    const restoreEnv = mockProcessEnv({ PROMPTFOO_DISABLE_JSON_AUTOESCAPE: undefined });
    try {
      __resetPromptConversationCacheForTests();
      expect(promptUsesConversationVariable(prompt)).toBe(false);

      mockProcessEnv({ PROMPTFOO_DISABLE_JSON_AUTOESCAPE: 'true' });
      expect(promptUsesConversationVariable(prompt)).toBe(true);
    } finally {
      restoreEnv();
      __resetPromptConversationCacheForTests();
    }
  });

  it('uses the active filter configuration for conversation analysis', () => {
    const prompt = {
      raw: "{% macro h(x=_conversation) %}{{x}}{% endmacro %}{{h('warmup')}}{{h|upper}}",
    };
    const filters = { upper: (f: () => string) => f() };
    try {
      __resetPromptConversationCacheForTests();
      expect(promptUsesConversationVariable(prompt)).toBe(false);
      expect(promptUsesConversationVariable(prompt, filters)).toBe(true);
      expect(promptUsesConversationVariable(prompt)).toBe(false);

      __resetPromptConversationCacheForTests();
      expect(promptUsesConversationVariable(prompt, filters)).toBe(true);
      expect(promptUsesConversationVariable(prompt)).toBe(false);
    } finally {
      __resetPromptConversationCacheForTests();
    }
  });
});
