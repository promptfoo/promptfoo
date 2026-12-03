import os from 'os';
import path from 'path';

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loadApiProvider, loadApiProviders } from '../../src/providers';
import {
  getGoogleProviderRoute,
  isFoundationModelProvider,
  usesGenerateContentApi,
} from '../../src/providers/constants';
import { GolangProvider } from '../../src/providers/golangCompletion';
import { LlamaApiProvider } from '../../src/providers/llamaApi';
import { MCPProvider } from '../../src/providers/mcp';
import { OpenAiChatCompletionProvider } from '../../src/providers/openai/chat';
import { OpenAiResponsesProvider } from '../../src/providers/openai/responses';
import {
  isOpenAiResponsesOnlyModel,
  OPENAI_RESPONSES_DEFAULT_MODEL_GROUPS,
  shouldDefaultToOpenAiResponses,
} from '../../src/providers/openai/routing';
import { OpenAiTtsProvider } from '../../src/providers/openai/tts';
import { RETIRED_OPENAI_MODEL_IDS } from '../../src/providers/openai/util';
import { PythonProvider } from '../../src/providers/pythonCompletion';
import { getProviderFactories, mergeProviderEnv, providerMap } from '../../src/providers/registry';
import { ScriptCompletionProvider } from '../../src/providers/scriptCompletion';

import type { CometApiImageProvider } from '../../src/providers/cometapi';
import type { OpenAiDecisionsProvider } from '../../src/providers/openai/decisions';
import type { LoadApiProviderContext } from '../../src/types/index';
import type { ProviderOptions } from '../../src/types/providers';

