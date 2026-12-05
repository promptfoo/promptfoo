import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as cache from '../../src/cache';
import { AzureChatCompletionProvider } from '../../src/providers/azure/chat';
import { AzureEmbeddingProvider } from '../../src/providers/azure/embedding';
import { AzureModerationProvider } from '../../src/providers/azure/moderation';
import { AzureResponsesProvider } from '../../src/providers/azure/responses';
import {
  getDefaultProviders,
  setDefaultCompletionProviders,
  setDefaultEmbeddingProviders,
} from '../../src/providers/defaults';
import {
  AIStudioChatProvider,
  AIStudioEmbeddingProvider,
} from '../../src/providers/google/ai.studio';
import { hasGoogleDefaultCredentials } from '../../src/providers/google/util';
import { VertexEmbeddingProvider } from '../../src/providers/google/vertex';
import {
  DefaultEmbeddingProvider as MistralEmbeddingProvider,
  DefaultGradingJsonProvider as MistralGradingJsonProvider,
  DefaultGradingProvider as MistralGradingProvider,
  DefaultSuggestionsProvider as MistralSuggestionsProvider,
  DefaultSynthesizeProvider as MistralSynthesizeProvider,
} from '../../src/providers/mistral/defaults';
import {
  clearCodexDefaultProvidersForTesting,
  hasCodexDefaultCredentials,
} from '../../src/providers/openai/codexDefaults';
import {
  DefaultModerationProvider,
  DefaultEmbeddingProvider as OpenAiEmbeddingProvider,
  DefaultGradingJsonProvider as OpenAiGradingJsonProvider,
  DefaultGradingProvider as OpenAiGradingProvider,
  DefaultSuggestionsProvider as OpenAiSuggestionsProvider,
} from '../../src/providers/openai/defaults';
import { providerRegistry } from '../../src/providers/providerRegistry';
import { mockProcessEnv } from '../util/utils';

import type { EnvOverrides } from '../../src/types/env';
import type { ApiProvider } from '../../src/types/index';

vi.mock('../../src/providers/google/util', async (importOriginal) => {
  return {
    ...(await importOriginal()),
    hasGoogleDefaultCredentials: vi.fn().mockResolvedValue(false),
  };
});

vi.mock('../../src/providers/openai/codexDefaults', async (importOriginal) => {
  return {
    ...(await importOriginal<typeof import('../../src/providers/openai/codexDefaults')>()),
    hasCodexDefaultCredentials: vi.fn().mockReturnValue(false),
  };
});

class MockProvider implements ApiProvider {
  private providerId: string;

  constructor(id: string) {
    this.providerId = id;
  }

  id(): string {
    return this.providerId;
  }

  async callApi() {
    return {};
  }
}

