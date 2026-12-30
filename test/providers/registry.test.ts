import os from 'node:os';
import path from 'node:path';

import { aroundEach, describe, expect, it, vi } from 'vitest';
import { VERTEX_RESPONSES_SHORTHAND_IDS } from '../../src/contracts/providerConfig/vertexResponsesModel';
import { loadApiProvider, loadApiProviders } from '../../src/providers';
import {
  getGoogleProviderRoute,
  isFoundationModelProvider,
  usesGenerateContentApi,
} from '../../src/providers/constants';
import { AIStudioChatProvider } from '../../src/providers/google/ai.studio';
import { GoogleDecisionsProvider } from '../../src/providers/google/decisions';
import { GeminiImageProvider } from '../../src/providers/google/gemini-image';
import { GoogleImageProvider } from '../../src/providers/google/image';
import { GoogleInteractionsProvider } from '../../src/providers/google/interactions';
import { GoogleLiveProvider } from '../../src/providers/google/live';
import { VertexChatProvider, VertexEmbeddingProvider } from '../../src/providers/google/vertex';
import { VertexLiveProvider } from '../../src/providers/google/vertexLive';
import { LlamaApiProvider } from '../../src/providers/llamaApi';
import { MCPProvider } from '../../src/providers/mcp';
import { OpenAiChatCompletionProvider } from '../../src/providers/openai/chat';
import { OpenAiResponsesProvider } from '../../src/providers/openai/responses';
import {
  isOpenAiResponsesOnlyModel,
  OPENAI_RESPONSES_DEFAULT_MODEL_GROUPS,
  shouldDefaultToOpenAiResponses,
} from '../../src/providers/openai/routing';
import { RETIRED_OPENAI_MODEL_IDS } from '../../src/providers/openai/util';
import { getProviderFactories, mergeProviderEnv } from '../../src/providers/registry';
import { XAIResponsesProvider } from '../../src/providers/xai/responses';
import { XAITextProvider } from '../../src/providers/xai/text';
import { createResponseMessage } from '../factories/literalFixtures';
import { mockHttp } from './mockHttp';
import { withoutCache } from './openai/shared';

import type { ProviderOptions } from '../../src/types/providers';

vi.mock('../../src/telemetry');

it.each(['aimlapi', 'cometapi'])('%s routes Responses only when requested', async (gateway) => {
  const model = 'vendor/model:latest';
  expect(await loadApiProvider(`${gateway}:responses:${model}`)).toBeInstanceOf(
    OpenAiResponsesProvider,
  );
  expect(await loadApiProvider(`${gateway}:${model}`)).toBeInstanceOf(OpenAiChatCompletionProvider);
  for (const suffix of ['', ':', 'chat:', 'chat::', 'responses:  ']) {
    await expect(loadApiProvider(`${gateway}:${suffix}`)).rejects.toThrow('model ID');
  }
});

describe('Bedrock Runtime OpenAI API routing', () => {
  it.each([
    ['chat', 'BedrockRuntimeChatProvider', 'openai.gpt-oss-120b-1:0'],
    ['responses', 'BedrockRuntimeResponsesProvider', 'us.openai.gpt-5.6-sol'],
    ['chat', 'BedrockRuntimeChatProvider', 'global.amazon.ergo-1.0'],
    ['responses', 'BedrockRuntimeResponsesProvider', 'us.amazon.ergo-1.0'],
  ])('routes runtime:%s with supported model IDs', async (api, name, model) => {
    const provider = await loadApiProvider(`bedrock:runtime:${api}:${model}`, {
      options: { config: { region: 'us-east-1', apiKey: 'fixture' } },
    });
    expect(provider.constructor.name).toBe(name);
    expect(provider.id()).toBe(`bedrock:runtime:${api}:${model}`);
  });

  it.each([
    ['bedrock:amazon.ergo-1.0', 'cross-region inference profile'],
    ['bedrock:converse:eu.amazon.ergo-1.0', 'cross-region inference profile'],
    ['bedrock:mantle:us.amazon.ergo-1.0', 'bedrock:runtime:chat:us.amazon.ergo-1.0'],
    [
      'bedrock:responses:global.amazon.ergo-1.0',
      'bedrock:runtime:responses:global.amazon.ergo-1.0',
    ],
  ])('suggests a Runtime profile for %s', async (id, message) => {
    await expect(loadApiProvider(id)).rejects.toThrow(message);
  });

  it.each([
    'openai.gpt-5.6-sol',
    'gpt-6.1-sol',
    'eu.openai.gpt-5.6-sol',
    'us.gpt-5.6-sol',
    'arn:aws:bedrock:us-east-1:123456789012:inference-profile/fabricated.openai.gpt-5.6-sol',
    'arn:aws:bedrock:us-east-1::foundation-model/openai.gpt-5.6-sol',
    'xai.grok-4.6',
    'xai.grok-4.7',
    'arn:aws:bedrock:us-east-1::foundation-model/xai.grok-4.6',
    'arn:aws:bedrock:us-east-1::foundation-model/xai.grok-4.7',
  ])('requires a system profile for Runtime model %s', async (model) => {
    for (const api of ['chat', 'responses']) {
      await expect(loadApiProvider('bedrock:runtime:' + api + ':' + model)).rejects.toThrow(
        'require a system inference profile',
      );
    }
  });

  it.each([
    'us.xai.grok-4.6',
    'global.xai.grok-4.6',
    'us.xai.grok-4.7',
    'global.xai.grok-4.7',
    'arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.xai.grok-4.6',
    'arn:aws:bedrock:us-east-1:123456789012:inference-profile/global.xai.grok-4.7',
  ])('preserves Runtime Grok system profile %s', async (model) => {
    for (const api of ['chat', 'responses']) {
      const id = 'bedrock:runtime:' + api + ':' + model;
      expect((await loadApiProvider(id)).id()).toBe(id);
    }
  });

  it.each([
    'openai.gpt-oss-120b-1:0',
    'openai.gpt-oss-safeguard-20b',
    'openai.gpt-oss-safeguard-120b',
  ])('rejects GPT OSS Runtime Responses while retaining Runtime Chat for %s', async (model) => {
    await expect(loadApiProvider('bedrock:runtime:responses:' + model)).rejects.toThrow('GPT OSS');
    const provider = await loadApiProvider('bedrock:runtime:chat:' + model);
    expect(provider.constructor.name).toBe('BedrockRuntimeChatProvider');
  });

  it.each(['chat', 'responses'])(
    'preserves scoped region alias precedence for Runtime %s',
    async (api) => {
      const provider = await loadApiProvider(`bedrock:runtime:${api}:us.openai.gpt-5.6-sol`, {
        env: { AWS_BEDROCK_REGION: 'us-east-1' },
        options: { env: { AWS_REGION: 'us-west-2' }, config: { apiKey: 'fixture' } },
      });
      expect(provider).toMatchObject({
        config: { apiBaseUrl: 'https://bedrock-runtime.us-west-2.amazonaws.com/openai/v1' },
      });
    },
  );

  it.each(['bedrock:runtime', 'bedrock:runtime:chat', 'bedrock:runtime:invalid:model'])(
    'rejects incomplete or unknown Runtime route %s',
    async (id) => {
      await expect(loadApiProvider(id)).rejects.toThrow('bedrock:runtime:chat:<model-id>');
    },
  );
});

