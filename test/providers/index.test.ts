import fs from 'node:fs';
import path from 'node:path';

import { afterEach, aroundEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import cliState from '../../src/cliState';
import logger from '../../src/logger';
import { AnthropicCompletionProvider } from '../../src/providers/anthropic/completion';
import { AzureCompletionProvider } from '../../src/providers/azure/completion';
import { VertexChatProvider, VertexEmbeddingProvider } from '../../src/providers/google/vertex';
import {
  getProviderIds,
  loadApiProvider,
  loadApiProviders,
  resolveProvider,
  resolveProviderConfigs,
} from '../../src/providers/index';
import { OpenAICodexAppServerProvider } from '../../src/providers/openai/codex-app-server';
import { VoyageEmbeddingProvider } from '../../src/providers/voyage';
import { ProviderSchemas } from '../../src/types/api/providers';
import * as cloud from '../../src/util/cloud';
import { checkProviderApiKeys, isProviderAllowed } from '../../src/util/provider';
import { createTempDir, mockProcessEnv, removeTempDir } from '../util/utils';
import { mockHttp } from './mockHttp';
import { withoutCache } from './openai/shared';

import type { ApiProvider } from '../../src/types/index';

function directory(files: Record<string, string>) {
  const dir = createTempDir();
  onTestFinished(() => removeTempDir(dir));
  for (const [name, contents] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), contents);
  }
  return dir;
}
const http = mockHttp('AZURE_');
const prompt = 'Question';

async function send(provider: ApiProvider, reply: object) {
  http.mockClear();
  http.mockResolvedValueOnce(Response.json(reply));
  const result = await provider.callApi(prompt);
  expect(http).toHaveBeenCalledOnce();
  return { result, request: http.mock.calls[0][0] };
}

aroundEach(withoutCache);
afterEach(() => vi.restoreAllMocks());