describe('Bedrock Runtime OpenAI API routing', () => {
  it.each([
    ['chat', 'BedrockRuntimeChatProvider', 'openai.gpt-oss-120b-1:0'],
    ['responses', 'BedrockRuntimeResponsesProvider', 'us.openai.gpt-5.6-sol'],
  ])('routes runtime:%s with supported model IDs', async (api, name, model) => {
    const provider = await loadApiProvider(`bedrock:runtime:${api}:${model}`, {
      options: { config: { region: 'us-east-1', apiKey: 'fixture' } },
    });
    expect(provider.constructor.name).toBe(name);
    expect(provider.id()).toBe(`bedrock:runtime:${api}:${model}`);
  });

  it.each([
    'openai.gpt-5.6-sol',
    'gpt-6.1-sol',
    'eu.openai.gpt-5.6-sol',
    'us.gpt-5.6-sol',
    'arn:aws:bedrock:us-east-1:123456789012:inference-profile/fabricated.openai.gpt-5.6-sol',
    'arn:aws:bedrock:us-east-1::foundation-model/openai.gpt-5.6-sol',
  ])('requires a system profile for closed GPT Runtime model %s', async (model) => {
    for (const api of ['chat', 'responses']) {
      await expect(loadApiProvider('bedrock:runtime:' + api + ':' + model)).rejects.toThrow(
        'require a system inference profile',
      );
    }
  });

  it.each([
    'xai.grok-4.6',
    'xai.grok-4.7',
    'arn:aws:bedrock:us-east-1::foundation-model/xai.grok-4.6',
    'arn:aws:bedrock:us-east-1::foundation-model/xai.grok-4.7',
  ])('requires a system profile for Grok Runtime model %s', async (model) => {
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

vi.mock('../../src/telemetry');

vi.mock('../../src/providers/pythonCompletion', async (importOriginal) => {
  return {
    ...(await importOriginal()),

    PythonProvider: vi.fn().mockImplementation(function () {
      return {
        id: () => 'python:script.py:default',
      };
    }),
  };
});

vi.mock('../../src/providers/golangCompletion', async (importOriginal) => {
  return {
    ...(await importOriginal()),

    GolangProvider: vi.fn().mockImplementation(function () {
      return {
        id: () => 'golang:script.go',
        callApi: vi.fn(),
      };
    }),
  };
});

vi.mock('../../src/providers/scriptCompletion', async (importOriginal) => {
  return {
    ...(await importOriginal()),

    ScriptCompletionProvider: vi.fn().mockImplementation(function () {
      return {
        id: () => 'exec:script.sh',
        callApi: vi.fn(),
      };
    }),
  };
});

vi.mock('../../src/redteam/remoteGeneration', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../../src/redteam/remoteGeneration')>();
  return {
    ...mod,
    shouldGenerateRemote: vi.fn(() => true),
    neverGenerateRemote: vi.fn(() => false),
  };
});

describe('Provider Registry', () => {
  describe('Google Cloud OpenAI Responses', () => {
    it('loads the explicit Vertex Responses route and preserves the model and label', async () => {
      const provider = await loadApiProvider('vertex:responses:gpt-6-luna', {
        options: { id: 'Google preview', config: { projectId: 'test-project' } },
      });
      expect(provider.constructor.name).toBe('VertexResponsesProvider');
      expect(provider.id()).toBe('Google preview');
      expect(provider).toHaveProperty('modelName', 'gpt-6-luna');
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
      'openai:responses:o1-pro',
      'openai:image:gpt-image-1',
      'openai:video:sora-2',
      'openai:chat:ft:gpt-4.1-nano-2025-04-14:example:classifier:abc',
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

    it('routes bare GPT-6.1 Terra to Responses', async () => {
      expect(await loadApiProvider('openai:gpt-6.1-terra')).toBeInstanceOf(OpenAiResponsesProvider);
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

        // Retired o1-pro variants retain their historical endpoint at compatible gateways.
        // The pure metadata must not bypass the independent first-party retirement check.
        const compatible = await loadApiProvider(id, {
          options: { config: { apiBaseUrl: 'https://gateway.example/v1' } },
        });
        expect(compatible).toBeInstanceOf(OpenAiResponsesProvider);
        expect(compatible).toHaveProperty('modelName', model);
        expect(compatible.id()).toBe(model);
      },
    );

    it.each(['gpt-4.1', 'gpt-5', 'gpt-5.4', 'gpt-5.5'])(
      'preserves the earlier Chat catalog route for overlapping %s',
      async (model) => {
        expect(OpenAiChatCompletionProvider.OPENAI_CHAT_MODEL_NAMES).toContain(model);
        expect(OpenAiResponsesProvider.OPENAI_RESPONSES_MODEL_NAMES).toContain(model);
        expect(isOpenAiResponsesOnlyModel(model)).toBe(false);
        const provider = await loadApiProvider(`openai:${model}`, {
          options: { config: { apiBaseUrl: 'https://api.openai.com/v1' } },
        });
        expect(provider).toBeInstanceOf(OpenAiChatCompletionProvider);
        expect(provider).toHaveProperty('modelName', model);
      },
    );

    it.each([
      ['chat', 'gpt-5.4-pro', OpenAiChatCompletionProvider],
      ['responses', 'gpt-5', OpenAiResponsesProvider],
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
        const provider = await loadApiProvider(`openai:${model}`, {
          options: { config: { apiBaseUrl: 'https://gateway.example/v1' } },
        });
        expect(provider).toBeInstanceOf(OpenAiChatCompletionProvider);
        expect(provider).toHaveProperty('modelName', model);
      },
    );
  });

  describe('OpenAI Decisions', () => {
    it.each([
      ['openai:decisions:gpt-6-luna', undefined, 'gpt-6-luna'],
      ['openai:decisions', 'configured-decision-model', 'configured-decision-model'],
      ['openai:decisions:gpt-6-luna', 'configured-decision-model', 'gpt-6-luna'],
    ])('routes %s to the Decisions endpoint', async (providerPath, configuredModel, model) => {
      const factories = await getProviderFactories(providerPath);
      const factory = factories.find((entry) => entry.test(providerPath))!;
      const provider = await factory.create(
        providerPath,
        {
          id: 'decision-fixture',
          config: { model: configuredModel },
          env: { OPENAI_API_KEY: 'provider-key' },
        },
        {
          options: {},
          env: { OPENAI_API_KEY: 'suite-key', OPENAI_API_BASE_URL: 'https://suite.example/v1' },
        },
      );

      expect(provider.constructor.name).toBe('OpenAiDecisionsProvider');
      expect(provider.id()).toBe('decision-fixture');
      expect(provider).toHaveProperty('modelName', model);
      expect(provider).toHaveProperty('env', {
        OPENAI_API_KEY: 'provider-key',
        OPENAI_API_BASE_URL: 'https://suite.example/v1',
      });
    });

    it('loads Decisions with suite-scoped credentials', async () => {
      const provider = await loadApiProvider('openai:decisions:gpt-6-luna', {
        env: { OPENAI_API_KEY: 'suite-key' },
      });

      expect(provider.constructor.name).toBe('OpenAiDecisionsProvider');
      expect(provider).toHaveProperty('env.OPENAI_API_KEY', 'suite-key');
    });

    describe.each(['factory', 'loader'] as const)('%s environment precedence', (route) => {
      it.each(
        [
          { model: 'o1-preview', error: 'has been retired' },
          { model: 'gpt-5.3-codex-spark', error: 'only available through openai:codex-sdk' },
        ].flatMap((modelCase) =>
          [
            {
              name: 'suite gateway',
              suiteUrl: 'https://suite.example/v1',
              providerEnv: undefined,
              expectedUrl: 'https://suite.example/v1',
              expectedKey: 'suite-key',
              rejected: false,
            },
            {
              name: 'provider first-party override',
              suiteUrl: 'https://suite.example/v1',
              providerEnv: { OPENAI_API_BASE_URL: 'https://api.openai.com/v1' },
              expectedUrl: 'https://api.openai.com/v1',
              expectedKey: 'suite-key',
              rejected: true,
            },
            {
              name: 'provider gateway override',
              suiteUrl: 'https://api.openai.com/v1',
              providerEnv: {
                OPENAI_API_BASE_URL: 'https://provider.example/v1',
                OPENAI_API_KEY: 'provider-key',
              },
              expectedUrl: 'https://provider.example/v1',
              expectedKey: 'provider-key',
              rejected: false,
            },
            {
              name: 'undefined provider overrides',
              suiteUrl: 'https://suite.example/v1',
              providerEnv: { OPENAI_API_BASE_URL: undefined, OPENAI_API_KEY: undefined },
              expectedUrl: 'https://suite.example/v1',
              expectedKey: 'suite-key',
              rejected: false,
            },
          ].map((envCase) => ({ ...modelCase, ...envCase })),
        ),
      )(
        'uses $name consistently for $model',
        async ({ model, error, suiteUrl, providerEnv, expectedUrl, expectedKey, rejected }) => {
          const providerPath = `openai:decisions:${model}`;
          const options: ProviderOptions = { env: providerEnv };
          const context: LoadApiProviderContext = {
            options,
            env: { OPENAI_API_BASE_URL: suiteUrl, OPENAI_API_KEY: 'suite-key' },
          };
          const factories = await getProviderFactories(providerPath);
          const factory = factories.find((entry) => entry.test(providerPath))!;
          const pending =
            route === 'factory'
              ? factory.create(providerPath, options, context)
              : loadApiProvider(providerPath, context);

          if (rejected) {
            await expect(pending).rejects.toThrow(error);
            return;
          }

          const provider = (await pending) as OpenAiDecisionsProvider;
          expect(provider.constructor.name).toBe('OpenAiDecisionsProvider');
          expect(provider.getApiUrl()).toBe(expectedUrl);
          expect(provider.env).toEqual({
            OPENAI_API_BASE_URL: expectedUrl,
            OPENAI_API_KEY: expectedKey,
          });
        },
      );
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

  it.each([
    'openai:chatkit',
    'openai:chatkit:',
    'openai:chatkit:wf_test',
    'openai:chatkit:wf_test:3',
  ])('rejects removed ChatKit route %s instead of falling back to chat', async (providerPath) => {
    const factories = await getProviderFactories(providerPath);
    const factory = factories.find((entry) => entry.test(providerPath));

    expect(factory).toBeDefined();
    await expect(factory!.create(providerPath, {}, { options: {} })).rejects.toThrow(
      'The openai:chatkit provider has been removed',
    );
  });

  it.each(['openai:agents-api', 'openai:agents-api:gpt-6-astra'])(
    'routes %s to the hosted Agents API with scoped credentials',
    async (providerPath) => {
      const factories = await getProviderFactories(providerPath);
      const factory = factories.find((entry) => entry.test(providerPath))!;
      const provider = await factory.create(
        providerPath,
        { id: 'hosted-agent', config: { agent_id: 'agent_saved' } },
        { basePath: '.', options: {}, env: { OPENAI_API_KEY: 'scoped-key' } },
      );
      expect(provider.constructor.name).toBe('OpenAiAgentsApiProvider');
      expect(provider.id()).toBe('hosted-agent');
      expect(provider).toHaveProperty('env.OPENAI_API_KEY', 'scoped-key');
      expect(provider).toHaveProperty('config.agent_id', 'agent_saved');
      expect(provider).toHaveProperty(
        'modelName',
        providerPath.endsWith('gpt-6-astra') ? 'gpt-6-astra' : '',
      );
    },
  );

  it.each([undefined, 'configured-opencode'])('preserves OpenCode provider ID %s', async (id) => {
    const providerPath = 'opencode:sdk';
    const factory = providerMap.find((entry) => entry.test(providerPath))!;
    const provider = await factory.create(providerPath, { id }, { options: {} });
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
      const factory = providerMap.find((entry) => entry.test(providerPath))!;
      const provider = await factory.create(
        providerPath,
        { env: { CODEX_API_KEY: 'provider-key' } },
        {
          options: {},
          env: { CODEX_API_KEY: 'suite-key', OPENAI_API_BASE_URL: 'https://suite.example/v1' },
        },
      );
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
    const factories = await getProviderFactories(providerPath);
    const factory = factories.find((entry) => entry.test(providerPath));
    const provider = await factory!.create(
      providerPath,
      {
        id: 'realtime-fixture',
        config: { apiKey: 'fixture-key', apiBaseUrl: 'http://localhost:1234/v1' },
      },
      { basePath: '.', options: {} },
    );
    expect(provider.constructor.name).toBe('OpenAiRealtimeProvider');
    expect(provider).toHaveProperty('modelName', 'gpt-4o-mini-realtime-preview-2024-12-17');
    expect(provider.id()).toBe('realtime-fixture');
    expect(provider).toHaveProperty('config.apiBaseUrl', 'http://localhost:1234/v1');
  });

  it.each([
    ['openai:live:gpt-live-1', 'gpt-live-1'],
    ['openai:live', 'gpt-live-1'],
    ['openai:gpt-live-1', 'gpt-live-1'],
    ['openai:gpt-live-1-2026-09-01', 'gpt-live-1-2026-09-01'],
  ])(
    'routes %s to the Live endpoint with scoped configuration',
    async (providerPath, modelName) => {
      const factories = await getProviderFactories(providerPath);
      const factory = factories.find((entry) => entry.test(providerPath));
      const provider = await factory!.create(
        providerPath,
        {
          id: 'live-fixture',
          config: { audio: { output: { voice: 'quartz' } } },
          env: { OPENAI_API_KEY: 'provider-key' },
        },
        { basePath: '.', options: {}, env: { OPENAI_API_KEY: 'suite-key' } },
      );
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
    'openai:realtime:gpt-live-transcribe',
    'openai:chat:gpt-live-transcribe',
    'openai:responses:gpt-live-transcribe',
  ])('rejects unsupported Live transcription on route %s', async (providerPath) => {
    const factories = await getProviderFactories(providerPath);
    const factory = factories.find((entry) => entry.test(providerPath));
    await expect(factory!.create(providerPath, {}, { basePath: '.', options: {} })).rejects.toThrow(
      'transcription session',
    );
  });

  it.each(['openai:gpt-live-transcribe', 'openai:gpt-live-transcribe-2026-09-01'])(
    'rejects transcription shorthand despite a model override for %s',
    async (providerPath) => {
      const factories = await getProviderFactories(providerPath);
      const factory = factories.find((entry) => entry.test(providerPath));
      await expect(
        factory!.create(
          providerPath,
          { config: { model: 'gpt-live-1' } },
          { basePath: '.', options: {} },
        ),
      ).rejects.toThrow('transcription session');
    },
  );

  it('rejects transcription in a passthrough model override', async () => {
    const factories = await getProviderFactories('openai:chat:gpt-4o');
    const factory = factories.find((entry) => entry.test('openai:chat:gpt-4o'));
    await expect(
      factory!.create(
        'openai:chat:gpt-4o',
        { config: { passthrough: { model: 'gpt-live-transcribe' } } },
        { basePath: '.', options: {} },
      ),
    ).rejects.toThrow('transcription session');
  });

  it.each([
    'azure:live:gpt-live-1',
    'azureopenai:live:gpt-live-1',
    'openai:realtime:gpt-live-1',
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
    const factories = await getProviderFactories(providerPath);
    const factory = factories.find((entry) => entry.test(providerPath));
    await expect(factory!.create(providerPath, {}, { basePath: '.', options: {} })).rejects.toThrow(
      'openai:live:',
    );
  });

  it.each([
    ['cohere-main/embed-english-v3.0', 'embedding', 'TrueFoundryEmbeddingProvider'],
    ['tenant/vector-index:stable', 'embedding', 'TrueFoundryEmbeddingProvider'],
    ['embedding-team/chat-alias:stable', 'chat', 'TrueFoundryProvider'],
    ['openai-main/text-embedding-3-large', undefined, 'TrueFoundryEmbeddingProvider'],
    ['tenant/chat-alias', undefined, 'TrueFoundryProvider'],
  ])('selects TrueFoundry task for %s with task %s', async (modelName, task, className) => {
    const providerPath = `truefoundry:${modelName}`;
    const factory = providerMap.find((entry) => entry.test(providerPath));
    const provider = await factory!.create(
      providerPath,
      { config: { task, apiBaseUrl: 'https://tenant.example/gateway' } },
      { basePath: '.', options: {}, env: { TRUEFOUNDRY_API_KEY: 'scoped-test-key' } },
    );
    expect(provider.constructor.name).toBe(className);
    expect(provider).toHaveProperty('modelName', modelName);
    expect(provider.id()).toBe(providerPath);
    expect(provider).toHaveProperty('config.apiBaseUrl', 'https://tenant.example/gateway');
  });

  it('rejects invalid TrueFoundry task configuration through the registry', async () => {
    const providerPath = 'truefoundry:tenant/model';
    const factory = providerMap.find((entry) => entry.test(providerPath));
    await expect(
      factory!.create(providerPath, { config: { task: 'image' } }, { basePath: '.', options: {} }),
    ).rejects.toThrow('TrueFoundry config.task must be "chat" or "embedding"');
  });

  it.each([
    ['localai:chat:served-model:q4:latest', 'LocalAiChatProvider'],
    ['localai:completion:served-model:q4:latest', 'LocalAiCompletionProvider'],
    ['localai:embedding:served-model:q4:latest', 'LocalAiEmbeddingProvider'],
    ['localai:embeddings:served-model:q4:latest', 'LocalAiEmbeddingProvider'],
    ['localai:served-model:q4:latest', 'LocalAiChatProvider'],
  ])('preserves the full served model name for %s', async (providerPath, className) => {
    const factories = await getProviderFactories(providerPath);
    const factory = factories.find((entry) => entry.test(providerPath));
    const provider = await factory!.create(
      providerPath,
      { id: 'custom-local-id', env: { LOCALAI_BASE_URL: 'http://localhost:1234/v1' } },
      { basePath: '.', options: {} },
    );
    expect(provider.constructor.name).toBe(className);
    expect(provider).toHaveProperty('modelName', 'served-model:q4:latest');
    expect(provider.id()).toBe('custom-local-id');
    expect(provider).toHaveProperty('apiBaseUrl', 'http://localhost:1234/v1');
  });

  describe('Provider Factories', () => {
    const mockProviderOptions: ProviderOptions = {
      id: 'test-provider',
      label: 'Test Provider',
      config: {
        basePath: '/test',
        apiKey: 'test-key',
      },
    };

    const mockContext: LoadApiProviderContext = {
      basePath: '/test',
      options: mockProviderOptions,
    };

    const registry = {
      create: async (path: string, context?: any) => {
        const factory = providerMap.find((f) => f.test(path));
        if (!factory) {
          throw new Error(`Could not find provider for path: ${path}`);
        }
        return factory.create(path, context?.options || {}, context || mockContext);
      },
    };

    beforeEach(() => {
      vi.clearAllMocks();
    });

    it.each([
      ['cerebras:model', 'CEREBRAS_API_KEY'],
      ['deepseek:deepseek-chat', 'DEEPSEEK_API_KEY'],
      ['perplexity:sonar', 'PERPLEXITY_API_KEY'],
      ['togetherai:model', 'TOGETHER_API_KEY'],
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

    it('keeps a provider-scoped Comet API key for image requests', async () => {
      const provider = await registry.create('cometapi:image:test-model', {
        ...mockContext,
        env: { COMETAPI_KEY: 'suite-key' },
        options: { env: { COMETAPI_KEY: 'provider-key' } },
      });
      expect((provider as CometApiImageProvider).getApiKey()).toBe('provider-key');
    });

    it('enables MCP when optional configuration omits enabled', async () => {
      const factory = providerMap.find((entry) => entry.test('mcp'));
      expect(factory).toBeDefined();

      const configured = await factory!.create(
        'mcp:docs',
        { config: { verbose: false } },
        mockContext,
      );
      expect(configured).toBeInstanceOf(MCPProvider);
      expect((configured as MCPProvider).config).toMatchObject({
        enabled: true,
        verbose: false,
        serverName: 'docs',
      });

      const disabled = await factory!.create('mcp', { config: { enabled: false } }, mockContext);
      expect((disabled as MCPProvider).config).toMatchObject({ enabled: false });

      const nullish = await factory!.create('mcp', { config: { enabled: null } }, mockContext);
      expect((nullish as MCPProvider).config).toMatchObject({ enabled: true });
    });

    describe('getProviderFactories boundary contract', () => {
      const createDetachedRegistryCheck = () => async (path: string) => {
        const before = providerMap.length;
        const factories = await getProviderFactories(path);

        expect(factories).not.toBe(providerMap);
        expect(providerMap.length).toBe(before);
        expect(providerMap.some((factory) => factory.test(path))).toBe(false);
        expect(factories.some((factory) => factory.test(path))).toBe(true);
      };

      it('returns the providerMap reference itself for the no-family fast path', async () => {
        // Pin identity (toBe, not toEqual) so an accidental `return [...providerMap]`
        // on the hot path regresses loudly instead of silently doubling the
        // per-lookup allocation for every non-family provider call.
        const factories = await getProviderFactories('openai:gpt-4');
        expect(factories).toBe(providerMap);
      });

      it('does not mutate providerMap when a redteam family loads factories', async () => {
        // The merged redteam path must return a fresh array so a caller that
        // accidentally mutates the returned factories cannot corrupt the
        // shared module-scoped providerMap.
        const before = providerMap.length;
        const withRedteam = await getProviderFactories('promptfoo:redteam:crescendo');
        expect(withRedteam).not.toBe(providerMap);
        expect(providerMap.length).toBe(before);
      });

      it('loads redteam factories for a redteam path', async () => {
        const factories = await getProviderFactories('promptfoo:redteam:crescendo');

        expect(factories.length).toBeGreaterThan(providerMap.length);
        expect(factories.some((f) => f.test('promptfoo:redteam:crescendo'))).toBe(true);
        // Base provider factories are still present
        expect(factories.some((f) => f.test('echo'))).toBe(true);
      });

      it('loads redteam factories for the agentic:memory-poisoning path', async () => {
        const factories = await getProviderFactories('agentic:memory-poisoning');

        expect(factories.length).toBeGreaterThan(providerMap.length);
        expect(factories.some((f) => f.test('agentic:memory-poisoning'))).toBe(true);
      });

      it('resolves consistently under concurrent lookups', async () => {
        // Two concurrent redteam lookups both `await import` the family
        // module. Node's ESM cache should deduplicate the load so every call
        // sees the same factory references and there are no duplicates.
        const [a, b, c] = await Promise.all([
          getProviderFactories('promptfoo:redteam:crescendo'),
          getProviderFactories('promptfoo:redteam:crescendo'),
          getProviderFactories('promptfoo:redteam:crescendo'),
        ]);
        const aCres = a.find((f) => f.test('promptfoo:redteam:crescendo'));
        const bCres = b.find((f) => f.test('promptfoo:redteam:crescendo'));
        const cCres = c.find((f) => f.test('promptfoo:redteam:crescendo'));
        expect(aCres).toBeDefined();
        expect(aCres).toBe(bCres);
        expect(bCres).toBe(cCres);
        expect(a.filter((f) => f.test('promptfoo:redteam:crescendo')).length).toBe(1);
      });

      it.each([
        'bedrock:completion:anthropic.claude-v2',
        'bedrock-agent:agent-id',
        'sagemaker:endpoint-name',
      ])('loads AWS factories without mutating providerMap for %s', createDetachedRegistryCheck());

      it('resolves the same AWS factory under concurrent lookups', async () => {
        // All lookups should reuse the factory exported by the cached AWS
        // family module instead of allocating one factory per request.
        const path = 'bedrock:completion:anthropic.claude-v2';
        const [a, b, c] = await Promise.all([
          getProviderFactories(path),
          getProviderFactories(path),
          getProviderFactories(path),
        ]);
        const aBedrock = a.find((factory) => factory.test(path));
        const bBedrock = b.find((factory) => factory.test(path));
        const cBedrock = c.find((factory) => factory.test(path));

        expect(aBedrock).toBeDefined();
        expect(aBedrock).toBe(bBedrock);
        expect(bBedrock).toBe(cBedrock);
        expect(a.filter((factory) => factory.test(path)).length).toBe(1);
      });

      it.each(['vertex:chat:gemini-2.5-flash', 'google:gemini-2.5-flash', 'palm:chat-bison'])(
        'loads Google factories without mutating providerMap for %s',
        createDetachedRegistryCheck(),
      );

      it('resolves the same Google factory under concurrent lookups', async () => {
        const path = 'google:gemini-2.5-flash';
        const [a, b, c] = await Promise.all([
          getProviderFactories(path),
          getProviderFactories(path),
          getProviderFactories(path),
        ]);
        const aGoogle = a.find((factory) => factory.test(path));
        const bGoogle = b.find((factory) => factory.test(path));
        const cGoogle = c.find((factory) => factory.test(path));

        expect(aGoogle).toBeDefined();
        expect(aGoogle).toBe(bGoogle);
        expect(bGoogle).toBe(cGoogle);
        expect(a.filter((factory) => factory.test(path)).length).toBe(1);
      });
    });

    it('should handle echo provider correctly', async () => {
      const factory = providerMap.find((f) => f.test('echo'));
      expect(factory).toBeDefined();

      const provider = await factory!.create('echo', mockProviderOptions, mockContext);
      const expectedId = mockProviderOptions.id || 'echo';
      expect(provider.id()).toBe(expectedId);

      const result = await provider.callApi('test input');
      expect(result.output).toBe('test input');
      expect(result.raw).toBe('test input');
      expect(result.cost).toBe(0);
      expect(result.isRefusal).toBe(false);
    });

    describe('OpenAI endpoint defaults', () => {
      it.each(['https://api.openai.com/v1', 'https://gov.api.openai.com/v1'])(
        'requires an explicit Discovery endpoint on %s',
        async (apiBaseUrl) => {
          await expect(
            registry.create('openai:gpt-rosalind-discovery', {
              options: { config: { apiBaseUrl } },
            }),
          ).rejects.toThrow(
            'Select openai:responses:gpt-rosalind-discovery or openai:chat:gpt-rosalind-discovery',
          );
        },
      );

      it.each([
        ['chat', OpenAiChatCompletionProvider],
        ['responses', OpenAiResponsesProvider],
      ])('preserves explicit Discovery %s routing', async (endpoint, Provider) => {
        const provider = await registry.create(`openai:${endpoint}:gpt-rosalind-discovery`);
        expect(provider).toBeInstanceOf(Provider);
        expect(provider).toHaveProperty('modelName', 'gpt-rosalind-discovery');
      });

      it('preserves the Discovery shorthand on custom gateways', async () => {
        const provider = await registry.create('openai:gpt-rosalind-discovery', {
          options: { env: { OPENAI_API_BASE_URL: 'https://gateway.example/v1' } },
        });
        expect(provider).toBeInstanceOf(OpenAiChatCompletionProvider);
        expect(provider).toHaveProperty('modelName', 'gpt-rosalind-discovery');
      });

      it.each(['gpt-daybreak-blue-latest', 'gpt-daybreak-red-latest'])(
        'selects Responses only for native Daybreak shorthand %s',
        async (model) => {
          const native = await registry.create(`openai:${model}`, {
            options: { config: { apiBaseUrl: 'https://api.openai.com/v1' } },
          });
          expect(native).toBeInstanceOf(OpenAiResponsesProvider);
          expect(native).toHaveProperty('modelName', model);

          const gateway = await registry.create(`openai:${model}`, {
            options: { config: { apiBaseUrl: 'https://gateway.example/v1' } },
          });
          expect(gateway).toBeInstanceOf(OpenAiChatCompletionProvider);
          expect(gateway).toHaveProperty('modelName', model);

          for (const [endpoint, Provider] of [
            ['chat', OpenAiChatCompletionProvider],
            ['responses', OpenAiResponsesProvider],
          ] as const) {
            const explicit = await registry.create(`openai:${endpoint}:${model}`);
            expect(explicit).toBeInstanceOf(Provider);
            expect(explicit).toHaveProperty('modelName', model);
          }
        },
      );

      it.each([
        'gpt-daybreak-blue-latest-custom',
        'custom-gpt-daybreak-red-latest',
        'openai/gpt-daybreak-blue-latest',
      ])('preserves custom Daybreak-like shorthand %s', async (model) => {
        const provider = await registry.create(`openai:${model}`);
        expect(provider).toBeInstanceOf(OpenAiChatCompletionProvider);
        expect(provider).toHaveProperty('modelName', model);
      });

      it.each([
        ['chat', OpenAiChatCompletionProvider],
        ['responses', OpenAiResponsesProvider],
      ])('uses GPT-6 Sol when openai:%s omits a model', async (endpoint, Provider) => {
        const provider = await registry.create(`openai:${endpoint}`);

        expect(provider).toBeInstanceOf(Provider);
        expect(provider).toHaveProperty('modelName', 'gpt-6-sol');
      });

      it.each([
        'gpt-5.6',
        'gpt-5.6-sol',
        'gpt-5.6-terra',
        'gpt-5.6-luna',
        'gpt-5.6-2026-09-01',
        'gpt-5.6-sol-2026-09-01',
        'gpt-5.7',
        'gpt-5.10',
        'gpt-6',
        'gpt-6-astra',
        'gpt-6-sol',
        'gpt-6-luna',
        'gpt-6-astra-2026-09-01',
        'gpt-6.1',
        'gpt-6.1-sol',
        'gpt-6.1-sol-2026-09-29',
        'gpt-6.2-astra',
        'gpt-6.2-sol',
        'gpt-7-mini',
      ])('defaults bare %s to Responses', async (model) => {
        const provider = await registry.create(`openai:${model}`);

        expect(provider).toBeInstanceOf(OpenAiResponsesProvider);
        expect(provider).toHaveProperty('modelName', model);
        expect(provider.id()).toBe(`openai:${model}`);
      });

      it.each([
        'gpt-5.6',
        'gpt-5.6-luna',
        'gpt-6-astra',
        'gpt-6-sol',
        'gpt-6-luna',
        'gpt-6.1-sol',
        'gpt-6.2-astra',
        'gpt-6.2-sol',
        'gpt-7-mini',
      ])('honors the explicit Chat endpoint for %s', async (model) => {
        const provider = await registry.create(`openai:chat:${model}`);

        expect(provider).toBeInstanceOf(OpenAiChatCompletionProvider);
        expect(provider).toHaveProperty('modelName', model);
      });

      it.each([
        'gpt-35-turbo',
        'gpt-35-turbo-0125',
        'gpt-4.1',
        'gpt-5',
        'gpt-5.5',
        'gpt-5.5-2026-04-23',
        'gpt-5.6custom',
        'GPT-5.6',
        'custom-gpt-6-astra',
        'gpt-oss-120b',
      ])('preserves the Chat default for %s', async (model) => {
        const provider = await registry.create(`openai:${model}`);

        expect(provider).toBeInstanceOf(OpenAiChatCompletionProvider);
        expect(provider).toHaveProperty('modelName', model);
      });

      it('keeps earlier Responses-only models on Responses', async () => {
        const provider = await registry.create('openai:gpt-5.5-pro');

        expect(provider).toBeInstanceOf(OpenAiResponsesProvider);
        expect(provider).toHaveProperty('modelName', 'gpt-5.5-pro');
      });

      it.each([
        ['chat', OpenAiChatCompletionProvider],
        ['responses', OpenAiResponsesProvider],
      ])('honors openai:%s with config.model', async (endpoint, Provider) => {
        const provider = await registry.create(`openai:${endpoint}`, {
          options: { config: { model: 'gpt-5.6' } },
        });

        expect(provider).toBeInstanceOf(Provider);
        expect(provider).toHaveProperty('modelName', 'gpt-5.6');
      });

      it('preserves provider options when defaulting a gateway model to Responses', async () => {
        const options = {
          id: 'support-model',
          env: { GATEWAY_API_KEY: 'test-key' },
          config: {
            apiBaseUrl: 'https://gateway.example/v1',
            apiKeyEnvar: 'GATEWAY_API_KEY',
            reasoning: { effort: 'low' },
            max_output_tokens: 2048,
          },
        };
        const provider = await registry.create('openai:gpt-5.6', { options });

        expect(provider).toBeInstanceOf(OpenAiResponsesProvider);
        expect(provider.id()).toBe('support-model');
        expect(provider).toHaveProperty('modelName', 'gpt-5.6');
        expect(provider).toHaveProperty('env', options.env);
        expect(provider.config).toEqual(options.config);
      });
    });

    it('routes Codex Security provider IDs without treating them as OpenAI API models', async () => {
      const provider = await registry.create('openai:codex-security', {
        ...mockContext,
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
      const provider = await registry.create('openai:codex-security:gpt-5.6-sol', {
        ...mockContext,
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
      expect((provider as any).env).toEqual({
        OPENAI_API_KEY: 'context-key',
        CODEX_API_KEY: 'provider-key',
      });
    });

    it('fails fast for xAI embedding aliases since xAI has no public embeddings API', async () => {
      const factory = providerMap.find((f) => f.test('xai:embedding:v1'));
      expect(factory).toBeDefined();

      const embeddingAliases = [
        'xai:embedding:v1',
        'xai:embeddings:v1',
        'xai:embedding',
        'xai:embeddings',
      ];

      for (const alias of embeddingAliases) {
        await expect(factory!.create(alias, {}, mockContext)).rejects.toThrow(
          /xAI does not currently expose a public embeddings API/,
        );
      }
    });

    it('should handle python provider correctly', async () => {
      const factory = providerMap.find((f) => f.test('python:script.py'));
      expect(factory).toBeDefined();

      const provider = await factory!.create('python:script.py', mockProviderOptions, {
        ...mockContext,
        basePath: path.resolve(__dirname, '../fixtures'),
      });
      expect(provider).toBeDefined();
      expect(provider.id()).toBe('python:script.py:default');
    });

    it('should handle huggingface providers correctly', async () => {
      const factory = providerMap.find((f) => f.test('huggingface:text-generation:gpt2'));
      expect(factory).toBeDefined();

      const provider = await factory!.create(
        'huggingface:text-generation:gpt2',
        mockProviderOptions,
        mockContext,
      );
      expect(provider).toBeDefined();

      await expect(
        factory!.create('huggingface:invalid:gpt2', mockProviderOptions, mockContext),
      ).rejects.toThrow('Invalid Huggingface provider path');
    });

    it('should handle atlascloud providers correctly', async () => {
      const factory = providerMap.find((f) => f.test('atlascloud:deepseek-v3'));
      expect(factory).toBeDefined();

      const atlasOptions = {
        ...mockProviderOptions,
        id: undefined,
      };

      const provider = await factory!.create('atlascloud:deepseek-v3', atlasOptions, mockContext);
      expect(provider).toBeDefined();
      expect(provider.id()).toBe('atlascloud:deepseek-v3');
    });

    it.each(['llamaapi:vendor:model', 'llamaapi:chat:vendor:model'])(
      'routes %s uniquely to the Llama API provider',
      async (providerPath) => {
        const matchingFactories = providerMap.filter((factory) => factory.test(providerPath));
        expect(matchingFactories).toHaveLength(1);

        const provider = await matchingFactories[0].create(
          providerPath,
          { ...mockProviderOptions, id: undefined },
          mockContext,
        );

        expect(provider).toBeInstanceOf(LlamaApiProvider);
        expect(provider.id()).toBe('llamaapi:vendor:model');
      },
    );

    describe.each(['muse-spark-1.1', 'muse-spark-1.3', 'muse-spark-1.3-contributor'])(
      'Meta model %s',
      (modelName) => {
        it('defaults to Responses and preserves provider options', async () => {
          const factory = providerMap.find((f) => f.test(`meta:${modelName}`));
          expect(factory).toBeDefined();

          const metaOptions: ProviderOptions = {
            ...mockProviderOptions,
            id: undefined,
            config: { temperature: 0.42, apiKey: 'meta-test-key' },
          };
          const provider = await factory!.create(`meta:${modelName}`, metaOptions, mockContext);
          expect(provider.id()).toBe(`meta:responses:${modelName}`);
          expect((provider as any).config).toMatchObject({
            temperature: 0.42,
            apiKey: 'meta-test-key',
            apiBaseUrl: 'https://api.meta.ai/v1',
            apiKeyEnvar: 'MODEL_API_KEY',
          });
        });

        it.each(['chat', 'responses', 'messages'])('routes %s requests', async (surface) => {
          const id = `meta:${surface}:${modelName}`;
          const factory = providerMap.find((f) => f.test(id));
          expect(factory).toBeDefined();

          const provider = await factory!.create(
            id,
            { ...mockProviderOptions, id: undefined },
            mockContext,
          );
          expect(provider.id()).toBe(id);
        });
      },
    );

    it('keeps the default Meta model at muse-spark-1.1', async () => {
      const factory = providerMap.find((f) => f.test('meta:'));
      expect(factory).toBeDefined();

      const provider = await factory!.create(
        'meta:',
        { ...mockProviderOptions, id: undefined },
        mockContext,
      );
      expect(provider.id()).toBe('meta:responses:muse-spark-1.1');
    });

    it('rejects unsupported Meta API sub-types', async () => {
      const factory = providerMap.find((f) => f.test('meta:embedding:foo'));
      expect(factory).toBeDefined();

      await expect(
        factory!.create(
          'meta:embedding:foo',
          { ...mockProviderOptions, id: undefined },
          mockContext,
        ),
      ).rejects.toThrow(/does not expose/);
    });

    it('should handle moonshot providers correctly', async () => {
      const factory = providerMap.find((f) => f.test('moonshot:moonshot-v1-8k'));
      expect(factory).toBeDefined();

      const moonshotOptions: ProviderOptions = {
        ...mockProviderOptions,
        id: undefined,
        config: { temperature: 0.42, apiKey: 'moonshot-test-key' },
      };
      const provider = await factory!.create(
        'moonshot:moonshot-v1-8k',
        moonshotOptions,
        mockContext,
      );
      expect(provider).toBeDefined();
      expect(provider.id()).toBe('moonshot:moonshot-v1-8k');
      const config = (provider as any).config;
      expect(config.temperature).toBe(0.42);
      expect(config.apiKey).toBe('moonshot-test-key');
      expect(config.apiBaseUrl).toBe('https://api.moonshot.ai/v1');
      expect(config.apiKeyEnvar).toBe('MOONSHOT_API_KEY');
    });

    it('should pass Snowflake provider options without nesting the config', async () => {
      const factory = providerMap.find((factory) => factory.test('snowflake:mistral-large2'));
      expect(factory).toBeDefined();

      const provider = await factory!.create(
        'snowflake:mistral-large2',
        {
          config: {
            accountIdentifier: 'myorg-myaccount',
            apiBaseUrl: 'https://custom.snowflakecomputing.com',
            apiKey: 'snowflake-test-key',
          },
        },
        mockContext,
      );

      expect(provider.id()).toBe('snowflake:mistral-large2');
      expect(provider.config).toMatchObject({
        accountIdentifier: 'myorg-myaccount',
        apiBaseUrl: 'https://custom.snowflakecomputing.com',
        apiKey: 'snowflake-test-key',
      });
    });

    it('should route Moonshot chat prefixes and Kimi defaults correctly', async () => {
      const factory = providerMap.find((f) => f.test('moonshot:chat:kimi-k2.6'));
      expect(factory).toBeDefined();

      const chatProvider = await factory!.create(
        'moonshot:chat:kimi-k2.6',
        { ...mockProviderOptions, id: undefined },
        mockContext,
      );
      const defaultProvider = await factory!.create(
        'moonshot:',
        { ...mockProviderOptions, id: undefined },
        mockContext,
      );

      expect(chatProvider.id()).toBe('moonshot:kimi-k2.6');
      expect(defaultProvider.id()).toBe('moonshot:kimi-k3');
      const { body } = await (chatProvider as any).getOpenAiBody('Hello');
      expect(body.temperature).toBeUndefined();
      expect(body.max_tokens).toBeUndefined();
    });

    it('should handle http/websocket providers correctly', async () => {
      const httpProvider = await registry.create('http://example.com', {
        options: {
          config: {
            url: 'http://example.com',
            body: { prompt: '{{input}}' },
          },
        },
      });
      expect(httpProvider.id()).toBe('http://example.com');

      const wsProvider = await registry.create('ws://example.com', {
        options: {
          config: {
            url: 'ws://example.com',
            messageTemplate: '{"message": "{{input}}"}',
            body: { prompt: '{{input}}' },
          },
        },
      });
      expect(wsProvider.id()).toBe('ws://example.com');
    });

    it('should handle n8n providers correctly', async () => {
      const n8nOptions = {
        ...mockProviderOptions,
        id: undefined,
      };

      const factory = providerMap.find((f) => f.test('n8n:https://example.com/webhook/agent'));
      expect(factory).toBeDefined();
      expect(factory).toBe(providerMap.find((f) => f.test('n8n')));

      const providerFromPath = await factory!.create(
        'n8n:https://example.com/webhook/agent',
        n8nOptions,
        mockContext,
      );
      expect(providerFromPath.id()).toMatch(/^n8n:webhook:[a-f0-9]{12}$/);

      const providerFromConfig = await factory!.create(
        'n8n',
        {
          ...n8nOptions,
          config: { url: 'https://example.com/webhook/config-agent' },
        },
        mockContext,
      );
      expect(providerFromConfig.id()).toMatch(/^n8n:webhook:[a-f0-9]{12}$/);

      await expect(factory!.create('n8n', n8nOptions, mockContext)).rejects.toThrow(
        'n8n provider requires a webhook URL',
      );
      expect(isFoundationModelProvider('n8n:https://example.com/webhook/agent')).toBe(false);
    });

    it('dispatches a representative redteam path through getProviderFactories', async () => {
      // Exhaustive per-factory coverage lives in test/redteam/providers/registry.test.ts.
      // This test only smoke-tests the getProviderFactories → redteam family
      // → factory.test → factory.create chain so a regression at the registry
      // boundary (e.g. the family is wired up but never loaded) fails here.
      const path = 'promptfoo:redteam:crescendo';
      const factory = (await getProviderFactories(path)).find((f) => f.test(path));
      expect(factory).toBeDefined();

      const redteamConfig = {
        ...mockProviderOptions,
        config: {
          ...mockProviderOptions.config,
          injectVar: 'test',
          maxTurns: 3,
          maxBacktracks: 2,
          redteamProvider: 'test-provider',
        },
      };

      const provider = await factory!.create(path, redteamConfig, mockContext);
      expect(provider.id()).toBe(path);
    });

    it.each([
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
      ['anthropic:claude-2.1:custom', 'AnthropicCompletionProvider', 'claude-2.1:custom'],
      ['fal:image:fal-ai/flux:v2', 'FalImageGenerationProvider', 'fal-ai/flux:v2'],
    ])('preserves the model suffix and provider type for %s', async (path, type, modelName) => {
      const provider = await loadApiProvider(path, { options: { config: { apiKey: 'test-key' } } });
      expect(provider.constructor.name).toBe(type);
      expect(provider).toHaveProperty('modelName', modelName);
      expect(provider.id()).toContain(modelName);
    });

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

    it('should handle anthropic providers correctly', async () => {
      const factory = providerMap.find((f) => f.test('anthropic:messages:claude-3'));
      expect(factory).toBeDefined();

      // Create a version of options without ID for Anthropic tests
      const anthropicOptions = {
        ...mockProviderOptions,
        id: undefined,
      };

      // Test traditional format with messages
      const messagesProvider = await factory!.create(
        'anthropic:messages:claude-3-7-sonnet-20250219',
        anthropicOptions,
        mockContext,
      );
      expect(messagesProvider).toBeDefined();
      expect(messagesProvider.id()).toBe('anthropic:claude-3-7-sonnet-20250219');

      // Test traditional format with completion
      const completionProvider = await factory!.create(
        'anthropic:completion:claude-2',
        anthropicOptions,
        mockContext,
      );
      expect(completionProvider).toBeDefined();

      expect(completionProvider.id()).toBe('anthropic:claude-2');

      const shorthandProvider = await factory!.create(
        'anthropic:claude-3-5-sonnet-20241022',
        anthropicOptions,
        mockContext,
      );
      expect(shorthandProvider).toBeDefined();
      expect(shorthandProvider.id()).toBe('anthropic:claude-3-5-sonnet-20241022');

      for (const model of [
        'claude-fable-5',
        'claude-mythos-5',
        'claude-fable-5-2',
        'claude-mythos-5-2',
        'claude-fable-5-1',
        'claude-mythos-5-1',
        'claude-opus-5',
        'claude-sonnet-5',
      ]) {
        const shorthandModelProvider = await factory!.create(
          `anthropic:${model}`,
          anthropicOptions,
          mockContext,
        );
        expect(shorthandModelProvider.id()).toBe(`anthropic:${model}`);
      }

      for (const model of [
        'claude-opus-4-6-latest',
        'claude-sonnet-4-6-latest',
        'claude-opus-4-5-latest',
        'claude-sonnet-4-5-latest',
        'claude-haiku-4-5-latest',
        'claude-opus-4-latest',
        'claude-sonnet-4-latest',
      ]) {
        const compatibilityProvider = await factory!.create(
          `anthropic:${model}`,
          anthropicOptions,
          mockContext,
        );
        expect(compatibilityProvider.id()).toBe(`anthropic:${model}`);
      }

      // Test error case with invalid model type
      await expect(
        factory!.create('anthropic:invalid:model', mockProviderOptions, mockContext),
      ).rejects.toThrow('Unknown Anthropic model type or model name');

      // Test error case with invalid model name
      await expect(
        factory!.create('anthropic:non-existent-model', mockProviderOptions, mockContext),
      ).rejects.toThrow('Unknown Anthropic model type or model name');
    });

    it('resolves the anthropic shorthand for models not yet in the catalog', async () => {
      // The shorthand used to require an exact ANTHROPIC_MODELS entry, so every new Claude
      // release broke `anthropic:<model>` until promptfoo shipped a catalog update — while
      // `anthropic:messages:<model>` worked fine for the same id.
      const factory = providerMap.find((f) => f.test('anthropic:claude-haiku-5'));
      const options = { ...mockProviderOptions, id: undefined };
      for (const model of ['claude-haiku-5', 'claude-some-future-model-9']) {
        const provider = await factory!.create(`anthropic:${model}`, options, mockContext);
        expect(provider.id()).toBe(`anthropic:${model}`);
      }
    });

    it('still rejects an anthropic shorthand that is not shaped like a Claude id', async () => {
      // The shape check is what keeps a typo failing at config load rather than as a
      // request-time 404.
      const factory = providerMap.find((f) => f.test('anthropic:sonnet-5'));
      for (const bad of ['sonnet-5', 'gpt-4', 'claude']) {
        await expect(
          factory!.create(`anthropic:${bad}`, mockProviderOptions, mockContext),
        ).rejects.toThrow('Unknown Anthropic model type or model name');
      }
    });

    it('should handle azure providers correctly', async () => {
      const factory = providerMap.find((f) => f.test('azure:chat:gpt-4'));
      expect(factory).toBeDefined();

      const chatProvider = await factory!.create(
        'azure:chat:gpt-4',
        mockProviderOptions,
        mockContext,
      );
      expect(chatProvider).toBeDefined();

      const assistantProvider = await factory!.create(
        'azure:assistant:asst_123',
        mockProviderOptions,
        mockContext,
      );
      expect(assistantProvider).toBeDefined();

      const embeddingProvider = await factory!.create(
        'azure:embedding',
        mockProviderOptions,
        mockContext,
      );
      expect(embeddingProvider).toBeDefined();

      const completionProvider = await factory!.create(
        'azure:completion:davinci',
        mockProviderOptions,
        mockContext,
      );
      expect(completionProvider).toBeDefined();

      const realtimeProvider = await factory!.create(
        'azure:realtime:gpt-realtime-1.5-2026-02-23',
        mockProviderOptions,
        mockContext,
      );
      expect(realtimeProvider).toBeDefined();
      await expect(
        factory!.create('azure:realtime:gpt-realtime-whisper', mockProviderOptions, mockContext),
      ).rejects.toThrow(/transcription-only/);
      await expect(
        factory!.create('azure:realtime:gpt-realtime-translate', mockProviderOptions, mockContext),
      ).rejects.toThrow(/translation-only/);
      for (const deploymentName of ['gpt-transcribe', 'gpt-live-transcribe']) {
        const provider = await factory!.create(
          `azure:realtime:${deploymentName}`,
          mockProviderOptions,
          mockContext,
        );
        expect(provider).toBeDefined();
      }

      const imageProvider = await factory!.create(
        'azure:image:mai-image-2-5',
        mockProviderOptions,
        mockContext,
      );
      expect(imageProvider).toBeDefined();
      expect(imageProvider.toString()).toBe('[Azure Image Provider mai-image-2-5]');

      await expect(
        factory!.create('azure:image', mockProviderOptions, mockContext),
      ).rejects.toThrow(/Azure image provider requires a deployment name/);
      await expect(
        factory!.create('azure:image:', mockProviderOptions, mockContext),
      ).rejects.toThrow(/Azure image provider requires a deployment name/);

      // Model types without a default deployment must name one in the path. Cover both
      // the missing (`azure:chat`) and empty (`azure:chat:`) third-segment variants.
      for (const prefix of ['azure:chat', 'azure:completion', 'azure:realtime']) {
        await expect(factory!.create(prefix, mockProviderOptions, mockContext)).rejects.toThrow(
          /requires a deployment name/,
        );
        await expect(
          factory!.create(`${prefix}:`, mockProviderOptions, mockContext),
        ).rejects.toThrow(/requires a deployment name/);
      }
      await expect(
        factory!.create('azure:assistant', mockProviderOptions, mockContext),
      ).rejects.toThrow(/Azure assistant provider requires an assistant ID/);
      await expect(
        factory!.create('azure:assistant:', mockProviderOptions, mockContext),
      ).rejects.toThrow(/Azure assistant provider requires an assistant ID/);
      await expect(
        factory!.create('azure:foundry-agent', mockProviderOptions, mockContext),
      ).rejects.toThrow(/Azure foundry-agent provider requires an agent ID/);
      await expect(
        factory!.create('azure:foundry-agent:', mockProviderOptions, mockContext),
      ).rejects.toThrow(/Azure foundry-agent provider requires an agent ID/);

      // Types with sensible defaults must still resolve without a deployment segment.
      expect(
        await factory!.create('azure:embedding', mockProviderOptions, mockContext),
      ).toBeDefined();
      expect(
        await factory!.create('azure:responses', mockProviderOptions, mockContext),
      ).toBeDefined();
      expect(await factory!.create('azure:video', mockProviderOptions, mockContext)).toBeDefined();

      // MAI image models are Foundry-only; the Azure OpenAI prefix must reject them.
      await expect(
        factory!.create('azureopenai:image:mai-image-2-5', mockProviderOptions, mockContext),
      ).rejects.toThrow(/azureopenai:image is not supported/);

      await expect(
        factory!.create('azure:invalid:model', mockProviderOptions, mockContext),
      ).rejects.toThrow('Unknown Azure model type');
    });

    it('should handle azure:moderation and reject azureopenai:moderation', async () => {
      const factory = providerMap.find((f) => f.test('azure:moderation'));
      expect(factory).toBeDefined();

      // Both prefixes should resolve to the same factory
      const azureOpenAiFactory = providerMap.find((f) => f.test('azureopenai:moderation'));
      expect(azureOpenAiFactory).toBe(factory);

      const moderationProvider = (await factory!.create(
        'azure:moderation',
        mockProviderOptions,
        mockContext,
      )) as any;
      expect(moderationProvider).toBeDefined();
      expect(moderationProvider.modelName).toBe('text-content-safety');

      const moderationWithModel = (await factory!.create(
        'azure:moderation:text-content-safety',
        mockProviderOptions,
        mockContext,
      )) as any;
      expect(moderationWithModel).toBeDefined();
      expect(moderationWithModel.modelName).toBe('text-content-safety');

      // config.deploymentName fallback with valid model
      const moderationFromConfig = (await factory!.create(
        'azure:moderation',
        {
          ...mockProviderOptions,
          config: { deploymentName: 'text-content-safety' },
        },
        mockContext,
      )) as any;
      expect(moderationFromConfig.modelName).toBe('text-content-safety');

      await expect(
        factory!.create('azureopenai:moderation', mockProviderOptions, mockContext),
      ).rejects.toThrow('Azure OpenAI does not support moderation');

      // Unknown model names should be rejected
      await expect(
        factory!.create('azure:moderation:typo-model', mockProviderOptions, mockContext),
      ).rejects.toThrow('Unknown Azure moderation model: typo-model');
    });

    it.each([
      ['openai:gpt-4.1', 'OpenAiChatCompletionProvider', 'gpt-4.1'],
      ['openai:gpt-5.2-pro', 'OpenAiResponsesProvider', 'gpt-5.2-pro'],
    ])(
      'validates the route model for bare provider %s when config.model is ignored',
      async (providerPath, expectedProvider, expectedModel) => {
        const factory = providerMap.find((f) => f.test(providerPath));
        expect(factory).toBeDefined();

        const provider = await factory!.create(
          providerPath,
          {
            ...mockProviderOptions,
            config: { ...mockProviderOptions.config, model: 'gpt-transcribe' },
          },
          mockContext,
        );

        expect(provider.constructor.name).toBe(expectedProvider);
        expect((provider as { modelName?: string }).modelName).toBe(expectedModel);
      },
    );

    it.each([
      ['openai:gpt-4.1', 'gpt-4.1', OpenAiChatCompletionProvider.OPENAI_CHAT_MODEL_NAMES],
      ['openai:gpt-4o-mini-tts', 'gpt-4o-mini-tts', OpenAiTtsProvider.OPENAI_TTS_MODEL_NAMES],
    ])(
      'validates the passthrough model sent by bare catalog provider %s',
      async (providerPath, registeredModel, registeredModels) => {
        expect(registeredModels).toContain(registeredModel);
        const factory = providerMap.find((f) => f.test(providerPath));
        expect(factory).toBeDefined();

        await expect(
          factory!.create(
            providerPath,
            {
              ...mockProviderOptions,
              config: {
                ...mockProviderOptions.config,
                passthrough: { model: 'gpt-5.3-codex-spark' },
              },
            },
            mockContext,
          ),
        ).rejects.toThrow('only available through openai:codex-sdk');
      },
    );

    it('routes transcription-only OpenAI models without falling back to chat', async () => {
      const factory = providerMap.find((f) => f.test('openai:gpt-transcribe'));
      expect(factory).toBeDefined();

      const provider = await factory!.create(
        'openai:gpt-transcribe',
        mockProviderOptions,
        mockContext,
      );
      expect(provider.constructor.name).toBe('OpenAiTranscriptionProvider');
      expect((provider as { modelName?: string }).modelName).toBe('gpt-transcribe');

      const incompatibleModelTypes = [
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
      ];
      for (const modelType of incompatibleModelTypes) {
        await expect(
          factory!.create(`openai:${modelType}:gpt-transcribe`, mockProviderOptions, mockContext),
        ).rejects.toThrow(/transcription-only.*openai:transcription:gpt-transcribe/i);
      }

      for (const modelType of ['codex-app-server', 'codex-desktop', 'codex-sdk', 'codex']) {
        for (const transcriptionModel of ['gpt-transcribe', 'gpt-live-transcribe']) {
          const expectedError =
            transcriptionModel === 'gpt-transcribe'
              ? /transcription-only.*openai:transcription:gpt-transcribe/i
              : /Realtime transcription sessions.*not yet supported/i;
          await expect(
            factory!.create(
              `openai:${modelType}:${transcriptionModel}`,
              {
                ...mockProviderOptions,
                config: {
                  ...mockProviderOptions.config,
                  model_provider: 'openai',
                  base_url: 'https://api.openai.com/v1',
                },
              },
              mockContext,
            ),
          ).rejects.toThrow(expectedError);
          await expect(
            factory!.create(
              `openai:${modelType}`,
              {
                ...mockProviderOptions,
                config: {
                  ...mockProviderOptions.config,
                  model: transcriptionModel,
                  model_provider: 'openai',
                  base_url: 'https://api.openai.com/v1',
                },
              },
              mockContext,
            ),
          ).rejects.toThrow(expectedError);
        }
      }

      const codexProvider = await factory!.create(
        'openai:codex-sdk:gpt-5.3-codex-spark',
        {
          ...mockProviderOptions,
          config: { ...mockProviderOptions.config, model: 'gpt-transcribe' },
        },
        mockContext,
      );
      expect((codexProvider as { config?: { model?: string } }).config?.model).toBe(
        'gpt-5.3-codex-spark',
      );

      const passthroughModelTypes = [
        'chat',
        'responses',
        'completion',
        'embedding',
        'embeddings',
        'tts',
        'speech',
      ];
      for (const modelType of passthroughModelTypes) {
        for (const passthroughModel of ['gpt-transcribe', 'gpt-live-transcribe']) {
          const expectedError =
            passthroughModel === 'gpt-transcribe'
              ? /transcription-only.*openai:transcription:gpt-transcribe/i
              : /Realtime transcription sessions.*not yet supported/i;
          await expect(
            factory!.create(
              `openai:${modelType}:gpt-4.1`,
              {
                ...mockProviderOptions,
                config: { ...mockProviderOptions.config, passthrough: { model: passthroughModel } },
              },
              mockContext,
            ),
          ).rejects.toThrow(expectedError);
        }
      }

      const explicitChatProvider = (await factory!.create(
        'openai:chat:gpt-4.1',
        {
          ...mockProviderOptions,
          config: { ...mockProviderOptions.config, model: 'gpt-transcribe' },
        },
        mockContext,
      )) as any;
      expect(explicitChatProvider.modelName).toBe('gpt-4.1');

      const activePassthroughProvider = (await factory!.create(
        'openai:chat:gpt-5-chat-latest',
        {
          ...mockProviderOptions,
          config: {
            ...mockProviderOptions.config,
            passthrough: { model: 'gpt-5.6' },
          },
        },
        mockContext,
      )) as any;
      expect((await activePassthroughProvider.getOpenAiBody('hello')).body.model).toBe('gpt-5.6');

      const promptOverrideProvider = (await factory!.create(
        'openai:chat:gpt-4.1',
        mockProviderOptions,
        mockContext,
      )) as any;
      await expect(
        promptOverrideProvider.getOpenAiBody('hello', {
          prompt: { config: { passthrough: { model: 'openai/gpt-transcribe' } } },
        }),
      ).rejects.toThrow(/transcription-only.*openai:transcription:gpt-transcribe/i);

      const explicitTranscriptionProvider = await factory!.create(
        'openai:transcription:gpt-transcribe',
        mockProviderOptions,
        mockContext,
      );
      expect(explicitTranscriptionProvider.constructor.name).toBe('OpenAiTranscriptionProvider');
      expect((explicitTranscriptionProvider as { modelName?: string }).modelName).toBe(
        'gpt-transcribe',
      );

      for (const path of [
        'openai:gpt-live-transcribe',
        'openai:transcription:gpt-live-transcribe',
        ...incompatibleModelTypes.map((modelType) => `openai:${modelType}:gpt-live-transcribe`),
      ]) {
        await expect(factory!.create(path, mockProviderOptions, mockContext)).rejects.toThrow(
          /Realtime transcription sessions.*not yet supported/i,
        );
      }
    });

    it.each([
      ['openai/gpt-realtime-mini-2025-10-06', 'OpenAiRealtimeProvider'],
      ['github/openai/text-moderation-stable', 'OpenAiModerationProvider'],
      ['vendor/o3-deep-research', 'OpenAiResponsesProvider'],
    ])('preserves the historical endpoint and wire ID for %s', async (model, className) => {
      const providerPath = `openai:${model}`;
      const factory = providerMap.find((candidate) => candidate.test(providerPath));
      const provider = await factory!.create(
        providerPath,
        {
          ...mockProviderOptions,
          config: { apiKey: 'test-key', apiBaseUrl: 'https://gateway.example/v1' },
        },
        mockContext,
      );
      expect(provider.constructor.name).toBe(className);
      expect(provider).toHaveProperty('modelName', model);
      expect(provider.id()).toBe(mockProviderOptions.id);
    });

    const codexRoutes = ['codex-sdk', 'codex', 'codex-app-server', 'codex-desktop'];
    const customCodexBackends = [
      { backend: 'base_url', config: { base_url: 'https://gateway.example/v1' } },
      { backend: 'model_provider', config: { model_provider: 'tenant' } },
      { backend: 'raw provider', config: { cli_config: { model_provider: 'tenant' } } },
      {
        backend: 'raw OpenAI base URL',
        config: { cli_config: { openai_base_url: 'https://gateway.example/v1' } },
      },
      {
        backend: 'first-class custom provider',
        config: { model_provider: 'tenant', cli_config: { model_provider: 'openai' } },
      },
    ];

    it.each(
      codexRoutes.flatMap((route) =>
        customCodexBackends.flatMap((backend) =>
          ['vendor/gpt-transcribe', 'vendor/gpt-live-transcribe'].map((model) => ({
            route,
            ...backend,
            model,
          })),
        ),
      ),
    )('preserves opaque $model on $route with $backend', async ({ route, config, model }) => {
      const factory = providerMap.find((candidate) => candidate.test(`openai:${route}`));
      for (const inline of [true, false]) {
        const provider = await factory!.create(
          `openai:${route}${inline ? `:${model}` : ''}`,
          {
            ...mockProviderOptions,
            config: { ...mockProviderOptions.config, ...config, ...(!inline && { model }) },
          },
          mockContext,
        );

        expect(provider).toHaveProperty('config.model', model);
        expect(provider.id()).toBe(mockProviderOptions.id);
      }
    });

    it.each(
      codexRoutes.flatMap((route) =>
        [
          { backend: 'implicit Codex configuration', config: {} },
          { backend: 'only native URL', config: { base_url: 'https://api.openai.com/v1' } },
          { backend: 'only native provider', config: { model_provider: 'openai' } },
          {
            backend: 'only raw native URL',
            config: { cli_config: { openai_base_url: 'https://api.openai.com/v1' } },
          },
          {
            backend: 'only raw native provider',
            config: { cli_config: { model_provider: 'openai' } },
          },
        ].flatMap((backend) =>
          ['gpt-transcribe', 'vendor/gpt-live-transcribe'].map((model) => ({
            route,
            ...backend,
            model,
          })),
        ),
      ),
    )(
      'defers $model on $route with $backend to Codex configuration',
      async ({ route, config, model }) => {
        const factory = providerMap.find((candidate) => candidate.test(`openai:${route}`));
        for (const inline of [true, false]) {
          const provider = await factory!.create(
            `openai:${route}${inline ? `:${model}` : ''}`,
            {
              ...mockProviderOptions,
              config: { ...mockProviderOptions.config, ...config, ...(!inline && { model }) },
            },
            mockContext,
          );
          expect(provider).toHaveProperty('config.model', model);
        }
      },
    );

    it.each(
      codexRoutes.flatMap((route) =>
        [
          {
            backend: 'explicit OpenAI host and provider',
            config: { base_url: 'https://api.openai.com/v1', model_provider: 'openai' },
          },
          {
            backend: 'raw OpenAI host and provider',
            config: {
              cli_config: {
                openai_base_url: 'https://api.openai.com/v1',
                model_provider: 'openai',
              },
            },
          },
          {
            backend: 'first-class native provider',
            config: {
              model_provider: 'openai',
              base_url: 'https://api.openai.com/v1',
              cli_config: { model_provider: 'tenant' },
            },
          },
          {
            backend: 'first-class native URL',
            config: {
              model_provider: 'openai',
              base_url: 'https://api.openai.com/v1',
              cli_config: { openai_base_url: 'https://gateway.example/v1' },
            },
          },
        ].map((backend) => ({ route, ...backend })),
      ),
    )('keeps native model rejection on $route with $backend', async ({ route, config }) => {
      const factory = providerMap.find((candidate) => candidate.test(`openai:${route}`));
      await expect(
        factory!.create(
          `openai:${route}:gpt-transcribe`,
          { ...mockProviderOptions, config: { ...mockProviderOptions.config, ...config } },
          mockContext,
        ),
      ).rejects.toThrow(/transcription-only/);
    });

    it.each(['gpt-transcribe', 'vendor/gpt-transcribe', 'vendor/gpt-live-transcribe'])(
      'keeps an explicit custom endpoint ahead of a native environment host for %s',
      async (customModel) => {
        const providerPath = `openai:chat:${customModel}`;
        const factory = providerMap.find((candidate) => candidate.test(providerPath));
        expect(factory).toBeDefined();

        const customProvider = await factory!.create(
          providerPath,
          {
            ...mockProviderOptions,
            env: { OPENAI_API_HOST: 'api.openai.com' },
            config: {
              ...mockProviderOptions.config,
              apiBaseUrl: 'https://gateway.example/v1',
            },
          },
          mockContext,
        );

        expect((customProvider as { modelName?: string }).modelName).toBe(customModel);
        expect((customProvider as OpenAiChatCompletionProvider).getApiUrl()).toBe(
          'https://gateway.example/v1',
        );
        expect(
          (await (customProvider as OpenAiChatCompletionProvider).getOpenAiBody('hello')).body
            .model,
        ).toBe(customModel);
      },
    );

    it('should handle bedrock providers correctly', async () => {
      const factories = await getProviderFactories('bedrock:completion:anthropic.claude-v2');
      const factory = factories.find((f) => f.test('bedrock:completion:anthropic.claude-v2'));
      expect(factory).toBeDefined();

      const completionProvider = await factory!.create(
        'bedrock:completion:anthropic.claude-v2',
        mockProviderOptions,
        mockContext,
      );
      expect(completionProvider.constructor.name).toBe('AwsBedrockCompletionProvider');

      // Both the plural and singular aliases must resolve to the embedding
      // provider; a reroute to the completion provider is a user-visible break
      // because embeddings expose a different callApi contract.
      for (const embeddingAlias of ['embedding', 'embeddings']) {
        const embeddingProvider = await factory!.create(
          `bedrock:${embeddingAlias}:amazon.titan-embed-text-v1`,
          mockProviderOptions,
          mockContext,
        );
        expect(embeddingProvider.constructor.name).toBe('AwsBedrockEmbeddingProvider');
      }

      // Test backwards compatibility: a bare `bedrock:<model>` still resolves to
      // the completion provider.
      const legacyProvider = await factory!.create(
        'bedrock:anthropic.claude-v2',
        mockProviderOptions,
        mockContext,
      );
      expect(legacyProvider.constructor.name).toBe('AwsBedrockCompletionProvider');
    });

    it('should handle bedrock converse providers correctly', async () => {
      // Uses a model AWS still serves: the converse route now rejects retired ids, and the
      // previous fixture (`anthropic.claude-v2`) is one of them.
      const path = 'bedrock:converse:anthropic.claude-sonnet-4-6';
      const factories = await getProviderFactories(path);
      const factory = factories.find((f) => f.test(path));
      expect(factory).toBeDefined();

      const provider = await factory!.create(path, mockProviderOptions, mockContext);
      expect(provider.constructor.name).toBe('AwsBedrockConverseProvider');
    });

    it('should handle bedrock mantle chat providers correctly', async () => {
      const path = 'bedrock:mantle:zai.glm-4.6';
      const factories = await getProviderFactories(path);
      const factory = factories.find((f) => f.test(path));
      expect(factory).toBeDefined();

      const provider = await factory!.create(
        path,
        { ...mockProviderOptions, config: { apiKey: 'bedrock-key' } },
        mockContext,
      );
      expect(provider.constructor.name).toBe('BedrockMantleChatProvider');
    });

    it('should handle explicit bedrock Responses providers correctly', async () => {
      const path = 'bedrock:responses:openai.gpt-oss-120b';
      const factories = await getProviderFactories(path);
      const factory = factories.find((f) => f.test(path));
      expect(factory).toBeDefined();

      const provider = await factory!.create(
        path,
        {
          ...mockProviderOptions,
          id: undefined,
          config: { apiKey: 'bedrock-key', region: 'us-east-1' },
        },
        mockContext,
      );
      expect(provider.constructor.name).toBe('BedrockGptOssResponsesProvider');
      expect(provider.id()).toBe(path);
    });

    it('should handle bedrock-agent providers correctly', async () => {
      const factories = await getProviderFactories('bedrock-agent:agent-id');
      const factory = factories.find((f) => f.test('bedrock-agent:agent-id'));
      expect(factory).toBeDefined();

      const provider = await factory!.create('bedrock-agent:agent-id', { config: {} }, mockContext);
      expect(provider.constructor.name).toBe('AwsBedrockAgentsProvider');
      expect(provider.id()).toBe('bedrock-agent:agent-id');
    });

    it('should handle bedrock agents providers correctly', async () => {
      const factories = await getProviderFactories('bedrock:agents:agent-id');
      const factory = factories.find((f) => f.test('bedrock:agents:agent-id'));
      expect(factory).toBeDefined();

      const provider = await factory!.create(
        'bedrock:agents:agent-id',
        { config: {} },
        mockContext,
      );
      expect(provider.constructor.name).toBe('AwsBedrockAgentsProvider');
      expect(provider.id()).toBe('bedrock-agent:agent-id');
    });

    it('should handle bedrock knowledge base providers correctly', async () => {
      const factories = await getProviderFactories('bedrock:kb:amazon.titan-text-express-v1');
      const factory = factories.find((f) => f.test('bedrock:kb:amazon.titan-text-express-v1'));
      expect(factory).toBeDefined();

      const provider = await factory!.create(
        'bedrock:kb:amazon.titan-text-express-v1',
        { config: { knowledgeBaseId: 'knowledge-base-id' } },
        mockContext,
      );
      expect(provider.constructor.name).toBe('AwsBedrockKnowledgeBaseProvider');
      expect(provider.id()).toBe('bedrock:kb:knowledge-base-id');
    });

    it.each([
      ['bedrock:nova-sonic', 'amazon.nova-sonic-v1:0'],
      ['bedrock:nova-sonic:', 'amazon.nova-sonic-v1:0'],
      ['bedrock:amazon.nova-sonic-v1:0', 'amazon.nova-sonic-v1:0'],
      ['bedrock:nova-sonic:amazon.nova-sonic-v1:0', 'amazon.nova-sonic-v1:0'],
      ['bedrock:nova-2-5-sonic', 'amazon.nova-2-5-sonic'],
      ['bedrock:nova-2-5-sonic:', 'amazon.nova-2-5-sonic'],
      ['bedrock:amazon.nova-2-5-sonic', 'amazon.nova-2-5-sonic'],
      ['bedrock:nova-2-5-sonic:amazon.nova-2-5-sonic', 'amazon.nova-2-5-sonic'],
      ['bedrock:nova-2-sonic', 'amazon.nova-2-sonic-v1:0'],
      ['bedrock:nova-2-sonic:', 'amazon.nova-2-sonic-v1:0'],
      ['bedrock:amazon.nova-2-sonic-v1:0', 'amazon.nova-2-sonic-v1:0'],
      ['bedrock:nova-2-sonic:amazon.nova-2-sonic-v1:0', 'amazon.nova-2-sonic-v1:0'],
    ])('should route %s through the Nova Sonic bidirectional provider', async (path, modelName) => {
      const factories = await getProviderFactories(path);
      const factory = factories.find((f) => f.test(path));
      expect(factory).toBeDefined();

      const provider = await factory!.create(path, { config: {} }, mockContext);
      expect(provider.constructor.name).toBe('NovaSonicProvider');
      expect(provider).toHaveProperty('modelName', modelName);
    });

    it.each([
      ['bedrock:completion:amazon.nova-2-5-sonic', 'InvokeModelWithBidirectionalStream'],
      ['bedrock:converse:amazon.nova-2-5-sonic', 'InvokeModelWithBidirectionalStream'],
      ['bedrock:us.amazon.nova-2-5-sonic', 'does not support geo inference IDs'],
      ['bedrock:nova-2-5-sonic:amazon.nova-2-sonic-v1:0', 'does not match provider subtype'],
      ['bedrock:completion:amazon.nova-2-sonic-v1:0', 'InvokeModelWithBidirectionalStream'],
      ['bedrock:converse:amazon.nova-2-sonic-v1:0', 'InvokeModelWithBidirectionalStream'],
      ['bedrock:us.amazon.nova-sonic-v1:0', 'does not support geo inference IDs'],
      ['bedrock:us.amazon.nova-2-sonic-v1:0', 'does not support geo inference IDs'],
      ['bedrock:nova-sonic:amazon.nova-2-sonic-v1:0', 'does not match provider subtype'],
      ['bedrock:nova-2-sonic:amazon.nova-sonic-v1:0', 'does not match provider subtype'],
      ['bedrock:nova-sonic:amazon.nova-sonic-v2:0', 'unsupported Nova Sonic model ID'],
      ['bedrock:nova-2-sonic:amazon.nova-2-sonic-v2:0', 'unsupported Nova Sonic model ID'],
    ])('should reject unsupported Nova 2 Sonic route %s', async (path, error) => {
      const factories = await getProviderFactories(path);
      const factory = factories.find((f) => f.test(path));

      await expect(factory!.create(path, { config: {} }, mockContext)).rejects.toThrow(error);
    });

    it.each([
      ['sagemaker:embedding:endpoint-name', 'SageMakerEmbeddingProvider', {}, undefined],
      ['sagemaker:embeddings:endpoint-name', 'SageMakerEmbeddingProvider', {}, undefined],
      ['sagemaker:endpoint-name', 'SageMakerCompletionProvider', { modelType: 'custom' }, 'custom'],
      ['sagemaker:jumpstart:endpoint-name', 'SageMakerCompletionProvider', {}, 'jumpstart'],
      ['sagemaker:openai:endpoint-name', 'SageMakerCompletionProvider', {}, 'openai'],
      // An explicit model type wins over an endpoint name containing 'jumpstart'. This
      // previously resolved to 'jumpstart', silently discarding what the user asked for.
      ['sagemaker:custom:my-jumpstart-endpoint', 'SageMakerCompletionProvider', {}, 'custom'],
      [
        'sagemaker:huggingface:my-jumpstart-endpoint',
        'SageMakerCompletionProvider',
        {},
        'huggingface',
      ],
      ['sagemaker:jumpstart:my-jumpstart-endpoint', 'SageMakerCompletionProvider', {}, 'jumpstart'],
    ])(
      'should handle %s providers correctly',
      async (path, expectedProviderName, config, expectedModelType) => {
        const factories = await getProviderFactories(path);
        const factory = factories.find((f) => f.test(path));
        expect(factory).toBeDefined();

        const provider = await factory!.create(path, { config }, mockContext);
        expect(provider.constructor.name).toBe(expectedProviderName);
        if (expectedModelType) {
          expect(provider).toHaveProperty('modelType', expectedModelType);
        }
      },
    );

    it.each([
      [
        'mistral:mistral-large-latest',
        'MistralChatCompletionProvider',
        'mistral:mistral-large-latest',
      ],
      ['mistral:embedding', 'MistralEmbeddingProvider', 'mistral:embedding:mistral-embed'],
      [
        'mistral:embeddings:mistral-embed',
        'MistralEmbeddingProvider',
        'mistral:embedding:mistral-embed',
      ],
      [
        'mistral:embedding:codestral-embed',
        'MistralEmbeddingProvider',
        'mistral:embedding:codestral-embed',
      ],
    ])('should route %s correctly', async (path, expectedProviderName, expectedId) => {
      const factories = await getProviderFactories(path);
      const factory = factories.find((f) => f.test(path));
      expect(factory).toBeDefined();

      const provider = await factory!.create(path, { config: {} }, mockContext);
      expect(provider.constructor.name).toBe(expectedProviderName);
      expect(provider.id()).toBe(expectedId);
    });

    it('should handle bedrock Luma Ray video provider with model version', async () => {
      const factories = await getProviderFactories('bedrock:luma.ray-v2:0');
      const factory = factories.find((f) => f.test('bedrock:luma.ray-v2:0'));
      expect(factory).toBeDefined();

      // Don't pass id in options so the provider uses its default id
      const provider = await factory!.create('bedrock:luma.ray-v2:0', { config: {} }, mockContext);
      expect(provider).toBeDefined();
      // Verify the model name includes the full version (luma.ray-v2:0, not just '0')
      expect(provider.constructor.name).toBe('LumaRayVideoProvider');
      expect(provider.id()).toContain('luma.ray-v2:0');
    });

    it('should handle bedrock:video:luma.ray format correctly', async () => {
      const factories = await getProviderFactories('bedrock:video:luma.ray-v2:0');
      const factory = factories.find((f) => f.test('bedrock:video:luma.ray-v2:0'));
      expect(factory).toBeDefined();

      // bedrock:video:luma.ray-v2:0 should route to Luma Ray, not Nova Reel
      const provider = await factory!.create(
        'bedrock:video:luma.ray-v2:0',
        { config: {} },
        mockContext,
      );
      expect(provider).toBeDefined();
      // Verify it's a Luma Ray provider, not Nova Reel
      expect(provider.constructor.name).toBe('LumaRayVideoProvider');
      expect(provider.id()).toContain('luma.ray-v2:0');
      expect(provider.id()).not.toContain('nova-reel');
    });

    it('should handle bedrock Nova Reel video provider', async () => {
      const factories = await getProviderFactories('bedrock:video:amazon.nova-reel-v1:1');
      const factory = factories.find((f) => f.test('bedrock:video:amazon.nova-reel-v1:1'));
      expect(factory).toBeDefined();

      // Don't pass id in options so the provider uses its default id
      const provider = await factory!.create(
        'bedrock:video:amazon.nova-reel-v1:1',
        { config: {} },
        mockContext,
      );
      expect(provider.constructor.name).toBe('NovaReelVideoProvider');
      expect(provider.id()).toContain('nova-reel');
    });

    it('requires an explicit video model after Nova Reel retirement', async () => {
      const factories = await getProviderFactories('bedrock:video');
      const factory = factories.find((f) => f.test('bedrock:video'))!;
      await expect(factory.create('bedrock:video', { config: {} }, mockContext)).rejects.toThrow(
        'bedrock:video:luma.ray-v2:0',
      );
    });

    // Regression guard for the AWS-before-script routing precedence (PR #9537).
    // `getProviderFactories` returns factories in first-match dispatch order (see
    // the consumer loop in src/providers/index.ts), and the module-scoped
    // `providerMap` contains a generic JS/TS-file factory whose `test` is a
    // prefix-agnostic suffix match (`isJavascriptFile`). An AWS provider ID whose
    // final segment ends in a JS/TS extension must still route to the AWS family
    // rather than being hijacked by that custom-module loader. Before the family
    // factories were prepended ahead of `providerMap`, `.find()` (and the real
    // consumer) matched the file factory first and tried to `importModule` the
    // literal provider string, throwing a confusing module-resolution error.
    it.each([
      ['bedrock:converse:anthropic.claude.js', 'AwsBedrockConverseProvider'],
      ['bedrock:completion:anthropic.claude.ts', 'AwsBedrockCompletionProvider'],
      ['bedrock-agent:agent.mjs', 'AwsBedrockAgentsProvider'],
      // 3-segment form so the bare-endpoint path does not trip SageMaker's
      // required-modelType check; the point here is the .ts suffix precedence.
      ['sagemaker:jumpstart:my-endpoint.ts', 'SageMakerCompletionProvider'],
    ])(
      'routes the AWS path %s to the AWS family, not the generic JS-file loader',
      async (providerPath, expectedClass) => {
        const factories = await getProviderFactories(providerPath);
        // First-match dispatch, exactly how src/providers/index.ts resolves it.
        const factory = factories.find((f) => f.test(providerPath));
        expect(factory).toBeDefined();

        const provider = await factory!.create(providerPath, { config: {} }, mockContext);
        expect(provider.constructor.name).toBe(expectedClass);
      },
    );

    it('should handle cloudflare-ai providers correctly', async () => {
      const factory = providerMap.find((f) =>
        f.test('cloudflare-ai:chat:@cf/meta/llama-2-7b-chat-fp16'),
      );
      expect(factory).toBeDefined();

      // Cloudflare AI requires both accountId and apiKey
      const cloudflareProviderOptions = {
        ...mockProviderOptions,
        config: {
          ...mockProviderOptions.config,
          accountId: 'test-account-id',
          apiKey: 'test-api-key',
        },
      };

      const chatProvider = await factory!.create(
        'cloudflare-ai:chat:@cf/meta/llama-2-7b-chat-fp16',
        cloudflareProviderOptions,
        mockContext,
      );
      expect(chatProvider).toBeDefined();

      const embeddingProvider = await factory!.create(
        'cloudflare-ai:embedding:@cf/baai/bge-base-en-v1.5',
        cloudflareProviderOptions,
        mockContext,
      );
      expect(embeddingProvider).toBeDefined();

      const completionProvider = await factory!.create(
        'cloudflare-ai:completion:@cf/meta/llama-2-7b-chat-fp16',
        cloudflareProviderOptions,
        mockContext,
      );
      expect(completionProvider).toBeDefined();

      await expect(
        factory!.create('cloudflare-ai:invalid:model', cloudflareProviderOptions, mockContext),
      ).rejects.toThrow('Unknown Cloudflare AI model type');
    });

    it('should handle ollama providers correctly', async () => {
      const factory = providerMap.find((f) => f.test('ollama:llama-3.3'));
      expect(factory).toBeDefined();

      const defaultProvider = await factory!.create(
        'ollama:llama-3.3',
        mockProviderOptions,
        mockContext,
      );
      expect(defaultProvider).toBeDefined();

      const chatProvider = await factory!.create(
        'ollama:chat:llama-3.3',
        mockProviderOptions,
        mockContext,
      );
      expect(chatProvider).toBeDefined();

      const completionProvider = await factory!.create(
        'ollama:completion:llama-3.3',
        mockProviderOptions,
        mockContext,
      );
      expect(completionProvider).toBeDefined();

      const embeddingProvider = await factory!.create(
        'ollama:embedding:llama-3.3',
        mockProviderOptions,
        mockContext,
      );
      expect(embeddingProvider).toBeDefined();
    });

    it('should resolve relative paths correctly for file-based providers', async () => {
      const pythonFactory = providerMap.find((f) => f.test('file://script.py'));
      expect(pythonFactory).toBeDefined();
      const customContext = { ...mockContext, basePath: '/custom/path' };

      // Local script paths remain relative; the config loader has already resolved its base path.
      await pythonFactory!.create('file://script.py', mockProviderOptions, customContext);
      expect(PythonProvider).toHaveBeenLastCalledWith('script.py', mockProviderOptions);

      // Cloud configs resolve script paths from the process working directory.
      const cloudOptions = { ...mockProviderOptions, config: { isCloudConfig: true } };
      await pythonFactory!.create('file://script.py', cloudOptions, customContext);
      expect(PythonProvider).toHaveBeenLastCalledWith(
        path.join(process.cwd(), 'script.py'),
        cloudOptions,
      );

      const absolutePath = path.resolve('/absolute/path/script.py');
      await pythonFactory!.create(`file://${absolutePath}`, cloudOptions, customContext);
      expect(PythonProvider).toHaveBeenLastCalledWith(absolutePath, cloudOptions);
    });

    it('should preserve absolute paths in file-based providers', async () => {
      const absoluteGolangPath = path.resolve('/absolute/path/golang-script.go');
      const absolutePythonPath = path.resolve('/absolute/path/python-script.py');
      const absoluteExecPath = path.resolve('/absolute/path/exec-script.sh');

      const golangFactory = providerMap.find((f) => f.test(`golang:${absoluteGolangPath}`));
      const pythonFactory = providerMap.find((f) => f.test(`python:${absolutePythonPath}`));
      const fileFactory = providerMap.find((f) => f.test(`file://${absolutePythonPath}`));
      const execFactory = providerMap.find((f) => f.test(`exec:${absoluteExecPath}`));

      expect(golangFactory).toBeDefined();
      expect(pythonFactory).toBeDefined();
      expect(fileFactory).toBeDefined();
      expect(execFactory).toBeDefined();

      await golangFactory!.create(`golang:${absoluteGolangPath}`, mockProviderOptions, mockContext);
      expect(GolangProvider).toHaveBeenLastCalledWith(absoluteGolangPath, mockProviderOptions);

      await pythonFactory!.create(`python:${absolutePythonPath}`, mockProviderOptions, mockContext);
      expect(PythonProvider).toHaveBeenLastCalledWith(absolutePythonPath, mockProviderOptions);

      await fileFactory!.create(`file://${absolutePythonPath}`, mockProviderOptions, mockContext);
      expect(PythonProvider).toHaveBeenLastCalledWith(absolutePythonPath, mockProviderOptions);

      await execFactory!.create(`exec:${absoluteExecPath}`, mockProviderOptions, mockContext);
      expect(ScriptCompletionProvider).toHaveBeenLastCalledWith(
        absoluteExecPath,
        mockProviderOptions,
      );
    });

    it('should handle helicone provider correctly', async () => {
      const factory = providerMap.find((f) => f.test('helicone:openai/gpt-4o'));
      expect(factory).toBeDefined();

      // Create a version of options without ID for Helicone tests
      const heliconeOptions = {
        ...mockProviderOptions,
        id: undefined,
      };

      const provider = await factory!.create(
        'helicone:openai/gpt-4o',
        heliconeOptions,
        mockContext,
      );
      expect(provider).toBeDefined();
      expect(provider.id()).toBe('helicone-gateway:openai/gpt-4o');

      // Test with router configuration
      const providerWithRouter = await factory!.create(
        'helicone:anthropic/claude-3-5-sonnet',
        {
          ...heliconeOptions,
          config: {
            ...heliconeOptions.config,
            router: 'production',
          },
        },
        mockContext,
      );
      expect(providerWithRouter).toBeDefined();
      expect(providerWithRouter.id()).toBe(
        'helicone-gateway:production:anthropic/claude-3-5-sonnet',
      );

      // Test error case with missing model
      await expect(factory!.create('helicone:', mockProviderOptions, mockContext)).rejects.toThrow(
        'Helicone provider requires a model in format helicone:<provider/model>',
      );
    });

    it('should handle groq provider correctly', async () => {
      const factory = providerMap.find((f) => f.test('groq:openai/gpt-oss-120b'));
      expect(factory).toBeDefined();

      // Use options without id to verify the provider generates its own id
      const groqOptions = { ...mockProviderOptions, id: undefined };
      const provider = await factory!.create('groq:openai/gpt-oss-120b', groqOptions, {
        ...mockContext,
        options: groqOptions,
      });
      expect(provider).toBeDefined();
      expect(provider.id()).toBe('groq:openai/gpt-oss-120b');

      // Test error case with missing model
      await expect(factory!.create('groq:', groqOptions, mockContext)).rejects.toThrow(
        'Invalid groq provider path',
      );
    });

    it('should handle mlflow-gateway provider correctly', async () => {
      const factory = providerMap.find((f) => f.test('mlflow-gateway:my-endpoint'));
      expect(factory).toBeDefined();

      const options = {
        ...mockProviderOptions,
        id: undefined,
        config: { gatewayUrl: 'http://localhost:5000' },
      };
      const provider = await factory!.create('mlflow-gateway:my-endpoint', options, {
        ...mockContext,
        options,
      });
      expect(provider).toBeDefined();
      expect(provider.id()).toBe('mlflow-gateway:my-endpoint');

      await expect(
        factory!.create(
          'mlflow-gateway:',
          { ...options, config: { gatewayUrl: 'http://localhost:5000' } },
          mockContext,
        ),
      ).rejects.toThrow('MLflow Gateway endpoint name is required');
    });

    it('should handle groq:responses provider correctly', async () => {
      // groq:responses: is handled by the same factory as groq:
      const factory = providerMap.find((f) => f.test('groq:responses:openai/gpt-oss-120b'));
      expect(factory).toBeDefined();

      // Use options without id to verify the provider generates its own id
      const groqOptions = { ...mockProviderOptions, id: undefined };
      const provider = await factory!.create('groq:responses:openai/gpt-oss-120b', groqOptions, {
        ...mockContext,
        options: groqOptions,
      });
      expect(provider).toBeDefined();
      expect(provider.id()).toBe('groq:responses:openai/gpt-oss-120b');

      // Test error case with missing model
      await expect(factory!.create('groq:responses:', groqOptions, mockContext)).rejects.toThrow(
        'Invalid groq:responses provider path',
      );
    });

    it('should handle nvidia provider correctly', async () => {
      const factory = providerMap.find((f) => f.test('nvidia:meta/llama-3.3-70b-instruct'));
      expect(factory).toBeDefined();

      const nvidiaOptions = { ...mockProviderOptions, id: undefined };
      const provider = await factory!.create(
        'nvidia:meta/llama-3.3-70b-instruct',
        nvidiaOptions,
        mockContext,
      );
      expect(provider.id()).toBe('nvidia:meta/llama-3.3-70b-instruct');

      // Missing model after the prefix should throw.
      await expect(factory!.create('nvidia:', nvidiaOptions, mockContext)).rejects.toThrow(
        /expected "nvidia:<model>"/,
      );
      await expect(
        factory!.create('nvidia:embedding:nvidia/nv-embed-v1', nvidiaOptions, mockContext),
      ).rejects.toThrow(/Unsupported NVIDIA NIM provider subtype "embedding"/);
    });

    it('should route novita sub-types and reject unknown ones', async () => {
      const factory = (await getProviderFactories('novita:meta/llama-3.1-8b-instruct')).find((f) =>
        f.test('novita:meta/llama-3.1-8b-instruct'),
      );
      expect(factory).toBeDefined();

      const novitaOptions = { ...mockProviderOptions, id: undefined };

      // Shorthand `novita:<model>` resolves to chat.
      const shorthand = await factory!.create(
        'novita:meta/llama-3.1-8b-instruct',
        novitaOptions,
        mockContext,
      );
      expect(shorthand.id()).toBe('novita:chat:meta/llama-3.1-8b-instruct');

      // Explicit sub-types resolve to their respective providers.
      const chat = await factory!.create(
        'novita:chat:meta/llama-3.1-8b-instruct',
        novitaOptions,
        mockContext,
      );
      expect(chat.id()).toBe('novita:chat:meta/llama-3.1-8b-instruct');

      const completion = await factory!.create(
        'novita:completion:meta/llama-3.1-8b-instruct',
        novitaOptions,
        mockContext,
      );
      expect(completion.id()).toBe('novita:completion:meta/llama-3.1-8b-instruct');

      const embedding = await factory!.create(
        'novita:embedding:baai/bge-m3',
        novitaOptions,
        mockContext,
      );
      expect(embedding.id()).toBe('novita:embedding:baai/bge-m3');

      // Unknown sub-types (image, moderation, typos) fail-fast instead of silently
      // routing to chat — a routing regression flagged in `src/providers/AGENTS.md`.
      await expect(factory!.create('novita:image:foo', novitaOptions, mockContext)).rejects.toThrow(
        /Unknown Novita provider sub-type "image"/,
      );
      await expect(
        factory!.create('novita:moderation:bar', novitaOptions, mockContext),
      ).rejects.toThrow(/Unknown Novita provider sub-type "moderation"/);

      // Missing model after the prefix should throw.
      await expect(factory!.create('novita:', novitaOptions, mockContext)).rejects.toThrow(
        /Novita model name is required/,
      );
    });

    it('should handle orcarouter provider correctly', async () => {
      const factory = providerMap.find((f) => f.test('orcarouter:openai/gpt-4o'));
      expect(factory).toBeDefined();

      const orcaOptions = { ...mockProviderOptions, id: undefined };
      const provider = await factory!.create('orcarouter:openai/gpt-4o', orcaOptions, {
        ...mockContext,
        options: orcaOptions,
      });
      expect(provider.id()).toBe('orcarouter:openai/gpt-4o');

      const autoProvider = await factory!.create(
        'orcarouter:orcarouter/auto',
        orcaOptions,
        mockContext,
      );
      expect(autoProvider.id()).toBe('orcarouter:orcarouter/auto');
    });
  });

  describe('shared Google dispatch metadata', () => {
    it.each([
      ['gemini-3.8-flash', 'generate-content', 'AIStudioChatProvider', 'gemini-3.8-flash', false],
      ['gemma-4-31b-it', 'generate-content', 'AIStudioChatProvider', 'gemma-4-31b-it', false],
      ['codegemma-fixture', 'generate-content', 'AIStudioChatProvider', 'codegemma-fixture', false],
      ['paligemma-fixture', 'generate-content', 'AIStudioChatProvider', 'paligemma-fixture', false],
      ['chat-bison', 'generate-message', 'AIStudioChatProvider', 'chat-bison', false],
      ['chat:gemini-omni-flash-preview', 'generate-message', 'AIStudioChatProvider', 'chat', false],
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
        'OpenAI Responses on Google Cloud requires vertex:responses:<model>',
      ],
      ['google:chat:gemini-robotics-er-2-preview', 'does not support google:chat:'],
      [
        'palm:chat:gemini-3.5-transcribe',
        'For file transcription, use palm:gemini-3.5-transcribe.',
      ],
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

  describe('google: prefix routing', () => {
    const createProviderDispatchCheck =
      () => async (providerPath: string, loadExpectedProvider: () => Promise<Function>) => {
        const factory = (await getProviderFactories(providerPath)).find((f) =>
          f.test(providerPath),
        );
        expect(factory).toBeDefined();
        const provider = await factory!.create(providerPath, bareOptions, bareContext);
        const ExpectedProvider = await loadExpectedProvider();
        expect(provider).toBeInstanceOf(ExpectedProvider);
      };

    // Empty options so the provider computes its own id() rather than using
    // a caller-supplied override.
    const bareOptions: ProviderOptions = { config: {} };
    const bareContext: LoadApiProviderContext = {
      basePath: '/test',
      options: bareOptions,
    };

    it.each([
      'google:decisions:gemini-decision-1',
      'google:gemini-decision-1',
      'palm:decisions:gemini-decision-1',
      'palm:gemini-decision-1',
    ])('routes %s through the Gemini Decisions API', async (providerPath) => {
      const factory = (await getProviderFactories(providerPath)).find((f) => f.test(providerPath))!;
      const { GoogleDecisionsProvider } = await import('../../src/providers/google/decisions');
      const provider = await factory.create(providerPath, bareOptions, bareContext);
      expect(provider).toBeInstanceOf(GoogleDecisionsProvider);
      expect(provider.id()).toBe(providerPath);

      const custom = await factory.create(providerPath, { id: 'decision-eval' }, bareContext);
      expect(custom.id()).toBe('decision-eval');
    });

    it.each([
      'google:decisions',
      'palm:decisions:',
      'google:decisions:gemini-3.8-flash',
      'google:chat:gemini-decision-1',
      'palm:embedding:gemini-decision-1',
      'vertex:decisions:gemini-decision-1',
      'vertex:gemini-decision-1',
      'vertex:live:gemini-decision-1',
    ])('rejects an unsupported Gemini Decisions route %s', async (providerPath) => {
      const factory = (await getProviderFactories(providerPath)).find((f) => f.test(providerPath))!;
      await expect(factory.create(providerPath, bareOptions, bareContext)).rejects.toThrow(
        /(?:google|palm):decisions:gemini-decision-1/,
      );
    });

    it('rejects a Vertex Live route without a model', async () => {
      const factory = (await getProviderFactories('vertex:live:')).find((f) =>
        f.test('vertex:live:'),
      );
      await expect(factory!.create('vertex:live:', bareOptions, bareContext)).rejects.toThrow(
        'Missing model name',
      );
    });

    it.each([
      [
        'vertex:live:gemini-live-2.5-flash-native-audio',
        async () => (await import('../../src/providers/google/vertexLive')).VertexLiveProvider,
      ],
      [
        'vertex:live:gemini-3.8-live',
        async () => (await import('../../src/providers/google/vertexLive')).VertexLiveProvider,
      ],
      [
        'vertex:live:gemini-3.8-live-extended-thinking',
        async () => (await import('../../src/providers/google/vertexLive')).VertexLiveProvider,
      ],
      [
        'google:live:gemini-live-2.5-flash-preview',
        async () => (await import('../../src/providers/google/live')).GoogleLiveProvider,
      ],
      [
        'palm:live:gemini-3.8-live',
        async () => (await import('../../src/providers/google/live')).GoogleLiveProvider,
      ],
      [
        'google:live:gemini-3.8-live',
        async () => (await import('../../src/providers/google/live')).GoogleLiveProvider,
      ],
      [
        'google:live:gemini-3.8-live-extended-thinking',
        async () => (await import('../../src/providers/google/live')).GoogleLiveProvider,
      ],
      [
        'google:image:imagen-3.0-generate-002',
        async () => (await import('../../src/providers/google/image')).GoogleImageProvider,
      ],
      [
        'google:video:veo-3.1-generate-preview',
        async () => (await import('../../src/providers/google/video')).GoogleVideoProvider,
      ],
      [
        'google:gemini-2.5-flash-image',
        async () => (await import('../../src/providers/google/gemini-image')).GeminiImageProvider,
      ],
      // Nano Banana 2 / 2 Lite / Pro GA: bare google:<model> routes dispatch on the '-image' substring.
      [
        'google:gemini-nano-banana-2.1',
        async () => (await import('../../src/providers/google/gemini-image')).GeminiImageProvider,
      ],
      [
        'palm:gemini-nano-banana-2.1',
        async () => (await import('../../src/providers/google/gemini-image')).GeminiImageProvider,
      ],
      [
        'google:gemini-3.1-flash-lite-image',
        async () => (await import('../../src/providers/google/gemini-image')).GeminiImageProvider,
      ],
      [
        'google:gemini-3.1-flash-image',
        async () => (await import('../../src/providers/google/gemini-image')).GeminiImageProvider,
      ],
      [
        'google:gemini-3-pro-image',
        async () => (await import('../../src/providers/google/gemini-image')).GeminiImageProvider,
      ],
      [
        'google:gemini-omni-1.1-flash',
        async () =>
          (await import('../../src/providers/google/interactions')).GoogleInteractionsProvider,
      ],
      [
        'palm:gemini-omni-1.1-flash',
        async () =>
          (await import('../../src/providers/google/interactions')).GoogleInteractionsProvider,
      ],
      [
        'palm:gemini-omni-flash-preview',
        async () =>
          (await import('../../src/providers/google/interactions')).GoogleInteractionsProvider,
      ],
      [
        'google:gemini-omni-1.1-flash-custom',
        async () => (await import('../../src/providers/google/ai.studio')).AIStudioChatProvider,
      ],
      [
        'vertex:gemini-omni-1.1-flash',
        async () => (await import('../../src/providers/google/vertex')).VertexChatProvider,
      ],
      [
        'vertex:chat:gemini-omni-1.1-flash-preview',
        async () =>
          (await import('../../src/providers/google/interactions')).GoogleInteractionsProvider,
      ],
      [
        'vertex:gemini-omni-1.1-flash-preview',
        async () =>
          (await import('../../src/providers/google/interactions')).GoogleInteractionsProvider,
      ],
      ...[
        'google:gemini-3.5-transcribe',
        'palm:gemini-3.5-transcribe',
        'google:interactions:gemini-3.5-transcribe',
      ].map(
        (path) =>
          [
            path,
            async () =>
              (await import('../../src/providers/google/interactions')).GoogleInteractionsProvider,
          ] as const,
      ),
      // Bare google:<model> default chat route (no service-type segment).
      [
        'google:gemini-omni-flash-preview',
        async () =>
          (await import('../../src/providers/google/interactions')).GoogleInteractionsProvider,
      ],
      [
        'google:gemini-robotics-er-2-preview',
        async () =>
          (await import('../../src/providers/google/interactions')).GoogleInteractionsProvider,
      ],
      [
        'google:gemini-4-argon',
        async () => (await import('../../src/providers/google/ai.studio')).AIStudioChatProvider,
      ],
      [
        'google:gemini-4-hydrogen',
        async () => (await import('../../src/providers/google/ai.studio')).AIStudioChatProvider,
      ],
      [
        'google:gemini-3.8-flash',
        async () => (await import('../../src/providers/google/ai.studio')).AIStudioChatProvider,
      ],
      [
        'google:gemini-3.7-flash',
        async () => (await import('../../src/providers/google/ai.studio')).AIStudioChatProvider,
      ],
      [
        'google:gemini-3.6-flash',
        async () => (await import('../../src/providers/google/ai.studio')).AIStudioChatProvider,
      ],
      [
        'google:gemini-3.5-flash-lite',
        async () => (await import('../../src/providers/google/ai.studio')).AIStudioChatProvider,
      ],
      [
        'google:gemini-2.5-flash',
        async () => (await import('../../src/providers/google/ai.studio')).AIStudioChatProvider,
      ],
      [
        'google:gemini-3.6-flash',
        async () => (await import('../../src/providers/google/ai.studio')).AIStudioChatProvider,
      ],
      [
        'google:gemini-3.5-flash-lite',
        async () => (await import('../../src/providers/google/ai.studio')).AIStudioChatProvider,
      ],
      [
        'palm:chat-bison',
        async () => (await import('../../src/providers/google/ai.studio')).AIStudioChatProvider,
      ],
      [
        'vertex:gemini-4-argon',
        async () => (await import('../../src/providers/google/vertex')).VertexChatProvider,
      ],
      [
        'vertex:gemini-4-hydrogen',
        async () => (await import('../../src/providers/google/vertex')).VertexChatProvider,
      ],
      [
        'vertex:gemini-3.8-flash',
        async () => (await import('../../src/providers/google/vertex')).VertexChatProvider,
      ],
      [
        'vertex:gemini-3.7-flash',
        async () => (await import('../../src/providers/google/vertex')).VertexChatProvider,
      ],
      [
        'vertex:gemini-3.6-flash',
        async () => (await import('../../src/providers/google/vertex')).VertexChatProvider,
      ],
      [
        'vertex:gemini-3.5-flash-lite',
        async () => (await import('../../src/providers/google/vertex')).VertexChatProvider,
      ],
      [
        'vertex:chat:gemini-2.5-flash',
        async () => (await import('../../src/providers/google/vertex')).VertexChatProvider,
      ],
      [
        'vertex:gemini-3.6-flash',
        async () => (await import('../../src/providers/google/vertex')).VertexChatProvider,
      ],
      [
        'vertex:gemini-3.5-flash-lite',
        async () => (await import('../../src/providers/google/vertex')).VertexChatProvider,
      ],
      [
        'vertex:chat:gemini-omni-flash-preview',
        async () =>
          (await import('../../src/providers/google/interactions')).GoogleInteractionsProvider,
      ],
      [
        'vertex:chat:gemini-robotics-er-2-preview',
        async () =>
          (await import('../../src/providers/google/interactions')).GoogleInteractionsProvider,
      ],
      // Bare vertex:<model> default route exercises the splits.slice(1) chat fallback
      // (distinct from the vertex:chat: branch, which slices from index 2).
      [
        'vertex:gemini-2.5-flash',
        async () => (await import('../../src/providers/google/vertex')).VertexChatProvider,
      ],
      [
        'vertex:gemini-omni-flash-preview',
        async () =>
          (await import('../../src/providers/google/interactions')).GoogleInteractionsProvider,
      ],
      [
        'vertex:gemini-robotics-er-2-preview',
        async () =>
          (await import('../../src/providers/google/interactions')).GoogleInteractionsProvider,
      ],
      [
        'vertex:embedding:gemini-embedding-001',
        async () => (await import('../../src/providers/google/vertex')).VertexEmbeddingProvider,
      ],
      // Plural `embeddings` alias must route to the same Vertex embedding provider.
      [
        'vertex:embeddings:gemini-embedding-001',
        async () => (await import('../../src/providers/google/vertex')).VertexEmbeddingProvider,
      ],
      [
        'vertex:video:veo-3.1-generate-001',
        async () => (await import('../../src/providers/google/video')).GoogleVideoProvider,
      ],
    ] as const)('routes %s to the expected provider class', createProviderDispatchCheck());

    it.each(['google:gemini-omni-1.1-flash', 'palm:gemini-omni-1.1-flash'])(
      'preserves explicit provider options for %s',
      async (providerPath) => {
        const factory = (await getProviderFactories(providerPath)).find((f) =>
          f.test(providerPath),
        );
        const options = {
          id: 'custom-omni-id',
          config: { apiKey: 'test-key', aspectRatio: '9:16', vertexai: true },
          env: { GOOGLE_API_KEY: 'env-test-key', PALM_API_HOST: 'scoped-palm.example' },
        };
        const provider = await factory!.create(providerPath, options, bareContext);
        expect(provider.id()).toBe('custom-omni-id');
        expect(provider).toMatchObject({
          modelName: 'gemini-omni-1.1-flash',
          config: { ...options.config, vertexai: false },
          env: options.env,
        });
      },
    );

    it.each([
      'google:gemini-robotics-er-2-streaming-preview',
      'google:gemini-3.5-live-translate-preview',
      'vertex:gemini-robotics-er-2-streaming-preview',
      'vertex:gemini-3.5-live-translate-preview',
    ])(
      'rejects bare Live-only model route %s with explicit routing guidance',
      async (providerPath) => {
        const modelName = providerPath.slice(providerPath.indexOf(':') + 1);
        const factory = (await getProviderFactories(providerPath)).find((f) =>
          f.test(providerPath),
        );
        expect(factory).toBeDefined();

        await expect(factory!.create(providerPath, bareOptions, bareContext)).rejects.toThrow(
          `Use google:live:${modelName}`,
        );
      },
    );

    it.each([
      'vertex:live:gemini-robotics-er-2-streaming-preview',
      'vertex:live:gemini-3.5-live-translate-preview',
    ])('routes Vertex Live models through the Vertex transport for %s', async (providerPath) => {
      const factory = (await getProviderFactories(providerPath)).find((f) => f.test(providerPath));
      expect(factory).toBeDefined();

      const provider = await factory!.create(providerPath, bareOptions, bareContext);
      expect(provider.id()).toBe(providerPath);
      expect(provider.toString()).toBe(
        `[Vertex Live Provider ${providerPath.slice('vertex:live:'.length)}]`,
      );
    });

    it.each([
      'google:video:gemini-robotics-er-2-streaming-preview',
      'google:embedding:gemini-robotics-er-2-streaming-preview',
      'google:embeddings:gemini-robotics-er-2-streaming-preview',
      'vertex:image:gemini-robotics-er-2-streaming-preview',
      'vertex:video:gemini-robotics-er-2-streaming-preview',
      'vertex:embedding:gemini-robotics-er-2-streaming-preview',
      'vertex:embeddings:gemini-robotics-er-2-streaming-preview',
      'google:video:gemini-3.5-live-translate-preview',
      'google:embedding:gemini-3.5-live-translate-preview',
      'google:embeddings:gemini-3.5-live-translate-preview',
      'vertex:image:gemini-3.5-live-translate-preview',
      'vertex:video:gemini-3.5-live-translate-preview',
      'vertex:embedding:gemini-3.5-live-translate-preview',
      'vertex:embeddings:gemini-3.5-live-translate-preview',
    ])(
      'rejects incompatible Live-only model route %s before provider dispatch',
      async (providerPath) => {
        const modelName = providerPath.split(':').slice(2).join(':');
        const factory = (await getProviderFactories(providerPath)).find((f) =>
          f.test(providerPath),
        );
        expect(factory).toBeDefined();

        await expect(factory!.create(providerPath, bareOptions, bareContext)).rejects.toThrow(
          `Use google:live:${modelName}`,
        );
      },
    );

    it.each([
      'google:live:gemini-robotics-er-2-preview',
      'google:video:gemini-robotics-er-2-preview',
      'google:embedding:gemini-robotics-er-2-preview',
      'google:embeddings:gemini-robotics-er-2-preview',
      'vertex:live:gemini-robotics-er-2-preview',
      'vertex:image:gemini-robotics-er-2-preview',
      'vertex:video:gemini-robotics-er-2-preview',
      'vertex:embedding:gemini-robotics-er-2-preview',
      'vertex:embeddings:gemini-robotics-er-2-preview',
    ])('rejects incompatible standard Robotics ER 2 route %s', async (providerPath) => {
      const factory = (await getProviderFactories(providerPath)).find((f) => f.test(providerPath));
      expect(factory).toBeDefined();

      await expect(factory!.create(providerPath, bareOptions, bareContext)).rejects.toThrow(
        'Use google:gemini-robotics-er-2-preview',
      );
    });

    it.each(['chat', 'video', 'live', 'embedding'])(
      'rejects a native file Transcribe ID on the %s API',
      async (serviceType) => {
        const path = `google:${serviceType}:gemini-3.5-transcribe`;
        const factory = (await getProviderFactories(path)).find((f) => f.test(path));
        await expect(factory!.create(path, bareOptions, bareContext)).rejects.toThrow(
          'For file transcription, use google:gemini-3.5-transcribe.',
        );
      },
    );

    it('rejects unsupported Vertex image generation with Google AI Studio guidance', async () => {
      const providerPath = 'vertex:image:imagen-4.0-generate-001';
      const factory = (await getProviderFactories(providerPath)).find((f) => f.test(providerPath));
      expect(factory).toBeDefined();

      await expect(factory!.create(providerPath, bareOptions, bareContext)).rejects.toThrow(
        'The promptfoo vertex: adapter does not implement Vertex image generation.',
      );
    });

    it.each([
      ['google:chat:gemini-robotics-er-2-preview', 'google:gemini-robotics-er-2-preview'],
      ['palm:chat:gemini-robotics-er-2-preview', 'palm:gemini-robotics-er-2-preview'],
    ])('rejects unsupported standard Robotics alias %s', async (providerPath, validRoute) => {
      const factory = (await getProviderFactories(providerPath)).find((f) => f.test(providerPath));
      expect(factory).toBeDefined();

      await expect(factory!.create(providerPath, bareOptions, bareContext)).rejects.toThrow(
        `Use ${validRoute}`,
      );
    });

    it.each(['google', 'palm'])(
      'preserves the standard Robotics model and options for explicit %s:interactions:',
      async (prefix) => {
        const providerPath = `${prefix}:interactions:gemini-robotics-er-2-preview`;
        const factory = (await getProviderFactories(providerPath)).find((f) =>
          f.test(providerPath),
        );
        const { GoogleInteractionsProvider } = await import(
          '../../src/providers/google/interactions'
        );
        const provider = await factory!.create(providerPath, bareOptions, bareContext);
        expect(provider).toBeInstanceOf(GoogleInteractionsProvider);
        expect((provider as InstanceType<typeof GoogleInteractionsProvider>).modelName).toBe(
          'gemini-robotics-er-2-preview',
        );
        expect((provider as InstanceType<typeof GoogleInteractionsProvider>).config.basePath).toBe(
          '/test',
        );
        expect(provider.id()).toBe(providerPath);
        const explicit = await factory!.create(
          providerPath,
          { config: { basePath: '/explicit', apiKey: 'test-key' } },
          bareContext,
        );
        expect((explicit as InstanceType<typeof GoogleInteractionsProvider>).config).toMatchObject({
          basePath: '/explicit',
          apiKey: 'test-key',
        });
      },
    );

    it.each([
      ['google:interactions:gemini-4-argon', true],
      ['google:interactions:gemini-4-hydrogen', true],
      ['google:interactions:gemini-omni-flash-preview', true],
      ['palm:interactions:gemini-omni-flash-preview', true],
      ['google:interactions:gemini-omni-1.1-flash', false],
      ['palm:interactions:gemini-omni-1.1-flash', false],
      ['vertex:interactions:gemini-omni-flash-preview', true],
      ['vertex:interactions:gemini-omni-1.1-flash-preview', true],
    ])(
      'routes explicit Interactions selector %s without losing its model',
      async (providerPath, vertexai) => {
        const factory = (await getProviderFactories(providerPath)).find((f) =>
          f.test(providerPath),
        );
        const provider = await factory!.create(
          providerPath,
          { config: { vertexai: true, apiKey: 'test-key' } },
          bareContext,
        );
        const { GoogleInteractionsProvider } = await import(
          '../../src/providers/google/interactions'
        );
        expect(provider).toBeInstanceOf(GoogleInteractionsProvider);
        expect(provider).toHaveProperty('modelName', providerPath.split(':').slice(2).join(':'));
        expect(provider).toHaveProperty('config.vertexai', vertexai);
        expect(provider).toHaveProperty('config.basePath', '/test');
        expect(provider.id()).toBe(providerPath);
      },
    );

    it.each([
      'google:interactions:gemini-4-argon',
      'google:interactions:gemini-4-hydrogen',
      'google:interactions:gemini-robotics-er-2-preview',
      'palm:interactions:gemini-robotics-er-2-preview',
      'google:interactions:gemini-omni-flash-preview',
      'palm:interactions:gemini-omni-flash-preview',
      'google:interactions:gemini-omni-1.1-flash',
      'palm:interactions:gemini-omni-1.1-flash',
      'vertex:interactions:gemini-omni-flash-preview',
      'vertex:interactions:gemini-omni-1.1-flash-preview',
    ])(
      'preserves distinct configured IDs for explicit Interactions selector %s',
      async (providerPath) => {
        const factory = (await getProviderFactories(providerPath)).find((f) =>
          f.test(providerPath),
        );
        const providers = await Promise.all(
          ['first-provider', 'second-provider'].map((id) =>
            factory!.create(providerPath, { id, config: { apiKey: 'test-key' } }, bareContext),
          ),
        );

        expect(providers.map((provider) => provider.id())).toEqual([
          'first-provider',
          'second-provider',
        ]);
        for (const provider of providers) {
          expect(provider).toHaveProperty('modelName', providerPath.split(':').slice(2).join(':'));
        }
      },
    );

    it.each([
      'google:interactions:gemini-3.5-flash',
      'palm:interactions:gemini-3.5-flash',
      'vertex:interactions:gemini-4-argon',
      'vertex:interactions:gemini-4-hydrogen',
      'vertex:interactions:gemini-robotics-er-2-preview',
      'vertex:interactions:gemini-omni-1.1-flash',
    ])(
      'rejects unimplemented explicit Interactions selector %s before chat fallback',
      async (providerPath) => {
        const factory = (await getProviderFactories(providerPath)).find((f) =>
          f.test(providerPath),
        );
        await expect(factory!.create(providerPath, bareOptions, bareContext)).rejects.toThrow(
          'Interactions',
        );
      },
    );

    it.each(['google', 'palm', 'vertex'])(
      'validates Live-only models before explicit %s Interactions dispatch',
      async (prefix) => {
        const providerPath = `${prefix}:interactions:gemini-3.5-live-translate-preview`;
        const factory = (await getProviderFactories(providerPath)).find((f) =>
          f.test(providerPath),
        );
        await expect(factory!.create(providerPath, bareOptions, bareContext)).rejects.toThrow(
          'requires the Gemini Live API',
        );
      },
    );

    it.each(['google', 'palm', 'vertex'])(
      'requires the Live route for %s transcription',
      async (prefix) => {
        const model = 'gemini-3.5-transcribe-live';
        const factory = (await getProviderFactories(`${prefix}:${model}`)).find((f) =>
          f.test(`${prefix}:${model}`),
        );
        await expect(
          factory!.create(`${prefix}:${model}`, bareOptions, bareContext),
        ).rejects.toThrow(`requires google:live:${model} or vertex:live:${model}`);
        const provider = await factory!.create(`${prefix}:live:${model}`, bareOptions, bareContext);
        expect(provider.id()).toBe(`${prefix === 'palm' ? 'google' : prefix}:live:${model}`);
      },
    );

    it('applies vertexai config and provider id for vertex:video routes', async () => {
      const providerPath = 'vertex:video:veo-3.1-generate-001';
      const factory = (await getProviderFactories(providerPath)).find((f) => f.test(providerPath));
      expect(factory).toBeDefined();
      const provider = await factory!.create(providerPath, bareOptions, bareContext);
      expect((provider as any).config?.vertexai).toBe(true);
      expect((provider as any).config?.basePath).toBe(bareContext.basePath);
      expect(provider.id()).toBe(providerPath);

      const explicitBasePath = '/explicit-media';
      const explicitlyConfiguredProvider = await factory!.create(
        providerPath,
        { config: { basePath: explicitBasePath } },
        bareContext,
      );
      expect((explicitlyConfiguredProvider as any).config?.basePath).toBe(explicitBasePath);
    });

    it.each([
      'vertex:gemini-omni-flash-preview',
      'vertex:chat:gemini-omni-flash-preview',
      'vertex:gemini-robotics-er-2-preview',
      'vertex:chat:gemini-robotics-er-2-preview',
    ])('applies vertexai config and provider id for %s', async (providerPath) => {
      const factory = (await getProviderFactories(providerPath)).find((f) => f.test(providerPath));
      expect(factory).toBeDefined();
      const provider = await factory!.create(providerPath, bareOptions, bareContext);
      expect((provider as any).config?.vertexai).toBe(true);
      expect(provider.id()).toBe(providerPath);

      const expressOptions: ProviderOptions = {
        config: { apiKey: 'vertex-express-key', expressMode: true },
      };
      const expressProvider = await factory!.create(providerPath, expressOptions, {
        ...bareContext,
        options: expressOptions,
      });
      expect((expressProvider as any).config).toMatchObject({
        vertexai: true,
        apiKey: 'vertex-express-key',
        expressMode: true,
      });
      expect(expressProvider.id()).toBe(providerPath);
    });

    it.each(['vertex:gemini-robotics-er-2-preview', 'vertex:chat:gemini-robotics-er-2-preview'])(
      'preserves Interactions option and context precedence for %s',
      async (providerPath) => {
        const factory = (await getProviderFactories(providerPath)).find((f) =>
          f.test(providerPath),
        );
        expect(factory).toBeDefined();
        const providerOptions: ProviderOptions = {
          id: 'configured-id',
          env: { GOOGLE_CLOUD_PROJECT: 'configured-project' },
          config: {
            basePath: '/configured-base',
            region: 'us-west1',
            vertexai: false,
          },
        };
        const provider = await factory!.create(providerPath, providerOptions, {
          basePath: '/context-base',
          env: { GOOGLE_CLOUD_PROJECT: 'context-project' },
          options: providerOptions,
        });

        expect((provider as any).config).toMatchObject({
          basePath: '/configured-base',
          region: 'us-west1',
          vertexai: true,
        });
        expect((provider as any).env).toEqual(providerOptions.env);
        expect(provider.id()).toBe(providerPath);

        const contextOnlyProvider = await factory!.create(
          providerPath,
          { config: { region: 'us-central1' } },
          {
            basePath: '/context-base',
            env: { GOOGLE_CLOUD_PROJECT: 'context-project' },
          },
        );
        expect((contextOnlyProvider as any).config).toMatchObject({
          basePath: '/context-base',
          region: 'us-central1',
          vertexai: true,
        });
        expect((contextOnlyProvider as any).env).toEqual({
          GOOGLE_CLOUD_PROJECT: 'context-project',
        });
        expect(contextOnlyProvider.id()).toBe(providerPath);
      },
    );

    it('applies provider id but omits vertexai config for google:video routes', async () => {
      const providerPath = 'google:video:veo-3.1-generate-preview';
      const factory = (await getProviderFactories(providerPath)).find((f) => f.test(providerPath));
      expect(factory).toBeDefined();
      const provider = await factory!.create(providerPath, bareOptions, bareContext);
      // Unlike the vertex:video branch, the google:video branch must not inject vertexai.
      expect((provider as any).config?.vertexai).toBeUndefined();
      expect((provider as any).config?.basePath).toBe(bareContext.basePath);
      expect(provider.id()).toBe(providerPath);

      const explicitBasePath = '/explicit-media';
      const explicitlyConfiguredProvider = await factory!.create(
        providerPath,
        { config: { basePath: explicitBasePath } },
        bareContext,
      );
      expect((explicitlyConfiguredProvider as any).config?.basePath).toBe(explicitBasePath);
    });

    it.each([
      [
        'google:custom-model.ts',
        async () => (await import('../../src/providers/google/ai.studio')).AIStudioChatProvider,
      ],
      [
        'palm:chat-bison.js',
        async () => (await import('../../src/providers/google/ai.studio')).AIStudioChatProvider,
      ],
      [
        'vertex:chat:custom-model.mjs',
        async () => (await import('../../src/providers/google/vertex')).VertexChatProvider,
      ],
    ] as const)(
      'routes script-like id %s to the expected provider class',
      createProviderDispatchCheck(),
    );

    it.each([
      ['google:embedding:gemini-embedding-001', 'google:embedding:gemini-embedding-001'],
      ['google:embeddings:gemini-embedding-001', 'google:embedding:gemini-embedding-001'],
      ['palm:embedding:gemini-embedding-001', 'google:embedding:gemini-embedding-001'],
    ])(
      'routes %s to the AI Studio embedding provider (id %s)',
      async (providerPath, expectedId) => {
        const factory = (await getProviderFactories(providerPath)).find((f) =>
          f.test(providerPath),
        );
        expect(factory).toBeDefined();
        const provider = await factory!.create(providerPath, bareOptions, bareContext);
        expect(provider.id()).toBe(expectedId);
        expect(typeof (provider as any).callEmbeddingApi).toBe('function');
      },
    );

    it('does not route google:<model> (chat) to the embedding provider', async () => {
      const factory = (await getProviderFactories('google:gemini-2.5-flash')).find((f) =>
        f.test('google:gemini-2.5-flash'),
      );
      expect(factory).toBeDefined();
      const provider = await factory!.create('google:gemini-2.5-flash', bareOptions, bareContext);
      expect(typeof (provider as any).callEmbeddingApi).not.toBe('function');
      expect(provider.id()).toContain('gemini-2.5-flash');
    });

    it.each(['google:embedding:', 'google:embeddings:', 'palm:embedding:'])(
      'throws a clear error for %s with no model name',
      async (providerPath) => {
        const factory = (await getProviderFactories(providerPath)).find((f) =>
          f.test(providerPath),
        );
        expect(factory).toBeDefined();
        await expect(factory!.create(providerPath, bareOptions, bareContext)).rejects.toThrow(
          /Missing model name/,
        );
      },
    );
  });
});

describe('portable Gemini preview routing', () => {
  it.each(['google', 'palm'])('keeps %s preview on GenerateContent', async (prefix) => {
    const provider = await loadApiProvider(`${prefix}:gemini-omni-1.1-flash-preview`, {
      options: { config: { apiKey: 'synthetic' } },
    });
    expect(provider.constructor.name).toBe('AIStudioChatProvider');
  });
});