describe('Google Cloud OpenAI Responses', () => {
  it.each([
    ...VERTEX_RESPONSES_SHORTHAND_IDS.map((id) => ({ id, alias: undefined })),
    { id: 'vertex:gpt-6-luna', alias: 'Google preview' },
    { id: 'vertex:responses:gpt-6-luna', alias: 'Google preview' },
  ])('uses Vertex Responses for $id and preserves its identity', async ({ id, alias }) => {
    const provider = await loadApiProvider(id, {
      options: { id: alias, config: { projectId: 'test-project' } },
    });
    expect(provider.constructor.name).toBe('VertexResponsesProvider');
    expect(provider.id()).toBe(alias ?? id);
    expect(provider).toHaveProperty('modelName', id.split(':').at(-1));
  });

  it.each([
    'vertex:chat:gpt-6-luna',
    'vertex:gpt-6-luna-preview',
    'vertex:gpt-6-luna:v1',
    'vertex:gpt-oss-120b',
  ])('loads Vertex Chat for %s', async (id) => {
    const provider = await loadApiProvider(id);
    expect(provider.constructor.name).toBe('VertexChatProvider');
  });

  it('normalizes configured models to distinct runtime IDs and preserves labels', async () => {
    const providers = await loadApiProviders(
      ['a', 'b:v1'].map((model) => ({
        id: 'vertex:responses',
        label: 'Preview ' + model,
        config: { model, projectId: 'project' },
      })),
    );
    expect(providers.map((provider) => provider.id())).toEqual([
      'vertex:responses:a',
      'vertex:responses:b:v1',
    ]);
    expect(providers.map((provider) => provider.label)).toEqual(['Preview a', 'Preview b:v1']);
  });

  it.each([
    ['vertex:responses', {}],
    ['vertex:responses', { model: ' ' }],
    ['vertex:responses:', { model: 'a' }],
    ['vertex:responses:a', { model: 'b' }],
    ['vertex:gpt-6-luna', { model: 'gpt-6-astra' }],
    ['vertex:responses:a', { passthrough: { model: 'b' } }],
    ['vertex:responses', { model: 'a', passthrough: { model: null } }],
  ] as const)('rejects an invalid or conflicting model for %s', async (id, config) => {
    await expect(
      loadApiProvider(id, { options: { config: { projectId: 'project', ...config } } }),
    ).rejects.toThrow(/model/i);
  });

  it.each(['google', 'palm'])(
    'rejects %s:responses rather than routing it to Gemini',
    async (prefix) => {
      await expect(loadApiProvider(`${prefix}:responses:gpt-6-luna`)).rejects.toThrow(
        'vertex:responses:<model>',
      );
    },
  );

  it('rejects an empty Responses model', async () => {
    await expect(loadApiProvider('vertex:responses:')).rejects.toThrow('Missing model name');
  });
});
describe('OpenAI model lifecycle', () => {
  it.each([
    'openai:completion',
    'openai:gpt-4.1-nano',
    'openai:gpt-4.5-preview-2025-02-27',
    'openai:chat:gpt-5-2025-08-07',
    'openai:responses:gpt-5',
    'openai:responses:o1-pro',
    'openai:image:gpt-image-1',
    'openai:video:sora-2',
    'openai:chat:ft:gpt-4.1-nano-2025-04-14:example:classifier:abc',
    'openai:ft:gpt-4.1-nano-2025-04-14:example:classifier:abc',
  ])('rejects %s on the first-party FedRAMP endpoint', async (id) => {
    await expect(
      loadApiProvider(id, {
        options: { config: { apiBaseUrl: 'https://gov.api.openai.com/v1' } },
      }),
    ).rejects.toThrow('has been retired');
  });

  it.each([
    ['text-embedding-3-small', 'OpenAiEmbeddingProvider'],
    ['text-embedding-3-large', 'OpenAiEmbeddingProvider'],
    ['text-embedding-ada-002', 'OpenAiEmbeddingProvider'],
    ['omni-moderation-latest', 'OpenAiModerationProvider'],
    ['omni-moderation-2024-09-26', 'OpenAiModerationProvider'],
  ])('loads the native endpoint for the bare model %s', async (model, expectedProvider) => {
    const provider = await loadApiProvider(`openai:${model}`);
    expect(provider.constructor.name).toBe(expectedProvider);
    expect(provider.id()).toBe(`openai:${model}`);
  });

  it('uses a current image model for a bare image route', async () => {
    expect(await loadApiProvider('openai:image')).toMatchObject({
      modelName: 'gpt-image-2.5-flare',
    });
  });

  // Shorthand and explicit Responses routes can produce identical requests.
  aroundEach(withoutCache);
  const http = mockHttp('OPENAI_');
  const native = 'https://api.openai.com/v1';
  const gateway = 'https://gateway.example/v1';
  const chat = 'chat/completions';
  const responses = 'responses';
  const discovery = 'gpt-rosalind-discovery';
  it.each([native, 'https://gov.api.openai.com/v1'])(
    'requires an explicit Discovery endpoint on %s',
    async (apiBaseUrl) => {
      await expect(
        loadApiProvider('openai:' + discovery, { options: { config: { apiBaseUrl } } }),
      ).rejects.toThrow(
        'Select openai:responses:gpt-rosalind-discovery or openai:chat:gpt-rosalind-discovery',
      );
    },
  );

  it.each([
    ['gpt-6.1-terra', native, responses],
    ['gpt-6.3-astra', native, responses],
    ['responses:gpt-6.3-astra', native, responses],
    ['chat:gpt-6.3-astra', native, chat],
    ['gpt-6.3-astra-healthcare', native, responses],
    ['responses:gpt-6.3-astra-healthcare', native, responses],
    ['chat:gpt-6.3-astra-healthcare', native, chat],
    ['gpt-6.2-astra', native, responses],
    ['chat:gpt-6.2-astra', native, chat],
    ['gpt-6.2-sol', native, responses],
    ['chat:gpt-6.2-sol', native, chat],
    ['chat:' + discovery, native, chat],
    ['responses:' + discovery, native, responses],
    [discovery, gateway, chat],
    ['gpt-4.5-preview-2025-02-27', gateway, chat],
    ['responses:gpt-5', gateway, responses],
    ['openai/gpt-5-2025-08-07', gateway, chat],
    ['vendor/gpt-5-pro', gateway, chat],
    ['openai/o3-pro-2025-06-10', gateway, chat],
    ['responses:vendor/gpt-5-pro', gateway, responses],
    ['gpt-4.1', 'https://gov.api.openai.com/v1', responses, 'gpt-transcribe'],
    ['gpt-5.2-pro', native, responses, 'gpt-transcribe'],
  ])('delivers %s through %s/%s', async (id, apiBaseUrl, path, modelOverride?: string) => {
    const selected = id.split(':').at(-1);
    const provider = await loadApiProvider('openai:' + id, {
      options: {
        env: { OPENAI_API_BASE_URL: apiBaseUrl },
        config: { apiKey: 'fixture', model: modelOverride },
      },
    });
    http.mockResolvedValueOnce(
      Response.json(
        path === chat
          ? { choices: [{ message: { role: 'assistant', content: 'answer' } }] }
          : { id: 'reply', status: 'completed', output: [createResponseMessage('answer')] },
      ),
    );
    expect((await provider.callApi('Question')).output).toBe('answer');
    expect(http).toHaveBeenCalledOnce();
    const [request] = http.mock.calls[0];
    expect(request.url).toBe(apiBaseUrl + '/' + path);
    expect((await request.json()).model).toBe(selected);
  });

  it.each(['gpt-5', 'gpt-5-2025-08-07'])(
    'keeps Responses history and output limits when passthrough replaces retired %s',
    async (model) => {
      const config = {
        apiBaseUrl: native,
        apiKey: 'fixture',
        passthrough: { model: 'gpt-5.5' },
        previous_response_id: 'resp_123',
        max_output_tokens: 128,
      };
      const provider = await loadApiProvider(`openai:${model}`, { options: { config } });
      http.mockResolvedValueOnce(
        Response.json({ status: 'completed', output: [createResponseMessage('answer')] }),
      );
      const result = await provider.callApi('Question');
      expect(http).toHaveBeenCalledOnce();
      const [request] = http.mock.calls[0];
      expect(request.url).toBe(`${native}/responses`);
      expect(await request.json()).toMatchObject({
        model: 'gpt-5.5',
        previous_response_id: 'resp_123',
        max_output_tokens: 128,
      });
      expect(result.output).toBe('answer');
    },
  );

  it('translates the shorthand output limit when the replacement needs Chat', async () => {
    const config = {
      apiBaseUrl: native,
      passthrough: { model: 'gpt-5.5' },
      max_output_tokens: 8,
    };
    const provider = await loadApiProvider('openai:gpt-5', { options: { config } });
    expect(provider).toBeInstanceOf(OpenAiChatCompletionProvider);
    const { body } = await (provider as OpenAiChatCompletionProvider).getOpenAiBody('Question');
    expect(body).toMatchObject({ model: 'gpt-5.5', max_completion_tokens: 8 });
  });

  it.each(['gpt-4.1', 'gpt-4o-mini-tts'])(
    'validates a passthrough Codex-only override on bare %s',
    async (model) => {
      await expect(
        loadApiProvider('openai:' + model, {
          options: { config: { passthrough: { model: 'gpt-5.3-codex-spark' } } },
        }),
      ).rejects.toThrow('only available through openai:codex-sdk');
      expect(http).not.toHaveBeenCalled();
    },
  );
});