describe('loadApiProvider', () => {
  it('rejects the retired first-party completion default', async () => {
    await expect(loadApiProvider('openai:completion')).rejects.toThrow('has been retired');
    expect(http).not.toHaveBeenCalled();
  });

  const gateway = 'https://gateway.example/v1';
  it.each([
    ['openai:assistant:foobar', gateway, '/threads/runs', { assistant_id: 'foobar' }],
    ['openai:completion:text-davinci-003', gateway, '/completions', { model: 'text-davinci-003' }],
    [
      'openai:chat:gpt-4.1-mini',
      'https://api.openai.com/v1',
      '/chat/completions',
      { model: 'gpt-4.1-mini' },
    ],
  ] as const)('routes %s to the configured API', async (id, apiBaseUrl, path, body) => {
    const provider = await loadApiProvider(id, {
      options: { config: { apiBaseUrl, apiKey: 'test-key' } },
    });
    http.mockResolvedValueOnce(
      Response.json({ error: { message: 'Request rejected' } }, { status: 400 }),
    );
    expect((await provider.callApi('Question')).error).toContain('Request rejected');
    expect(http).toHaveBeenCalledOnce();
    const [request] = http.mock.calls[0];
    expect(request.url).toBe(apiBaseUrl + path);
    expect(await request.json()).toMatchObject(body);
  });

  it.each(['azure', 'azureopenai'])(
    'uses the rendered %s deployment and returns the assistant answer after context',
    async (prefix) => {
      mockProcessEnv({
        MY_DEPLOYMENT: 'writer',
        AZURE_ENDPOINT: 'test.openai.azure.com',
        API_VERSION: '2024-02-15',
      });
      const sources = [{ type: 'AzureCognitiveSearch' }];
      const provider = await loadApiProvider(prefix + ':chat:{{ env.MY_DEPLOYMENT }}', {
        options: {
          config: {
            apiKey: 'test-key',
            apiHost: '{{ env.AZURE_ENDPOINT }}',
            apiVersion: '{{ env.API_VERSION }}',
            dataSources: sources,
            body: { message: '{{ vars.userMessage }}' },
          },
        },
      });
      expect(provider.config.body.message).toBe('{{ vars.userMessage }}');
      const { result, request } = await send(provider, {
        choices: [
          { message: { role: 'system', content: 'Search context' } },
          { message: { role: 'assistant', content: 'Answer' } },
        ],
        usage: { total_tokens: 10, prompt_tokens: 5, completion_tokens: 5 },
      });
      expect(request.url).toBe(
        'https://test.openai.azure.com/openai/deployments/writer/extensions/chat/completions?api-version=2024-02-15',
      );
      expect((await request.json()).dataSources).toEqual(sources);
      expect(result.output).toBe('Answer');
      expect(result.tokenUsage).toEqual({ total: 10, prompt: 5, completion: 5 });
    },
  );

  it('accepts a legacy Anthropic completion route without a model', async () => {
    const provider = await loadApiProvider('anthropic:completion');
    expect(provider).toBeInstanceOf(AnthropicCompletionProvider);
  });

  it('passes a URL containing colons to the webhook', async () => {
    const provider = await loadApiProvider('webhook:http://example.com/webhook');
    const { request, result } = await send(provider, { output: 'Answer' });
    expect(request.url).toBe('http://example.com/webhook');
    expect((await request.json()).prompt).toBe(prompt);
    expect(result.output).toBe('Answer');
  });

  it.each([
    ['azureopenai:completion:text-davinci-003', AzureCompletionProvider, 'azure:text-davinci-003'],
    ['voyage:voyage-2', VoyageEmbeddingProvider, 'voyage:voyage-2'],
    ['vertex:chat:vertex-chat-model', VertexChatProvider, 'vertex:vertex-chat-model'],
    ['vertex:vertex-chat-model', VertexChatProvider, 'vertex:vertex-chat-model'],
  ] as const)('loads the adapter for %s', async (route, adapter, id) => {
    const provider = await loadApiProvider(route);
    expect(provider).toBeInstanceOf(adapter);
    expect(provider.id()).toBe(id);
  });

  it.each(['abliteration:chat', 'abliteration:'])('rejects malformed route %s', async (id) => {
    await expect(loadApiProvider(id)).rejects.toThrow(
      /requires a model name.*abliteration:<model_name> or abliteration:chat:<model_name>/,
    );
  });

  it.each([
    ['embedding', 'gemini-embedding-001'],
    ['embedding', 'vertex-embedding-model'],
    ['embeddings', 'vertex-embedding-model'],
  ])('retains the Vertex %s region and truncation preference for %s', async (task, model) => {
    const provider = await loadApiProvider('vertex:' + task + ':' + model, {
      options: { config: { autoTruncate: true, region: 'us-west1' } },
    });
    expect(provider).toBeInstanceOf(VertexEmbeddingProvider);
    expect(provider.id()).toBe('vertex:' + model);
    expect(provider.config).toMatchObject({ autoTruncate: true, region: 'us-west1' });
  });

  it.each(['google:video:veo-3.1-generate-preview', 'vertex:video:veo-3.1-generate-001'])(
    'preserves an explicit basePath when loading %s',
    async (providerPath) => {
      const basePath = directory({});
      const provider = await loadApiProvider(providerPath, {
        basePath: directory({}),
        options: {
          config: { basePath, apiKey: 'key', projectId: 'fixture', image: 'file://missing' },
        },
      });
      expect(provider.id()).toBe(providerPath);
      expect((await provider.callApi(prompt)).error).toContain(path.join(basePath, 'missing'));
    },
  );

  it.each(['modelslab:image:', 'typesafe:'])('rejects %s without a model', async (id) => {
    await expect(loadApiProvider(id)).rejects.toThrow(/Model name is required/);
  });

  it('uses the local ModelsLab credential for the named image model', async () => {
    mockProcessEnv({ PROMPTFOO_INLINE_MEDIA: 'true' });
    const provider = await loadApiProvider('modelslab:image:flux', {
      options: { env: { MODELSLAB_API_KEY: 'provider-key' } },
      env: { MODELSLAB_API_KEY: 'context-key' },
    });
    expect(provider.id()).toBe('modelslab:image:flux');
    const { request, result } = await send(provider, {
      status: 'success',
      output: ['https://cdn.example/image.jpg'],
    });
    expect(await request.json()).toMatchObject({ key: 'provider-key', model_id: 'flux' });
    expect(result.output).toBe('![Question](https://cdn.example/image.jpg)');
  });

  it.each(['jev-latest', 'jev-1.13.0'])(
    'classifies with %s and the local TypeSafe credential',
    async (model) => {
      const scores = { help: 0.7, billing: 0.3 };
      http.mockResolvedValueOnce(
        Response.json({
          model,
          answers: { classification: { type: 'choice', probabilities: scores } },
        }),
      );
      const provider = await loadApiProvider('typesafe:' + model, {
        options: {
          env: { TYPESAFE_API_KEY: 'provider-key' },
          config: { instructions: 'Which team?', labels: ['help', 'billing'] },
        },
        env: { TYPESAFE_API_KEY: 'context-key' },
      });
      expect(provider.id()).toBe('typesafe:' + model);
      expect((await provider.callClassificationApi!(prompt)).classification).toEqual(scores);
      const req = http.mock.calls[0][0];
      expect(req.headers.get('authorization')).toBe('Bearer provider-key');
      expect((await req.json()).model).toBe(model);
    },
  );
  it('loads a custom JavaScript provider from relative and absolute files', async () => {
    const basePath = directory({
      'custom.cjs':
        "module.exports = class { id(){return 'my-api'} async callApi(prompt){return {output:'Processed '+prompt}} }",
    });
    const file = path.join(basePath, 'custom.cjs');
    const providers = await loadApiProviders([
      'file://' + path.relative(process.cwd(), file),
      'file://' + file,
    ]);
    expect(providers.map((p) => p.id())).toEqual(['my-api', 'my-api']);
    expect(await providers[0].callApi('Question')).toEqual({ output: 'Processed Question' });
  });

  it('rejects an unidentified provider with its ID', async () => {
    await expect(loadApiProvider('unknown:provider')).rejects.toThrow(
      /Could not identify provider:.*unknown:provider/,
    );
  });

  it('validates a linked target from a file and propagates a cloud access failure', async () => {
    const id = 'promptfoo://provider/12345678-1234-1234-1234-123456789abc';
    const validate = vi
      .spyOn(cloud, 'validateLinkedTargetId')
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('Access denied'));
    const basePath = directory({
      'target.yaml': 'id: echo\nconfig:\n  linkedTargetId: ' + id,
      'local.yaml': 'id: echo',
    });
    await loadApiProvider('file://local.yaml', { basePath });
    expect(validate).not.toHaveBeenCalled();
    const result = await loadApiProvider('file://target.yaml', { basePath });
    expect(result.config.linkedTargetId).toBe(id);
    expect(validate).toHaveBeenCalledWith(id);
    await expect(loadApiProvider('file://target.yaml', { basePath })).rejects.toThrow(
      'Access denied',
    );
  });
});