describe('Provider override tests', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    mockProcessEnv({ ...originalEnv }, { clear: true });
    setDefaultCompletionProviders(undefined as any);
    setDefaultEmbeddingProviders(undefined as any);
    vi.mocked(hasGoogleDefaultCredentials).mockResolvedValue(false);
    vi.mocked(hasCodexDefaultCredentials).mockReturnValue(false);
    clearCodexDefaultProvidersForTesting();
    mockProcessEnv({ OPENAI_API_KEY: undefined });
    mockProcessEnv({ ANTHROPIC_API_KEY: undefined });
    mockProcessEnv({ MISTRAL_API_KEY: undefined });
    mockProcessEnv({ XAI_API_KEY: undefined });
    mockProcessEnv({ GEMINI_API_KEY: undefined });
    mockProcessEnv({ GOOGLE_API_KEY: undefined });
    mockProcessEnv({ PALM_API_KEY: undefined });
    mockProcessEnv({ AZURE_OPENAI_API_KEY: undefined });
    mockProcessEnv({ AZURE_API_KEY: undefined });
    mockProcessEnv({ AZURE_DEPLOYMENT_NAME: undefined });
    mockProcessEnv({ AZURE_OPENAI_DEPLOYMENT_NAME: undefined });
    mockProcessEnv({ AZURE_OPENAI_DEFAULT_API: undefined });
    mockProcessEnv({ AZURE_OPENAI_EMBEDDING_DEPLOYMENT_NAME: undefined });
    mockProcessEnv({ VOYAGE_API_KEY: undefined });
  });

  afterEach(async () => {
    mockProcessEnv(originalEnv, { clear: true });
    clearCodexDefaultProvidersForTesting();
    await providerRegistry.shutdownAll();
    vi.resetAllMocks();
  });

  it.each(['process', 'scoped'])(
    'ignores a GitHub Models token from %s when choosing defaults',
    async (source) => {
      mockProcessEnv({ GITHUB_TOKEN: undefined });
      const baseline = await getDefaultProviders();
      if (source === 'process') {
        mockProcessEnv({ GITHUB_TOKEN: 'fixture-github-token' });
      }
      const providers = await getDefaultProviders(
        source === 'scoped' ? { GITHUB_TOKEN: 'fixture-github-token' } : undefined,
      );
      expect(providers.gradingProvider.id()).toBe(baseline.gradingProvider.id());
      expect(providers.gradingJsonProvider.id()).toBe(baseline.gradingJsonProvider.id());
      expect(providers.suggestionsProvider.id()).toBe(baseline.suggestionsProvider.id());
      expect(providers.synthesizeProvider.id()).toBe(baseline.synthesizeProvider.id());
    },
  );

  it('should override all completion providers when setDefaultCompletionProviders is called', async () => {
    const mockProvider = new MockProvider('test-completion-provider');
    await setDefaultCompletionProviders(mockProvider);

    const providers = await getDefaultProviders();

    expect(providers.gradingJsonProvider.id()).toBe('test-completion-provider');
    expect(providers.gradingProvider.id()).toBe('test-completion-provider');
    expect(providers.suggestionsProvider.id()).toBe('test-completion-provider');
    expect(providers.synthesizeProvider.id()).toBe('test-completion-provider');

    expect(providers.embeddingProvider.id()).not.toBe('test-completion-provider');
  });

  it('should override embedding provider when setDefaultEmbeddingProviders is called', async () => {
    const mockProvider = new MockProvider('test-embedding-provider');
    await setDefaultEmbeddingProviders(mockProvider);

    const providers = await getDefaultProviders();

    expect(providers.embeddingProvider.id()).toBe('test-embedding-provider');

    expect(providers.gradingJsonProvider.id()).not.toBe('test-embedding-provider');
    expect(providers.gradingProvider.id()).not.toBe('test-embedding-provider');
    expect(providers.suggestionsProvider.id()).not.toBe('test-embedding-provider');
    expect(providers.synthesizeProvider.id()).not.toBe('test-embedding-provider');
  });

  it('should allow both completion and embedding provider overrides simultaneously', async () => {
    const mockCompletionProvider = new MockProvider('test-completion-provider');
    const mockEmbeddingProvider = new MockProvider('test-embedding-provider');

    await setDefaultCompletionProviders(mockCompletionProvider);
    await setDefaultEmbeddingProviders(mockEmbeddingProvider);

    const providers = await getDefaultProviders();

    expect(providers.gradingJsonProvider.id()).toBe('test-completion-provider');
    expect(providers.gradingProvider.id()).toBe('test-completion-provider');
    expect(providers.suggestionsProvider.id()).toBe('test-completion-provider');
    expect(providers.synthesizeProvider.id()).toBe('test-completion-provider');

    expect(providers.embeddingProvider.id()).toBe('test-embedding-provider');
  });

  it('should use AzureModerationProvider when AZURE_CONTENT_SAFETY_ENDPOINT is set', async () => {
    mockProcessEnv({ AZURE_CONTENT_SAFETY_ENDPOINT: 'https://test-endpoint.com' });
    mockProcessEnv({ AZURE_API_KEY: 'test-api-key' });

    const providers = await getDefaultProviders();

    expect(providers.moderationProvider).toBeInstanceOf(AzureModerationProvider);
    expect((providers.moderationProvider as AzureModerationProvider).modelName).toBe(
      'text-content-safety',
    );
  });

  it('should use DefaultModerationProvider when AZURE_CONTENT_SAFETY_ENDPOINT is not set', async () => {
    mockProcessEnv({ AZURE_CONTENT_SAFETY_ENDPOINT: undefined });

    const providers = await getDefaultProviders();
    expect(providers.moderationProvider).toBe(DefaultModerationProvider);
  });

  it('should use AzureModerationProvider when AZURE_CONTENT_SAFETY_ENDPOINT is provided via env overrides', async () => {
    const envOverrides: EnvOverrides = {
      AZURE_API_KEY: 'test-api-key',
      AZURE_CONTENT_SAFETY_ENDPOINT: 'https://test-endpoint.com',
    } as EnvOverrides;

    const providers = await getDefaultProviders(envOverrides);

    expect(providers.moderationProvider).toBeInstanceOf(AzureModerationProvider);
    expect((providers.moderationProvider as AzureModerationProvider).modelName).toBe(
      'text-content-safety',
    );
  });

  it('should use Azure moderation provider with custom configuration', async () => {
    const envOverrides: EnvOverrides = {
      AZURE_API_KEY: 'test-api-key',
      AZURE_CONTENT_SAFETY_ENDPOINT: 'https://test-endpoint.com',
      AZURE_CONTENT_SAFETY_API_KEY: 'test-api-key',
      AZURE_CONTENT_SAFETY_API_VERSION: '2024-01-01',
    } as EnvOverrides;

    const providers = await getDefaultProviders(envOverrides);

    expect(providers.moderationProvider).toBeInstanceOf(AzureModerationProvider);
    const moderationProvider = providers.moderationProvider as AzureModerationProvider;
    expect(moderationProvider.modelName).toBe('text-content-safety');
    expect(moderationProvider.endpoint).toBe('https://test-endpoint.com');
    expect(moderationProvider.apiVersion).toBe('2024-01-01');
  });

  it.each([
    'ANTHROPIC_API_KEY',
    'GOOGLE_API_KEY',
    'GEMINI_API_KEY',
    'PALM_API_KEY',
    'MISTRAL_API_KEY',
    'XAI_API_KEY',
  ] as const)('ignores a masked %s when selecting defaults', async (key) => {
    const fallback =
      key === 'MISTRAL_API_KEY' || key === 'XAI_API_KEY' ? {} : { MISTRAL_API_KEY: 'scoped-key' };
    const expected = await getDefaultProviders(fallback);
    mockProcessEnv({ [key]: 'ambient-key' });
    const providers = await getDefaultProviders({ ...fallback, [key]: '' });
    expect(providers.gradingProvider.id()).toBe(expected.gradingProvider.id());
  });

  it('does not select Azure when a service principal credential is masked', async () => {
    mockProcessEnv({
      AZURE_CLIENT_ID: 'ambient-client',
      AZURE_CLIENT_SECRET: 'ambient-secret',
      AZURE_TENANT_ID: 'ambient-tenant',
      AZURE_DEPLOYMENT_NAME: 'chat',
      AZURE_OPENAI_DEPLOYMENT_NAME: 'chat',
    });
    const providers = await getDefaultProviders({
      AZURE_CLIENT_SECRET: '',
      MISTRAL_API_KEY: 'scoped-key',
    });
    expect(providers.gradingProvider.id()).toContain('mistral:');
  });

  it('does not select a masked Azure moderation endpoint', async () => {
    mockProcessEnv({ AZURE_CONTENT_SAFETY_ENDPOINT: 'https://ambient.example.invalid' });
    const providers = await getDefaultProviders({ AZURE_CONTENT_SAFETY_ENDPOINT: '' });
    expect(providers.moderationProvider.id()).toBe(DefaultModerationProvider.id());
  });

  it('should use Mistral providers when MISTRAL_API_KEY is set', async () => {
    mockProcessEnv({ MISTRAL_API_KEY: 'test-key' });

    const providers = await getDefaultProviders();

    expect(providers.embeddingProvider).toBe(MistralEmbeddingProvider);
    expect(providers.gradingJsonProvider).toBe(MistralGradingJsonProvider);
    expect(providers.gradingProvider).toBe(MistralGradingProvider);
    expect(providers.suggestionsProvider).toBe(MistralSuggestionsProvider);
    expect(providers.synthesizeProvider).toBe(MistralSynthesizeProvider);
  });

  it('should use xAI providers when XAI_API_KEY is set', async () => {
    mockProcessEnv({ XAI_API_KEY: 'test-key' });

    const providers = await getDefaultProviders();

    // xAI has no public embeddings/moderation API, so we fall back to OpenAI for those.
    expect(providers.embeddingProvider).toBe(OpenAiEmbeddingProvider);
    expect(providers.gradingJsonProvider.id()).toBe('xai:grok-4.3');
    expect(providers.gradingProvider.id()).toBe('xai:grok-4.3');
    expect(providers.suggestionsProvider.id()).toBe('xai:grok-4.3');
    expect(providers.synthesizeProvider.id()).toBe('xai:grok-4.3');
    expect(providers.webSearchProvider?.id()).toBe('xai:responses:grok-4.3');
  });

  it('should use Codex SDK providers when ChatGPT/Codex credentials exist without API provider keys', async () => {
    vi.mocked(hasCodexDefaultCredentials).mockReturnValue(true);

    const providers = await getDefaultProviders();

    expect(providers.gradingJsonProvider.id()).toBe('openai:codex-sdk');
    expect(providers.gradingProvider.id()).toBe('openai:codex-sdk');
    expect(providers.llmRubricProvider?.id()).toBe('openai:codex-sdk');
    expect(providers.suggestionsProvider.id()).toBe('openai:codex-sdk');
    expect(providers.synthesizeProvider.id()).toBe('openai:codex-sdk');
    expect(providers.webSearchProvider?.id()).toBe('openai:codex-sdk');
    expect(providers.webSearchProvider?.config?.web_search_mode).toBe('live');
    expect(providers.embeddingProvider.id()).toBe('openai:text-embedding-3-large');
    expect(providers.moderationProvider).toBe(DefaultModerationProvider);
  });

  it('should prefer OpenAI API defaults over Codex SDK defaults when OPENAI_API_KEY exists', async () => {
    mockProcessEnv({ OPENAI_API_KEY: 'test-openai-key' });
    vi.mocked(hasCodexDefaultCredentials).mockReturnValue(true);

    const providers = await getDefaultProviders();

    expect(providers.gradingJsonProvider).toBe(OpenAiGradingJsonProvider);
    expect(providers.gradingProvider).toBe(OpenAiGradingProvider);
    expect(providers.suggestionsProvider).toBe(OpenAiSuggestionsProvider);
    expect(providers.synthesizeProvider).toBe(OpenAiGradingJsonProvider);
  });

  it('should prefer Mistral defaults over Codex SDK defaults when MISTRAL_API_KEY exists', async () => {
    mockProcessEnv({ MISTRAL_API_KEY: 'test-mistral-key' });
    vi.mocked(hasCodexDefaultCredentials).mockReturnValue(true);

    const providers = await getDefaultProviders();

    expect(providers.gradingJsonProvider).toBe(MistralGradingJsonProvider);
    expect(providers.gradingProvider).toBe(MistralGradingProvider);
    expect(providers.suggestionsProvider).toBe(MistralSuggestionsProvider);
    expect(providers.synthesizeProvider).toBe(MistralSynthesizeProvider);
  });

  it('should prefer xAI defaults over Codex SDK defaults when XAI_API_KEY exists', async () => {
    mockProcessEnv({ XAI_API_KEY: 'test-xai-key' });
    vi.mocked(hasCodexDefaultCredentials).mockReturnValue(true);

    const providers = await getDefaultProviders();

    expect(providers.gradingProvider.id()).toBe('xai:grok-4.3');
    expect(providers.embeddingProvider).toBe(OpenAiEmbeddingProvider);
  });

  it('should probe Google default credentials once per provider resolution', async () => {
    vi.mocked(hasGoogleDefaultCredentials).mockResolvedValue(false);

    await getDefaultProviders();

    expect(hasGoogleDefaultCredentials).toHaveBeenCalledTimes(1);
  });

  it('should not probe Google default credentials when Azure has an embedding deployment', async () => {
    mockProcessEnv({ AZURE_OPENAI_API_KEY: 'azure-key' });
    mockProcessEnv({ AZURE_DEPLOYMENT_NAME: 'azure-chat' });
    mockProcessEnv({ AZURE_OPENAI_DEPLOYMENT_NAME: 'azure-chat' });
    mockProcessEnv({ AZURE_OPENAI_EMBEDDING_DEPLOYMENT_NAME: 'azure-vectors' });

    await getDefaultProviders();

    expect(hasGoogleDefaultCredentials).not.toHaveBeenCalled();
  });

  describe('Azure text defaults', () => {
    const env = {
      AZURE_API_HOST: 'fixture.openai.azure.com',
      AZURE_OPENAI_API_KEY: 'fixture-key',
      AZURE_DEPLOYMENT_NAME: 'enabled',
      AZURE_OPENAI_DEPLOYMENT_NAME: 'gpt-4.1-mini',
      AZURE_OPENAI_EMBEDDING_DEPLOYMENT_NAME: 'vectors',
    };

    beforeEach(() => {
      mockProcessEnv({}, { clear: true });
    });

    it.each([
      ['gpt-4.1-mini', 'fixture.openai.azure.com', AzureResponsesProvider],
      ['gpt-6.2-sol-2026-11-17', 'fixture.services.ai.azure.com', AzureResponsesProvider],
      ['o3', 'fixture.openai.azure.com', AzureResponsesProvider],
      ['gpt-4.1-mini-2025-09-01', 'fixture.openai.azure.com', AzureChatCompletionProvider],
      ['production-gpt-5', 'fixture.openai.azure.com', AzureChatCompletionProvider],
      ['gpt-4o-audio-preview', 'fixture.openai.azure.com', AzureChatCompletionProvider],
      ['gpt-4.1-mini', 'fixture.openai.azure.com.example', AzureChatCompletionProvider],
      ['gpt-4.1-mini', 'fixture.openai.azure.com/proxy', AzureChatCompletionProvider],
    ])('selects the default API for %s on %s', async (deployment, host, providerType) => {
      const providers = await getDefaultProviders({
        ...env,
        AZURE_API_HOST: host,
        AZURE_OPENAI_DEPLOYMENT_NAME: deployment,
      });
      for (const provider of [
        providers.gradingProvider,
        providers.gradingJsonProvider,
        providers.suggestionsProvider,
        providers.synthesizeProvider,
      ]) {
        expect(provider).toBeInstanceOf(providerType);
        expect(provider.id()).toBe(`azure:${deployment}`);
      }
      expect(providers.embeddingProvider).toBeInstanceOf(AzureEmbeddingProvider);
      expect(providers.embeddingProvider.id()).toContain('vectors');
    });

    it('accepts a scoped API override for an opaque deployment and keeps the model ID', async () => {
      mockProcessEnv({ AZURE_OPENAI_DEFAULT_API: 'chat' });
      expect((await getDefaultProviders(env)).gradingProvider).toBeInstanceOf(
        AzureChatCompletionProvider,
      );
      const { gradingProvider } = await getDefaultProviders({
        ...env,
        AZURE_OPENAI_API_BASE_URL: 'https://proxy.example',
        AZURE_OPENAI_DEPLOYMENT_NAME: 'production',
        AZURE_OPENAI_DEFAULT_API: 'responses',
      });
      expect(gradingProvider).toBeInstanceOf(AzureResponsesProvider);
      const body = await (gradingProvider as AzureResponsesProvider).getAzureResponsesBody('Hello');
      expect(body).toMatchObject({ model: 'production', store: false });
      expect(body.temperature).toBeUndefined();
    });

    it.each([
      ['gpt-5.2', 'medium', 1024],
      ['gpt-6-astra', 'medium', 1024],
      ['gpt-6-sol', undefined, undefined],
      ['gpt-chat-latest', undefined, 1024],
    ])('preserves the grading budget for %s', async (deployment, effort, cap) => {
      const { gradingProvider } = await getDefaultProviders({
        ...env,
        AZURE_OPENAI_DEPLOYMENT_NAME: deployment,
      });
      const body = await (gradingProvider as AzureResponsesProvider).getAzureResponsesBody('Hello');
      expect(body.reasoning?.effort).toBe(effort);
      expect(body.max_output_tokens).toBe(cap);
    });

    it('validates the API override when Azure is selected', async () => {
      const badConfig = { ...env, AZURE_OPENAI_DEFAULT_API: 'invalid' };
      await expect(getDefaultProviders(badConfig)).rejects.toThrow('AZURE_OPENAI_DEFAULT_API');
      const openAi = await getDefaultProviders({ ...badConfig, OPENAI_API_KEY: 'fixture-key' });
      expect(openAi.gradingProvider.id()).toMatch(/^openai:/);
    });

    it.each([{ OPENAI_MAX_TOKENS: '8' }, { OPENAI_PRESENCE_PENALTY: '1' }])(
      'uses Chat for incompatible request defaults %o',
      async (settings) => {
        mockProcessEnv(settings);
        expect((await getDefaultProviders(env)).gradingProvider).toBeInstanceOf(
          AzureChatCompletionProvider,
        );
      },
    );

    it('sends a stateless v1 grading request and exposes the verdict and usage', async () => {
      const verdict = { pass: true, score: 1, reason: 'Matches the rubric' };
      const data = {
        status: 'completed',
        output: [
          { type: 'reasoning', summary: [{ text: '{"pass":false}' }] },
          {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: JSON.stringify(verdict) }],
          },
        ],
        usage: { input_tokens: 50, output_tokens: 15, total_tokens: 65 },
      };
      using fetch = vi.spyOn(cache, 'fetchWithCache').mockResolvedValue({
        data,
        status: 200,
        statusText: 'OK',
        cached: false,
        latencyMs: 100,
      });
      const { gradingJsonProvider } = await getDefaultProviders({
        ...env,
        AZURE_OPENAI_BASE_URL: 'https://resource.services.ai.azure.com/openai/v1/',
      });
      const response = await gradingJsonProvider.callApi(
        '- role: user\n  content:\n    - type: text\n      text: Grade as JSON',
        {
          prompt: { raw: '', label: '', config: { response_format: { type: 'json_object' } } },
          vars: {},
        },
      );
      const [url, req] = fetch.mock.calls[0];
      expect(url).toBe('https://resource.services.ai.azure.com/openai/v1/responses');
      expect(req?.headers).toMatchObject({ 'api-key': 'fixture-key' });
      expect(JSON.parse(req?.body as string)).toMatchObject({
        model: 'gpt-4.1-mini',
        input: [{ role: 'user', content: [{ type: 'input_text', text: 'Grade as JSON' }] }],
        store: false,
        text: { format: { type: 'json_object' } },
      });
      expect(response).toMatchObject({
        output: verdict,
        raw: data,
        finishReason: 'stop',
        latencyMs: 100,
        tokenUsage: { prompt: 50, completion: 15, total: 65 },
      });
    });

    it.each([
      {
        status: 400,
        data: { error: { code: 'content_filter', message: 'Blocked input' } },
        flaggedInput: true,
        flaggedOutput: false,
      },
      {
        status: 200,
        data: {
          status: 'incomplete',
          incomplete_details: { reason: 'content_filter' },
          output: [],
        },
        flaggedInput: false,
        flaggedOutput: true,
      },
    ])(
      'preserves the Azure content filter signal on HTTP $status',
      async ({ status, data, flaggedInput, flaggedOutput }) => {
        using fetch = vi.spyOn(cache, 'fetchWithCache').mockResolvedValue({
          data,
          status,
          statusText: '',
          cached: false,
        });
        const { gradingProvider } = await getDefaultProviders(env);
        const result = await gradingProvider.callApi('Grade the answer');
        expect(fetch).toHaveBeenCalledOnce();
        expect(result.error).toBeUndefined();
        expect(result).toMatchObject({
          finishReason: 'content_filter',
          guardrails: { flagged: true, flaggedInput, flaggedOutput },
        });
      },
    );
  });

  describe('embeddings with Azure chat defaults', () => {
    const azureEnv: EnvOverrides = {
      AZURE_OPENAI_API_KEY: 'fixture-azure-key',
      AZURE_DEPLOYMENT_NAME: 'tenant-chat',
      AZURE_OPENAI_DEPLOYMENT_NAME: 'tenant-chat',
    };

    it.each(['process', 'scoped'])(
      'uses an explicit Azure embedding deployment from %s unchanged',
      async (source) => {
        const env = { ...azureEnv, AZURE_OPENAI_EMBEDDING_DEPLOYMENT_NAME: 'tenant-vectors-v1' };
        if (source === 'process') {
          mockProcessEnv(env);
        }
        const providers = await getDefaultProviders(source === 'scoped' ? env : undefined);
        expect(providers.embeddingProvider).toBeInstanceOf(AzureEmbeddingProvider);
        expect(providers.embeddingProvider).toHaveProperty('deploymentName', 'tenant-vectors-v1');
        expect(providers.gradingProvider).toBeInstanceOf(AzureChatCompletionProvider);
        expect(providers.gradingProvider).toHaveProperty('deploymentName', 'tenant-chat');
        expect(hasGoogleDefaultCredentials).not.toHaveBeenCalled();
      },
    );

    it('prefers the explicit Azure embedding deployment over the process value', async () => {
      mockProcessEnv({ AZURE_OPENAI_EMBEDDING_DEPLOYMENT_NAME: 'process-vectors' });
      const providers = await getDefaultProviders({
        ...azureEnv,
        AZURE_OPENAI_EMBEDDING_DEPLOYMENT_NAME: 'scoped-vectors',
      });
      expect(providers.embeddingProvider).toHaveProperty('deploymentName', 'scoped-vectors');
    });

    it.each([
      ['GEMINI_API_KEY', 'google:embedding:gemini-embedding-001'],
      ['GOOGLE_API_KEY', 'google:embedding:gemini-embedding-001'],
      ['PALM_API_KEY', 'google:embedding:gemini-embedding-001'],
      ['MISTRAL_API_KEY', 'mistral:embedding:mistral-embed'],
      ['VOYAGE_API_KEY', 'voyage:voyage-3.5'],
    ])('uses scoped %s for embeddings while keeping Azure chat', async (key, id) => {
      const env = {
        ...azureEnv,
        GOOGLE_GENAI_USE_VERTEXAI: 'true',
        [key]: 'fixture-embedding-key',
      };
      const providers = await getDefaultProviders(env);
      expect(providers.embeddingProvider.id()).toBe(id);
      expect(providers.embeddingProvider).not.toBeInstanceOf(AzureEmbeddingProvider);
      expect(providers.embeddingProvider).toHaveProperty('env', env);
      expect(providers.gradingProvider).toBeInstanceOf(AzureChatCompletionProvider);
      expect(providers.gradingProvider).toHaveProperty('deploymentName', 'tenant-chat');
      expect(hasGoogleDefaultCredentials).not.toHaveBeenCalled();
      if (key !== 'MISTRAL_API_KEY' && key !== 'VOYAGE_API_KEY') {
        expect(providers.embeddingProvider).toBeInstanceOf(AIStudioEmbeddingProvider);
        expect(providers.embeddingProvider).toHaveProperty('config.vertexai', false);
        expect((providers.embeddingProvider as AIStudioEmbeddingProvider).getApiKey()).toBe(
          'fixture-embedding-key',
        );
      }
    });

    it.each(['GOOGLE_API_KEY', 'GEMINI_API_KEY', 'PALM_API_KEY', 'MISTRAL_API_KEY'] as const)(
      'skips masked %s when choosing an Azure embedding fallback',
      async (key) => {
        mockProcessEnv({ [key]: 'ambient-key' });
        const providers = await getDefaultProviders({
          ...azureEnv,
          [key]: '',
          VOYAGE_API_KEY: 'scoped-key',
        });
        expect(providers.embeddingProvider.id()).toBe('voyage:voyage-3.5');
      },
    );

    it('skips a masked Azure embedding deployment', async () => {
      mockProcessEnv({ AZURE_OPENAI_EMBEDDING_DEPLOYMENT_NAME: 'ambient-vectors' });
      const providers = await getDefaultProviders({
        ...azureEnv,
        AZURE_OPENAI_EMBEDDING_DEPLOYMENT_NAME: '',
        VOYAGE_API_KEY: 'scoped-key',
      });
      expect(providers.embeddingProvider.id()).toBe('voyage:voyage-3.5');
    });

    it('skips a masked Voyage embedding key', async () => {
      mockProcessEnv({ VOYAGE_API_KEY: 'ambient-key' });
      const providers = await getDefaultProviders({ ...azureEnv, VOYAGE_API_KEY: '' });
      expect(providers.embeddingProvider.id()).toBe(OpenAiEmbeddingProvider.id());
    });

    it('uses process embedding credentials without reusing the chat deployment', async () => {
      mockProcessEnv({ ...azureEnv, MISTRAL_API_KEY: 'fixture-mistral-key' });
      const providers = await getDefaultProviders();
      expect(providers.embeddingProvider.id()).toBe('mistral:embedding:mistral-embed');
      expect(providers.gradingProvider).toHaveProperty('deploymentName', 'tenant-chat');
      expect(hasGoogleDefaultCredentials).not.toHaveBeenCalled();
    });

    it('uses Vertex embeddings when only ADC is available beside Azure chat', async () => {
      vi.mocked(hasGoogleDefaultCredentials).mockResolvedValue(true);
      const providers = await getDefaultProviders(azureEnv);
      expect(providers.embeddingProvider).toBeInstanceOf(VertexEmbeddingProvider);
      expect(providers.embeddingProvider.id()).toBe('vertex:gemini-embedding-001');
      expect(providers.gradingProvider).toBeInstanceOf(AzureChatCompletionProvider);
      expect(hasGoogleDefaultCredentials).toHaveBeenCalledTimes(1);
    });

    it('keeps the existing OpenAI fallback when no embedding credentials are available', async () => {
      const providers = await getDefaultProviders(azureEnv);
      expect(providers.embeddingProvider).toBeInstanceOf(OpenAiEmbeddingProvider.constructor);
      expect(providers.embeddingProvider).not.toBeInstanceOf(AzureEmbeddingProvider);
      expect(hasGoogleDefaultCredentials).toHaveBeenCalledTimes(1);
      const response = await (
        providers.embeddingProvider as typeof OpenAiEmbeddingProvider
      ).callEmbeddingApi('hello');
      expect(response.error).toMatch(/API key/i);
      expect(response.embedding).toBeUndefined();
    });

    it('preserves explicit embedding overrides without probing ADC', async () => {
      const override = new MockProvider('custom:existing-vector-space');
      await setDefaultEmbeddingProviders(override);
      const providers = await getDefaultProviders(azureEnv);
      expect(providers.embeddingProvider).toBe(override);
      expect(providers.gradingProvider).toBeInstanceOf(AzureChatCompletionProvider);
      expect(hasGoogleDefaultCredentials).not.toHaveBeenCalled();
    });

    it('preserves an explicit embedding override over an Azure embedding deployment', async () => {
      const override = new MockProvider('custom:existing-vector-space');
      await setDefaultEmbeddingProviders(override);
      const providers = await getDefaultProviders({
        ...azureEnv,
        AZURE_OPENAI_EMBEDDING_DEPLOYMENT_NAME: 'tenant-vectors',
      });
      expect(providers.embeddingProvider).toBe(override);
    });
  });

  it('should use Mistral providers when provided via env overrides', async () => {
    const envOverrides: EnvOverrides = {
      MISTRAL_API_KEY: 'test-key',
    } as EnvOverrides;

    const providers = await getDefaultProviders(envOverrides);

    expect(providers.embeddingProvider.id()).toBe(MistralEmbeddingProvider.id());
    expect(providers.embeddingProvider).toHaveProperty('env', envOverrides);
    expect(providers.gradingJsonProvider.id()).toBe(MistralGradingJsonProvider.id());
    expect(providers.gradingJsonProvider).toHaveProperty('env', envOverrides);
    expect(providers.gradingProvider.id()).toBe(MistralGradingProvider.id());
    expect(providers.gradingProvider).toHaveProperty('env', envOverrides);
    expect(providers.suggestionsProvider.id()).toBe(MistralSuggestionsProvider.id());
    expect(providers.suggestionsProvider).toHaveProperty('env', envOverrides);
    expect(providers.synthesizeProvider.id()).toBe(MistralSynthesizeProvider.id());
    expect(providers.synthesizeProvider).toHaveProperty('env', envOverrides);
  });

  it('should use xAI providers when provided via env overrides', async () => {
    const envOverrides: EnvOverrides = {
      XAI_API_KEY: 'test-key',
    } as EnvOverrides;

    const providers = await getDefaultProviders(envOverrides);

    expect(providers.embeddingProvider.id()).toBe(OpenAiEmbeddingProvider.id());
    expect(providers.embeddingProvider).toHaveProperty('env', envOverrides);
    expect(providers.gradingJsonProvider.id()).toBe('xai:grok-4.3');
    expect(providers.gradingProvider.id()).toBe('xai:grok-4.3');
    expect(providers.suggestionsProvider.id()).toBe('xai:grok-4.3');
    expect(providers.synthesizeProvider.id()).toBe('xai:grok-4.3');
    expect(providers.webSearchProvider?.id()).toBe('xai:responses:grok-4.3');
  });

  it('should prefer Mistral defaults over xAI defaults when both keys exist', async () => {
    mockProcessEnv({ MISTRAL_API_KEY: 'mistral-key' });
    mockProcessEnv({ XAI_API_KEY: 'xai-key' });

    const providers = await getDefaultProviders();

    expect(providers.embeddingProvider).toBe(MistralEmbeddingProvider);
    expect(providers.gradingProvider).toBe(MistralGradingProvider);
    expect(providers.gradingProvider.id()).not.toBe('xai:grok-4.3');
  });

  it('should not use Mistral providers when OpenAI credentials exist', async () => {
    mockProcessEnv({ MISTRAL_API_KEY: 'test-key' });
    mockProcessEnv({ OPENAI_API_KEY: 'test-key' });

    const providers = await getDefaultProviders();

    expect(providers.embeddingProvider).not.toBe(MistralEmbeddingProvider);
    expect(providers.gradingJsonProvider).not.toBe(MistralGradingJsonProvider);
    expect(providers.gradingProvider).not.toBe(MistralGradingProvider);
    expect(providers.suggestionsProvider).not.toBe(MistralSuggestionsProvider);
    expect(providers.synthesizeProvider).not.toBe(MistralSynthesizeProvider);
  });

  it('should not use Mistral providers when Anthropic credentials exist', async () => {
    mockProcessEnv({ MISTRAL_API_KEY: 'test-key' });
    mockProcessEnv({ ANTHROPIC_API_KEY: 'test-key' });

    const providers = await getDefaultProviders();

    expect(providers.embeddingProvider).not.toBe(MistralEmbeddingProvider);
    expect(providers.gradingJsonProvider).not.toBe(MistralGradingJsonProvider);
    expect(providers.gradingProvider).not.toBe(MistralGradingProvider);
    expect(providers.suggestionsProvider).not.toBe(MistralSuggestionsProvider);
    expect(providers.synthesizeProvider).not.toBe(MistralSynthesizeProvider);
  });

  describe('Google AI Studio provider selection', () => {
    it('should use Google AI Studio providers when GEMINI_API_KEY is set', async () => {
      mockProcessEnv({ GEMINI_API_KEY: 'test-key' });

      const providers = await getDefaultProviders();

      expect(providers.gradingProvider).toBeInstanceOf(AIStudioChatProvider);
      expect(providers.gradingJsonProvider).toBeInstanceOf(AIStudioChatProvider);
      expect(providers.llmRubricProvider).toBeInstanceOf(AIStudioChatProvider);
      expect(providers.suggestionsProvider).toBeInstanceOf(AIStudioChatProvider);
      expect(providers.synthesizeProvider).toBeInstanceOf(AIStudioChatProvider);
      expect(providers.embeddingProvider).toBeInstanceOf(VertexEmbeddingProvider); // Falls back to Vertex
    });

    it('should use Google AI Studio providers when GOOGLE_API_KEY is set', async () => {
      mockProcessEnv({ GOOGLE_API_KEY: 'test-key' });

      const providers = await getDefaultProviders();

      expect(providers.gradingProvider).toBeInstanceOf(AIStudioChatProvider);
      expect(providers.gradingJsonProvider).toBeInstanceOf(AIStudioChatProvider);
      expect(providers.llmRubricProvider).toBeInstanceOf(AIStudioChatProvider);
      expect(providers.suggestionsProvider).toBeInstanceOf(AIStudioChatProvider);
      expect(providers.synthesizeProvider).toBeInstanceOf(AIStudioChatProvider);
      expect(providers.embeddingProvider).toBeInstanceOf(VertexEmbeddingProvider); // Falls back to Vertex
    });

    it('should use Google AI Studio providers when PALM_API_KEY is set', async () => {
      mockProcessEnv({ PALM_API_KEY: 'test-key' });

      const providers = await getDefaultProviders();

      expect(providers.gradingProvider).toBeInstanceOf(AIStudioChatProvider);
      expect(providers.gradingJsonProvider).toBeInstanceOf(AIStudioChatProvider);
      expect(providers.llmRubricProvider).toBeInstanceOf(AIStudioChatProvider);
      expect(providers.suggestionsProvider).toBeInstanceOf(AIStudioChatProvider);
      expect(providers.synthesizeProvider).toBeInstanceOf(AIStudioChatProvider);
      expect(providers.embeddingProvider).toBeInstanceOf(VertexEmbeddingProvider); // Falls back to Vertex
    });

    it('should use Google AI Studio providers when provided via env overrides', async () => {
      const envOverrides: EnvOverrides = {
        GEMINI_API_KEY: 'test-key',
      } as EnvOverrides;

      const providers = await getDefaultProviders(envOverrides);

      expect(providers.gradingProvider).toBeInstanceOf(AIStudioChatProvider);
      expect(providers.gradingJsonProvider).toBeInstanceOf(AIStudioChatProvider);
      expect(providers.llmRubricProvider).toBeInstanceOf(AIStudioChatProvider);
      expect(providers.suggestionsProvider).toBeInstanceOf(AIStudioChatProvider);
      expect(providers.synthesizeProvider).toBeInstanceOf(AIStudioChatProvider);
      expect(providers.embeddingProvider).toBeInstanceOf(VertexEmbeddingProvider); // Falls back to Vertex
    });

    it('should not use Google AI Studio providers when OpenAI credentials exist', async () => {
      mockProcessEnv({ GEMINI_API_KEY: 'test-key' });
      mockProcessEnv({ OPENAI_API_KEY: 'test-key' });

      const providers = await getDefaultProviders();

      expect(providers.gradingProvider).not.toBeInstanceOf(AIStudioChatProvider);
      expect(providers.gradingJsonProvider).not.toBeInstanceOf(AIStudioChatProvider);
      expect(providers.suggestionsProvider).not.toBeInstanceOf(AIStudioChatProvider);
      expect(providers.synthesizeProvider).not.toBeInstanceOf(AIStudioChatProvider);
    });

    it('should not use Google AI Studio providers when Anthropic credentials exist', async () => {
      mockProcessEnv({ GEMINI_API_KEY: 'test-key' });
      mockProcessEnv({ ANTHROPIC_API_KEY: 'test-key' });

      const providers = await getDefaultProviders();

      expect(providers.gradingProvider).not.toBeInstanceOf(AIStudioChatProvider);
      expect(providers.gradingJsonProvider).not.toBeInstanceOf(AIStudioChatProvider);
      expect(providers.suggestionsProvider).not.toBeInstanceOf(AIStudioChatProvider);
      expect(providers.synthesizeProvider).not.toBeInstanceOf(AIStudioChatProvider);
    });

    it('should prefer Google AI Studio over Vertex when both credentials are available', async () => {
      mockProcessEnv({ GEMINI_API_KEY: 'test-key' });
      // hasGoogleDefaultCredentials is mocked to return false, but in practice
      // AI Studio should be preferred over Vertex in the provider selection order

      const providers = await getDefaultProviders();

      expect(providers.gradingProvider).toBeInstanceOf(AIStudioChatProvider);
      expect(providers.gradingJsonProvider).toBeInstanceOf(AIStudioChatProvider);
      expect(providers.suggestionsProvider).toBeInstanceOf(AIStudioChatProvider);
      expect(providers.synthesizeProvider).toBeInstanceOf(AIStudioChatProvider);
    });

    it('should prefer Google AI Studio over Mistral when both credentials are available', async () => {
      mockProcessEnv({ GEMINI_API_KEY: 'test-key' });
      mockProcessEnv({ MISTRAL_API_KEY: 'test-key' });

      const providers = await getDefaultProviders();

      expect(providers.gradingProvider).toBeInstanceOf(AIStudioChatProvider);
      expect(providers.gradingJsonProvider).toBeInstanceOf(AIStudioChatProvider);
      expect(providers.suggestionsProvider).toBeInstanceOf(AIStudioChatProvider);
      expect(providers.synthesizeProvider).toBeInstanceOf(AIStudioChatProvider);
      expect(providers.gradingProvider).not.toBe(MistralGradingProvider);
      expect(providers.gradingJsonProvider).not.toBe(MistralGradingJsonProvider);
    });
  });
});