describe('Provider Registry', () => {
  describe('OpenAI Decisions', () => {
    it('checks the configured Decisions model and ignores unsupported passthrough overrides', async () => {
      const load = (model: string, override: string) =>
        loadApiProvider('openai:decisions', {
          options: { config: { model, passthrough: { model: override } } },
        });
      await expect(load('gpt-5', 'gpt-6-luna')).rejects.toThrow(/retired/);
      await expect(load('gpt-6-luna', 'gpt-5')).resolves.toHaveProperty('modelName', 'gpt-6-luna');
    });

    it('requires an explicit Decisions model', async () => {
      await expect(loadApiProvider('openai:decisions')).rejects.toThrow(/model/i);
    });

    it.each(['azure:decisions:gpt-6-luna', 'azureopenai:decisions:gpt-6-luna'])(
      'rejects unsupported endpoint %s',
      async (providerPath) => {
        await expect(loadApiProvider(providerPath)).rejects.toThrow('openai:decisions:');
      },
    );
  });

  it.each(['openai:chatkit', 'openai:chatkit:wf_test:3'])(
    'rejects removed ChatKit route %s instead of falling back to chat',
    async (providerPath) => {
      await expect(loadApiProvider(providerPath)).rejects.toThrow(
        'The openai:chatkit provider has been removed',
      );
    },
  );

  it.each([undefined, 'configured-opencode'])('preserves OpenCode provider ID %s', async (id) => {
    const providerPath = 'opencode:sdk';
    const provider = await loadApiProvider(providerPath, { options: { id } });
    expect(provider.id()).toBe(id ?? providerPath);
  });

  it.each([
    { suiteKey: 'Path', providerKey: 'PATH', value: 'provider-path' },
    { suiteKey: 'PATH', providerKey: 'Path', value: 'provider-path' },
    { suiteKey: 'Path', providerKey: 'PATH', value: '' },
    { suiteKey: 'PATH', providerKey: 'Path', value: undefined },
  ])(
    'merges Windows OpenCode environment layers: $suiteKey/$providerKey/$value',
    async ({ suiteKey, providerKey, value }) => {
      const platform = vi.spyOn(os, 'platform').mockReturnValue('win32');
      try {
        const provider = await loadApiProvider('opencode:sdk', {
          env: { [suiteKey]: 'suite-path' },
          options: { env: { [providerKey]: value } },
        });
        expect(provider).toHaveProperty('env', {
          [suiteKey]: value ?? 'suite-path',
          ...(value === undefined ? {} : { [providerKey]: value }),
        });
      } finally {
        platform.mockRestore();
      }
    },
  );

  it.each(
    [
      ['OPENAI_API_KEY', 'openai_api_key'],
      ['openai_api_key', 'OPENAI_API_KEY'],
      ['OpenAI_Api_Key', 'oPeNaI_aPi_KeY'],
    ].flatMap(([suiteKey, providerKey]) =>
      [suiteKey, providerKey].map((templateKey) => ({ suiteKey, providerKey, templateKey })),
    ),
  )(
    'renders the winning Windows credential with either spelling: $suiteKey/$providerKey/$templateKey',
    async ({ suiteKey, providerKey, templateKey }) => {
      const platform = vi.spyOn(os, 'platform').mockReturnValue('win32');
      try {
        const provider = await loadApiProvider('opencode:sdk', {
          env: { [suiteKey]: 'suite-key' },
          options: {
            env: { [providerKey]: 'provider-key' },
            config: { apiKey: `{{ env.${templateKey} }}` },
          },
        });
        expect(provider).toHaveProperty('config.apiKey', 'provider-key');
      } finally {
        platform.mockRestore();
      }
    },
  );

  it.each([
    { platform: 'linux' as const, providerPath: 'opencode:sdk' },
    { platform: 'win32' as const, providerPath: 'openai:chat' },
  ])(
    'keeps case-sensitive environment layers for $platform/$providerPath',
    ({ platform, providerPath }) => {
      const platformMock = vi.spyOn(os, 'platform').mockReturnValue(platform);
      try {
        expect(
          mergeProviderEnv(providerPath, { Path: 'suite-path' }, { PATH: 'provider-path' }),
        ).toEqual({ Path: 'suite-path', PATH: 'provider-path' });
      } finally {
        platformMock.mockRestore();
      }
    },
  );

  it.each(['openai:codex-sdk', 'openai:codex-sdk:gpt-5.5'])(
    'merges scoped Codex SDK environment for %s',
    async (providerPath) => {
      const provider = await loadApiProvider(providerPath, {
        env: { CODEX_API_KEY: 'suite-key', OPENAI_API_BASE_URL: 'https://suite.example/v1' },
        options: { env: { CODEX_API_KEY: 'provider-key' } },
      });
      expect(provider).toHaveProperty('env', {
        CODEX_API_KEY: 'provider-key',
        OPENAI_API_BASE_URL: 'https://suite.example/v1',
      });
    },
  );

  it.each([
    { suite: { OPENAI_API_KEY: 'suite-key' }, scoped: { CODEX_API_KEY: 'provider-key' } },
    { suite: { CODEX_API_KEY: 'suite-key' }, scoped: { OPENAI_API_KEY: 'provider-key' } },
  ])(
    'preserves scoped credentials across Codex API-key aliases: $scoped',
    async ({ suite, scoped }) => {
      const provider = await loadApiProvider('openai:codex-sdk', {
        env: suite,
        options: { env: scoped },
      });
      expect(provider).toHaveProperty('apiKey', 'provider-key');
    },
  );

  it.each([
    'openai:gpt-4o-mini-realtime-preview-2024-12-17',
    'openai:realtime:gpt-4o-mini-realtime-preview-2024-12-17',
  ])('keeps the documented Realtime snapshot on its endpoint for %s', async (providerPath) => {
    const provider = await loadApiProvider(providerPath, {
      basePath: '.',
      options: {
        id: 'realtime-fixture',
        config: { apiKey: 'fixture-key', apiBaseUrl: 'http://localhost:1234/v1' },
      },
    });
    expect(provider.constructor.name).toBe('OpenAiRealtimeProvider');
    expect(provider).toHaveProperty('modelName', 'gpt-4o-mini-realtime-preview-2024-12-17');
    expect(provider.id()).toBe('realtime-fixture');
    expect(provider).toHaveProperty('config.apiBaseUrl', 'http://localhost:1234/v1');
  });

  it('keeps the Live gateway default for compatible hosts', async () => {
    const provider = await loadApiProvider('openai:live', {
      options: { config: { apiBaseUrl: 'https://example.com/v1' } },
    });
    expect(provider).toHaveProperty('modelName', 'gpt-live-1');
  });

  it.each([
    ['openai:live:gpt-live-1', 'gpt-live-1'],
    ['openai:live', 'gpt-live-1.2'],
    ['openai:gpt-live-1', 'gpt-live-1'],
    ['openai:gpt-live-1.1', 'gpt-live-1.1'],
    ['openai:gpt-live-1.2', 'gpt-live-1.2'],
    ['openai:live:gpt-live-1.2', 'gpt-live-1.2'],
    ['openai:gpt-live-1-2026-09-01', 'gpt-live-1-2026-09-01'],
  ])(
    'routes %s to the Live endpoint with scoped configuration',
    async (providerPath, modelName) => {
      const provider = await loadApiProvider(providerPath, {
        basePath: '.',
        env: { OPENAI_API_KEY: 'suite-key' },
        options: {
          id: 'live-fixture',
          config: { audio: { output: { voice: 'quartz' } } },
          env: { OPENAI_API_KEY: 'provider-key' },
        },
      });
      expect(provider.constructor.name).toBe('OpenAiLiveProvider');
      expect(provider.id()).toBe('live-fixture');
      expect(provider).toHaveProperty('modelName', modelName);
      expect(provider).toHaveProperty('config.audio.output.voice', 'quartz');
      expect(provider).toHaveProperty('env.OPENAI_API_KEY', 'provider-key');
    },
  );

  it.each([
    'openai:gpt-live-transcribe',
    'openai:gpt-live-transcribe-2026-09-01',
    'openai:live:gpt-live-transcribe',
    'openai:live:gpt-live-transcribe-2026-09-01',
    'openai:transcription:gpt-live-transcribe',
    'openai:transcription:gpt-live-transcribe-2026-09-01',
  ])('rejects unsupported Live transcription on route %s', async (providerPath) => {
    await expect(loadApiProvider(providerPath, { basePath: '.' })).rejects.toThrow(
      'transcription session',
    );
  });

  it.each(['openai:gpt-live-transcribe', 'openai:gpt-live-transcribe-2026-09-01'])(
    'rejects transcription shorthand despite a model override for %s',
    async (providerPath) => {
      await expect(
        loadApiProvider(providerPath, {
          basePath: '.',
          options: { config: { model: 'gpt-live-1' } },
        }),
      ).rejects.toThrow('transcription session');
    },
  );

  it('rejects transcription in a passthrough model override', async () => {
    await expect(
      loadApiProvider('openai:chat:gpt-4o', {
        basePath: '.',
        options: { config: { passthrough: { model: 'gpt-live-transcribe' } } },
      }),
    ).rejects.toThrow('transcription session');
  });

  it.each([
    'azure:live:gpt-live-1',
    'azureopenai:live:gpt-live-1',
    'openai:realtime:gpt-live-1',
    'openai:realtime:gpt-live-1.2',
    'openai:realtime:gpt-live-1-2026-09-01',
    'openai:chat:gpt-live-1',
    'openai:chat:gpt-live-1-2026-09-01',
    'openai:responses:gpt-live-1',
    'openai:responses:gpt-live-1-2026-09-01',
    'openai:completion:gpt-live-1',
    'openai:embedding:gpt-live-1',
    'openai:tts:gpt-live-1',
    'openai:image:gpt-live-1',
  ])('rejects the incompatible Live route %s', async (providerPath) => {
    await expect(loadApiProvider(providerPath, { basePath: '.' })).rejects.toThrow('openai:live:');
  });

  it.each([
    ['cohere-main/embed-english-v3.0', 'embedding', 'TrueFoundryEmbeddingProvider'],
    ['tenant/vector-index:stable', 'embedding', 'TrueFoundryEmbeddingProvider'],
    ['embedding-team/chat-alias:stable', 'chat', 'TrueFoundryProvider'],
    ['openai-main/text-embedding-3-large', undefined, 'TrueFoundryEmbeddingProvider'],
    ['tenant/chat-alias', undefined, 'TrueFoundryProvider'],
  ])('selects TrueFoundry task for %s with task %s', async (modelName, task, className) => {
    const providerPath = `truefoundry:${modelName}`;
    const provider = await loadApiProvider(providerPath, {
      basePath: '.',
      env: { TRUEFOUNDRY_API_KEY: 'scoped-test-key' },
      options: { config: { task, apiBaseUrl: 'https://tenant.example/gateway' } },
    });
    expect(provider.constructor.name).toBe(className);
    expect(provider).toHaveProperty('modelName', modelName);
    expect(provider.id()).toBe(providerPath);
    expect(provider).toHaveProperty('config.apiBaseUrl', 'https://tenant.example/gateway');
  });

  it('rejects invalid TrueFoundry task configuration through the registry', async () => {
    const providerPath = 'truefoundry:tenant/model';
    await expect(
      loadApiProvider(providerPath, { basePath: '.', options: { config: { task: 'image' } } }),
    ).rejects.toThrow('TrueFoundry config.task must be "chat" or "embedding"');
  });

  describe('Provider Factories', () => {
    it.each([
      ['tts:voice:one', 'ElevenLabsTTSProvider'],
      ['stt', 'ElevenLabsSTTProvider'],
      ['agents', 'ElevenLabsAgentsProvider'],
      ['history', 'ElevenLabsHistoryProvider'],
      ['isolation', 'ElevenLabsIsolationProvider'],
      ['alignment', 'ElevenLabsAlignmentProvider'],
    ])('routes elevenlabs:%s with scoped credentials', async (path, name) => {
      const provider = await loadApiProvider(`elevenlabs:${path}`, {
        env: { ELEVENLABS_API_KEY: 'fixture' },
      });
      expect(provider.constructor.name).toBe(name);
      if (path.startsWith('tts:')) {
        expect(provider.config).toMatchObject({ voiceId: 'voice:one' });
      }
    });

    it('rejects unknown ElevenLabs capabilities', async () => {
      await expect(loadApiProvider('elevenlabs:constructor')).rejects.toThrow(
        'ElevenLabs capability "constructor" is not supported',
      );
    });

    it.each([
      ['cerebras:model', 'CEREBRAS_API_KEY'],
      ['deepseek:deepseek-chat', 'DEEPSEEK_API_KEY'],
      ['perplexity:sonar', 'PERPLEXITY_API_KEY'],
      ['truefoundry:model', 'TRUEFOUNDRY_API_KEY'],
      ['llamaapi:chat:model', 'LLAMA_API_KEY'],
    ] as const)('forwards %s provider-scoped %s through the loader', async (id, key) => {
      const provider = await loadApiProvider(id, {
        options: { env: { [key]: 'scoped-key' } },
        env: { [key]: 'suite-key' },
      });
      expect((provider as unknown as { env?: Record<string, string> }).env?.[key]).toBe(
        'scoped-key',
      );
    });

    it('forwards a provider-scoped Perplexity key through the Cloudflare Gateway loader', async () => {
      const provider = await loadApiProvider('cloudflare-gateway:perplexity-ai:sonar', {
        options: {
          config: { accountId: 'fixture-account', gatewayId: 'fixture-gateway' },
          env: { PERPLEXITY_API_KEY: 'provider-key' },
        },
        env: { PERPLEXITY_API_KEY: 'suite-key' },
      });
      expect((provider as OpenAiChatCompletionProvider).getApiKey()).toBe('provider-key');
    });

    it('enables MCP when optional configuration omits enabled', async () => {
      const configured = await loadApiProvider('mcp:docs', {
        options: { config: { verbose: false } },
      });
      expect(configured).toBeInstanceOf(MCPProvider);
      expect((configured as MCPProvider).config).toMatchObject({
        enabled: true,
        verbose: false,
        serverName: 'docs',
      });

      const disabled = await loadApiProvider('mcp', { options: { config: { enabled: false } } });
      expect((disabled as MCPProvider).config).toMatchObject({ enabled: false });

      const nullish = await loadApiProvider('mcp', { options: { config: { enabled: null } } });
      expect((nullish as MCPProvider).config).toMatchObject({ enabled: true });
    });

    it('keeps lazy families isolated during overlapping lookups', async () => {
      const paths = [
        'promptfoo:redteam:crescendo',
        'agentic:memory-poisoning',
        'bedrock:completion:anthropic.claude-v2',
        'bedrock-agent:agent-id',
        'sagemaker:endpoint-name',
        'vertex:chat:gemini-2.5-flash',
        'google:gemini-2.5-flash',
        'palm:chat-bison',
      ];
      await Promise.all(
        paths.map(async (path) => {
          const factories = await getProviderFactories(path);
          expect(
            factories.filter((factory) => factory.test(path)),
            path,
          ).toHaveLength(1);
          expect(
            factories.some((factory) => factory.test('echo')),
            path,
          ).toBe(true);
        }),
      );
      const base = await getProviderFactories('echo');
      for (const path of paths) {
        expect(
          base.some((factory) => factory.test(path)),
          path,
        ).toBe(false);
      }
    });

    it('preserves an explicit ID on an echo provider', async () => {
      const provider = await loadApiProvider('echo', { options: { id: 'my-echo' } });
      expect(provider.id()).toBe('my-echo');
    });

    it('routes Codex Security provider IDs without treating them as OpenAI API models', async () => {
      const provider = await loadApiProvider('openai:codex-security', {
        options: {
          config: { operation: 'security-scan', model: 'gpt-5.6-terra' },
        },
      });

      expect(provider.id()).toBe('openai:codex-security');
      expect(provider.config).toMatchObject({
        operation: 'security-scan',
        model: 'gpt-5.6-terra',
      });
    });

    it('supports inline Codex Security model selection and preserves provider environment metadata', async () => {
      const provider = await loadApiProvider('openai:codex-security:gpt-5.6-sol', {
        env: { OPENAI_API_KEY: 'context-key' },
        options: {
          config: { operation: 'deep-security-scan' },
          env: { CODEX_API_KEY: 'provider-key' },
        },
      });

      expect(provider.id()).toBe('openai:codex-security:gpt-5.6-sol');
      expect(provider.config).toMatchObject({
        operation: 'deep-security-scan',
        model: 'gpt-5.6-sol',
      });
      expect(provider).toHaveProperty('env', {
        OPENAI_API_KEY: 'context-key',
        CODEX_API_KEY: 'provider-key',
      });
    });

    it.each(['xai:embedding:v1', 'xai:embeddings:v1', 'xai:embedding', 'xai:embeddings'])(
      'reports unsupported xAI embeddings for %s',
      async (alias) => {
        await expect(loadApiProvider(alias)).rejects.toThrow(
          'xAI does not currently expose a public embeddings API',
        );
      },
    );

    it.each(['llamaapi:vendor:model', 'llamaapi:chat:vendor:model'])(
      'routes %s uniquely to the Llama API provider',
      async (providerPath) => {
        const factories = await getProviderFactories(providerPath);
        expect(factories.filter((factory) => factory.test(providerPath))).toHaveLength(1);
        const provider = await loadApiProvider(providerPath);
        expect(provider).toBeInstanceOf(LlamaApiProvider);
        expect(provider.id()).toBe('llamaapi:vendor:model');
      },
    );

    it.each([
      [
        'meta:muse-spark-1.3-contributor',
        'meta:responses:muse-spark-1.3-contributor',
        'https://api.meta.ai/v1',
        'MODEL_API_KEY',
      ],
      [
        'moonshot:moonshot-v1-8k',
        'moonshot:moonshot-v1-8k',
        'https://api.moonshot.ai/v1',
        'MOONSHOT_API_KEY',
      ],
    ])('combines %s defaults and caller options', async (route, id, apiBaseUrl, apiKeyEnvar) => {
      const config = { temperature: 0.42, apiKey: 'test-key' };
      const provider = await loadApiProvider(route, { options: { config: { ...config } } });
      expect(provider.id()).toBe(id);
      expect(provider.config).toMatchObject({ ...config, apiBaseUrl, apiKeyEnvar });
    });

    it('passes Snowflake provider options without nesting the config', async () => {
      const id = 'snowflake:mistral-large2';
      const config = {
        accountIdentifier: 'myorg-myaccount',
        apiBaseUrl: 'https://custom.snowflakecomputing.com',
        apiKey: 'snowflake-test-key',
      };
      const provider = await loadApiProvider(id, { options: { config: { ...config } } });
      expect(provider.id()).toBe(id);
      expect(provider.config).toMatchObject(config);
    });

    it('should route Moonshot chat prefixes and Kimi defaults correctly', async () => {
      const chatProvider = await loadApiProvider('moonshot:chat:kimi-k2.6');
      const defaultProvider = await loadApiProvider('moonshot:');

      expect(chatProvider.id()).toBe('moonshot:kimi-k2.6');
      expect(defaultProvider.id()).toBe('moonshot:kimi-k3');
      const { body } = await (chatProvider as OpenAiChatCompletionProvider).getOpenAiBody('Hello');
      expect(body.temperature).toBeUndefined();
      expect(body.max_tokens).toBeUndefined();
    });

    it('derives a stable n8n ID from the webhook URL in the route or config', async () => {
      const url = 'https://example.com/webhook/agent';
      const id = (await loadApiProvider('n8n:' + url)).id();
      expect(id).toMatch(/^n8n:webhook:[a-f0-9]{12}$/);
      expect((await loadApiProvider('n8n', { options: { config: { url } } })).id()).toBe(id);
      expect((await loadApiProvider('n8n:' + url + '-2')).id()).not.toBe(id);
      expect(isFoundationModelProvider('n8n:' + url)).toBe(false);
      await expect(loadApiProvider('n8n')).rejects.toThrow('n8n provider requires a webhook URL');
    });

    it('loads a redteam provider through the public loader', async () => {
      const path = 'promptfoo:redteam:crescendo';
      const provider = await loadApiProvider(path, { options: { config: { injectVar: 'test' } } });
      expect(provider.id()).toBe(path);
    });

    it.each([
      ['cohere:transcription', 'CohereTranscriptionProvider', 'cohere-transcribe-2.0'],
      ['cohere:transcription:future:model', 'CohereTranscriptionProvider', 'future:model'],
      [
        'cohere:transcription:cohere-transcribe-2.0-nano',
        'CohereTranscriptionProvider',
        'cohere-transcribe-2.0-nano',
      ],
      ['ai21:jamba:custom:v2', 'AI21ChatCompletionProvider', 'jamba:custom:v2'],
      ['voyage:custom:model:v2', 'VoyageEmbeddingProvider', 'custom:model:v2'],
      ['typesafe:jev-1.13.0', 'TypeSafeProvider', 'jev-1.13.0'],
      [
        'anthropic:messages:anthropic.claude-3-5-sonnet-20241022-v2:0',
        'AnthropicMessagesProvider',
        'anthropic.claude-3-5-sonnet-20241022-v2:0',
      ],
      ['anthropic:completion:claude-2:custom', 'AnthropicCompletionProvider', 'claude-2:custom'],
      [
        'anthropic:claude-sonnet-4-6:custom',
        'AnthropicMessagesProvider',
        'claude-sonnet-4-6:custom',
      ],
      ['fal:image:fal-ai/flux:v2', 'FalImageGenerationProvider', 'fal-ai/flux:v2'],
      ['fish-audio:tts:s3-pro', 'FishAudioTtsProvider', 's3-pro'],
      ['anthropic:claude-2.1:custom', 'AnthropicCompletionProvider', 'claude-2.1:custom'],
    ])('preserves the model suffix and provider type for %s', async (path, type, modelName) => {
      const provider = await loadApiProvider(path, { options: { config: { apiKey: 'test-key' } } });
      expect(provider.constructor.name).toBe(type);
      expect(provider).toHaveProperty('modelName', modelName);
      expect(provider.id()).toContain(modelName);
    });

    it.each(['fish-audio:tts', 'fish-audio:stt:s3-pro', 'fish-audio:tts:s3-pro:typo'])(
      'rejects unsupported Fish Audio routes instead of falling back to paid speech for %s',
      async (path) => {
        await expect(loadApiProvider(path)).rejects.toThrow('Use fish-audio:tts:s3-pro');
      },
    );

    it('preserves the full Promptfoo-hosted model ID', async () => {
      const path = 'promptfoo:model:custom:model:v2';
      const provider = await loadApiProvider(path);
      expect(provider.id()).toBe(path);
    });

    it.each(['anthropic:messages', 'anthropic:messages:'])(
      'reports a missing model for %s without sending a request',
      async (path) => {
        const provider = await loadApiProvider(path, {
          options: { config: { apiKey: 'test-key' } },
        });
        await expect(provider.callApi('hello')).rejects.toThrow('Anthropic model name is not set');
      },
    );

    it.each(['azure', 'azureopenai'])('preserves %s deployment suffixes', async (prefix) => {
      for (const type of [
        'chat',
        'completion',
        'embedding',
        'embeddings',
        'responses',
        'realtime',
        'video',
      ]) {
        const provider = await loadApiProvider(`${prefix}:${type}:deployment:custom:v2`, {
          options: { config: { apiKey: 'test-key' } },
        });
        expect(provider).toHaveProperty('deploymentName', 'deployment:custom:v2');
      }
    });

    it.each([
      ['anthropic:messages:claude-3-7-sonnet-20250219', 'anthropic:claude-3-7-sonnet-20250219'],
      ['anthropic:completion:claude-2', 'anthropic:claude-2'],
      ['anthropic:claude-sonnet-4-6-latest', 'anthropic:claude-sonnet-4-6-latest'],
      ['anthropic:claude-fable-5-2', 'anthropic:claude-fable-5-2'],
      ['anthropic:claude-mythos-5-2', 'anthropic:claude-mythos-5-2'],
      ['anthropic:claude-some-future-model-9', 'anthropic:claude-some-future-model-9'],
    ])('normalizes the Anthropic ID for %s', async (path, id) => {
      expect((await loadApiProvider(path)).id()).toBe(id);
    });

    it.each([
      'anthropic:invalid:model',
      'anthropic:sonnet-5',
      'anthropic:claude',
      'anthropic:managed-agents-unknown',
    ])('rejects an unknown Anthropic model or type in %s', async (path) => {
      await expect(loadApiProvider(path)).rejects.toThrow(
        `Unknown Anthropic model type or model name: ${path.split(':')[1]}.`,
      );
    });

    it.each([
      ['azure:assistant:asst_123', 'AzureAssistantProvider', 'asst_123'],
      ['azure:embedding', 'AzureEmbeddingProvider', 'text-embedding-ada-002'],
      ['azure:responses', 'AzureResponsesProvider', 'gpt-4.1-2025-04-14'],
      ['azure:video', 'AzureVideoProvider', 'sora'],
      ['azure:completion:davinci', 'AzureCompletionProvider', 'davinci'],
      ['azure:realtime:gpt-transcribe', 'AzureRealtimeProvider', 'gpt-transcribe'],
      ['azure:realtime:gpt-live-transcribe', 'AzureRealtimeProvider', 'gpt-live-transcribe'],
      ['azure:moderation', 'AzureModerationProvider', 'text-content-safety'],
    ])('selects the Azure provider and deployment for %s', async (path, type, deployment) => {
      const provider = await loadApiProvider(path);
      expect(provider.constructor.name).toBe(type);
      expect(provider.id()).toContain(deployment);
    });

    it.each([
      ['chat', 'a deployment name'],
      ['completion', 'a deployment name'],
      ['image', 'a deployment name'],
      ['realtime', 'a deployment name'],
      ['assistant', 'an assistant ID'],
      ['foundry-agent', 'an agent ID'],
    ])('requires an identifier with azure:%s', async (route, required) => {
      for (const suffix of ['', ':']) {
        await expect(loadApiProvider('azure:' + route + suffix)).rejects.toThrow(
          'requires ' + required,
        );
      }
    });

    it.each([
      ['azure:realtime:gpt-realtime-whisper', 'transcription-only'],
      ['azure:realtime:gpt-realtime-translate', 'translation-only'],
      ['azureopenai:image:mai-image-2-5', 'azureopenai:image is not supported'],
      ['azure:invalid:model', 'Unknown Azure model type'],
      ['azureopenai:moderation', 'Azure OpenAI does not support moderation'],
    ])('rejects %s', async (path, reason) => {
      await expect(loadApiProvider(path)).rejects.toThrow(reason);
    });

    it('identifies the MAI image deployment', async () => {
      const provider = await loadApiProvider('azure:image:mai-image-2-5');
      expect(provider.toString()).toBe('[Azure Image Provider mai-image-2-5]');
    });

    it('selects Azure moderation by path, deploymentName, then modelName', async () => {
      const options = { config: { deploymentName: 'wrong-deployment', modelName: 'wrong-model' } };
      const path = 'azure:moderation';
      const provider = await loadApiProvider(path + ':text-content-safety', { options });
      expect(provider).toHaveProperty('modelName', 'text-content-safety');
      await expect(loadApiProvider(path + ':typo', { options })).rejects.toThrow(
        'Unknown Azure moderation model: typo',
      );
      await expect(loadApiProvider(path, { options })).rejects.toThrow(
        'Unknown Azure moderation model: wrong-deployment',
      );
      await expect(
        loadApiProvider(path, { options: { config: { modelName: 'wrong-model' } } }),
      ).rejects.toThrow('Unknown Azure moderation model: wrong-model');
    });

    it.each(['openai:gpt-transcribe', 'openai:transcription:gpt-transcribe'])(
      'selects transcription for %s',
      async (path) => {
        const provider = await loadApiProvider(path);
        expect(provider.constructor.name).toBe('OpenAiTranscriptionProvider');
        expect(provider).toHaveProperty('modelName', 'gpt-transcribe');
      },
    );

    const transcriptionOnly = /transcription-only.*openai:transcription:gpt-transcribe/i;
    const liveTranscription = /Realtime transcription sessions.*not yet supported/i;

    it.each([
      'chat',
      'responses',
      'completion',
      'embedding',
      'embeddings',
      'moderation',
      'realtime',
      'tts',
      'speech',
      'image',
      'video',
    ])('rejects transcription on the %s endpoint', async (endpoint) => {
      await expect(loadApiProvider('openai:' + endpoint + ':gpt-transcribe')).rejects.toThrow(
        transcriptionOnly,
      );
      await expect(loadApiProvider('openai:' + endpoint + ':gpt-live-transcribe')).rejects.toThrow(
        liveTranscription,
      );
    });

    it.each(['chat', 'responses', 'completion', 'embedding', 'embeddings', 'tts', 'speech'])(
      'validates the passthrough model on %s',
      async (endpoint) => {
        const options = { config: { passthrough: { model: 'gpt-transcribe' } } };
        await expect(
          loadApiProvider('openai:' + endpoint + ':gpt-4.1', { options }),
        ).rejects.toThrow(transcriptionOnly);
      },
    );

    it.each([
      ['openai/gpt-realtime-mini-2025-10-06', 'OpenAiRealtimeProvider'],
      ['github/openai/text-moderation-stable', 'OpenAiModerationProvider'],
      ['vendor/o3-deep-research', 'OpenAiResponsesProvider'],
    ])('preserves the historical endpoint and wire ID for %s', async (model, className) => {
      const providerPath = `openai:${model}`;
      const provider = await loadApiProvider(providerPath, {
        options: {
          id: 'configured-id',
          config: { apiKey: 'test-key', apiBaseUrl: 'https://gateway.example/v1' },
        },
      });
      expect(provider.constructor.name).toBe(className);
      expect(provider).toHaveProperty('modelName', model);
      expect(provider.id()).toBe('configured-id');
    });

    const native = { base_url: 'https://api.openai.com/v1', model_provider: 'openai' };
    const gateway = { base_url: 'https://gateway.example/v1', model_provider: 'tenant' };
    const rawNative = { openai_base_url: native.base_url, model_provider: native.model_provider };
    const rawGateway = {
      openai_base_url: gateway.base_url,
      model_provider: gateway.model_provider,
    };

    it.each(['codex-sdk', 'codex', 'codex-app-server', 'codex-desktop'])(
      'validates the selected transcription model on native %s',
      async (route) => {
        const path = 'openai:' + route;
        const options = { config: { ...native, model: 'gpt-live-transcribe' } };
        await expect(loadApiProvider(path, { options })).rejects.toThrow(liveTranscription);
        await expect(loadApiProvider(path + ':gpt-transcribe', { options })).rejects.toThrow(
          transcriptionOnly,
        );
        const provider = await loadApiProvider(path + ':gpt-5.3-codex-spark', { options });
        expect(provider).toHaveProperty('config.model', 'gpt-5.3-codex-spark');
        const custom = await loadApiProvider(path, {
          options: {
            id: 'tenant-provider',
            config: { ...gateway, model: 'vendor/gpt-live-transcribe' },
          },
        });
        expect(custom).toHaveProperty('config.model', 'vendor/gpt-live-transcribe');
        expect(custom.id()).toBe('tenant-provider');
      },
    );

    it.each([
      {},
      { base_url: native.base_url },
      { model_provider: 'openai' },
      { cli_config: { openai_base_url: native.base_url } },
      { cli_config: { model_provider: 'openai' } },
      { model_provider: 'tenant', cli_config: rawNative },
      { base_url: gateway.base_url, cli_config: rawNative },
      { model_provider: 'openai', cli_config: rawGateway },
      { base_url: native.base_url, cli_config: rawGateway },
    ])('defers model validation when Codex can select a custom backend with %j', async (config) => {
      const provider = await loadApiProvider('openai:codex-sdk:gpt-transcribe', {
        options: { config },
      });
      expect(provider).toHaveProperty('config.model', 'gpt-transcribe');
    });

    it.each([
      { cli_config: rawNative },
      { model_provider: 'openai', cli_config: { ...rawNative, model_provider: 'tenant' } },
      {
        base_url: native.base_url,
        cli_config: { ...rawNative, openai_base_url: gateway.base_url },
      },
    ])('checks the effective native Codex backend with %j', async (config) => {
      await expect(
        loadApiProvider('openai:codex-sdk:gpt-transcribe', { options: { config } }),
      ).rejects.toThrow(transcriptionOnly);
    });

    it.each([
      ['bedrock:completion:anthropic.claude-v2', 'AwsBedrockCompletionProvider'],
      ['bedrock:anthropic.claude-v2', 'AwsBedrockCompletionProvider'],
      ['bedrock:embedding:amazon.titan-embed-text-v1', 'AwsBedrockEmbeddingProvider'],
      ['bedrock:embeddings:amazon.titan-embed-text-v1', 'AwsBedrockEmbeddingProvider'],
      ['bedrock:converse:anthropic.claude-sonnet-4-6', 'AwsBedrockConverseProvider'],
      ['bedrock:mantle:zai.glm-4.6', 'BedrockMantleChatProvider'],
    ])('selects the Bedrock adapter for %s', async (path, type) => {
      const provider = await loadApiProvider(path, {
        options: { config: { apiKey: 'key', region: 'us-east-1' } },
      });
      expect(provider.constructor.name).toBe(type);
      expect(provider.id()).toContain(path.split(':').at(-1));
    });

    it('preserves the explicit Bedrock Responses endpoint in the provider ID', async () => {
      const id = 'bedrock:responses:openai.gpt-oss-120b';
      const provider = await loadApiProvider(id, {
        options: { config: { apiKey: 'key', region: 'us-east-1' } },
      });
      expect(provider.constructor.name).toBe('BedrockGptOssResponsesProvider');
      expect(provider.id()).toBe(id);
    });

    it.each([
      ['bedrock-agent:agent-id', 'AwsBedrockAgentsProvider', 'bedrock-agent:agent-id'],
      ['bedrock:agents:agent-id', 'AwsBedrockAgentsProvider', 'bedrock-agent:agent-id'],
      [
        'bedrock:kb:amazon.titan-text-express-v1',
        'AwsBedrockKnowledgeBaseProvider',
        'bedrock:kb:knowledge-base-id',
      ],
    ])('selects the Bedrock resource and ID for %s', async (path, type, id) => {
      const provider = await loadApiProvider(path, {
        options: { config: { knowledgeBaseId: 'knowledge-base-id' } },
      });
      expect(provider.constructor.name).toBe(type);
      expect(provider.id()).toBe(id);
    });

    describe.each([
      ['nova-sonic', 'amazon.nova-sonic-v1:0'],
      ['nova-2-sonic', 'amazon.nova-2-sonic-v1:0'],
      ['nova-2-5-sonic', 'amazon.nova-2-5-sonic'],
    ])('%s bidirectional routing', (alias, modelName) => {
      it.each([alias, alias + ':', modelName, alias + ':' + modelName])(
        'accepts bedrock:%s',
        async (path) => {
          const provider = await loadApiProvider('bedrock:' + path);
          expect(provider.constructor.name).toBe('NovaSonicProvider');
          expect(provider).toHaveProperty('modelName', modelName);
        },
      );
    });

    it.each([
      ['bedrock:completion:amazon.nova-2-5-sonic', 'InvokeModelWithBidirectionalStream'],
      ['bedrock:converse:amazon.nova-2-5-sonic', 'InvokeModelWithBidirectionalStream'],
      ['bedrock:us.amazon.nova-2-5-sonic', 'does not support geo inference IDs'],
      ['bedrock:nova-2-5-sonic:amazon.nova-2-sonic-v1:0', 'does not match provider subtype'],
      ['bedrock:completion:amazon.nova-2-sonic-v1:0', 'InvokeModelWithBidirectionalStream'],
      ['bedrock:converse:amazon.nova-2-sonic-v1:0', 'InvokeModelWithBidirectionalStream'],
      ['bedrock:nova-sonic:amazon.nova-2-sonic-v1:0', 'does not match provider subtype'],
      ['bedrock:nova-2-sonic:amazon.nova-sonic-v1:0', 'does not match provider subtype'],
      ['bedrock:nova-sonic:amazon.nova-sonic-v2:0', 'unsupported Nova Sonic model ID'],
      ['bedrock:nova-2-sonic:amazon.nova-2-sonic-v2:0', 'unsupported Nova Sonic model ID'],
    ])('should reject unsupported Nova 2 Sonic route %s', async (path, error) => {
      await expect(loadApiProvider(path)).rejects.toThrow(error);
    });

    it.each([
      ['bedrock:luma.ray-v2:0', 'LumaRayVideoProvider', 'luma.ray-v2:0'],
      ['bedrock:video:luma.ray-v2:0', 'LumaRayVideoProvider', 'luma.ray-v2:0'],
      ['bedrock:video:amazon.nova-reel-v1:0', 'NovaReelVideoProvider', 'amazon.nova-reel-v1:0'],
    ])('preserves the video model version for %s', async (path, type, model) => {
      const provider = await loadApiProvider(path);
      expect(provider.constructor.name).toBe(type);
      expect(provider.id()).toBe('bedrock:video:' + model);
    });

    it('requires an explicit video model after Nova Reel retirement', async () => {
      await expect(loadApiProvider('bedrock:video')).rejects.toThrow('bedrock:video:luma.ray-v2:0');
    });

    // Family routes take precedence over generic script extensions (#9537).
    it.each([
      ['bedrock:converse:anthropic.claude.js', 'AwsBedrockConverseProvider'],
      ['bedrock:completion:anthropic.claude.ts', 'AwsBedrockCompletionProvider'],
      ['bedrock-agent:agent.mjs', 'AwsBedrockAgentsProvider'],
    ])(
      'routes the AWS path %s to the AWS family, not the generic JS-file loader',
      async (providerPath, expectedClass) => {
        const provider = await loadApiProvider(providerPath);
        expect(provider.constructor.name).toBe(expectedClass);
      },
    );

    it.each([
      ['cloudflare-ai:chat:@cf/meta/llama-2-7b-chat-fp16', 'CloudflareAiChatCompletionProvider'],
      ['cloudflare-ai:embedding:@cf/baai/bge-base-en-v1.5', 'CloudflareAiEmbeddingProvider'],
      ['cloudflare-ai:completion:@cf/meta/llama-2-7b-chat-fp16', 'CloudflareAiCompletionProvider'],
    ])('selects the task adapter for %s', async (path, type) => {
      const provider = await loadApiProvider(path, {
        options: { config: { accountId: 'account', apiKey: 'key' } },
      });
      expect(provider.constructor.name).toBe(type);
    });

    it('resolves local Python paths from the suite and cloud paths from the working directory', async () => {
      const basePath = path.resolve('suite');
      const ref = 'file://script.py:generate';
      const local = await loadApiProvider(ref, { basePath });
      expect(local.id()).toBe('python:script.py:generate');
      const cloud = await loadApiProvider(ref, {
        basePath,
        options: { config: { isCloudConfig: true } },
      });
      expect(cloud.id()).toBe('python:' + path.join('..', 'script.py') + ':generate');
    });

    it.each([
      ['python:', 'tool.py', 'python'],
      ['file://', 'tool.py', 'python'],
      ['golang:', 'tool.go', 'golang'],
    ])('preserves an absolute %s script path and entry point', async (prefix, name, language) => {
      const basePath = path.resolve('suite');
      const absolute = path.resolve('tools', name);
      const provider = await loadApiProvider(prefix + absolute + ':run', {
        basePath,
        options: { config: { isCloudConfig: true } },
      });
      expect(provider.id()).toBe(language + ':' + path.relative(basePath, absolute) + ':run');
    });

    it('preserves the absolute exec command', async () => {
      const id = 'exec:' + path.resolve('tools', 'script.sh');
      expect((await loadApiProvider(id)).id()).toBe(id);
    });

    it('includes a configured Helicone router in its ID', async () => {
      const provider = await loadApiProvider('helicone:anthropic/claude-3-5-sonnet', {
        options: { config: { router: 'production' } },
      });
      expect(provider.id()).toBe('helicone-gateway:production:anthropic/claude-3-5-sonnet');
    });

    it.each([
      ['huggingface:invalid:gpt2', 'Invalid Huggingface provider path'],
      ['cloudflare-ai:invalid:model', 'Unknown Cloudflare AI model type'],
      ['helicone:', 'Helicone provider requires a model in format helicone:<provider/model>'],
      ['groq:', 'Invalid groq provider path'],
      ['groq:responses:', 'Invalid groq:responses provider path'],
      ['nvidia:', 'expected "nvidia:<model>"'],
      [
        'nvidia:embedding:nvidia/nv-embed-v1',
        'Unsupported NVIDIA NIM provider subtype "embedding"',
      ],
      ['novita:image:foo', 'Unknown Novita provider sub-type "image"'],
      ['novita:moderation:bar', 'Unknown Novita provider sub-type "moderation"'],
      ['novita:embeddin:typo', 'Unknown Novita provider sub-type "embeddin"'],
      ['novita:chat:', 'Novita model name is required'],
      ['novita:', 'Novita model name is required'],
      ['meta:embedding:foo', 'does not expose'],
    ])('diagnoses invalid route %s', async (path, reason) => {
      await expect(loadApiProvider(path)).rejects.toThrow(reason);
    });
  });

  describe('google: prefix routing', () => {
    it.each([
      'google:decisions:gemini-decision-2',
      'palm:decisions:gemini-decision-2',
      'google:gemini-decision-2',
      'palm:gemini-decision-2',
      'google:decisions:gemini-decision-1',
      'google:gemini-decision-1',
      'palm:decisions:gemini-decision-1',
      'palm:gemini-decision-1',
    ])('routes %s through the Gemini Decisions API', async (path) => {
      const provider = await loadApiProvider(path);
      expect(provider).toBeInstanceOf(GoogleDecisionsProvider);
      expect(provider.id()).toBe(path);
      const configured = await loadApiProvider(path, { options: { id: 'decision-eval' } });
      expect(configured.id()).toBe('decision-eval');
    });

    it.each([
      'google:decisions',
      'palm:decisions:',
      'google:decisions:gemini-3.8-flash',
      'google:chat:gemini-decision-2',
      'google:chat:gemini-decision-1',
      'palm:embedding:gemini-decision-1',
      'vertex:decisions:gemini-decision-1',
      'vertex:gemini-decision-1',
      'vertex:live:gemini-decision-1',
    ])('rejects an unsupported Gemini Decisions route %s', async (path) => {
      await expect(loadApiProvider(path)).rejects.toThrow(
        /(?:google|palm):decisions:gemini-decision-[12]/,
      );
    });

    it.each(['chat', 'video', 'live', 'embedding'])(
      'rejects a native file Transcribe ID on the %s API',
      async (type) => {
        await expect(loadApiProvider('google:' + type + ':gemini-3.5-transcribe')).rejects.toThrow(
          'For file transcription, use google:gemini-3.5-transcribe.',
        );
      },
    );

    it.each(['google', 'palm', 'vertex'])(
      'requires the Live route for %s transcription',
      async (prefix) => {
        for (const model of ['gemini-3.5-transcribe-live', 'gemini-transcribe-live-1']) {
          await expect(loadApiProvider(prefix + ':' + model)).rejects.toThrow(
            'requires google:live:' + model + ' or vertex:live:' + model,
          );
          const provider = await loadApiProvider(prefix + ':live:' + model);
          expect(provider.id()).toBe((prefix === 'palm' ? 'google' : prefix) + ':live:' + model);
        }
        await expect(loadApiProvider(`${prefix}:live:gemini-transcribe-1`)).rejects.toThrow(
          `For file transcription, use ${prefix}:gemini-transcribe-1.`,
        );
      },
    );
    it('rejects a Vertex Live route without a model', async () => {
      await expect(loadApiProvider('vertex:live:', { basePath: '/test' })).rejects.toThrow(
        'Missing model name',
      );
    });

    it.each([
      ['vertex:live:gemini-live-2.5-flash-native-audio', VertexLiveProvider],
      ['vertex:live:gemini-3.8-live', VertexLiveProvider],
      ['vertex:live:gemini-3.8-live-extended-thinking', VertexLiveProvider],
      ['google:live:gemini-live-2.5-flash-preview', GoogleLiveProvider],
      ['palm:live:gemini-3.8-live', GoogleLiveProvider],
      ['google:live:gemini-live-1', GoogleLiveProvider],
      ['palm:live:gemini-live-1', GoogleLiveProvider],
      ['google:live:gemini-4-live', GoogleLiveProvider],
      ['google:live:gemini-4-live-translate', GoogleLiveProvider],
      ['google:live:gemini-3.8-live', GoogleLiveProvider],
      ['google:live:gemini-3.8-live-extended-thinking', GoogleLiveProvider],
      ['google:image:imagen-3.0-generate-002', GoogleImageProvider],
      ['google:gemini-2.5-flash-image', GeminiImageProvider],
      ['google:gemini-nano-banana-2.1', GeminiImageProvider],
      ['palm:gemini-nano-banana-2.1', GeminiImageProvider],
      ['google:gemini-nano-banana-3', GeminiImageProvider],
      ['palm:gemini-nano-banana-3', GeminiImageProvider],
      ['google:gemini-3-pro-image', GeminiImageProvider],
      ['google:gemini-omni-1.2-flash', GoogleInteractionsProvider],
      ['palm:gemini-omni-1.2-flash', GoogleInteractionsProvider],
      ['vertex:gemini-omni-1.2-flash', GoogleInteractionsProvider],
      ['vertex:chat:gemini-omni-1.2-flash', GoogleInteractionsProvider],
      ['google:gemini-omni-1.1-flash', GoogleInteractionsProvider],
      ['palm:gemini-omni-1.1-flash', GoogleInteractionsProvider],
      ['palm:gemini-omni-flash-preview', GoogleInteractionsProvider],
      ['google:gemini-omni-1.1-flash-custom', AIStudioChatProvider],
      ['vertex:gemini-omni-1.1-flash', VertexChatProvider],
      ['vertex:chat:gemini-omni-1.1-flash-preview', GoogleInteractionsProvider],
      ['vertex:gemini-omni-1.1-flash-preview', GoogleInteractionsProvider],
      ['google:gemini-omni-flash-preview', GoogleInteractionsProvider],
      ['google:gemini-robotics-er-2-preview', GoogleInteractionsProvider],

      ['google:gemini-3.5-transcribe', GoogleInteractionsProvider],
      ['palm:gemini-3.5-transcribe', GoogleInteractionsProvider],
      ['google:interactions:gemini-3.5-transcribe', GoogleInteractionsProvider],
      ['google:interactions:gemini-transcribe-1', GoogleInteractionsProvider],
      ['vertex:gemini-transcribe-1', VertexChatProvider],
      ['google:gemini-omni-1.1-flash-preview', AIStudioChatProvider],
      ['palm:gemini-omni-1.1-flash-preview', AIStudioChatProvider],
      ['google:gemini-4-carbon', AIStudioChatProvider],
      ['google:gemini-4-neon', AIStudioChatProvider],
      ['google:gemini-4-argon', AIStudioChatProvider],
      ['google:gemini-4-hydrogen', AIStudioChatProvider],
      ['vertex:gemini-4-carbon', VertexChatProvider],
      ['vertex:gemini-4-neon', VertexChatProvider],
      ['vertex:gemini-4-carbon-cyber-permissive', VertexChatProvider],
      ['vertex:gemini-4-neon-cyber-permissive', VertexChatProvider],
      ['vertex:gemini-4-argon', VertexChatProvider],
      ['vertex:gemini-4-hydrogen', VertexChatProvider],
      ['google:gemini-3.8-flash', AIStudioChatProvider],
      ['google:gemini-2.5-flash', AIStudioChatProvider],
      ['palm:chat-bison', AIStudioChatProvider],
      ['vertex:gemini-3.8-flash', VertexChatProvider],
      ['vertex:chat:gemini-2.5-flash', VertexChatProvider],
      ['vertex:embedding:gemini-embedding-001', VertexEmbeddingProvider],
      ['vertex:embeddings:gemini-embedding-001', VertexEmbeddingProvider],
      ['google:custom-model.ts', AIStudioChatProvider],
      ['palm:chat-bison.js', AIStudioChatProvider],
      ['vertex:chat:custom-model.mjs', VertexChatProvider],
    ] as const)('selects the Google adapter for %s', async (path, Provider) => {
      expect(await loadApiProvider(path)).toBeInstanceOf(Provider);
    });

    it.each(['google:gemini-omni-1.1-flash', 'palm:gemini-omni-1.1-flash'])(
      'preserves explicit provider options for %s',
      async (providerPath) => {
        const options = {
          id: 'custom-omni-id',
          config: { apiKey: 'test-key', aspectRatio: '9:16', vertexai: true },
          env: { GOOGLE_API_KEY: 'env-test-key', PALM_API_HOST: 'scoped-palm.example' },
        };
        const provider = await loadApiProvider(providerPath, { basePath: '/test', options });
        expect(provider.id()).toBe('custom-omni-id');
        expect(provider).toMatchObject({
          modelName: 'gemini-omni-1.1-flash',
          config: { ...options.config, vertexai: false },
          env: options.env,
        });
      },
    );

    const mediaPrefixes = [
      'google:video',
      'google:embedding',
      'google:embeddings',
      'vertex:image',
      'vertex:video',
      'vertex:embedding',
      'vertex:embeddings',
    ];

    describe.each([
      'gemini-robotics-er-2-streaming-preview',
      'gemini-3.5-live-translate-preview',
      'gemini-live-1',
      'gemini-4-live',
      'gemini-4-live-translate',
    ])('Live-only model %s', (model) => {
      it('routes through the Vertex Live transport', async () => {
        const route = 'vertex:live:' + model;
        const provider = await loadApiProvider(route);
        expect(provider.id()).toBe(route);
        expect(provider).toBeInstanceOf(VertexLiveProvider);
      });

      it.each(['google', 'vertex', ...mediaPrefixes])(
        'suggests a Live route for %s',
        async (prefix) => {
          await expect(loadApiProvider(prefix + ':' + model)).rejects.toThrow(
            'Use google:live:' + model,
          );
        },
      );
    });

    it.each(['google:live', 'vertex:live', ...mediaPrefixes])(
      'rejects incompatible standard Robotics ER 2 prefix %s',
      async (prefix) => {
        await expect(loadApiProvider(prefix + ':gemini-robotics-er-2-preview')).rejects.toThrow(
          `Use ${prefix.split(':')[0]}:gemini-robotics-er-2-preview`,
        );
      },
    );

    it('rejects unsupported Vertex image generation with Google AI Studio guidance', async () => {
      const providerPath = 'vertex:image:imagen-4.0-generate-001';
      await expect(loadApiProvider(providerPath, { basePath: '/test' })).rejects.toThrow(
        'The promptfoo vertex: adapter does not implement Vertex image generation.',
      );
    });

    it.each([
      ['google:chat:gemini-robotics-er-2-preview', 'google:gemini-robotics-er-2-preview'],
      ['palm:chat:gemini-robotics-er-2-preview', 'palm:gemini-robotics-er-2-preview'],
    ])('rejects unsupported standard Robotics alias %s', async (providerPath, validRoute) => {
      await expect(loadApiProvider(providerPath, { basePath: '/test' })).rejects.toThrow(
        `Use ${validRoute}`,
      );
    });

    it.each([
      ['google:chat:gemini-3.8-flash', AIStudioChatProvider, 'google:chat:gemini-3.8-flash'],
      ['palm:chat:gemini-3.8-flash', AIStudioChatProvider, 'palm:chat:gemini-3.8-flash'],
      ['google:chat:gemini-4-hydrogen', AIStudioChatProvider, 'google:chat:gemini-4-hydrogen'],
      ['google:gemini-3.8-flash', AIStudioChatProvider, 'google:gemini-3.8-flash'],
      ['palm:gemini-3.8-flash', AIStudioChatProvider, 'google:gemini-3.8-flash'],
      ['vertex:chat:gemini-3.8-flash', VertexChatProvider, 'vertex:chat:gemini-3.8-flash'],
      ['vertex:gemini-3.8-flash', VertexChatProvider, 'vertex:gemini-3.8-flash'],
    ] as const)('resolves the chat model in %s', async (path, Provider, id) => {
      const provider = await loadApiProvider(path);
      expect(provider).toBeInstanceOf(Provider);
      expect(provider).toHaveProperty('modelName', path.split(':').at(-1));
      expect(provider.id()).toBe(id);
    });

    it.each(['google', 'palm'])(
      'keeps an explicit %s chat alias containing -image',
      async (prefix) => {
        const id = `${prefix}:chat:gemini-image-captioner`;
        const apiBaseUrl = 'https://proxy.example.com';
        const provider = await loadApiProvider(id, { options: { config: { apiBaseUrl } } });

        expect(provider).toBeInstanceOf(AIStudioChatProvider);
        expect(provider.id()).toBe(id);
        expect(provider).toMatchObject({
          modelName: 'gemini-image-captioner',
          config: { apiBaseUrl },
        });
      },
    );

    it.each([
      ['google:chat', 'Missing model name for google:chat'],
      ['palm:chat', 'Missing model name for palm:chat'],
      ['google:chat:', 'Missing model name for google:chat:'],
      ['palm:chat:', 'Missing model name for palm:chat:'],
      ['google:chat:gemini-omni-1.1-flash', 'Use google:gemini-omni-1.1-flash.'],
      ['palm:chat:gemini-omni-1.1-flash', 'Use palm:gemini-omni-1.1-flash.'],
      ['google:chat:gemini-3.1-flash-image', 'Use google:gemini-3.1-flash-image.'],
      ['palm:chat:gemini-nano-banana-2.1', 'Use palm:gemini-nano-banana-2.1.'],
      ['google:chat:gemini-3-pro-image-preview', 'Use google:gemini-3-pro-image-preview.'],
      [
        'palm:chat:gemini-2.5-flash-preview-image-generation',
        'Use palm:gemini-2.5-flash-preview-image-generation.',
      ],
    ])('rejects the invalid chat route %s', async (path, message) => {
      await expect(loadApiProvider(path)).rejects.toThrow(message);
    });

    it.each([
      ['google:interactions:gemini-robotics-er-2-preview', true],
      ['palm:interactions:gemini-robotics-er-2-preview', true],
      ['google:interactions:gemini-omni-1.2-flash', true],
      ['palm:interactions:gemini-omni-1.2-flash', true],
      ['vertex:interactions:gemini-omni-1.2-flash', true],
      ['google:interactions:gemini-omni-flash-preview', true],
      ['palm:interactions:gemini-omni-flash-preview', true],
      ['google:interactions:gemini-4-carbon', true],
      ['google:interactions:gemini-4-neon', true],
      ['google:interactions:gemini-4-argon', true],
      ['google:interactions:gemini-4-hydrogen', true],
      ['google:interactions:gemini-omni-1.1-flash', false],
      ['palm:interactions:gemini-omni-1.1-flash', false],
      ['vertex:interactions:gemini-omni-flash-preview', true],
      ['vertex:interactions:gemini-omni-1.1-flash-preview', true],
      ['vertex:interactions:gemini-4-carbon', true],
      ['vertex:interactions:gemini-4-neon', true],
      ['vertex:interactions:gemini-4-carbon-cyber-permissive', true],
      ['vertex:interactions:gemini-4-neon-cyber-permissive', true],
      ['vertex:interactions:gemini-4-argon', true],
      ['vertex:interactions:gemini-4-hydrogen', true],
      ['vertex:interactions:gemini-3.8-flash', true],
      ['google:interactions:gemini-3.8-flash', true],
      ['palm:interactions:gemini-3.8-flash', true],
    ])(
      'routes explicit Interactions selector %s without losing its model',
      async (providerPath, vertexai) => {
        const provider = await loadApiProvider(providerPath, {
          basePath: '/test',
          options: { config: { vertexai: true, apiKey: 'test-key' } },
        });

        expect(provider).toBeInstanceOf(GoogleInteractionsProvider);
        expect(provider).toHaveProperty('modelName', providerPath.split(':').slice(2).join(':'));
        expect(provider).toHaveProperty('config.vertexai', vertexai);
        expect(provider).toHaveProperty('config.basePath', '/test');
        const configured = await loadApiProvider(providerPath, {
          basePath: '/test',
          options: { id: 'configured', config: { basePath: '/explicit', apiKey: 'test-key' } },
        });
        expect(configured.id()).toBe('configured');
        expect(configured.config).toMatchObject({ basePath: '/explicit', apiKey: 'test-key' });
        expect(provider.id()).toBe(providerPath);
      },
    );

    it.each([
      'google:interactions:gemini-3.5-flash',
      'palm:interactions:gemini-3.5-flash',
      'vertex:interactions:gemini-2.5-flash',
      'vertex:interactions:gemini-robotics-er-2-preview',
      'google:interactions:gemini-omni-9.99-fake',
      'vertex:interactions:gemini-omni-9.99-fake',
      'vertex:interactions:gemini-omni-1.1-flash',
    ])(
      'rejects unimplemented explicit Interactions selector %s before chat fallback',
      async (providerPath) => {
        await expect(loadApiProvider(providerPath, { basePath: '/test' })).rejects.toThrow(
          'Interactions',
        );
      },
    );

    it.each(['google', 'palm', 'vertex'])(
      'validates Live-only models before explicit %s Interactions dispatch',
      async (prefix) => {
        const providerPath = `${prefix}:interactions:gemini-3.5-live-translate-preview`;
        await expect(loadApiProvider(providerPath, { basePath: '/test' })).rejects.toThrow(
          'requires the Gemini Live API',
        );
      },
    );

    it.each([
      ['vertex:video:veo-3.1-generate-001', true],
      ['google:video:veo-3.1-generate-preview', undefined],
    ] as const)(
      'selects video generation and its backend for %s',
      async (providerPath, vertexai) => {
        const provider = await loadApiProvider(providerPath, { basePath: '/test' });
        expect(provider).toBeInstanceOf(
          (await import('../../src/providers/google/video')).GoogleVideoProvider,
        );
        expect(provider.config?.vertexai).toBe(vertexai);
        expect(provider.config?.basePath).toBe('/test');
        expect(provider.id()).toBe(providerPath);

        const explicitBasePath = '/explicit-media';
        const explicitlyConfiguredProvider = await loadApiProvider(providerPath, {
          basePath: '/test',
          options: { config: { basePath: explicitBasePath } },
        });
        expect(explicitlyConfiguredProvider.config?.basePath).toBe(explicitBasePath);
      },
    );

    it.each([
      'vertex:gemini-omni-flash-preview',
      'vertex:chat:gemini-omni-flash-preview',
      'vertex:gemini-robotics-er-2-preview',
      'vertex:chat:gemini-robotics-er-2-preview',
    ])('preserves Vertex model route and option precedence for %s', async (providerPath) => {
      const context = {
        basePath: '/context-base',
        env: { GOOGLE_CLOUD_PROJECT: 'context-project' },
      };
      const provider = await loadApiProvider(providerPath, {
        ...context,
        options: { config: { region: 'us-central1' } },
      });
      expect(provider).toBeInstanceOf(
        providerPath.endsWith('gemini-robotics-er-2-preview')
          ? VertexChatProvider
          : GoogleInteractionsProvider,
      );
      expect(provider.id()).toBe(providerPath);
      expect(provider).toHaveProperty('env', context.env);
      expect(provider.config).toMatchObject({
        basePath: '/context-base',
        region: 'us-central1',
        vertexai: true,
      });

      const options: ProviderOptions = {
        id: 'configured-id',
        env: { GOOGLE_CLOUD_PROJECT: 'configured-project' },
        config: {
          basePath: '/configured-base',
          region: 'us-west1',
          vertexai: false,
          apiKey: 'vertex-express-key',
          expressMode: true,
        },
      };
      const configured = await loadApiProvider(providerPath, { ...context, options });
      expect(configured.id()).toBe(providerPath);
      expect(configured).toHaveProperty('env', options.env);
      expect(configured.config).toMatchObject({
        basePath: '/configured-base',
        region: 'us-west1',
        vertexai: true,
        apiKey: 'vertex-express-key',
        expressMode: true,
      });
    });

    it.each([
      ['google:embedding:gemini-embedding-001', 'google:embedding:gemini-embedding-001'],
      ['google:embeddings:gemini-embedding-001', 'google:embedding:gemini-embedding-001'],
      ['palm:embedding:gemini-embedding-001', 'google:embedding:gemini-embedding-001'],
    ])(
      'routes %s to the AI Studio embedding provider (id %s)',
      async (providerPath, expectedId) => {
        const provider = await loadApiProvider(providerPath, { basePath: '/test' });
        expect(provider.id()).toBe(expectedId);
        expect(typeof provider.callEmbeddingApi).toBe('function');
      },
    );

    it('does not route google:<model> (chat) to the embedding provider', async () => {
      const provider = await loadApiProvider('google:gemini-2.5-flash', { basePath: '/test' });
      expect(typeof provider.callEmbeddingApi).not.toBe('function');
      expect(provider.id()).toContain('gemini-2.5-flash');
    });

    it.each(['google:embedding:', 'google:embeddings:', 'palm:embedding:'])(
      'throws a clear error for %s with no model name',
      async (providerPath) => {
        await expect(loadApiProvider(providerPath, { basePath: '/test' })).rejects.toThrow(
          /Missing model name/,
        );
      },
    );
  });
});