describe('provider configuration', () => {
  it('renders file templates in direct, list and pre-resolved providers, preserving unknown env names (#7079)', async () => {
    mockProcessEnv({
      TEMPLATE_HOST: 'service',
      TEMPLATE_TOKEN: 'secret',
      TEMPLATE_VERSION: undefined,
    });
    const basePath = directory({
      'provider.yaml': [
        'id: https://{{env.TEMPLATE_HOST}}.example/{{env.TEMPLATE_VERSION}}',
        'config:',
        '  method: GET',
        '  headers:',
        '    Cookie: SESSION={{env.TEMPLATE_TOKEN}}',
      ].join('\n'),
    });
    const ref = 'file://provider.yaml';
    const single = await loadApiProvider(ref, { basePath });
    const [listed] = await loadApiProviders(ref, { basePath });
    const raw = resolveProviderConfigs([ref], { basePath });
    const [resolved] = await loadApiProviders(raw);
    for (const provider of [single, listed, resolved]) {
      expect(provider.id()).toBe('https://service.example/{{env.TEMPLATE_VERSION}}');
      expect(provider.config.headers.Cookie).toBe('SESSION=secret');
    }
  });

  it.each(['http', 'https'])(
    'uses explicit options over file and context env in the %s request',
    async (scheme) => {
      const basePath = directory({
        'provider.json': JSON.stringify({
          id: scheme + '://{{ env.HOST }}.example/api',
          env: { HOST: 'file-default' },
          config: {
            method: 'GET',
            headers: { Authorization: 'Bearer {{ env.HOST }}' },
            transformResponse: 'json.answer',
          },
        }),
      });
      const provider = await loadApiProvider('file://provider.json', {
        basePath,
        env: { HOST: 'context' },
        options: { env: { HOST: 'explicit' } },
      });
      const { result, request } = await send(provider, { answer: 'Answer' });
      const url = scheme + '://explicit.example/api';
      expect(provider.id()).toBe(url);
      expect(request.url).toBe(url);
      expect(request.method).toBe('GET');
      expect(request.headers.get('authorization')).toBe('Bearer explicit');
      expect(result.output).toBe('Answer');
    },
  );

  it('renders labels and URLs independently across concurrent provider loads', async () => {
    const [dev, prod] = await Promise.all(
      ['dev', 'prod'].map((host) =>
        loadApiProvider('https://{{ env.HOST }}.example:{{ env.PORT }}/query', {
          env: { HOST: 'context', PORT: '8080' },
          options: {
            env: { HOST: host },
            label: '{{ env.HOST }}',
            config: { method: 'GET' },
            delay: 500,
          },
        }),
      ),
    );
    expect(dev.id()).toBe('https://dev.example:8080/query');
    expect(prod.id()).toBe('https://prod.example:8080/query');
    expect(dev.label).toBe('dev');
    expect(prod.label).toBe('prod');
    expect(prod.delay).toBe(500);
  });
  it('sends Chat to the Cohere Model Vault from both provider-test schemas', async () => {
    const providerOptions = {
      id: 'cohere:chat:command-a-03-2025',
      env: { COHERE_API_BASE_URL: 'https://vault.example.com' },
      config: { apiKey: 'key', apiBaseUrl: '{{ env.COHERE_API_BASE_URL }}' },
    };
    for (const options of [
      ProviderSchemas.Test.Request.parse({ providerOptions }).providerOptions,
      ProviderSchemas.TestSession.Request.parse({ provider: providerOptions }).provider,
    ]) {
      expect(options.env?.COHERE_API_BASE_URL).toBe('https://vault.example.com');
      const provider = await loadApiProvider(options.id, { options });
      const { result, request } = await send(provider, { text: 'Hello' });
      expect(request.url).toBe('https://vault.example.com/v1/chat');
      expect(result.output).toBe('Hello');
    }
  });

  it('resolves env templates inside per-server MCP env maps', async () => {
    const server = {
      name: 'local',
      command: 'node',
      args: ['server.js'],
      env: { SERVER_TOKEN: '{{ env.MY_MCP_TOKEN }}', LOG_LEVEL: 'debug' },
    };
    const provider = await loadApiProvider('echo', {
      options: {
        env: { MY_MCP_TOKEN: 'resolved-secret' },
        config: { mcp: { enabled: true, servers: [server] } },
      },
    });
    expect(provider.config.mcp.servers[0].env).toEqual({
      SERVER_TOKEN: 'resolved-secret',
      LOG_LEVEL: 'debug',
    });
  });

  const cliUrl = 'https://cli-state.example.com/v1';
  const scopedUrl = 'https://context.example.com/v1';
  it.each([
    ['abliteration:chat:custom-model', { ABLIT_API_BASE_URL: scopedUrl }, scopedUrl],
    ['abliteration:custom-model', undefined, cliUrl],
    ['abliteration:custom-model', {}, 'https://api.abliteration.ai/v1'],
  ] as const)(
    'sends %s with the local credential to the endpoint selected by suite env %j',
    async (id, env, url) => {
      mockProcessEnv({ ABLIT_KEY: 'host-key', ABLIT_API_BASE_URL: undefined });
      const previous = cliState.config;
      cliState.config = { env: { ABLIT_API_BASE_URL: cliUrl } };
      try {
        const options = { env: { ABLIT_KEY: 'provider-key' } };
        const provider =
          id === 'abliteration:custom-model' && env !== undefined
            ? (await loadApiProviders([{ id, ...options }], { env }))[0]
            : await loadApiProvider(id, { options, env });
        expect(provider.id()).toBe('abliteration:custom-model');
        const { result, request } = await send(provider, {
          choices: [{ message: { content: 'Answer', reasoning_content: 'Hidden' } }],
        });
        expect(request.url).toBe(url + '/chat/completions');
        expect(request.headers.get('authorization')).toBe('Bearer provider-key');
        expect((await request.json()).model).toBe('custom-model');
        expect(result.output).toBe('Answer');
      } finally {
        cliState.config = previous;
      }
    },
  );

  it.each(['codex-app-server', 'codex-desktop'])(
    'loads the declared %s model and local credential from the list',
    async (subtype) => {
      const id = 'openai:' + subtype + ':gpt-5.4';
      const [provider] = await loadApiProviders(
        [{ id, env: { OPENAI_API_KEY: 'configured-key' } }],
        { env: { OPENAI_API_KEY: 'suite-key', CODEX_API_KEY: 'suite-alias' } },
      );
      expect(provider).toBeInstanceOf(OpenAICodexAppServerProvider);
      expect(provider.id()).toBe(id);
      expect(provider.config.model).toBe('gpt-5.4');
      expect((provider as OpenAICodexAppServerProvider).getApiKey()).toBe('configured-key');
      expect(provider).not.toHaveProperty('env.CODEX_API_KEY');
      expect(checkProviderApiKeys([provider]).size).toBe(0);
    },
  );

  it('uses the suite credential for an unqualified app server', async () => {
    const provider = await loadApiProvider('openai:codex-app-server', {
      env: { OPENAI_API_KEY: 'context-key' },
    });
    expect((provider as OpenAICodexAppServerProvider).getApiKey()).toBe('context-key');
  });
});

