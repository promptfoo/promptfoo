import { aroundEach, describe, expect, it } from 'vitest';
import cliState from '../../src/cliState';
import { loadApiProvider } from '../../src/providers';
import { createEnvoyProvider } from '../../src/providers/envoy';
import { createLiteLLMProvider } from '../../src/providers/litellm';
import { ProviderOptionsSchema } from '../../src/validators/providers';
import { mockProcessEnv } from '../util/utils';
import { mockGoogleMedia } from './google/mediaFixtures';
import { mockHttp } from './mockHttp';
import { withoutCache } from './openai/shared';

import type {
  ApiModerationProvider,
  ApiProvider,
  ProviderOptions,
} from '../../src/types/providers';

const ambient = 'https://ambient.example';
const suite = 'https://suite.example';
const target = 'https://provider.example';
const explicit = 'https://config.example';
const chat = '/chat/completions';
const embed = '/embeddings';
aroundEach(withoutCache);

function load(route: string, env?: ProviderOptions['env'], config?: ProviderOptions['config']) {
  return loadApiProvider(route, { options: ProviderOptionsSchema.parse({ env, config }) });
}

function invoke(provider: ApiProvider) {
  return provider.callEmbeddingApi ? provider.callEmbeddingApi('hello') : provider.callApi('hello');
}