describe('shared OpenAI Responses catalog routing', () => {
  const sharedModels = Object.values(OPENAI_RESPONSES_DEFAULT_MODEL_GROUPS).flat();
  const activeSharedModels = sharedModels.filter((model) => !RETIRED_OPENAI_MODEL_IDS.has(model));

  it('matches the catalog entries that reach Responses after the earlier Chat catalog', () => {
    const chatModels = new Set(OpenAiChatCompletionProvider.OPENAI_CHAT_MODEL_NAMES);
    const responsesOnlyModels = OpenAiResponsesProvider.OPENAI_RESPONSES_MODEL_NAMES.filter(
      (model) => !shouldDefaultToOpenAiResponses(model) && !chatModels.has(model),
    );

    // This inverse comparison catches new Responses-only entries or future Chat overlaps.
    // Array equality also keeps the extracted groups in the original Responses catalog order.
    expect(responsesOnlyModels).toEqual(activeSharedModels);
    expect(new Set(sharedModels).size).toBe(sharedModels.length);
    for (const model of sharedModels) {
      expect(isOpenAiResponsesOnlyModel(model)).toBe(true);
      expect(OpenAiResponsesProvider.OPENAI_RESPONSES_MODEL_NAMES.includes(model)).toBe(
        !RETIRED_OPENAI_MODEL_IDS.has(model),
      );
    }
  });

  it.each(sharedModels)(
    'keeps the actual shorthand endpoint and availability for %s',
    async (model) => {
      const id = `openai:${model}`;
      const firstPartyOptions = {
        options: { config: { apiBaseUrl: 'https://api.openai.com/v1' } },
      };

      if (RETIRED_OPENAI_MODEL_IDS.has(model)) {
        await expect(loadApiProvider(id, firstPartyOptions)).rejects.toThrow('has been retired');
      } else {
        const provider = await loadApiProvider(id, firstPartyOptions);
        expect(provider).toBeInstanceOf(OpenAiResponsesProvider);
        expect(provider).toHaveProperty('modelName', model);
        expect(provider.id()).toBe(model);
      }

      // Retired Responses-only models retain their historical endpoint at compatible gateways.
      // The pure metadata must not bypass the independent first-party retirement check.
      const compatible = await loadApiProvider(id, {
        options: { config: { apiBaseUrl: 'https://gateway.example/v1' } },
      });
      expect(compatible).toBeInstanceOf(OpenAiResponsesProvider);
      expect(compatible).toHaveProperty('modelName', model);
      expect(compatible.id()).toBe(model);
    },
  );

  it.each([
    'gpt-5',
    'gpt-5-2025-08-07',
    'gpt-5-mini',
    'gpt-5-mini-2025-08-07',
    'gpt-5-nano',
    'gpt-5-nano-2025-08-07',
    'o3',
    'o3-2025-04-16',
  ])('removes retired %s from both native catalogs and preserves gateway Chat', async (model) => {
    expect(OpenAiChatCompletionProvider.OPENAI_CHAT_MODEL_NAMES).not.toContain(model);
    expect(OpenAiResponsesProvider.OPENAI_RESPONSES_MODEL_NAMES).not.toContain(model);
    const id = `openai:${model}`;
    await expect(loadApiProvider(id)).rejects.toThrow(`${model} has been retired`);
    const gateway = await loadApiProvider(id, {
      options: { config: { apiBaseUrl: 'https://gateway.example/v1' } },
    });
    expect(gateway).toBeInstanceOf(OpenAiChatCompletionProvider);
    expect(gateway).toHaveProperty('modelName', model);
  });

  it.each(['gpt-4.1', 'gpt-5.2', 'gpt-5.4', 'gpt-5.5'])(
    'prefers native Responses and keeps Chat on gateways for overlapping %s',
    async (model) => {
      expect(OpenAiChatCompletionProvider.OPENAI_CHAT_MODEL_NAMES).toContain(model);
      expect(OpenAiResponsesProvider.OPENAI_RESPONSES_MODEL_NAMES).toContain(model);
      expect(isOpenAiResponsesOnlyModel(model)).toBe(false);
      const provider = await loadApiProvider(`openai:${model}`, {
        options: { config: { apiBaseUrl: 'https://api.openai.com/v1' } },
      });
      expect(provider).toBeInstanceOf(OpenAiResponsesProvider);
      const gateway = await loadApiProvider(`openai:${model}`, {
        options: { config: { apiBaseUrl: 'https://gateway.example/v1' } },
      });
      expect(gateway).toBeInstanceOf(OpenAiChatCompletionProvider);
      expect(provider).toHaveProperty('modelName', model);
    },
  );

  it.each([
    ['chat', 'gpt-5.4-pro', OpenAiChatCompletionProvider],
    ['responses', 'gpt-5.5', OpenAiResponsesProvider],
  ] as const)('preserves explicit %s routing for %s', async (endpoint, model, Provider) => {
    const provider = await loadApiProvider(`openai:${endpoint}:${model}`, {
      options: { config: { apiBaseUrl: 'https://api.openai.com/v1' } },
    });
    expect(provider).toBeInstanceOf(Provider);
    expect(provider).toHaveProperty('modelName', model);
  });

  it.each(['gpt-5.4-pro-2099-01-01', 'openai/gpt-5.4-pro'])(
    'leaves unlisted or namespaced shorthand %s on the existing fallback',
    async (model) => {
      expect(isOpenAiResponsesOnlyModel(model)).toBe(false);
      const native = await loadApiProvider(`openai:${model}`, {
        options: { config: { apiBaseUrl: 'https://api.openai.com/v1' } },
      });
      expect(native).toBeInstanceOf(OpenAiResponsesProvider);
      const provider = await loadApiProvider(`openai:${model}`, {
        options: { config: { apiBaseUrl: 'https://gateway.example/v1' } },
      });
      expect(provider).toBeInstanceOf(OpenAiChatCompletionProvider);
      expect(provider).toHaveProperty('modelName', model);
    },
  );
});