describe('loadApiProviders', () => {
  it.each([2.5, 3, 0, false, true, 9n, '1.10'])('uses a string label for %s', async (label) => {
    const provider = await loadApiProvider('echo', { options: { label: label as string } });
    expect(provider.label).toBe(String(label));
    expect(isProviderAllowed(provider, [String(label)])).toBe(true);
    expect(isProviderAllowed(provider, ['missing'])).toBe(false);
  });

  it('matches numeric labels in a YAML provider file', async () => {
    const basePath = directory({
      'labels.yaml': '- id: echo\n  label: 2.5\n- id: echo\n  label: 3\n',
    });
    const providers = await loadApiProviders('file://labels.yaml', { basePath });
    expect(providers.map((provider) => provider.label)).toEqual(['2.5', '3']);
    expect(isProviderAllowed(providers[0], ['2.*'])).toBe(true);
    expect(isProviderAllowed(providers[0], ['3'])).toBe(false);
  });

  it.each([3, false, 0])(
    'uses the same string ID and label for a function labeled %s',
    async (label) => {
      const fn = async (input: string) => ({ output: input });
      Object.assign(fn, { label });
      const id = String(label);
      expect(getProviderIds(fn)).toEqual([id]);
      const [single] = await loadApiProviders(fn);
      const [listed] = await loadApiProviders([fn]);
      for (const provider of [single, listed, await resolveProvider(fn, {})]) {
        expect(provider.id()).toBe(id);
        expect(provider.label).toBe(id);
        expect(isProviderAllowed(provider, [id])).toBe(true);
        expect(await provider.callApi('hello')).toEqual({ output: 'hello' });
      }
      expect(fn).toHaveProperty('label', label);
    },
  );

  it.each([
    { label: { name: 'ignored' }, kind: 'an object' },
    { label: ['ignored'], kind: 'an array' },
  ])(
    'ignores $kind without including the provider path in the warning',
    async ({ label, kind }) => {
      const warn = vi.spyOn(logger, 'warn');
      // Loading only: this placeholder command is never invoked.
      const provider = await loadApiProvider('exec:fixture private-marker', {
        options: { label: label as unknown as string },
      });
      expect(provider.label).toBe('');
      const warnings = warn.mock.calls.map(([message]) => String(message)).join('\n');
      expect(warnings).toContain('expected a string, got ' + kind);
      expect(warnings).not.toContain('private-marker');
      expect(warnings).not.toContain('ignored');
    },
  );

  it('retains callable metadata in single, listed and grading providers', async () => {
    const metadata = {
      label: 'reviewer',
      prompts: ['selected'],
      transform: (s: string) => s.toUpperCase(),
      delay: 250,
      inputs: [{ role: 'user', content: 'input' }],
      config: { color: 'blue' },
    };
    const fn = Object.assign(async function (this: ApiProvider, input: string) {
      return {
        output: [input, this.id(), cliState.env?.PROJECT],
        tokenUsage: { total: 10, prompt: 5, completion: 5 },
      };
    }, metadata);
    const opts = { env: { PROJECT: 'team' } };
    const [single] = await loadApiProviders(fn, opts);
    const list = await loadApiProviders([fn, fn], opts);
    expect(getProviderIds([fn, fn])).toEqual(['reviewer', 'reviewer']);
    expect(list).toHaveLength(2);
    for (const provider of [single, ...list, await resolveProvider(fn, {}, opts)]) {
      expect(provider.id()).toBe('reviewer');
      expect(provider).toMatchObject(metadata);
      expect(await cliState.withEnv({ PROJECT: 'other' }, () => provider.callApi('test'))).toEqual({
        output: ['test', 'reviewer', 'team'],
        tokenUsage: { total: 10, prompt: 5, completion: 5 },
      });
    }
  });

  it('preserves standalone instances through config resolution and loading', async () => {
    const provider = await loadApiProvider('echo');
    expect(getProviderIds(provider)).toEqual(['echo']);
    expect(resolveProviderConfigs(provider)).toBe(provider);
    expect((await loadApiProviders(provider))[0]).toBe(provider);
  });
  it('gives anonymous functions positional IDs and leaves omitted metadata absent', async () => {
    const fn = async (input: string) => ({ output: input });
    expect(getProviderIds(fn)).toEqual(['custom-function']);
    expect(resolveProviderConfigs(fn)).toBe(fn);
    const [single] = await loadApiProviders(fn);
    const [listed] = await loadApiProviders([fn]);
    const grading = await resolveProvider(fn, {});
    expect(single.id()).toBe('custom-function');
    expect(listed.id()).toBe('custom-function-0');
    expect(grading.id()).toBe('custom-function');
    expect(await grading.callApi('Hi')).toEqual({ output: 'Hi' });
    for (const field of ['label', 'prompts', 'transform', 'delay', 'inputs', 'config']) {
      expect(listed).not.toHaveProperty(field);
    }
  });
  it('loadApiProviders rejects id-only objects instead of treating them as ApiProvider instances', async () => {
    await expect(loadApiProviders([{ id: () => 'missing-call-api' }] as any)).rejects.toThrow(
      'Invalid provider at index 0',
    );
  });
});

