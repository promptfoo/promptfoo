import { describe, expect, it } from 'vitest';
import cliState from '../../../src/cliState';
import { OpenAiChatCompletionProvider } from '../../../src/providers/openai/chat';
import {
  DefaultEmbeddingProvider,
  DefaultGradingJsonProvider,
  DefaultGradingProvider,
  DefaultModerationProvider,
  DefaultSuggestionsProvider,
  DefaultWebSearchProvider,
  getOpenAiProviders,
} from '../../../src/providers/openai/defaults';
import { OpenAiResponsesProvider } from '../../../src/providers/openai/responses';
import { mockProcessEnv } from '../../util/utils';

describe('OpenAI default providers', () => {
  describe('DefaultEmbeddingProvider', () => {
    it('should use correct model version', () => {
      expect(DefaultEmbeddingProvider.modelName).toBe('text-embedding-3-large');
      expect(DefaultEmbeddingProvider.id()).toBe('openai:text-embedding-3-large');
    });
  });

  describe('DefaultGradingProvider', () => {
    it('should use correct model version and configuration', () => {
      expect(DefaultGradingProvider.modelName).toBe('gpt-6-sol');
      expect(DefaultGradingProvider.id()).toBe('openai:gpt-6-sol');
      expect(DefaultGradingProvider.config).toEqual({});
    });
  });

  describe('DefaultGradingJsonProvider', () => {
    it('should use correct model version and JSON configuration', () => {
      expect(DefaultGradingJsonProvider.modelName).toBe('gpt-6-sol');
      expect(DefaultGradingJsonProvider.id()).toBe('openai:gpt-6-sol');
      expect(DefaultGradingJsonProvider.config).toEqual({
        response_format: { type: 'json_object' },
      });
    });
  });

  describe('DefaultSuggestionsProvider', () => {
    it('should use correct model version', () => {
      expect(DefaultSuggestionsProvider.modelName).toBe('gpt-6-sol');
      expect(DefaultSuggestionsProvider.id()).toBe('openai:gpt-6-sol');
      expect(DefaultSuggestionsProvider.config).toEqual({});
    });
  });

  it('selects text helpers for the effective endpoint in each scope', () => {
    const expectTextHelpers = (
      providers: ReturnType<typeof getOpenAiProviders>,
      providerClass: typeof OpenAiResponsesProvider | typeof OpenAiChatCompletionProvider,
    ) => {
      expect(providers.gradingProvider).toBeInstanceOf(providerClass);
      expect(providers.gradingJsonProvider).toBeInstanceOf(providerClass);
      expect(providers.suggestionsProvider).toBeInstanceOf(providerClass);
    };

    const gateway = { OPENAI_API_HOST: 'gateway.example.test' };
    cliState.withEnv(gateway, () => {
      expectTextHelpers(getOpenAiProviders(), OpenAiChatCompletionProvider);
      expectTextHelpers(
        getOpenAiProviders({ OPENAI_API_HOST: 'eu.api.openai.com' }),
        OpenAiResponsesProvider,
      );
    });
    expectTextHelpers(getOpenAiProviders(gateway), OpenAiChatCompletionProvider);
    expectTextHelpers(getOpenAiProviders(), OpenAiResponsesProvider);
  });

  describe('output limits from the environment', () => {
    const textDefaults = [
      ['grading', DefaultGradingProvider],
      ['JSON grading', DefaultGradingJsonProvider],
      ['suggestions', DefaultSuggestionsProvider],
    ] as const;

    it.each(textDefaults)(
      'does not cap the %s provider with the limit for non-reasoning requests',
      async (_name, provider) => {
        // Users set OPENAI_MAX_TOKENS to bound their target's visible output. Applied to a
        // grader that reasons, it can use up the whole budget before any output is written.
        const restore = mockProcessEnv({
          OPENAI_MAX_TOKENS: '256',
          OPENAI_MAX_COMPLETION_TOKENS: undefined,
        });
        try {
          const { body } = await provider.getOpenAiBody('Grade this output.');

          expect(body).not.toHaveProperty('max_output_tokens');
          expect(body).not.toHaveProperty('max_completion_tokens');
          expect(body).not.toHaveProperty('max_tokens');
        } finally {
          restore();
        }
      },
    );

    it.each(textDefaults)(
      'caps the %s provider with the limit for reasoning requests',
      async (_name, provider) => {
        const restore = mockProcessEnv({
          OPENAI_MAX_TOKENS: '256',
          OPENAI_MAX_COMPLETION_TOKENS: '4000',
        });
        try {
          const { body } = await provider.getOpenAiBody('Grade this output.');

          expect(body.max_output_tokens).toBe(4000);
          expect(body).not.toHaveProperty('max_completion_tokens');
          expect(body).not.toHaveProperty('max_tokens');
        } finally {
          restore();
        }
      },
    );
  });

  describe('DefaultModerationProvider', () => {
    it('should use correct model version', () => {
      expect(DefaultModerationProvider.modelName).toBe('omni-moderation-latest');
      expect(DefaultModerationProvider.id()).toBe('openai:omni-moderation-latest');
    });
  });

  describe('DefaultWebSearchProvider', () => {
    it('should use correct model and web search configuration', () => {
      expect(DefaultWebSearchProvider.modelName).toBe('gpt-6-sol');
      expect(DefaultWebSearchProvider.id()).toBe('openai:gpt-6-sol');
      expect(DefaultWebSearchProvider.config).toEqual({
        tools: [{ type: 'web_search' }],
      });
    });
  });

  it('builds grading and search requests with the current model', async () => {
    const { body: grading } =
      await DefaultGradingJsonProvider.getOpenAiBody('Return a JSON grade.');
    const { body: search } = await DefaultWebSearchProvider.getOpenAiBody('Find recent news.');

    expect(grading.model).toBe('gpt-6-sol');
    expect(grading.text).toEqual({ format: { type: 'json_object' } });
    expect(grading.store).toBe(false);
    expect(grading).not.toHaveProperty('temperature');
    expect(grading).not.toHaveProperty('max_tokens');
    expect(search.model).toBe('gpt-6-sol');
    expect(search.tools).toEqual([{ type: 'web_search' }]);
    expect(search).not.toHaveProperty('temperature');
  });
});