describe('shared Google dispatch metadata', () => {
  it.each([
    ['gemini-3.8-flash', 'generate-content', 'AIStudioChatProvider', 'gemini-3.8-flash', false],
    ['gemma-4-31b-it', 'generate-content', 'AIStudioChatProvider', 'gemma-4-31b-it', false],
    ['codegemma-fixture', 'generate-content', 'AIStudioChatProvider', 'codegemma-fixture', false],
    ['paligemma-fixture', 'generate-content', 'AIStudioChatProvider', 'paligemma-fixture', false],
    ['chat-bison', 'generate-message', 'AIStudioChatProvider', 'chat-bison', false],
    ['chat:gemini-3.8-flash', 'generate-content', 'AIStudioChatProvider', 'gemini-3.8-flash', true],
    [
      'gemini-transcribe-1',
      'interactions',
      'GoogleInteractionsProvider',
      'gemini-transcribe-1',
      false,
    ],
    [
      'gemini-omni-flash-preview',
      'interactions',
      'GoogleInteractionsProvider',
      'gemini-omni-flash-preview',
      false,
    ],
    [
      'interactions:gemini-4-hydrogen',
      'interactions',
      'GoogleInteractionsProvider',
      'gemini-4-hydrogen',
      true,
    ],
    ['live:gemini-3.8-live', 'live', 'GoogleLiveProvider', 'gemini-3.8-live', true],
    [
      'image:imagen-3.0-generate-002',
      'image',
      'GoogleImageProvider',
      'imagen-3.0-generate-002',
      true,
    ],
    [
      'video:veo-3.1-generate-preview',
      'video',
      'GoogleVideoProvider',
      'veo-3.1-generate-preview',
      true,
    ],
    [
      'embeddings:gemini-embedding-001',
      'embedding',
      'AIStudioEmbeddingProvider',
      'gemini-embedding-001',
      true,
    ],
    [
      'gemini-3.1-flash-image',
      'gemini-image',
      'GeminiImageProvider',
      'gemini-3.1-flash-image',
      false,
    ],
    [
      'gemini-nano-banana-2.1',
      'gemini-image',
      'GeminiImageProvider',
      'gemini-nano-banana-2.1',
      false,
    ],
    [
      'decisions:gemini-decision-1',
      'decisions',
      'GoogleDecisionsProvider',
      'gemini-decision-1',
      true,
    ],
    ['gemini-decision-1', 'decisions', 'GoogleDecisionsProvider', 'gemini-decision-1', false],
    ['custom:ignored:suffix', 'generate-message', 'AIStudioChatProvider', 'custom', false],
  ] as const)(
    'matches the real Google and palm constructors for %s',
    async (suffix, api, name, modelName, explicitService) => {
      for (const family of ['google', 'palm']) {
        const id = `${family}:${suffix}`;
        expect(getGoogleProviderRoute(id)).toEqual({ api, modelName, explicitService });
        const provider = await loadApiProvider(id);
        expect(provider.constructor.name).toBe(name);
        expect(provider).toHaveProperty('modelName', modelName);
        if (name === 'AIStudioChatProvider') {
          expect(usesGenerateContentApi(modelName)).toBe(api === 'generate-content');
        }
      }
    },
  );

  it.each([
    [
      'google:responses:gpt-6-luna',
      'vertex:gpt-6-luna or vertex:responses:<model> with Google OAuth credentials',
    ],
    ['google:chat:gemini-robotics-er-2-preview', 'Use google:gemini-robotics-er-2-preview'],
    ['palm:chat:gemini-3.5-transcribe', 'For file transcription, use palm:gemini-3.5-transcribe.'],
    ['google:chat:gemini-omni-flash-preview', 'requires Interactions'],
    ['google:interactions:unknown', 'does not support model "unknown"'],
    ['google:embedding:', 'Missing model name'],
    ['google:decisions:unknown', 'requires model "gemini-decision-1"'],
    ['google:gemini-3.5-transcribe-live', 'requires google:live:'],
  ])('keeps factory validation independent from dispatch metadata for %s', async (id, error) => {
    expect(getGoogleProviderRoute(id)).toBeDefined();
    await expect(loadApiProvider(id)).rejects.toThrow(error);
  });

  it('leaves other provider families outside Google dispatch metadata', () => {
    expect(getGoogleProviderRoute('vertex:gemini-3.8-flash')).toBeUndefined();
    expect(getGoogleProviderRoute('openai:chat:gpt-5')).toBeUndefined();
    expect(getGoogleProviderRoute('google')).toBeUndefined();
    expect(getGoogleProviderRoute('palm')).toBeUndefined();
  });
});