describe('getProviderIds', () => {
  it('reads config IDs without requiring installed providers or opening script files', () => {
    const basePath = directory({ 'provider.yml': 'id: example:one' });
    expect(getProviderIds('file://' + path.join(basePath, 'provider.yml'))).toEqual([
      'example:one',
    ]);
    expect(getProviderIds('file://custom.js')).toEqual(['file://custom.js']);
  });

  it('rejects a file entry without an ID', () => {
    const basePath = directory({ 'bad.yaml': '- id: echo\n- label: Missing' });
    expect(() => getProviderIds('file://' + path.join(basePath, 'bad.yaml'))).toThrow(
      /must have an id/,
    );
  });
  it.each([
    { config: { temperature: 0.5 } },
    { prompts: ['prompt1'] },
    {
      'openai:gpt-4o-mini': { config: { temperature: 0.5 } },
      'anthropic:messages:claude-3-5-sonnet-20241022': { config: { temperature: 0.4 } },
    },
  ])('rejects an ambiguous map %j at its original position', (candidate) => {
    expect(() => getProviderIds(['echo', candidate])).toThrow('Invalid provider at index 1');
  });

  it('formats invalid provider errors for circular objects', () => {
    const provider: any = { config: { temperature: 0.5 } };
    provider.self = provider;

    expect(() => getProviderIds([provider])).toThrow('Invalid provider at index 0');
  });

  it('throws error for invalid provider type', () => {
    expect(() => getProviderIds(null as any)).toThrow('Invalid providers list');
  });
});

