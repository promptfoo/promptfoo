import { describe, expect, it } from 'vitest';
import { AzureChatCompletionProvider } from '../../src/providers/azure/chat';
import { AzureModerationProvider } from '../../src/providers/azure/moderation';
import { BedrockMantleChatProvider } from '../../src/providers/bedrock/mantleChat';
import { CloudflareAiChatCompletionProvider } from '../../src/providers/cloudflare-ai';
import { VertexChatProvider, VertexEmbeddingProvider } from '../../src/providers/google/vertex';
import { createLiteLLMProvider } from '../../src/providers/litellm';
import { OllamaChatProvider } from '../../src/providers/ollama';
import { OpenAiChatCompletionProvider } from '../../src/providers/openai/chat';
import { wrapProviderWithRateLimiting } from '../../src/scheduler/providerWrapper';
import { getRateLimitKey } from '../../src/scheduler/rateLimitKey';
import { RateLimitRegistry } from '../../src/scheduler/rateLimitRegistry';
import { createMockProvider } from '../factories/provider';

function poolKey(config?: Record<string, unknown>, id = 'model') {
  return getRateLimitKey(createMockProvider({ id, config }));
}

describe('getRateLimitKey', () => {
  it('uses the model ID without pool configuration', () => {
    expect(poolKey()).toBe('model');
    expect(poolKey({ apiKey: '', temperature: 0.7, maxTokens: 100 })).toBe('model');
  });

  it('separates credentials with the same suffix', () => {
    expect(poolKey({ apiKey: 'synthetic-alpha-1234' })).not.toBe(
      poolKey({ apiKey: 'synthetic-beta-1234' }),
    );
  });

  it('does not treat separators in an endpoint as quota fields', () => {
    expect(poolKey({ apiBaseUrl: 'https://example.test/|organization:tenant' })).not.toBe(
      poolKey({ apiBaseUrl: 'https://example.test/', organization: 'tenant' }),
    );
  });

  it('includes the model ID and protects credentials in diagnostic keys', () => {
    const config = {
      apiKey: 'sk-secret-tail',
      apiBaseUrl: 'https://example.com/v1?api_key=gateway-secret',
    };
    const key = poolKey(config, 'custom:model/v1.2-beta');
    expect(key).toMatch(/^custom:model\/v1\.2-beta/);
    expect(key).not.toMatch(/secret|tail/);
    expect(key).not.toBe(poolKey(config, 'other'));
  });

  const config = {
    apiKey: 'key-7731',
    apiBaseUrl: 'https://api.example.com',
    region: 'us-east-1',
    organization: 'org-1',
  };

  it.each([
    ['apiKey', 'key-8731'],
    ['apiBaseUrl', 'https://other.example.com'],
    ['region', 'eu-west-1'],
    ['organization', 'org-2'],
  ] as const)('separates pools differing in %s alone and in combination', (field, value) => {
    expect(poolKey({ [field]: value })).not.toBe(poolKey({ [field]: config[field] }));
    expect(poolKey({ ...config, [field]: value })).not.toBe(poolKey(config));
  });

  it('shares a pool across reordered config and different generation options', () => {
    const { organization, region, apiBaseUrl, apiKey } = config;
    expect(poolKey({ organization, region, apiBaseUrl, apiKey, temperature: 0.7 })).toBe(
      poolKey(config),
    );
  });

  describe('Multi-tenant and cloud provider differentiation', () => {
    it('uses the OpenAI endpoint that will receive the request', () => {
      const pool = (apiHost: string, apiBaseUrl: string) =>
        getRateLimitKey(
          new OpenAiChatCompletionProvider('model', { config: { apiHost, apiBaseUrl } }),
        );
      expect(pool('a.test', 'https://ignored-a')).toBe(pool('a.test', 'https://ignored-b'));
      expect(pool('a.test', 'https://ignored-a')).not.toBe(pool('b.test', 'https://ignored-a'));
    });

    it('uses the effective authorization instead of an overridden key', () => {
      const pool = (key: string, Authorization: string) =>
        getRateLimitKey(
          new OpenAiChatCompletionProvider('model', {
            env: { OPENAI_API_KEY: key },
            config: { headers: { Authorization } },
          }),
        );
      expect(pool('one', 'Bearer shared')).toBe(pool('two', 'Bearer shared'));
      expect(pool('one', 'Bearer shared')).not.toBe(pool('one', 'Bearer other'));
    });

    it('keeps independent API keys behind the same proxy authorization separate', () => {
      const headers = { Authorization: 'shared-proxy' };
      expect(poolKey({ apiKey: 'one', headers })).not.toBe(poolKey({ apiKey: 'two', headers }));
    });

    it.each<{ apiBaseUrl?: string; headers?: Record<string, string> }>([
      { apiBaseUrl: 'https://api.openai.com/v1/' },
      { headers: { Authorization: 'Bearer scoped' } },
      { apiBaseUrl: 'https://api.openai.com/v1', headers: { 'openai-organization': 'dept' } },
    ])('shares the OpenAI default route with a delegate using %o', (config) => {
      const target = new OpenAiChatCompletionProvider('model', {
        config: { apiKey: 'shared', ...config },
      });
      expect(poolKey(target.config, target.id())).toBe(getRateLimitKey(target));
    });

    it('uses the Content Safety resource and key independently of the Azure text host', () => {
      const pool = (host: string, endpoint: string, key: string) =>
        getRateLimitKey(
          new AzureModerationProvider('text-content-safety', {
            env: { AZURE_API_HOST: host, AZURE_API_KEY: 'text', AZURE_CONTENT_SAFETY_API_KEY: key },
            config: { endpoint },
          }),
        );
      const shared = pool('a.test', 'https://safety.test', 'key');
      expect(pool('b.test', 'https://safety.test/', 'key')).toBe(shared);
      expect(pool('a.test', 'https://other.test', 'key')).not.toBe(shared);
      expect(pool('a.test', 'https://safety.test', 'other')).not.toBe(shared);
    });

    it('distinguishes scoped and named OpenAI keys without exposing the route', () => {
      const provider = (key: string, apiKeyEnvar?: string) =>
        new OpenAiChatCompletionProvider('model', {
          env: { OPENAI_API_KEY: key, TEAM_API_KEY: 'team-key' },
          config: { apiHost: 'gateway.test/v1?token=sensitive', apiKeyEnvar },
        });
      const team = provider('other', 'TEAM_API_KEY');
      expect(team.getRateLimitPoolId()).toMatch(/^[a-f0-9]+$/);
      expect(getRateLimitKey(team)).toBe(getRateLimitKey(provider('team-key')));
      expect(getRateLimitKey(team)).not.toBe(getRateLimitKey(provider('other')));
    });

    it.each(['litellm:model', 'litellm:completion:model', 'litellm:embedding:model'])(
      'uses the effective host and scoped key behind the %s wrapper',
      (id) => {
        const pool = (apiHost: string, key: string, apiBaseUrl?: string) =>
          getRateLimitKey(
            createLiteLLMProvider(id, {
              providerOptions: {
                config: { apiHost, apiBaseUrl, apiKeyEnvar: 'TENANT_API_KEY' },
                env: { TENANT_API_KEY: key },
              },
            }),
          );
        expect(pool('one.test', 'a')).toBe(pool('one.test', 'a', 'https://ignored'));
        expect(pool('one.test', 'a')).not.toBe(pool('two.test', 'a'));
        expect(pool('one.test', 'a')).not.toBe(pool('one.test', 'b'));
      },
    );

    it('uses the scoped Ollama server and normalizes trailing slashes', () => {
      const pool = (url: string, apiKey?: string) =>
        getRateLimitKey(
          new OllamaChatProvider('model', {
            env: { OLLAMA_BASE_URL: url, OLLAMA_API_KEY: apiKey },
          }),
        );
      expect(pool('https://ollama.com', 'a')).not.toBe(pool('https://ollama.com', 'b'));
      expect(pool('http://localhost:11434/')).toBe(pool('http://localhost:11434'));
      expect(pool('http://localhost:11434')).not.toBe(pool('http://remote-gpu:11434'));
    });

    it('keeps scoped Vertex projects separate and honors explicit project precedence', () => {
      const pool = (project: string, projectId?: string) =>
        getRateLimitKey(
          new VertexEmbeddingProvider('model', {
            env: { VERTEX_PROJECT_ID: project },
            config: { projectId },
          }),
        );
      expect(pool('prod')).not.toBe(pool('dev'));
      expect(pool('prod', 'shared')).toBe(pool('dev', 'shared'));
    });

    it('isolates credential projects while preserving one pool across key rotation', () => {
      const vertex = (project: string, key: string) =>
        new VertexEmbeddingProvider('model', {
          config: { credentials: JSON.stringify({ project_id: project, private_key: key }) },
        });
      const prod = vertex('one', 'synthetic-a');
      expect(prod.getRateLimitPoolId()).not.toContain('synthetic-a');
      expect(getRateLimitKey(prod)).toBe(getRateLimitKey(vertex('one', 'synthetic-b')));
      expect(getRateLimitKey(prod)).not.toBe(getRateLimitKey(vertex('two', 'synthetic-a')));
    });

    it('shares equivalent OpenAI routes and respects effective organization headers', () => {
      const pool = (url: string, organization: string, headers?: Record<string, string>) =>
        getRateLimitKey(
          new OpenAiChatCompletionProvider('model', {
            env: { OPENAI_API_BASE_URL: url, OPENAI_ORGANIZATION: organization },
            config: { headers },
          }),
        );
      const url = 'https://example.test/v1';
      expect(pool(url, 'a')).toBe(pool(url + '/', 'a'));
      expect(pool(url, 'a')).not.toBe(pool(url, 'b'));
      expect(pool(url, 'a')).toBe(pool(url, 'b', { 'openai-organization': 'a' }));
      const bedrock = (org: string) =>
        getRateLimitKey(
          new BedrockMantleChatProvider('model', { env: { OPENAI_ORGANIZATION: org } }),
        );
      expect(bedrock('a')).toBe(bedrock('b'));
    });

    it('ignores inactive Express projects and matches credential file aliases', () => {
      const express = (project: string) =>
        getRateLimitKey(
          new VertexChatProvider('gemini-2.5-flash', {
            config: { apiKey: 'example' },
            env: { VERTEX_PROJECT_ID: project },
          }),
        );
      expect(express('dev')).toBe(express('prod'));
      const keyFilename = '/example/credentials.json';
      const file = new VertexEmbeddingProvider('model', {
        config: { credentials: 'file://' + keyFilename },
      });
      const key = new VertexEmbeddingProvider('model', { config: { keyFilename } });
      expect(getRateLimitKey(file)).toBe(getRateLimitKey(key));
    });

    it('separates real Azure deployments and resources even under one alias', () => {
      const pool = (deployment: string, apiHost: string) =>
        getRateLimitKey(
          new AzureChatCompletionProvider(deployment, {
            id: 'shared',
            config: { apiKey: 'example' },
            env: { AZURE_API_HOST: apiHost },
          }),
        );
      expect(pool('a', 'foo.test')).not.toBe(pool('b', 'foo.test'));
      expect(pool('a', 'foo.test')).not.toBe(pool('a', 'bar.test'));
    });

    it('uses the resolved Cloudflare Workers AI account', () => {
      const pool = (account: string) =>
        getRateLimitKey(
          new CloudflareAiChatCompletionProvider('model', {
            env: { CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_API_KEY: 'example' },
          }),
        );
      expect(pool('one')).not.toBe(pool('two'));
    });

    it('shares scheduler state only across equivalent Ollama servers', async () => {
      const registry = new RateLimitRegistry({ maxConcurrency: 1 });
      try {
        for (const url of ['http://foo.test/', 'http://foo.test', 'http://bar.test']) {
          const provider = new OllamaChatProvider('model', { env: { OLLAMA_BASE_URL: url } });
          const wrapped = wrapProviderWithRateLimiting(provider, registry);
          expect(getRateLimitKey(wrapped)).toBe(getRateLimitKey(provider));
          await registry.execute(provider, async () => ({ output: 'ok' }));
        }
        expect(Object.keys(registry.getMetrics())).toHaveLength(2);
      } finally {
        registry.dispose();
      }
    });
  });
});