describe('xAI text API routing', () => {
  it.each([
    'grok-4.7',
    'grok-4.6',
    'grok-4.5-latest',
    'grok-4.3',
    'grok-latest',
    'grok-4.20-0309-reasoning',
    'grok-4.20-non-reasoning',
    'grok-4.20-multi-agent',
    'grok-build-0.1',
    'grok-build-latest',
    'grok-code-fast-1',
  ])('selects Responses for %s and retains its shorthand identity', async (model) => {
    const id = `xai:${model}`;
    const provider = await loadApiProvider(id);
    expect(provider).toBeInstanceOf(XAITextProvider);
    expect(provider.id()).toBe(id);
    expect(provider.toJSON?.()).toMatchObject({ provider: 'xai', model });
  });

  it('keeps a regional destination when XAI_API_BASE_URL points elsewhere', async () => {
    const provider = await loadApiProvider('xai:grok-4.7', {
      options: { config: { region: 'us' } },
      env: { XAI_API_BASE_URL: 'https://proxy.invalid/v1' },
    });
    expect(provider).toBeInstanceOf(XAITextProvider);
    expect(provider.config?.apiBaseUrl).toBe('https://us.api.x.ai/v1');
  });

  it.each([
    ['grok-4-1-fast-reasoning', {}],
    ['grok-3-mini-beta', {}],
    ['custom-model', {}],
    ['grok-4.7', { apiHost: 'gateway.invalid' }],
    ['grok-4.7', { apiBaseUrl: 'https://api.x.ai.gateway.invalid/v1' }],
    ['grok-4.7', { search_parameters: { mode: 'auto' } }],
    ['grok-4.7', { config: { search_parameters: { mode: 'on' } } }],
    ['grok-4.7', { passthrough: { model: 'grok-3-mini-beta' } }],
  ] as const)('routes %s with %j through Chat', async (model, config) => {
    const id = `xai:${model}`;
    const provider = await loadApiProvider(id, { options: { config } });
    expect(provider).toBeInstanceOf(OpenAiChatCompletionProvider);
    expect(provider.id()).toBe(id);
  });

  it.each([
    ['chat', OpenAiChatCompletionProvider],
    ['responses', XAIResponsesProvider],
  ] as const)(
    'respects the explicit %s selector and preserves colons in model names',
    async (type, Provider) => {
      const id = `xai:${type}:grok-4.7:custom`;
      const provider = await loadApiProvider(id, { options: { config: { apiKey: 'fixture' } } });
      expect(provider).toBeInstanceOf(Provider);
      expect(provider.id()).toBe(id);
      expect(provider.toJSON?.()).toMatchObject({
        provider: `xai:${type}`,
        model: 'grok-4.7:custom',
      });
      expect(JSON.stringify(provider)).not.toContain('fixture');
    },
  );

  it('requires a model for explicit Chat', async () => {
    await expect(loadApiProvider('xai:chat')).rejects.toThrow('Model name is required');
  });
});