it.each([getProviderIds, loadApiProviders])(
  '%s redacts config and header credentials in diagnostics',
  async (read) => {
    const bad = {
      config: { apiKey: 'sk-proj-invalid-provider-secret' },
      headers: { Authorization: 'Bearer invalid-provider-secret-token' },
    };
    // @ts-expect-error malformed input
    const error = Promise.resolve().then(() => read([bad]));
    await expect(error).rejects.toThrow(/Invalid provider at index 0.*\[REDACTED\]/s);
    await expect(error).rejects.not.toThrow('invalid-provider-secret');
  },
);

describe('resolveProvider', () => {
  it('loads a relative config with the supplied basePath and env on cache miss', async () => {
    const basePath = directory({ 'provider.yaml': 'id: echo\nlabel: "{{env.NAME}}"' });
    const provider = await resolveProvider(
      'file://provider.yaml',
      {},
      { basePath, env: { NAME: 'from env' } },
    );
    expect(provider.label).toBe('from env');
    expect((await provider.callApi('probe')).output).toBe('probe');
  });

  it.each([
    [null, /cannot be null or undefined/],
    [undefined, /cannot be null or undefined/],
    [false, /Invalid provider type.*boolean/],
    [1n, /Invalid provider type.*bigint/],
    [Symbol('invalid'), /Invalid provider type.*symbol/],
    [[], /must have an 'id' field/],
  ] as const)('reports invalid input %s', async (input, error) => {
    await expect(resolveProvider(input, {})).rejects.toThrow(error);
  });
});

describe('resolveProviderConfigs', () => {
  it('resolves nested files using the explicit or inherited base path', () => {
    const inherited = directory({ 'settings.json': '{"greeting":"inherited"}' });
    const configured = directory({ 'settings.json': '{"greeting":"configured"}' });
    const outer = directory({
      'provider.json': JSON.stringify({
        id: 'echo',
        config: { settings: 'file://./settings.json' },
      }),
    });
    const file = 'file://' + path.join(outer, 'provider.json');
    cliState.withBasePath(inherited, () => {
      expect(resolveProviderConfigs(file, { basePath: configured })).toEqual([
        { id: 'echo', config: { settings: { greeting: 'configured' } } },
      ]);
      expect(resolveProviderConfigs(file)).toEqual([
        { id: 'echo', config: { settings: { greeting: 'inherited' } } },
      ]);
      expect(cliState.basePath).toBe(inherited);
    });
  });
});