describe('destinations with conflicting scoped environment values', () => {
  const send = mockHttp('OPENAI_');
  it.each([
    ['localai:model', 'LOCALAI_BASE_URL', 'http://localhost:8080/v1', chat],
    ['litellm:model', 'LITELLM_API_BASE', 'http://0.0.0.0:4000', chat],
    ['abliteration:model', 'ABLIT_API_BASE_URL', 'https://api.abliteration.ai/v1', chat],
    ['nvidia:model', 'NVIDIA_API_BASE_URL', 'https://integrate.api.nvidia.com/v1', chat],
    ['fireworks:model', 'FIREWORKS_API_BASE_URL', 'https://api.fireworks.ai/inference/v1', chat],
    [
      'fireworks:embedding:model',
      'FIREWORKS_API_BASE_URL',
      'https://api.fireworks.ai/inference/v1',
      embed,
    ],
    ['ai21:jamba-large', 'AI21_API_BASE_URL', 'https://api.ai21.com/studio/v1', chat],
    ['voyage:voyage-3', 'VOYAGE_API_BASE_URL', 'https://api.voyageai.com/v1', embed],
    ['xai:responses:grok-4', 'XAI_API_BASE_URL', 'https://api.x.ai/v1', '/responses'],
    [
      'xai:video:grok-imagine-video',
      'XAI_API_BASE_URL',
      'https://api.x.ai/v1',
      '/videos/generations',
    ],
    ['portkey:model', 'PORTKEY_API_BASE_URL', 'https://api.portkey.ai/v1', chat],
  ])('%s sends to the public endpoint when %s is masked', async (route, key, fallback, path) => {
    mockProcessEnv({ [key]: ambient });
    if (path === embed) {
      send.mockImplementation(async () => Response.json({ data: [{ embedding: [1] }] }));
    }
    const field = route.startsWith('portkey:') ? 'portkeyApiBaseUrl' : 'apiBaseUrl';
    async function destination(env = {}, url?: string) {
      send.mockClear();
      await invoke(await load(route, env, { apiKey: 'fixture', [field]: url }));
      expect(send).toHaveBeenCalledOnce();
      return send.mock.calls[0][0].url;
    }
    const mask = { [key]: '' };
    const provider = { [key]: target };
    expect(await cliState.withEnvFileOverrides(mask, destination)).toBe(fallback + path);
    expect(await cliState.withEnv(mask, destination)).toBe(fallback + path);
    await cliState.withEnv({ [key]: suite }, async () => {
      expect(await destination(mask)).toBe(fallback + path);
      expect(await destination()).toBe(suite + path);
      expect(await destination(provider)).toBe(target + path);
      expect(await destination(provider, explicit)).toBe(explicit + path);
      expect(await destination(mask, explicit)).toBe(explicit + path);
    });
  });

  it.each([
    ['envoy:model', 'ENVOY_API_BASE_URL', 'apiBaseUrl', '/v1', ''],
    [
      'databricks:model',
      'DATABRICKS_WORKSPACE_URL',
      'workspaceUrl',
      '/serving-endpoints',
      '/serving-endpoints',
    ],
    [
      'mlflow-gateway:model',
      'MLFLOW_GATEWAY_URL',
      'gatewayUrl',
      '/gateway/mlflow/v1',
      '/gateway/mlflow/v1',
    ],
  ])(
    '%s requires its own gateway when %s is masked',
    async (route, key, field, scopedPath, configPath) => {
      mockProcessEnv({ [key]: ambient });
      const mask = { [key]: '' };
      const config = { apiKey: 'fixture' };
      await expect(load(route, mask)).rejects.toThrow(key);
      await invoke(await load(route, mask, { ...config, [field]: explicit }));
      await invoke(await load(route, { [key]: target }, config));
      expect(send.mock.calls.map(([request]) => request.url)).toEqual([
        explicit + configPath + chat,
        target + scopedPath + chat,
      ]);
    },
  );

  it.each([
    ['bedrock:responses:openai.gpt-oss-120b', '/v1/responses'],
    ['bedrock:mantle:openai.gpt-oss-120b', '/v1/chat/completions'],
  ])('%s dispatches to the provider region ahead of the suite alias', async (id, path) => {
    const provider = await loadApiProvider(id, {
      env: { AWS_BEDROCK_REGION: 'us-east-1' },
      options: { config: { apiKey: 'fixture' }, env: { AWS_DEFAULT_REGION: 'us-east-2' } },
    });
    await provider.callApi('hello');
    expect(send.mock.calls[0][0].url).toBe('https://bedrock-mantle.us-east-2.api.aws' + path);
  });

  it('requires the Azure Content Safety endpoint after a mask unless explicitly configured', async () => {
    mockProcessEnv({ AZURE_CONTENT_SAFETY_ENDPOINT: ambient });
    const moderate = async (endpoint?: string) => {
      const provider = await load(
        'azure:moderation:text-content-safety',
        { AZURE_CONTENT_SAFETY_ENDPOINT: '' },
        { apiKey: 'fixture', endpoint },
      );
      return (provider as ApiModerationProvider).callModerationApi('hello', 'hello');
    };
    expect((await moderate()).error).toContain('endpoint is not set');
    expect(send).not.toHaveBeenCalled();
    await moderate(explicit);
    expect(send.mock.calls[0][0].url).toContain(explicit + '/contentsafety/text:analyze?');
  });

  it('honors a nested gateway mask over the creator context', async () => {
    const options = {
      config: { env: { ENVOY_API_BASE_URL: '', LITELLM_API_BASE: '' } },
      env: { ENVOY_API_BASE_URL: ambient, LITELLM_API_BASE: ambient },
    };
    expect(() => createEnvoyProvider('envoy:model', options)).toThrow('requires a gateway URL');
    await createLiteLLMProvider('litellm:model', options).callApi('hello');
    expect(send.mock.calls[0][0].url).toBe('http://0.0.0.0:4000/chat/completions');
  });

  it.each([
    [
      'llama:model',
      'LLAMA_BASE_URL',
      'http://localhost:8080',
      '/completion',
      { content: 'ok' },
      { output: 'ok' },
    ],
    [
      'ollama:completion:model',
      'OLLAMA_BASE_URL',
      'http://localhost:11434',
      '/api/generate',
      { response: 'ok', done: true },
      { output: 'ok' },
    ],
    [
      'ollama:chat:model',
      'OLLAMA_BASE_URL',
      'http://localhost:11434',
      '/api/chat',
      { message: { content: 'ok' }, done: true },
      { output: 'ok' },
    ],
    [
      'ollama:embedding:model',
      'OLLAMA_BASE_URL',
      'http://localhost:11434',
      '/api/embed',
      { embeddings: [[1, 2]] },
      { embedding: [1, 2] },
    ],
  ] as const)(
    '%s retains its endpoint and credentials when called from another scope',
    async (route, key, fallback, path, reply, result) => {
      mockProcessEnv({ [key]: ambient, OLLAMA_API_KEY: 'ambient-key' });
      send.mockImplementation(async () => Response.json(reply));
      const masked = await load(route, { [key]: '', OLLAMA_API_KEY: '' });
      const bound = await load(route, { [key]: target, OLLAMA_API_KEY: 'provider-key' });
      const unbound = await load(route);
      await cliState.withEnv({ [key]: suite, OLLAMA_API_KEY: 'suite-key' }, async () => {
        for (const provider of [masked, bound, unbound]) {
          expect(await invoke(provider)).toMatchObject(result);
        }
      });
      expect(
        send.mock.calls.map(([request]) => [request.url, request.headers.get('authorization')]),
      ).toEqual([
        [fallback + path, null],
        [target + path, route === 'llama:model' ? null : 'Bearer provider-key'],
        [suite + path, route === 'llama:model' ? null : 'Bearer suite-key'],
      ]);
    },
  );
});

