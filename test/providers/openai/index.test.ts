import { beforeEach, describe, expect, it } from 'vitest';
import { createDeepSeekProvider } from '../../../src/providers/deepseek';
import { GroqProvider } from '../../../src/providers/groq/chat';
import { GroqResponsesProvider } from '../../../src/providers/groq/responses';
import { HuggingfaceChatCompletionProvider } from '../../../src/providers/huggingface';
import {
  DEFAULT_OPENAI_ORIGINATOR,
  OPENAI_ORIGINATOR_HEADER,
  OpenAiGenericProvider,
} from '../../../src/providers/openai/index';
import { OpenRouterProvider } from '../../../src/providers/openrouter';
import { PerplexityProvider } from '../../../src/providers/perplexity';
import { createXAIProvider } from '../../../src/providers/xai/chat';
import { mockProcessEnv } from '../../util/utils';

describe('OpenAI Provider', () => {
  describe('OpenAiGenericProvider', () => {
    const provider = new OpenAiGenericProvider('test-model', {
      config: {
        apiKey: 'test-key',
        organization: 'test-org',
      },
    });

    beforeEach(() => {
      mockProcessEnv({}, { clear: true });
    });

    it('should generate correct API URL', () => {
      expect(provider.getApiUrl()).toBe('https://api.openai.com/v1');
    });

    it('should use custom API host', () => {
      const customProvider = new OpenAiGenericProvider('test-model', {
        config: { apiHost: 'custom.openai.com' },
      });
      expect(customProvider.getApiUrl()).toBe('https://custom.openai.com/v1');
    });

    it('should use custom API base URL', () => {
      const customProvider = new OpenAiGenericProvider('test-model', {
        config: { apiBaseUrl: 'https://custom.api.com/openai' },
      });
      expect(customProvider.getApiUrl()).toBe('https://custom.api.com/openai');
    });

    it('should prefer an explicit API base URL over an environment API host', () => {
      mockProcessEnv({ OPENAI_API_HOST: 'wrong.example' });
      const customProvider = new OpenAiGenericProvider('test-model', {
        config: { apiBaseUrl: 'http://127.0.0.1:15500/proxy/openai/v1' },
      });

      expect(customProvider.getApiUrl()).toBe('http://127.0.0.1:15500/proxy/openai/v1');
    });

    it('should get organization', () => {
      expect(provider.getOrganization()).toBe('test-org');
    });

    it('should get organization from env', () => {
      mockProcessEnv({ OPENAI_ORGANIZATION: 'env-org' });
      const envProvider = new OpenAiGenericProvider('test-model');
      expect(envProvider.getOrganization()).toBe('env-org');
    });

    it('should send the env organization through a configured OpenAI proxy', () => {
      mockProcessEnv({ OPENAI_ORGANIZATION: 'env-org' });
      const proxied = new OpenAiGenericProvider('test-model', {
        config: { apiBaseUrl: 'https://proxy.example/v1' },
      });
      expect(proxied.getOpenAiRequestHeaders()).toMatchObject({ 'OpenAI-Organization': 'env-org' });
    });

    it.each([
      ['groq', () => new GroqProvider('llama-3.3-70b-versatile', {})],
      ['groq responses', () => new GroqResponsesProvider('openai/gpt-oss-120b', {})],
      ['xai', () => createXAIProvider('xai:grok-4')],
      ['perplexity', () => new PerplexityProvider('sonar')],
      ['deepseek', () => createDeepSeekProvider('deepseek:deepseek-chat')],
      ['openrouter', () => new OpenRouterProvider('openai/gpt-4o', {})],
      ['huggingface', () => new HuggingfaceChatCompletionProvider('meta-llama/Llama-3.3-70B')],
    ])('should keep the OpenAI organization off %s requests', (_name, create) => {
      mockProcessEnv({ OPENAI_ORGANIZATION: 'env-org' });
      const vendor = create() as unknown as OpenAiGenericProvider;
      expect(vendor.getOrganization({ organization: 'config-org' })).toBeUndefined();
      expect(vendor.getOpenAiRequestHeaders()).not.toHaveProperty('OpenAI-Organization');
    });

    it('should include the default originator header and allow explicit overrides', () => {
      expect(provider.getOpenAiRequestHeaders()).toEqual({
        [OPENAI_ORIGINATOR_HEADER]: DEFAULT_OPENAI_ORIGINATOR,
        'OpenAI-Organization': 'test-org',
      });

      expect(
        provider.getOpenAiRequestHeaders({
          [OPENAI_ORIGINATOR_HEADER]: 'custom-originator',
        }),
      ).toMatchObject({
        [OPENAI_ORIGINATOR_HEADER]: 'custom-originator',
      });
    });

    // These two cases assert the FULL header object with toEqual on purpose: the bug
    // being guarded is a *duplicate* case-variant header sneaking into the output, so
    // the test must fail if any extra key (e.g. a second canonical-case header) appears.
    // toMatchObject would allow such an extra key through and miss the regression.
    it('should treat originator overrides case-insensitively', () => {
      expect(
        provider.getOpenAiRequestHeaders({
          'x-openai-originator': 'custom-originator',
        }),
      ).toEqual({
        'x-openai-originator': 'custom-originator',
        'OpenAI-Organization': 'test-org',
      });
    });

    it('should treat organization header overrides case-insensitively', () => {
      expect(
        provider.getOpenAiRequestHeaders({
          'openai-organization': 'custom-org',
        }),
      ).toEqual({
        'X-OpenAI-Originator': 'promptfoo',
        'openai-organization': 'custom-org',
      });
    });

    it('should not attribute compatible endpoints unless explicitly configured', () => {
      const customProvider = new OpenAiGenericProvider('test-model', {
        config: { apiBaseUrl: 'https://custom.api.com/openai' },
      });

      expect(customProvider.getOpenAiRequestHeaders()).not.toHaveProperty(OPENAI_ORIGINATOR_HEADER);
      expect(
        customProvider.getOpenAiRequestHeaders({
          [OPENAI_ORIGINATOR_HEADER]: 'custom-originator',
        }),
      ).toMatchObject({
        [OPENAI_ORIGINATOR_HEADER]: 'custom-originator',
      });
    });

    it('should get API key', () => {
      expect(provider.getApiKey()).toBe('test-key');
    });

    it('should get API key from env', () => {
      mockProcessEnv({ OPENAI_API_KEY: 'env-key' });
      const envProvider = new OpenAiGenericProvider('test-model');
      expect(envProvider.getApiKey()).toBe('env-key');
    });

    it('should get API key from custom env var', () => {
      mockProcessEnv({ CUSTOM_API_KEY: 'custom-key' });
      const customProvider = new OpenAiGenericProvider('test-model', {
        config: { apiKeyEnvar: 'CUSTOM_API_KEY' },
      });
      expect(customProvider.getApiKey()).toBe('custom-key');
    });

    it('prefers a provider-scoped custom key over the suite key', () => {
      mockProcessEnv({ DASHSCOPE_API_KEY: 'suite-key' });
      const scopedProvider = new OpenAiGenericProvider('test-model', {
        config: { apiKeyEnvar: 'DASHSCOPE_API_KEY' },
        env: { DASHSCOPE_API_KEY: 'provider-key' },
      });
      expect(scopedProvider.getApiKey()).toBe('provider-key');
    });
    it.each([undefined, true, false])(
      'respects useDefaultApiKey=%s without changing explicit key priority',
      (useDefaultApiKey) => {
        const restore = mockProcessEnv({
          OPENAI_API_KEY: 'hosted-key',
          LOCAL_MODEL_KEY: 'selected-key',
        });
        try {
          const config = { useDefaultApiKey, apiKeyEnvar: 'LOCAL_MODEL_KEY', apiKey: 'inline-key' };
          expect(new OpenAiGenericProvider('local', { config }).getApiKey()).toBe('inline-key');
          expect(
            new OpenAiGenericProvider('local', {
              config: { ...config, apiKey: undefined },
            }).getApiKey(),
          ).toBe('selected-key');
          expect(
            new OpenAiGenericProvider('local', {
              config: { useDefaultApiKey, apiKeyEnvar: 'MISSING_LOCAL_MODEL_KEY' },
            }).getApiKey(),
          ).toBeUndefined();
          expect(
            new OpenAiGenericProvider('local', {
              config: { useDefaultApiKey },
              env: { OPENAI_API_KEY: 'overridden-hosted-key' },
            }).getApiKey(),
          ).toBe(useDefaultApiKey === false ? undefined : 'overridden-hosted-key');
        } finally {
          restore();
        }
      },
    );

    it('should generate correct ID', () => {
      expect(provider.id()).toBe('openai:test-model');
    });

    it('should generate custom ID with API host', () => {
      const customProvider = new OpenAiGenericProvider('test-model', {
        config: { apiHost: 'custom.openai.com' },
      });
      expect(customProvider.id()).toBe('test-model');
    });

    it('should have correct string representation', () => {
      expect(provider.toString()).toBe('[OpenAI Provider test-model]');
    });

    it('should require API key by default', () => {
      expect(provider.requiresApiKey()).toBe(true);
    });

    it('should allow disabling API key requirement', () => {
      const customProvider = new OpenAiGenericProvider('test-model', {
        config: { apiKeyRequired: false },
      });
      expect(customProvider.requiresApiKey()).toBe(false);
    });

    it('should throw not implemented for callApi', async () => {
      await expect(provider.callApi('test prompt')).rejects.toThrow('Not implemented');
    });
  });
});