describe('OpenAI text API routing', () => {
  it('selects Responses for a provider-scoped regional host over a suite gateway', async () => {
    const provider = await loadApiProvider('openai:gpt-4.1', {
      env: { OPENAI_API_BASE_URL: 'https://gateway.example/v1' },
      options: { env: { OPENAI_API_HOST: 'eu.api.openai.com' }, id: 'regional' },
    });
    expect(provider).toBeInstanceOf(OpenAiResponsesProvider);
    expect(provider.id()).toBe('regional');
    expect((provider as OpenAiResponsesProvider).getApiUrl()).toBe('https://eu.api.openai.com/v1');
  });

  it.each([
    { seed: 0 },
    { stop: ['END'] },
    { frequency_penalty: 0.5 },
    { functions: [{ name: 'find' }] },
    { functionToolCallbacks: { find: '() => 1' } },
    { passthrough: { model: 'gpt-audio' } },
    { passthrough: { model: 'gpt-5-search-api-2025-10-14' } },
    { passthrough: { prediction: { type: 'content', content: 'ok' } } },
    { max_tokens: 15 },
  ])('uses Chat for existing GPT-4.1 settings %j', async (config) => {
    const provider = await loadApiProvider('openai:gpt-4.1', { options: { config } });
    expect(provider).toBeInstanceOf(OpenAiChatCompletionProvider);
  });

  it('uses Chat when a suite configures a Chat penalty', async () => {
    const provider = await loadApiProvider('openai:gpt-4.1', {
      env: { OPENAI_PRESENCE_PENALTY: '0.3' },
    });
    expect(provider).toBeInstanceOf(OpenAiChatCompletionProvider);
  });

  it.each(['openai:gpt-5.5-pro', 'openai:gpt-6-sol', 'openai:responses:gpt-4.1'])(
    'retains the existing Responses route for %s with shared config',
    async (id) => {
      const provider = await loadApiProvider(id, { options: { config: { seed: 0 } } });
      expect(provider).toBeInstanceOf(OpenAiResponsesProvider);
    },
  );
});
