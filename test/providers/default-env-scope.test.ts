import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearCache, withCacheEnabled } from '../../src/cache';
import cliState from '../../src/cliState';
import logger from '../../src/logger';
import { getAnthropicProviders } from '../../src/providers/anthropic/defaults';
import { AnthropicMessagesProvider } from '../../src/providers/anthropic/messages';
import { createCloudflareGatewayProvider } from '../../src/providers/cloudflare-gateway';
import { getDefaultProviders } from '../../src/providers/defaults';
import { hasGoogleDefaultCredentials } from '../../src/providers/google/util';
import { getMistralProviders } from '../../src/providers/mistral/defaults';
import { hasCodexDefaultCredentials } from '../../src/providers/openai/codexDefaults';
import { getOpenAiProviders } from '../../src/providers/openai/defaults';
import { mockProcessEnv } from '../util/utils';
import { mockHttp } from './mockHttp';

import type { ApiModerationProvider, ApiProvider } from '../../src/types/providers';

vi.mock('../../src/providers/google/util', { spy: true });
vi.mock('../../src/providers/openai/codexDefaults', { spy: true });

// Remove all ambient vendor keys so selection depends only on this test's inputs.
const http = mockHttp('');
const answer = 'grade';

async function request(provider: ApiProvider) {
  http.mockClear();
  const result = await withCacheEnabled(false, async () => {
    if ('callModerationApi' in provider) {
      return (provider as ApiModerationProvider).callModerationApi('Question', 'Grade');
    }
    return provider.callEmbeddingApi
      ? provider.callEmbeddingApi('Grade')
      : provider.callApi('Grade');
  });
  expect(result.error).toBeUndefined();
  expect(http).toHaveBeenCalledOnce();
  return http.mock.calls[0][0];
}