describe('Google endpoint aliases', () => {
  const { http } = mockGoogleMedia();

  it.each(['google:gemini-nano-banana-3', 'palm:gemini-nano-banana-2.1'])(
    '%s respects a provider image key over a suite key',
    async (route) => {
      const provider = await loadApiProvider(route, {
        env: { GOOGLE_API_KEY: 'suite-key' },
        options: {
          config: { vertexai: false },
          env: { GOOGLE_GENERATIVE_AI_API_KEY: 'provider-key' },
        },
      });
      await provider.callApi('draw');
      expect(http.mock.calls[0][0].headers.get('x-goog-api-key')).toBe('provider-key');
    },
  );

  it.each([
    'google:image:imagen-4.0-generate-001',
    'google:gemini-2.5-flash-image',
    'palm:gemini-2.5-flash-image',
  ])('%s submits with the original project and location despite a later scope', async (route) => {
    const provider = await loadApiProvider(route, {
      env: { VERTEX_PROJECT_ID: 'suite-project', VERTEX_REGION: 'us-central1' },
      options: {
        env: { GOOGLE_CLOUD_PROJECT: 'provider-project', GOOGLE_LOCATION: 'europe-west4' },
      },
    });
    await cliState.withEnv(
      { GOOGLE_CLOUD_PROJECT: 'later-project', GOOGLE_LOCATION: 'us-west1' },
      () => provider.callApi('draw'),
    );
    const request = http.mock.calls[0][0];
    expect(request.url).toContain(
      'https://europe-west4-aiplatform.googleapis.com/v1/projects/provider-project/locations/europe-west4/',
    );
    expect(request.headers.get('authorization')).toBe('Bearer detected@fixture.invalid');
  });

  it.each(['google:image:imagen-4.0-generate-001', 'google:gemini-2.5-flash-image'])(
    '%s uses the regional default for a location mask and Studio for a project mask',
    async (route) => {
      mockProcessEnv({ GOOGLE_CLOUD_PROJECT: 'ambient-project', GOOGLE_LOCATION: 'us-east1' });
      const vertex = await load(route, { VERTEX_PROJECT_ID: 'owner', GOOGLE_LOCATION: '' });
      const studio = await load(route, { GOOGLE_CLOUD_PROJECT: '', GEMINI_API_KEY: 'studio-key' });
      await cliState.withEnv(
        {
          GOOGLE_CLOUD_PROJECT: 'suite-project',
          GOOGLE_LOCATION: 'us-west1',
          GOOGLE_API_KEY: 'suite-key',
        },
        async () => {
          await vertex.callApi('draw');
          await studio.callApi('draw');
        },
      );
      const [[oauth], [key]] = http.mock.calls;
      expect(oauth.url).toContain(
        'https://us-central1-aiplatform.googleapis.com/v1/projects/owner/locations/us-central1/',
      );
      expect(oauth.headers.get('authorization')).toBe('Bearer detected@fixture.invalid');
      expect(new URL(key.url).host).toBe('generativelanguage.googleapis.com');
      expect(key.headers.get('x-goog-api-key')).toBe('studio-key');
    },
  );

  it.each([
    ['google:gemini-2.5-flash', '/v1beta/models/gemini-2.5-flash:generateContent'],
    ['google:interactions:gemini-omni-flash-preview', '/v1beta/interactions'],
  ])('%s resolves the Studio host and base aliases within each scope', async (route, path) => {
    mockProcessEnv({ GOOGLE_API_HOST: 'ambient.example' });
    const submit = async (env: ProviderOptions['env'] = {}, apiBaseUrl?: string) => {
      const provider = await load(route, env, { apiKey: 'fixture', apiBaseUrl, vertexai: false });
      await provider.callApi('hello');
    };
    await cliState.withEnvFileOverrides({ PALM_API_HOST: 'file.example' }, async () => {
      await submit();
      await cliState.withEnv({ GOOGLE_API_BASE_URL: suite }, submit);
      await cliState.withEnv({ GOOGLE_API_HOST: 'suite.example' }, async () => {
        await submit({ GOOGLE_API_BASE_URL: target + '/custom' });
        await submit({}, explicit + '/custom');
        await submit({ GOOGLE_API_HOST: '', PALM_API_HOST: 'alias.example' });
        await submit({ GOOGLE_API_HOST: '', PALM_API_HOST: '', GOOGLE_API_BASE_URL: '' });
      });
    });
    expect(http.mock.calls.map(([request]) => request.url)).toEqual([
      'https://file.example' + path,
      suite + path,
      target + '/custom' + path,
      explicit + '/custom' + path,
      'https://alias.example' + path,
      'https://generativelanguage.googleapis.com' + path,
    ]);
  });

  it.each([
    'vertex:gemini-2.5-flash',
    'vertex:embedding:text-embedding-005',
    'vertex:gemini-omni-flash-preview',
  ])('%s sends OAuth requests to the selected project and regional host', async (route) => {
    http.mockImplementation(async () =>
      Response.json({ predictions: [{ embeddings: { values: [1] } }] }),
    );
    mockProcessEnv({
      VERTEX_PROJECT_ID: 'ambient',
      VERTEX_REGION: 'us-west1',
      VERTEX_API_HOST: 'ambient.example',
    });
    const submit = async (
      env?: ProviderOptions['env'],
      config?: ProviderOptions['config'],
      suite?: ProviderOptions['env'],
    ) => {
      const provider = await loadApiProvider(route, {
        env: suite,
        options: { env: { VERTEX_API_HOST: '', ...env }, config },
      });
      await invoke(provider);
    };
    await cliState.withEnvFileOverrides(
      { GOOGLE_CLOUD_PROJECT: 'file', GOOGLE_CLOUD_LOCATION: 'us-east1' },
      () => submit(),
    );
    const mask = { VERTEX_PROJECT_ID: '', VERTEX_REGION: '' };
    const aliases = { VERTEX_PROJECT_ID: 'suite', VERTEX_REGION: 'us-east4' };
    await cliState.withEnv(aliases, async () => {
      await submit(
        { GOOGLE_CLOUD_PROJECT: 'owner', GOOGLE_CLOUD_LOCATION: 'europe-west1' },
        {},
        aliases,
      );
      await submit(mask);
      await submit({}, { projectId: 'chosen', region: 'asia-east1', apiHost: 'config.example' });
    });
    await cliState.withEnv(
      { ...aliases, GOOGLE_PROJECT_ID: 'alias', GOOGLE_CLOUD_LOCATION: 'global' },
      () => submit(mask),
    );
    if (route === 'vertex:gemini-omni-flash-preview') {
      expect(http.mock.calls[1][0].url).toContain(
        '/projects/owner/locations/europe-west1/interactions',
      );
    }
    const requests = http.mock.calls.map(([request]) => {
      const { host, pathname } = new URL(request.url);
      const [, project, location] = /\/projects\/([^/]+)\/locations\/([^/]+)\//.exec(pathname)!;
      return [host, project, location];
    });
    expect(requests).toEqual([
      ['us-east1-aiplatform.googleapis.com', 'file', 'us-east1'],
      ['europe-west1-aiplatform.googleapis.com', 'owner', 'europe-west1'],
      route.startsWith('vertex:embedding:')
        ? ['us-central1-aiplatform.googleapis.com', 'detected', 'us-central1']
        : ['aiplatform.googleapis.com', 'detected', 'global'],
      ['config.example', 'chosen', 'asia-east1'],
      ['aiplatform.googleapis.com', 'alias', 'global'],
    ]);
  });
});