describe('default provider environment ownership', () => {
  beforeEach(() => {
    http.mockImplementation(async () =>
      Response.json({
        content: [{ type: 'text', text: answer }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 3, output_tokens: 2 },
      }),
    );
    vi.mocked(hasGoogleDefaultCredentials).mockReset().mockResolvedValue(false);
    vi.mocked(hasCodexDefaultCredentials).mockReset().mockReturnValue(false);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('keeps an empty Anthropic key masked in default and direct clients', async () => {
    mockProcessEnv({ ANTHROPIC_API_KEY: 'host-key' });
    const env = { ANTHROPIC_API_KEY: '' };
    await cliState.withEnv({ ANTHROPIC_API_KEY: 'suite-key' }, async () => {
      const bundle = getAnthropicProviders(env);
      for (const provider of [
        bundle.gradingProvider,
        bundle.llmRubricProvider!,
        bundle.webSearchProvider!,
        new AnthropicMessagesProvider('fixture', { env }),
      ]) {
        expect((provider as AnthropicMessagesProvider).anthropic.apiKey).toBeNull();
        await expect(provider.callApi('Grade')).rejects.toThrow('Anthropic API key is not set');
      }
    });
    expect(http).not.toHaveBeenCalled();
  });

  it('reuses default responses within one scope, even when another scope uses the same env map', async () => {
    const env = { ANTHROPIC_API_KEY: 'synthetic-key', PROMPTFOO_CACHE_TYPE: 'memory' };
    const grade = async () => {
      const { gradingProvider } = await getDefaultProviders();
      const result = await gradingProvider.callApi('Grade');
      expect(result.output).toBe(answer);
      return Boolean(result.cached);
    };
    for (let scope = 0; scope < 2; scope++) {
      await cliState.withEnv(env, () =>
        withCacheEnabled(true, async () => {
          expect(await grade()).toBe(false);
          expect(await grade()).toBe(true);
          expect(await withCacheEnabled(false, grade)).toBe(false);
          await clearCache();
          expect(await grade()).toBe(false);
        }),
      );
    }
    expect(http).toHaveBeenCalledTimes(6);
  });

  it('refreshes scoped Anthropic clients after a custom header changes', async () => {
    const env = { ANTHROPIC_API_KEY: 'ambient-key', ANTHROPIC_CUSTOM_HEADERS: 'X-Scope: first' };
    await cliState.withEnv(env, async () => {
      const first = getAnthropicProviders().gradingProvider;
      env.ANTHROPIC_CUSTOM_HEADERS = 'X-Scope: second';
      const second = getAnthropicProviders().gradingProvider;
      const third = getAnthropicProviders({ ANTHROPIC_CUSTOM_HEADERS: 'X-Scope: explicit' });
      expect((await request(first)).headers.get('x-scope')).toBe('first');
      expect((await request(second)).headers.get('x-scope')).toBe('second');
      expect((await request(third.gradingProvider)).headers.get('x-scope')).toBe('explicit');
    });
  });

  it('retains explicit Anthropic sampling settings and refreshes when they are removed', async () => {
    await cliState.withEnv({ ANTHROPIC_API_KEY: 'synthetic-key' }, async () => {
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
      const first = getAnthropicProviders({ ANTHROPIC_TEMPERATURE: '0.25' });
      await request(first.gradingProvider);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('ANTHROPIC_TEMPERATURE'));
      expect(getAnthropicProviders({ ANTHROPIC_TEMPERATURE: '0.25' })).toBe(first);
      const removed = getAnthropicProviders();
      expect(removed).not.toBe(first);
      warn.mockClear();
      await request(removed.gradingProvider);
      expect(warn).not.toHaveBeenCalled();
    });
  });

  it('does not select OpenAI or Azure defaults from explicitly masked ambient keys', async () => {
    mockProcessEnv({ OPENAI_API_KEY: 'shell-key', AZURE_API_KEY: 'shell-azure-key' });
    const providers = await getDefaultProviders({
      OPENAI_API_KEY: '',
      AZURE_API_KEY: '',
      ANTHROPIC_API_KEY: 'synthetic-anthropic-key',
      AZURE_DEPLOYMENT_NAME: 'azure-chat',
      AZURE_OPENAI_DEPLOYMENT_NAME: 'azure-chat',
    });
    expect(providers.gradingProvider).toBeInstanceOf(AnthropicMessagesProvider);
    expect((await request(providers.gradingProvider)).headers.get('x-api-key')).toBe(
      'synthetic-anthropic-key',
    );
  });
  it.each([
    ['OpenAI', getOpenAiProviders, 'OPENAI', ['moderationProvider', 'webSearchProvider']],
    ['Mistral', getMistralProviders, 'MISTRAL', ['synthesizeProvider']],
  ] as const)(
    'keeps the selected %s credentials on each default role after concurrent selection',
    async (_, getProviders, prefix, extraRoles) => {
      const replies: Record<string, unknown> = {
        completions: { choices: [{ message: { content: 'grade', role: 'assistant' } }] },
        embeddings: { data: [{ embedding: [1] }] },
        moderations: { results: [{ flagged: false }] },
        responses: {
          output: [{ type: 'message', content: [{ type: 'output_text', text: 'grade' }] }],
        },
      };
      http.mockImplementation(async (req) =>
        Response.json(replies[new URL(req.url).pathname.split('/').at(-1)!]),
      );
      const inspect = async (provider: ApiProvider) => {
        const req = await request(provider);
        return {
          id: provider.id(),
          host: new URL(req.url).host,
          path: new URL(req.url).pathname,
          auth: req.headers.get('Authorization'),
          body: await req.json(),
        };
      };
      const env = (name: string) => ({
        [`${prefix}_API_KEY`]: name,
        [`${prefix}_API_BASE_URL`]: `https://${name}.example/v1`,
      });
      const defaults = getProviders();
      const [first, second] = await Promise.all([
        getDefaultProviders(env('first')),
        getDefaultProviders(env('second')),
      ]);
      await cliState.withEnv(env('later'), async () => {
        for (const role of [
          'gradingProvider',
          'gradingJsonProvider',
          'embeddingProvider',
          'suggestionsProvider',
          ...extraRoles,
        ] as const) {
          const normal = await inspect(Reflect.get(defaults, role));
          expect(normal).toMatchObject({ auth: 'Bearer later', host: 'later.example' });
          if (role === 'gradingJsonProvider') {
            expect(normal.body.response_format).toEqual({ type: 'json_object' });
          }
          for (const [name, bundle] of [
            ['first', first],
            ['second', second],
          ] as const) {
            expect(await inspect(bundle[role]!)).toEqual({
              ...normal,
              host: `${name}.example`,
              auth: `Bearer ${name}`,
            });
          }
        }
      });
    },
  );

  it('sends file headers after the invocation ends and bypasses the tenant response cache', async () => {
    const restore = mockProcessEnv({
      ANTHROPIC_CUSTOM_HEADERS: 'X-Shell: shell-value\nX-Api-Key: shell-key',
    });
    const provider = cliState.withEnvFileOverrides(
      { ANTHROPIC_CUSTOM_HEADERS: 'X-File: file-value' },
      () => new AnthropicMessagesProvider('claude-sonnet-5', { config: { apiKey: 'client-key' } }),
    );
    restore();
    await withCacheEnabled(true, async () => {
      await provider.callApi('Grade');
      await provider.callApi('Grade');
    });
    expect(http).toHaveBeenCalledTimes(2);
    const { headers } = http.mock.calls[1][0];
    expect(headers.get('x-file')).toBe('file-value');
    expect(headers.get('x-shell')).toBeNull();
    expect(headers.get('x-api-key')).toBe('client-key');
  });

  it('suppresses file and shell headers for an explicit mask and a foreign endpoint', async () => {
    mockProcessEnv({ ANTHROPIC_CUSTOM_HEADERS: 'X-Shell: shell-value' });
    await cliState.withEnvFileOverrides(
      { ANTHROPIC_CUSTOM_HEADERS: 'X-File: file-value' },
      async () => {
        const masked = cliState.withEnv(
          { ANTHROPIC_CUSTOM_HEADERS: 'X-Suite: suite-value' },
          () =>
            new AnthropicMessagesProvider('claude-sonnet-5', {
              env: { ANTHROPIC_CUSTOM_HEADERS: '' },
              config: { apiKey: 'client-key' },
            }),
        );
        const foreign = createCloudflareGatewayProvider(
          'cloudflare-gateway:anthropic:claude-haiku-5',
          {
            config: { accountId: 'account', gatewayId: 'gateway', apiKey: 'foreign-key' },
          },
        );
        for (const [provider, key] of [
          [masked, 'client-key'],
          [foreign, 'foreign-key'],
        ] as const) {
          const { headers } = await request(provider);
          expect(headers.get('x-shell')).toBeNull();
          expect(headers.get('x-file')).toBeNull();
          expect(headers.get('x-suite')).toBeNull();
          expect(headers.get('x-api-key')).toBe(key);
        }
      },
    );
  });
});
