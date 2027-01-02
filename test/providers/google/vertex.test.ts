import * as fs from 'node:fs';
import path from 'node:path';

import { JWT } from 'google-auth-library';
import {
  afterEach,
  aroundEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from 'vitest';
import * as cache from '../../../src/cache';
import cliState from '../../../src/cliState';
import logger from '../../../src/logger';
import { loadApiProvider } from '../../../src/providers';
import { getGoogleVertexProviders, VertexChatProvider } from '../../../src/providers/google/vertex';
import * as genaiTracer from '../../../src/tracing/genaiTracer';
import { createTempDir, mockProcessEnv, removeTempDir } from '../../util/utils';
import { installTracerSpy } from '../openai/tracing';
import { mockGoogleMedia, serviceAccount } from './mediaFixtures';

import type { GoogleProviderOptions } from '../../../src/providers/google/base';
import type { ClaudeRequest, GoogleProviderConfig } from '../../../src/providers/google/types';

const { http: send, grant, file } = mockGoogleMedia();
aroundEach((run) => cache.withCacheEnabled(true, run));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function configDir(files: Record<string, string>) {
  const dir = createTempDir();
  onTestFinished(() => removeTempDir(dir));
  for (const [file, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, file), content);
  }
  return dir;
}

function useCliBasePath(basePath: string) {
  const previous = cliState.basePath;
  cliState.basePath = basePath;
  onTestFinished(() => {
    cliState.basePath = previous;
  });
}

function serveCached(response: Record<string, unknown>) {
  vi.spyOn(cache.getCache(), 'get').mockResolvedValue(JSON.stringify(response));
}

function reply(data: unknown, status = 200) {
  send.mockImplementation(async () => Response.json(data, { status }));
}

function lastRequest() {
  return send.mock.lastCall![0];
}

function sentBody() {
  return lastRequest().clone().json();
}

function loadVertex(model: string, config: GoogleProviderConfig) {
  return loadApiProvider(`vertex:${model}`, { options: { config } });
}

function geminiText(text: string, usageMetadata?: Record<string, unknown>) {
  return { candidates: [{ content: { parts: [{ text }] } }], usageMetadata };
}

function claudeText(usage: Record<string, unknown> = { input_tokens: 20, output_tokens: 30 }) {
  return { content: [{ type: 'text', text: 'Response from Claude' }], usage };
}

it('routes each default grading role to its scoped project and host in the global location', async () => {
  mockProcessEnv({ GOOGLE_API_KEY: 'ambient-key', VERTEX_PROJECT_ID: 'ambient-project' });
  const defaults = getGoogleVertexProviders({
    VERTEX_API_HOST: 'gateway.example.test',
    GOOGLE_CLOUD_PROJECT: 'tenant',
    VERTEX_REGION: 'us-central1',
    GOOGLE_API_KEY: '',
  });
  expect(defaults.webSearchProvider.hasWebSearchCapability()).toBe(true);
  expect(defaults.gradingProvider.hasWebSearchCapability()).toBe(false);
  const other = getGoogleVertexProviders({ GOOGLE_CLOUD_PROJECT: 'other', GOOGLE_API_KEY: '' });
  reply(geminiText('graded'));
  const route = '/locations/global/publishers/google/models/gemini-3.8-flash:generateContent';
  for (const role of [
    'gradingProvider',
    'gradingJsonProvider',
    'suggestionsProvider',
    'synthesizeProvider',
    'webSearchProvider',
  ] as const) {
    const provider = defaults[role];
    expect(provider.id()).toBe('vertex:gemini-3.8-flash');
    expect((await provider.callApi(role)).output).toBe('graded');
    expect(lastRequest().url).toBe(`https://gateway.example.test/v1/projects/tenant${route}`);
  }
  reply({
    status: 'completed',
    steps: [{ type: 'model_output', content: [{ type: 'text', text: 'graded' }] }],
  });
  expect((await other.gradingProvider.callApi('question')).output).toBe('graded');
  expect(lastRequest().url).toBe(
    'https://aiplatform.googleapis.com/v1beta1/projects/other/locations/global/interactions',
  );
});

function llamaReply(content: string) {
  return {
    choices: [{ message: { content } }],
    usage: { total_tokens: 5, prompt_tokens: 2, completion_tokens: 3 },
  };
}

describe('Vertex response cache', () => {
  const privateSetting = 'private setting';
  const output = 'private response';
  const replayUsage = {
    total: 5,
    prompt: 2,
    completion: 3,
    cached: 5,
    numRequests: 0,
    incurredTokenUsage: {},
  };
  const examples = [
    {
      model: 'gemini-2.0-flash-001',
      otherModel: 'gemini-2.0-flash-lite-001',
      config: { systemInstruction: privateSetting },
      reply: (text: string) =>
        geminiText(text, { totalTokenCount: 5, promptTokenCount: 2, candidatesTokenCount: 3 }),
      expectedUsage: replayUsage,
    },
    {
      model: 'claude-3-5-sonnet-v2@20241022',
      otherModel: 'claude-3-5-haiku@20241022',
      config: { systemInstruction: privateSetting },
      reply: (text: string) => ({
        content: [{ type: 'text', text }],
        usage: { input_tokens: 2, output_tokens: 3 },
      }),
      expectedUsage: replayUsage,
    },
    {
      model: 'chat-bison',
      otherModel: 'text-bison',
      config: { context: privateSetting },
      reply: (content: string) => ({ predictions: [{ candidates: [{ content }] }] }),
      expectedUsage: undefined,
    },
    {
      model: 'llama-3.3-70b-instruct-maas',
      otherModel: 'llama-3.1-405b-instruct-maas',
      config: {
        region: 'us-central1',
        llamaConfig: { safetySettings: { llama_guard_settings: { marker: privateSetting } } },
      },
      reply: llamaReply,
      expectedUsage: replayUsage,
    },
  ];

  it.each(examples)(
    'isolates cached $model answers by model and prompt without disclosing private content',
    async ({ model, otherModel, config, reply: response }) => {
      const debug = vi.spyOn(logger, 'debug').mockImplementation(() => {});
      const writes = vi.spyOn(cache.getCache(), 'set');
      for (const value of [output, 'another prompt', 'another model']) {
        send.mockResolvedValueOnce(Response.json(response(value)));
      }
      const provider = new VertexChatProvider(model, { config });
      const other = new VertexChatProvider(otherModel, { config });
      const prompt = 'private prompt';
      expect((await provider.callApi(prompt)).output).toBe(output);
      expect((await provider.callApi('different private prompt')).output).toBe('another prompt');
      expect((await other.callApi(prompt)).output).toBe('another model');
      expect(await provider.callApi(prompt)).toMatchObject({ cached: true, output });
      expect(send).toHaveBeenCalledTimes(3);
      expect(await send.mock.calls[0][0].text()).toContain(privateSetting);
      const keys = writes.mock.calls.map(([key]) => key);
      expect(keys).toHaveLength(3);
      for (const key of keys) {
        expect(key).toMatch(/:[a-f0-9]{64}$/);
        expect(key).not.toContain(prompt);
        expect(key).not.toContain(privateSetting);
        expect(key).not.toContain(output);
      }
      const logs = JSON.stringify(debug.mock.calls);
      for (const secret of [prompt, privateSetting, output]) {
        expect(logs).not.toContain(secret);
      }
    },
  );

  it.each(examples)(
    'bypasses the saved $model answer without replacing it or charging for its replay',
    async ({ model, config, reply: response, expectedUsage }) => {
      reply(response('saved'));
      const provider = new VertexChatProvider(model, { config });
      await provider.callApi('hello');

      const openCache = vi.spyOn(cache, 'getCache');
      reply(response('fresh'));
      const fresh = await provider.callApi('hello', {
        prompt: { raw: 'hello', label: 'test' },
        vars: {},
        bustCache: true,
        debug: false,
      });
      expect(fresh).toMatchObject({ output: 'fresh', cached: false });
      expect(openCache).not.toHaveBeenCalled();
      const replay = await provider.callApi('hello');
      expect(replay).toMatchObject({ output: 'saved', cached: true });
      expect(replay.tokenUsage).toEqual(expectedUsage);
      expect(send).toHaveBeenCalledTimes(2);
    },
  );
});

describe('Vertex Robotics', () => {
  const model = 'gemini-robotics-er-2-preview';

  it.each([
    [{ apiBaseUrl: 'https://gateway.example/tenant/' }, 'https://gateway.example/tenant'],
    [{ apiHost: 'gateway.example/' }, 'https://gateway.example'],
  ] as const)(
    'sends private headers only to the configured endpoint %j',
    async (endpoint, root) => {
      reply(geminiText('answer'));
      const provider = await loadVertex(model, {
        projectId: 'owner',
        ...endpoint,
        headers: { 'X-Route': 'private' },
      });
      expect((await provider.callApi('hello')).output).toBe('answer');
      expect(lastRequest().url).toBe(
        `${root}/v1/projects/owner/locations/global/publishers/google/models/${model}:generateContent`,
      );
      expect(lastRequest().headers.get('x-route')).toBe('private');
      expect(send).toHaveBeenCalledOnce();
    },
  );

  it('rejects an invalid base URL before making an OAuth or model request', async () => {
    const provider = new VertexChatProvider(model, {
      config: { apiBaseUrl: 'https://private.example@wrong.example/proxy' },
    });
    await expect(provider.callApi('hello')).rejects.toThrow(/Vertex.*endpoint/);
    expect(grant).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it.each(['projectId', 'keyFile', 'authClient'])(
    'honors %s before an ambient API key',
    async (field) => {
      vi.stubEnv('GOOGLE_API_KEY', 'ambient');
      reply(geminiText('answer'));
      const authClient = new JWT({ scopes: ['https://www.googleapis.com/auth/cloud-platform'] });
      authClient.fromJSON(serviceAccount('owner'));
      const config =
        field === 'projectId'
          ? { projectId: 'owner' }
          : field === 'keyFile'
            ? { googleAuthOptions: { keyFile: file('owner') } }
            : { projectId: 'owner', expressMode: true, googleAuthOptions: { authClient } };
      const provider = new VertexChatProvider(model, { config });
      const result = await provider.callApi('hello');
      expect(result.output, result.error).toBe('answer');
      expect(lastRequest().url).toContain('/projects/owner/locations/global/');
      expect(lastRequest().headers.has('x-goog-api-key')).toBe(false);
      expect(lastRequest().headers.get('authorization')).toBe(
        field === 'projectId' ? 'Bearer detected@fixture.invalid' : 'Bearer owner@fixture.invalid',
      );
    },
  );

  it('isolates cached answers and prices across Express key rotations and pricing changes', async () => {
    const provider = new VertexChatProvider(model, { config: { apiKey: 'first-key', cost: 1 } });
    const usage = { promptTokenCount: 2, candidatesTokenCount: 3, totalTokenCount: 5 };
    reply(geminiText('first account', usage));
    expect(await provider.callApi('same')).toMatchObject({ output: 'first account', cost: 5 });
    expect(await provider.callApi('same')).toMatchObject({ output: 'first account', cached: true });
    provider.config.apiKey = 'second-key';
    reply(geminiText('second account', usage));
    expect(await provider.callApi('same')).toMatchObject({
      output: 'second account',
      cached: false,
    });
    expect(lastRequest().headers.get('x-goog-api-key')).toBe('second-key');
    provider.config.cost = 2;
    expect(await provider.callApi('same')).toMatchObject({ cost: 10, cached: false });
    expect(await provider.callApi('same')).toMatchObject({ cost: 10, cached: true });
    expect(send).toHaveBeenCalledTimes(3);
  });

  it('partitions OAuth cache entries by project, account, gateway path and operation', async () => {
    const config = { projectId: 'first', apiBaseUrl: 'https://gateway.example/tenant' };
    const provider = new VertexChatProvider(model, { config });
    reply(geminiText('original'));
    expect(await provider.callApi('same')).toMatchObject({ output: 'original', cached: false });
    reply(geminiText('different'));
    for (const overrides of [
      { projectId: 'second' },
      { credentials: JSON.stringify(serviceAccount('other')) },
      { apiBaseUrl: 'https://gateway.example/other' },
      { apiVersion: 'v1beta1' },
      { apiKey: 'express' },
    ]) {
      const other = new VertexChatProvider(model, { config: { ...config, ...overrides } });
      expect(await other.callApi('same')).toMatchObject({ output: 'different', cached: false });
    }
    expect(await provider.callApi('same')).toMatchObject({ output: 'original', cached: true });
    expect(send).toHaveBeenCalledTimes(6);
  });

  it('bypasses caching when the OAuth client cannot identify the caller', async () => {
    const provider = new VertexChatProvider(model, { config: { projectId: 'same' } });
    const request = vi
      .fn()
      .mockResolvedValueOnce({ data: geminiText('first') })
      .mockResolvedValueOnce({ data: geminiText('second') });
    vi.spyOn(provider, 'getClientWithCredentials').mockResolvedValue({ request });
    expect(await provider.callApi('same')).toMatchObject({ output: 'first', cached: false });
    expect(await provider.callApi('same')).toMatchObject({ output: 'second', cached: false });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('still allows explicit Express mode with an ambient project', async () => {
    vi.stubEnv('GOOGLE_CLOUD_PROJECT', 'ambient');
    reply(geminiText('answer'));
    const provider = await loadVertex(model, { apiKey: 'express' });
    await provider.callApi('hello');
    expect(lastRequest().url).not.toContain('/projects/');
    expect(lastRequest().headers.get('x-goog-api-key')).toBe('express');
  });
});

describe('Vertex Gemini', () => {
  let provider: VertexChatProvider;

  beforeEach(() => {
    provider = new VertexChatProvider('gemini-pro');
    reply(geminiText('response text'));
  });

  const schema = (description: string) => ({
    type: 'object',
    properties: {
      user: {
        type: 'object',
        properties: { email: { type: 'string', format: 'email', description } },
        required: ['email'],
      },
    },
    required: ['user'],
  });

  it.each([
    ['instruction file', { systemInstruction: 'file://instruction.txt' }, 'prompt', 'provider'],
    ['schema file', { responseSchema: 'file://schema.json' }, 'provider', 'prompt'],
    [
      'inline schema',
      { responseSchema: JSON.stringify(schema('inline {{field}}')) },
      'provider',
      'inline',
    ],
  ] as const)(
    'renders the %s override alongside inherited files and generation settings',
    async (_, override, instruction, source) => {
      function files(owner: string) {
        return configDir({
          'instruction.txt': owner + ' instruction',
          'schema.json': JSON.stringify(schema(owner + ' {{field}}')),
        });
      }
      const client = await loadVertex('gemini-2.5-flash', {
        basePath: files('provider'),
        systemInstruction: 'file://instruction.txt',
        responseSchema: 'file://schema.json',
        temperature: 0.7,
        maxOutputTokens: 1000,
        generationConfig: { topP: 0.9, topK: 10 },
      });
      const text = '{"user":{"email":"a@example.org"}}';
      reply(geminiText(text));
      const response = await client.callApi('test prompt', {
        prompt: {
          raw: 'test prompt',
          label: 'test',
          config: { basePath: files('prompt'), ...override },
        },
        vars: { field: '{{private}}', private: 'secret' },
      });
      expect(response.output).toBe(text);
      const body = await sentBody();
      expect(body.systemInstruction.parts).toEqual([{ text: instruction + ' instruction' }]);
      expect(body.generationConfig).toMatchObject({
        temperature: 0.7,
        maxOutputTokens: 1000,
        topP: 0.9,
        topK: 10,
        response_mime_type: 'application/json',
      });
      expect(body.generationConfig.response_schema).toEqual(schema(source + ' {{private}}'));
    },
  );

  it.each([
    [
      'duplicate',
      {
        responseSchema: '{"type":"object"}',
        generationConfig: { response_schema: '{"type":"string"}' },
      },
      /generationConfig.response_schema.*already set/,
    ],
    ['missing file', { responseSchema: 'file://missing.json' }, /missing.json/],
  ] as const)('rejects a %s response schema before sending a request', async (_, config, error) => {
    const client = await loadVertex('gemini-2.5-flash', { basePath: configDir({}), ...config });
    await expect(client.callApi('question')).rejects.toThrow(error);
    expect(send).not.toHaveBeenCalled();
  });

  it.each(
    ['object', 'JSON string', 'file path', 'rendered path'].flatMap((source) =>
      ['{{ 7 * 7 }}', '{{ env.PROMPTFOO_SCHEMA_TEST_CANARY }}'].map((description) => ({
        source,
        description,
      })),
    ),
  )(
    'preserves the runtime template $description literally in a $source schema',
    async ({ source, description }) => {
      mockProcessEnv({ PROMPTFOO_SCHEMA_TEST_CANARY: 'schema-test-canary' });
      const schema = {
        type: 'object',
        properties: {
          message: {
            type: 'string',
            description: '{{ description }}',
            enum: ['{{ description }}'],
          },
        },
        required: ['message'],
      };
      const serialized = JSON.stringify(schema);
      const dir = configDir({ 'schema.json': serialized });
      useCliBasePath(dir);
      const responseSchema =
        source === 'object'
          ? schema
          : source === 'JSON string'
            ? serialized
            : source === 'file path'
              ? 'file://{{ name }}.json'
              : '{{ file }}';
      const client = new VertexChatProvider('gemini-2.5-flash', { config: { responseSchema } });
      reply(geminiText('{"message":"ok"}'));
      await client.callApi('hi', {
        vars: { description, name: 'schema', file: 'file://schema.json' },
        prompt: { raw: 'hi', label: 'test' },
      });
      expect((await sentBody()).generationConfig).toMatchObject({
        response_schema: {
          ...schema,
          properties: { message: { type: 'string', description, enum: [description] } },
        },
        response_mime_type: 'application/json',
      });
    },
  );

  it('rejects invalid inline JSON before issuing an authenticated request', async () => {
    const client = new VertexChatProvider('gemini-2.5-flash', {
      config: { responseSchema: '{"type":"object",}' },
    });
    await expect(client.callApi('hi')).rejects.toThrow('Invalid JSON in responseSchema');
    expect(send).not.toHaveBeenCalled();
    expect(grant).not.toHaveBeenCalled();
  });

  it('uses the configured account and host ahead of an ambient key and host', async () => {
    mockProcessEnv({ GOOGLE_API_KEY: 'ambient-key' });
    const selected = serviceAccount('owner');
    reply(geminiText('account reply'));
    provider = new VertexChatProvider('gemini-pro', {
      config: {
        credentials: JSON.stringify(selected),
        scopes: [
          'https://www.googleapis.com/auth/cloud-platform',
          'https://www.googleapis.com/auth/userinfo.email',
        ],
        apiHost: 'config.example.com/',
        region: 'global',
        projectId: 'configured-project',
      },
      env: { VERTEX_API_HOST: 'env.example.com' },
    });

    expect((await provider.callApi('hello')).output).toBe('account reply');
    const { url, headers } = lastRequest();
    expect(headers.get('authorization')).toBe('Bearer owner@fixture.invalid');
    expect(grant.mock.lastCall![0]).toMatchObject({
      iss: 'owner@fixture.invalid',
      scope:
        'https://www.googleapis.com/auth/cloud-platform https://www.googleapis.com/auth/userinfo.email',
    });
    expect(url).toBe(
      'https://config.example.com/v1/projects/configured-project/locations/global/publishers/google/models/gemini-pro:generateContent',
    );
    expect(headers.has('x-goog-api-key')).toBe(false);
    expect(send).toHaveBeenCalledOnce();
  });

  it('sends the prompt to the scoped project and reports the reply and usage', async () => {
    mockProcessEnv({
      VERTEX_PROJECT_ID: 'ambient-project',
      VERTEX_API_VERSION: 'host-version',
      VERTEX_PUBLISHER: 'host-publisher',
    });
    provider = new VertexChatProvider('gemini-pro', {
      env: { GOOGLE_CLOUD_PROJECT: 'scoped-project', VERTEX_API_VERSION: '', VERTEX_PUBLISHER: '' },
    });

    reply([
      geminiText('response text', {
        totalTokenCount: 10,
        promptTokenCount: 5,
        candidatesTokenCount: 5,
      }),
    ]);

    const response = await provider.callApi('test prompt');

    expect(response).toEqual({
      cached: false,
      output: 'response text',
      tokenUsage: {
        total: 10,
        prompt: 5,
        completion: 5,
      },
      cost: expect.closeTo(0.00001, 10),
      metadata: {},
    });

    const request = lastRequest();
    expect(request.headers.get('Content-Type')).toBe('application/json');
    expect(request.headers.get('authorization')).toBe('Bearer detected@fixture.invalid');
    expect(request.url).toBe(
      'https://aiplatform.googleapis.com/v1/projects/scoped-project/locations/global/publishers/google/models/gemini-pro:generateContent',
    );
    expect(request.method).toBe('POST');
    expect((await sentBody()).contents).toEqual([
      { parts: [{ text: 'test prompt' }], role: 'user' },
    ]);
  });

  it.each([
    ['gemini-3.8-flash', 0.002625],
    ['gemini-3.7-flash', 0.002625],
    ['gemini-3.6-flash', 0.002625],
    ['gemini-3.5-flash-lite', 0.00155],
  ])(
    'normalizes generation controls and calculates Vertex cost for %s',
    async (modelName, expectedCost) => {
      vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 0, 1));

      const latestProvider = new VertexChatProvider(modelName, {
        config: {
          region: 'global',
          temperature: 0.7,
          topP: 0.9,
          topK: 40,
          generationConfig: {
            temperature: 0.5,
            topP: 0.6,
            topK: 7,
            maxOutputTokens: 256,
            thinkingConfig: { thinkingLevel: 'HIGH' },
            candidateCount: 2,
          } as any,
        },
      });
      reply([
        geminiText('response text', {
          promptTokenCount: 1000,
          candidatesTokenCount: 500,
          totalTokenCount: 1500,
        }),
      ]);

      const result = await latestProvider.callApi('test prompt');
      const data = await sentBody();

      expect(lastRequest().url).toContain(
        `/locations/global/publishers/google/models/${modelName}:generateContent`,
      );
      expect(data.generationConfig).toEqual({
        maxOutputTokens: 256,
        thinkingConfig: { thinkingLevel: 'HIGH' },
      });
      expect(result.cost).toBeCloseTo(expectedCost, 10);
    },
  );

  it.each(['us', 'eu'])(
    'prices Gemini Flash-Lite using the resolved %s multi-region',
    async (region) => {
      const latestProvider = new VertexChatProvider('gemini-3.5-flash-lite', {
        config: {},
        env: { VERTEX_REGION: region },
      });
      reply([
        geminiText('response text', {
          promptTokenCount: 1000,
          candidatesTokenCount: 500,
          totalTokenCount: 1500,
        }),
      ]);

      const result = await latestProvider.callApi('test prompt');

      expect(lastRequest().url).toBe(
        `https://aiplatform.${region}.rep.googleapis.com/v1/projects/detected/locations/${region}/publishers/google/models/gemini-3.5-flash-lite:generateContent`,
      );
      expect(result.cost).toBeCloseTo(0.001705, 10);
    },
  );

  it.each([
    ['gemini-3.5-flash', Date.UTC(2026, 9, 8), 'global', 0.006],
    ['gemini-3.8-flash-cyber', Date.UTC(2026, 9, 9), 'global', 0.00525],
    ['gemini-3.8-flash-cyber', Date.UTC(2026, 9, 9), 'us', 0.005775],
    ['gemini-3.8-flash-cyber', Date.UTC(2027, 0, 1), 'global', 0.00525],
    ['gemini-3.8-flash-cyber', Date.UTC(2027, 0, 1), 'us', 0.005775],
  ] as const)('bills %s at Vertex rates on %s in %s', async (model, now, region, price) => {
    vi.spyOn(Date, 'now').mockReturnValue(now);
    provider = new VertexChatProvider(model, {
      config: { apiKey: 'key', expressMode: false, region: region === 'us' ? region : undefined },
    });
    reply(geminiText('answer', { promptTokenCount: 1000, candidatesTokenCount: 500 }));
    const result = await provider.callApi('question');
    expect(lastRequest().url).toContain(
      `/locations/${region}/publishers/google/models/${model}:generateContent`,
    );
    expect(result.cost).toBeCloseTo(price, 10);
  });

  it.each([
    'gemini-4-carbon',
    'gemini-4-neon',
    'gemini-4-carbon-cyber-permissive',
    'gemini-4-neon-cyber-permissive',
    'gemini-4-argon',
    'gemini-4-argon-cyber-permissive',
    'gemini-4-hydrogen',
    'gemini-flash-latest',
    'gemini-flash-lite-latest',
    'gemini-robotics-er-2-preview',
  ])('uses the global endpoint for %s even with a key configured', async (model) => {
    provider = new VertexChatProvider(model, { config: { apiKey: 'key', expressMode: false } });
    await provider.callApi('question');
    expect(lastRequest().url).toBe(
      `https://aiplatform.googleapis.com/v1/projects/detected/locations/global/publishers/google/models/${model}:generateContent`,
    );
  });

  it('treats debug as a cache bypass unless bustCache is explicitly false', async () => {
    expect(await provider.callApi('question')).toEqual({
      cached: false,
      output: 'response text',
      tokenUsage: { total: 0, prompt: 0, completion: 0 },
      cost: undefined,
      metadata: {},
    });
    const debug = { prompt: { raw: 'question', label: 'test' }, vars: {}, debug: true };
    const openCache = vi.spyOn(cache, 'getCache');
    reply(geminiText('fresh'));
    expect(await provider.callApi('question', debug)).toMatchObject({
      output: 'fresh',
      cached: false,
    });
    expect(openCache).not.toHaveBeenCalled();
    const cached = await provider.callApi('question', { ...debug, bustCache: false });
    expect(cached).toMatchObject({ output: 'response text', cached: true });
    expect(cached.tokenUsage).toMatchObject({ total: 0, cached: 0, numRequests: 0 });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('marks cached tokens only on the replayed Vertex response span', async () => {
    const spans = installTracerSpy();

    reply(
      geminiText('answer', { promptTokenCount: 6, candidatesTokenCount: 4, totalTokenCount: 10 }),
    );

    await provider.callApi('question');
    await provider.callApi('question');

    const [first, replay] = spans;
    expect(first.attributes['promptfoo.usage.cached_response_tokens']).toBeUndefined();
    expect(replay.attributes['promptfoo.usage.cached_response_tokens']).toBe(10);
  });

  it('propagates the configured timeout through the authenticated request', async () => {
    vi.stubEnv('REQUEST_TIMEOUT_MS', '5000');
    const deadline = new AbortController();
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) =>
      ms === 5000 ? deadline.signal : new AbortController().signal,
    );
    send.mockImplementation(async ({ signal }) => {
      deadline.abort(new Error('Request expired'));
      signal.throwIfAborted();
      return Response.json(geminiText('overdue'));
    });
    expect((await provider.callApi('question')).error).toMatch(/API call error:.*Request expired/);
  });

  it('surfaces a service error in a successful response', async () => {
    reply([{ error: { code: 400, message: 'Bad Request' } }]);
    expect((await provider.callApi('question')).error).toBe('Error 400: Bad Request');
  });

  const weatherPrompt = JSON.stringify([
    { role: 'assistant', content: 'Which city?' },
    { role: 'user', content: 'What is the weather in Boston?' },
  ]);
  const weatherTool = {
    functionDeclarations: [
      {
        name: 'get_weather',
        description: 'Get weather information',
        parameters: {
          type: 'OBJECT' as const,
          properties: { location: { type: 'STRING' as const, description: 'City name' } },
          required: ['location'],
        },
      },
    ],
  };
  it('sends configured declarations with passthrough tools and returns an unhandled function call', async () => {
    const toolConfig = {
      functionCallingConfig: { mode: 'AUTO' as const, allowedFunctionNames: ['get_weather'] },
    };
    provider = new VertexChatProvider('gemini-pro', {
      config: {
        tools: [weatherTool],
        toolConfig,
        passthrough: { tools: [{ googleSearch: {} }] },
      },
    });
    const parts = [{ functionCall: { name: 'get_weather', args: { location: 'Boston' } } }];
    reply([
      {
        candidates: [{ content: { parts } }],
        usageMetadata: { totalTokenCount: 15, promptTokenCount: 8, candidatesTokenCount: 7 },
      },
    ]);
    const response = await provider.callApi(weatherPrompt);
    const body = await sentBody();
    expect(body.contents).toEqual([
      { role: 'model', parts: [{ text: 'Which city?' }] },
      { role: 'user', parts: [{ text: 'What is the weather in Boston?' }] },
    ]);
    expect(body.tools).toEqual([weatherTool, { googleSearch: {} }]);
    expect(body.toolConfig).toEqual(toolConfig);
    expect(response).toEqual({
      cached: false,
      output: parts,
      tokenUsage: { total: 15, prompt: 8, completion: 7 },
      metadata: {},
      cost: expect.closeTo(0.0000145, 10),
    });
  });

  it.each([
    ['tool_choice', 'none' as const],
    ['toolConfig', { functionCallingConfig: { mode: 'NONE' as const } }],
    ['tool_config', { function_calling_config: { mode: 'none' as const } }],
  ])('should disable function calling via %s', async (key, value) => {
    const tools = [weatherTool, { googleSearch: {} }];
    provider = new VertexChatProvider('gemini-pro', {
      config: {
        tools,
        passthrough: {
          tools: [
            { functionDeclarations: [{ name: 'passthrough_function' }] },
            { function_declarations: [{ name: 'passthrough_snake_case_function' }] },
            { codeExecution: {} },
          ],
        },
        [key]: value,
      } as any,
    });

    await provider.callApi('hi');

    expect((await sentBody()).toolConfig).toEqual({ functionCallingConfig: { mode: 'NONE' } });
    expect((await sentBody()).tools).toEqual([{ googleSearch: {} }, { codeExecution: {} }]);
  });

  it('should strip snake_case functions from a single passthrough tool when disabled', async () => {
    provider = new VertexChatProvider('gemini-pro', {
      config: {
        tool_choice: 'none',
        passthrough: {
          tools: {
            function_declarations: [{ name: 'passthrough_snake_case_function' }],
            codeExecution: {},
          },
        },
      } as any,
    });

    await provider.callApi('hi');

    expect((await sentBody()).toolConfig).toEqual({ functionCallingConfig: { mode: 'NONE' } });
    expect((await sentBody()).tools).toEqual([{ codeExecution: {} }]);
  });

  it('keeps inline search and skips loading executable declarations when tools are disabled', async () => {
    const basePath = configDir({
      'tools.mjs': `
        import fs from 'node:fs';
        fs.writeFileSync(new URL('./loaded', import.meta.url), '');
        export function getTools() { return [{ functionDeclarations: [{ name: 'example' }] }]; }
      `,
    });
    useCliBasePath(basePath);
    const weather = vi.fn();
    const output = [{ functionCall: { name: 'weather', args: '{}' } }];
    reply({ candidates: [{ content: { parts: output } }] });
    provider = new VertexChatProvider('gemini-pro', {
      config: {
        tool_choice: 'none',
        functionToolCallbacks: { weather },
        tools: [{ googleSearch: {} }, 'file://tools.mjs:getTools'] as any,
      },
    });
    expect((await provider.callApi('hi')).output).toEqual(output);
    expect(await provider.callApi('hi')).toMatchObject({ cached: true, output });
    expect(weather).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(path.join(basePath, 'loaded'))).toBe(false);
    expect((await sentBody()).tools).toEqual([{ googleSearch: {} }]);
  });

  it('loads tool declarations from a file selected by a prompt variable', async () => {
    const tools = [weatherTool];
    useCliBasePath(
      configDir({
        'tools.json': JSON.stringify([{ googleSearch: {} }]),
        'weather-tools.json': JSON.stringify(tools),
      }),
    );
    provider = new VertexChatProvider('gemini-pro', {
      config: { tools: 'file://{{prefix}}tools.json' as any },
    });
    await provider.callApi('weather', {
      vars: { prefix: 'weather-' },
      prompt: { raw: 'weather', label: 'test' },
    });
    expect((await sentBody()).tools).toEqual(tools);
  });

  it('should not reuse cached responses across effective API hosts', async () => {
    const publicProvider = new VertexChatProvider('gemini-pro', {
      config: { region: 'global' },
    });
    const proxyProvider = new VertexChatProvider('gemini-pro', {
      config: { region: 'global' },
      env: { VERTEX_API_HOST: 'vertex-proxy.example.test//' },
    });

    reply(geminiText('public'));
    expect((await publicProvider.callApi('question')).output).toBe('public');
    reply(geminiText('proxy'));
    expect((await proxyProvider.callApi('question')).output).toBe('proxy');
    expect(await publicProvider.callApi('question')).toMatchObject({
      cached: true,
      output: 'public',
    });
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls.map(([request]) => request.url)).toEqual([
      expect.stringContaining('https://aiplatform.googleapis.com/'),
      expect.stringContaining('https://vertex-proxy.example.test/v1'),
    ]);
  });

  const replayedTotal = { total: 12, cached: 12 };
  const vendorRead = { completionDetails: { cacheReadInputTokens: 4 } };
  const explicitRead = { ...replayedTotal, ...vendorRead };
  it.each([
    { stored: undefined, expected: undefined },
    { stored: { prompt: 5 }, expected: { prompt: 5 } },
    { stored: { total: 0 }, expected: { total: 0, cached: 0 } },
    { stored: { cached: 4 }, expected: vendorRead },
    { stored: { prompt: 5, cached: 4 }, expected: { prompt: 5, ...vendorRead } },
    {
      stored: { total: 12, cached: 0 },
      expected: { ...replayedTotal, completionDetails: { cacheReadInputTokens: 0 } },
    },
    { stored: replayedTotal, expected: replayedTotal, cached: true },
    { stored: explicitRead, expected: explicitRead },
  ])(
    'replays stored usage $stored without inventing counts or cost',
    async ({ stored, expected, cached = false }) => {
      serveCached({ output: 'older answer', cached, tokenUsage: stored });
      expect(await provider.callApi('question')).toStrictEqual({
        output: 'older answer',
        cached: true,
        ...(expected && { tokenUsage: { ...expected, numRequests: 0, incurredTokenUsage: {} } }),
      });
      expect(send).not.toHaveBeenCalled();
    },
  );

  it('replays a call with serialized arguments and preserves its grounding and accounting', async () => {
    const args = { location: 'Boston' };
    const output = [{ functionCall: { name: 'get_weather', args: JSON.stringify(args) } }];
    const metadata = { groundingMetadata: { test: true } };
    serveCached({
      output,
      metadata,
      cost: 0.00045,
      tokenUsage: {
        total: 15,
        prompt: 10,
        completion: 5,
        cached: 4,
        completionDetails: { reasoning: 2 },
      },
    });
    const callback = vi.fn().mockResolvedValue('sunny');
    provider = new VertexChatProvider('gemini-pro', {
      config: { functionToolCallbacks: { get_weather: callback } },
    });
    const response = await provider.callApi('weather');
    expect(response).toMatchObject({ cached: true, output: 'sunny', metadata, cost: 0.00045 });
    expect(response.tokenUsage).toEqual({
      total: 15,
      prompt: 10,
      completion: 5,
      cached: 15,
      completionDetails: { reasoning: 2, cacheReadInputTokens: 4 },
      numRequests: 0,
      incurredTokenUsage: {},
    });
    expect(callback).toHaveBeenCalledExactlyOnceWith('{"location":"Boston"}');
    expect(send).not.toHaveBeenCalled();
  });

  it.each([
    ['unknown name', JSON.stringify({ functionCall: { name: 'unknown', args: {} } }), true],
    ['non-string name', JSON.stringify({ functionCall: { name: 7, args: {} } }), true],
    ['malformed JSON', '{"functionCall":', true],
    [
      'malformed arguments',
      JSON.stringify({ functionCall: { name: 'get_weather', args: '{' } }),
      true,
    ],
    [
      'unconfigured name',
      JSON.stringify({ functionCall: { name: 'get_weather', args: {} } }),
      false,
    ],
  ])('preserves cached %s without executing a callback', async (_name, output, configured) => {
    const callback = vi.fn();
    serveCached({ output });
    const provider = new VertexChatProvider('gemini', {
      config: { functionToolCallbacks: configured ? { get_weather: callback } : {} },
    });

    const response = await provider.callApi('test prompt');

    expect(response.output).toBe(output);
    expect(response.cached).toBe(true);
    expect(callback).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('should omit deprecated Vertex sampling parameters', async () => {
    const geminiProvider = new VertexChatProvider('gemini-3.6-flash', {
      config: {
        region: 'global',
        temperature: 0.2,
        topP: 0.3,
        topK: 10,
        generationConfig: { temperature: 0.4, topP: 0.5, topK: 20 },
        passthrough: {
          generationConfig: {
            temperature: 0.6,
            topP: 0.7,
            topK: 30,
            top_p: 0.8,
            top_k: 40,
            candidateCount: 2,
            candidate_count: 3,
            presencePenalty: 0.5,
            presence_penalty: 0.5,
            frequencyPenalty: 0.5,
            frequency_penalty: 0.5,
            maxOutputTokens: 200,
          },
        },
      },
    });

    await geminiProvider.callApi('test prompt');

    expect((await sentBody()).generationConfig).toEqual({
      maxOutputTokens: 200,
    });
  });

  it('should forward Maps retrieval config', async () => {
    const geminiProvider = new VertexChatProvider('gemini-3.5-flash-lite', {
      config: {
        region: 'global',
        tools: [{ googleMaps: { enableWidget: true } }],
        toolConfig: {
          retrievalConfig: { latLng: { latitude: 42.36, longitude: -71.06 } },
          includeServerSideToolInvocations: true,
        },
      },
    });

    await geminiProvider.callApi('test prompt');

    expect((await sentBody()).tools).toEqual([{ googleMaps: { enableWidget: true } }]);
    expect((await sentBody()).toolConfig).toEqual({
      retrievalConfig: { latLng: { latitude: 42.36, longitude: -71.06 } },
      includeServerSideToolInvocations: true,
    });
  });

  it.each([false, true])(
    'rejects legacy cached fragments with saved metadata=%s',
    async (saved) => {
      const output = [
        { functionCall: { name: 'lookup', args: {} } },
        {
          functionCall: {
            name: 'lookup',
            partialArgs: [{ jsonPath: '$.ticket', stringValue: 'PF-36' }],
            willContinue: true,
          },
        },
      ];
      const raw = [{ candidates: [{ content: { parts: output } }] }];
      const usage = { total: 15, prompt: 10, completion: 5 };
      serveCached(saved ? { output, tokenUsage: usage, cost: 0.25, raw } : { output });
      const lookup = vi.fn();
      provider = new VertexChatProvider('gemini-3.6-flash', {
        config: { functionToolCallbacks: { lookup } },
      });
      const response = await provider.callApi('Look up the tickets');
      expect(response.error).toContain('Streamed function-call arguments require');
      expect(response.output).toBeUndefined();
      expect(response.cached).toBe(true);
      expect(response.tokenUsage).toEqual(
        saved ? { ...usage, cached: 15, numRequests: 0, incurredTokenUsage: {} } : undefined,
      );
      expect(response.cost).toBe(saved ? 0.25 : undefined);
      expect(response.raw).toEqual(saved ? raw : undefined);
      expect(lookup).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    },
  );

  it('exposes text thought signatures in metadata without changing the textual output', async () => {
    const signedPart = { text: 'Signed response', thoughtSignature: 'signed-thought' };
    const geminiProvider = new VertexChatProvider('gemini-3.6-flash', {
      config: { region: 'global' },
    });
    reply([
      {
        candidates: [{ content: { parts: [signedPart] } }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
      },
    ]);

    const response = await geminiProvider.callApi('test prompt');

    expect(response.output).toBe('Signed response');
    expect(response.metadata?.thoughtSignatures).toEqual(['signed-thought']);
  });

  describe('Vertex tier protocol regression', () => {
    it('uses the final streaming usage to price a Priority request that ran at Standard', async () => {
      provider = new VertexChatProvider('gemini-3.5-flash-lite', {
        config: { region: 'global', service_tier: 'priority', streaming: true },
      });
      reply([
        { usageMetadata: { trafficType: 'ON_DEMAND_PRIORITY' } },
        geminiText('final response', {
          promptTokenCount: 1_000,
          candidatesTokenCount: 100,
          trafficType: 'ON_DEMAND',
        }),
      ]);
      const response = await provider.callApi('test prompt');
      const { url, headers } = lastRequest();
      const data = await sentBody();
      expect(url).toBe(
        'https://aiplatform.googleapis.com/v1/projects/detected/locations/global/publishers/google/models/gemini-3.5-flash-lite:streamGenerateContent',
      );
      expect(headers.get('X-Vertex-AI-LLM-Shared-Request-Type')).toBe('priority');
      expect(data).not.toHaveProperty('serviceTier');
      expect(data).not.toHaveProperty('service_tier');
      expect(response.output).toBe('final response');
      expect(response.metadata).toMatchObject({
        trafficType: 'ON_DEMAND',
        serviceTier: 'standard',
      });
      expect(response.cost).toBeCloseTo(0.00055, 12);
    });

    it('preserves an opaque body tier without deriving a routing header', async () => {
      const opaqueProvider = new VertexChatProvider('gemini-3.5-flash-lite', {
        config: { region: 'global', passthrough: { serviceTier: 'future-tier' } },
      });
      reply([geminiText('opaque response')]);

      const response = await opaqueProvider.callApi('test prompt');

      expect(response.output).toBe('opaque response');
      const data = await sentBody();
      expect(data.serviceTier).toBe('future-tier');
      expect(data).not.toHaveProperty('service_tier');
      const { headers } = lastRequest();
      expect(headers.has('X-Vertex-AI-LLM-Shared-Request-Type')).toBe(false);
      expect(headers.has('X-Vertex-AI-LLM-Request-Type')).toBe(false);
    });

    it('keeps different opaque body tiers separate with the same explicit routing header', async () => {
      const opaqueTiers = ['future-tier-a', 'future-tier-b'];
      const providers = opaqueTiers.map(
        (serviceTier) =>
          new VertexChatProvider('gemini-3.5-flash-lite', {
            config: {
              region: 'global',
              passthrough: { serviceTier },
              headers: { 'x-vertex-ai-llm-shared-request-type': 'priority' },
            },
          }),
      );
      for (const text of opaqueTiers) {
        send.mockResolvedValueOnce(Response.json([geminiText(text)]));
      }
      for (const [index, serviceTier] of opaqueTiers.entries()) {
        expect(await providers[index].callApi('same prompt')).toMatchObject({
          output: serviceTier,
          cached: false,
        });
        const options = lastRequest();
        const data = await sentBody();
        expect(data.serviceTier).toBe(serviceTier);
        expect(data).not.toHaveProperty('service_tier');
        expect(options.headers.get('X-Vertex-AI-LLM-Shared-Request-Type')).toBe('priority');
      }
      for (const [index, serviceTier] of opaqueTiers.entries()) {
        expect(await providers[index].callApi('same prompt')).toMatchObject({
          output: serviceTier,
          cached: true,
        });
      }
      expect(send).toHaveBeenCalledTimes(2);
    });

    it('keeps effective region separate from a defensively mismatched Flex response', async () => {
      // This checks accounting isolation, not support for Flex requests in eu.
      const tierProvider = new VertexChatProvider('gemini-3.5-flash', {
        config: { service_tier: 'priority' },
        env: { GOOGLE_CLOUD_LOCATION: 'eu' },
      });
      reply([
        geminiText('Cached response', {
          promptTokenCount: 1_000_000,
          cachedContentTokenCount: 1_000_000,
          candidatesTokenCount: 0,
          totalTokenCount: 1_000_000,
          trafficType: 'ON_DEMAND_FLEX',
        }),
      ]);

      const response = await tierProvider.callApi('test prompt');

      expect(response.cost).toBeCloseTo(0.0825, 12);
      expect(response.metadata).toMatchObject({
        trafficType: 'ON_DEMAND_FLEX',
        serviceTier: 'flex',
      });
    });
  });

  it.each(['loading', 'invoking'])(
    'reports a callback failure during %s with replay accounting',
    async (phase) => {
      const reason = 'weather service unavailable';
      const callback =
        phase === 'loading'
          ? 'file://broken.mjs:getWeather'
          : () => {
              throw new Error(reason);
            };
      const basePath = configDir({
        'broken.mjs': 'throw new Error("weather service unavailable");',
      });
      provider = new VertexChatProvider('gemini-pro', {
        config: { basePath, functionToolCallbacks: { lookup: callback } },
      });
      serveCached({
        output: [{ functionCall: { name: 'lookup', args: '{}' } }],
        tokenUsage: { total: 5, prompt: 2, completion: 3 },
      });
      const result = await provider.callApi('prompt');
      expect(result.output).toBeUndefined();
      expect(result.error).toContain(
        "Function callback 'lookup' failed after 0 completed callback(s)",
      );
      expect(result.error).toContain(reason);
      expect(result.cached).toBe(true);
      expect(result.tokenUsage).toEqual({
        total: 5,
        prompt: 2,
        completion: 3,
        cached: 5,
        numRequests: 0,
        incurredTokenUsage: {},
      });
    },
  );

  it.each([
    [0, 0.05],
    [50, 0.15],
  ])(
    'records %i reasoning tokens on replay and bills them as output on the first call',
    async (thoughtsTokenCount, cost) => {
      const client = await loadVertex('gemini-2.5-flash', {
        generationConfig: { thinkingConfig: { thinkingBudget: 1024 } },
        inputCost: 0.001,
        outputCost: 0.002,
      });
      reply(
        geminiText('answer', {
          totalTokenCount: 30,
          promptTokenCount: 10,
          candidatesTokenCount: 20,
          thoughtsTokenCount,
        }),
      );
      const usage = {
        total: 30,
        prompt: 10,
        completion: 20,
        completionDetails: {
          reasoning: thoughtsTokenCount,
          acceptedPrediction: 0,
          rejectedPrediction: 0,
        },
      };
      const fresh = await client.callApi('prompt');
      expect(fresh.tokenUsage).toEqual(usage);
      expect(fresh.cost).toBeCloseTo(cost, 8);
      expect(await client.callApi('prompt')).toMatchObject({
        cached: true,
        output: 'answer',
        tokenUsage: { ...usage, cached: 30, numRequests: 0, incurredTokenUsage: {} },
      });
      expect(send).toHaveBeenCalledOnce();
    },
  );

  it.each([undefined, 'eu'])(
    'uses the Transcribe 1 multi-region for %s and retains speaker metadata',
    async (region) => {
      const client = await loadVertex('gemini-transcribe-1', {
        region,
        generationConfig: { audioTranscriptionConfig: { diarization: true } },
      });
      const audioTranscription = { text: 'Hello', speakerLabel: 'speaker-1' };
      reply({
        candidates: [{ content: { parts: [{ audioTranscription }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 10 },
      });
      const contents = [
        { role: 'user', parts: [{ inlineData: { mimeType: 'audio/wav', data: 'UklGRg==' } }] },
      ];
      expect(await client.callApi(JSON.stringify(contents))).toMatchObject({
        output: 'Hello',
        metadata: { audioTranscriptions: [audioTranscription] },
        cost: expect.closeTo((1.25 * 100 + 7.5 * 10) / 1e6, 10),
      });
      const location = region ?? 'us';
      expect(new URL(lastRequest().url).hostname).toBe(`aiplatform.${location}.rep.googleapis.com`);
      expect(lastRequest().url).toContain(
        `/locations/${location}/publishers/google/models/gemini-transcribe-1:generateContent`,
      );
      expect(await sentBody()).toMatchObject({
        contents,
        generationConfig: { audioTranscriptionConfig: { diarization: true } },
      });
    },
  );

  it('rejects the global region on Transcribe 1 before transport', async () => {
    const client = await loadVertex('gemini-transcribe-1', { region: 'global' });
    await expect(client.callApi('prompt')).resolves.toEqual({
      error: 'Vertex gemini-transcribe-1 requires region "us" or "eu".',
    });
    expect(send).not.toHaveBeenCalled();
  });

  it('sends timestamp configuration and retains speakers and words in a file transcript', async () => {
    const client = await loadVertex('gemini-3.5-transcribe', {
      region: 'global',
      generationConfig: { audioTranscriptionConfig: { wordTimestamp: true } },
    });
    const words = [{ word: 'Hello', startOffset: '0s', endOffset: '0.5s' }];
    const audioTranscription = { text: 'Hello', speakerLabel: 'speaker-1', words };
    reply({ candidates: [{ content: { parts: [{ audioTranscription }] }, finishReason: 'STOP' }] });
    const contents = [
      { role: 'user', parts: [{ inlineData: { mimeType: 'audio/wav', data: 'UklGRg==' } }] },
    ];
    expect(await client.callApi(JSON.stringify(contents))).toMatchObject({
      output: 'Hello',
      metadata: { audioTranscriptions: [audioTranscription] },
    });
    expect(lastRequest().url).toContain(
      '/locations/global/publishers/google/models/gemini-3.5-transcribe:generateContent',
    );
    expect(await sentBody()).toMatchObject({
      contents,
      generationConfig: { audioTranscriptionConfig: { wordTimestamp: true } },
    });
  });

  describe('Model Armor and finish reasons', () => {
    const input = 'projects/project/locations/us-central1/templates/input';
    const output = 'projects/project/locations/us-central1/templates/output';
    it.each([
      { modelArmor: undefined, expected: undefined },
      { modelArmor: {}, expected: undefined },
      { modelArmor: { promptTemplate: input }, expected: { prompt_template_name: input } },
      {
        modelArmor: { responseTemplate: output },
        expected: { response_template_name: output },
      },
      {
        modelArmor: { promptTemplate: input, responseTemplate: output },
        expected: { prompt_template_name: input, response_template_name: output },
      },
    ])(
      'sends the configured Model Armor templates for $modelArmor',
      async ({ modelArmor, expected }) => {
        provider = new VertexChatProvider('gemini-pro', { config: { modelArmor } });
        await provider.callApi('prompt');
        expect((await sentBody()).model_armor_config).toEqual(expected);
      },
    );

    it.each([
      [
        { blockReason: 'MODEL_ARMOR', blockReasonMessage: 'Injection detected' },
        'Injection detected',
      ],
      [{ blockReason: 'MODEL_ARMOR' }, 'Content was blocked due to Model Armor: MODEL_ARMOR'],
      [{ blockReason: 'SAFETY' }, 'Content was blocked due to safety settings: SAFETY'],
    ] as const)('reports %j as an input block', async (promptFeedback, reason) => {
      reply([{ promptFeedback }]);
      const response = await provider.callApi('blocked input');
      expect(response.error).toBeUndefined();
      expect(response.output).toBe(reason);
      expect(response.guardrails).toEqual({
        flagged: true,
        flaggedInput: true,
        flaggedOutput: false,
        reason,
      });
      expect(response.metadata?.modelArmor).toEqual(
        promptFeedback.blockReason === 'MODEL_ARMOR' ? promptFeedback : undefined,
      );
    });

    it.each(['SAFETY', 'PROHIBITED_CONTENT', 'RECITATION', 'BLOCKLIST', 'SPII', 'IMAGE_SAFETY'])(
      'reports %s as an output block',
      async (finishReason) => {
        const reason =
          'Content was blocked due to safety settings with finish reason: ' + finishReason + '.';
        reply([
          { candidates: [{ content: { parts: [{ text: 'partial response' }] }, finishReason }] },
        ]);
        const response = await provider.callApi('prompt');
        expect(response.error).toBe(reason);
        expect(response.output).toBeUndefined();
        expect(response.guardrails).toEqual({
          flagged: true,
          flaggedInput: false,
          flaggedOutput: true,
          reason,
        });
      },
    );

    it('returns all generated text and usage on MAX_TOKENS', async () => {
      const text = 'A'.repeat(600);
      reply([
        {
          candidates: [{ content: { parts: [{ text }] }, finishReason: 'MAX_TOKENS' }],
          usageMetadata: {
            totalTokenCount: 1100,
            promptTokenCount: 100,
            candidatesTokenCount: 1000,
          },
        },
      ]);
      const response = await provider.callApi('prompt');
      expect(response.error).toBeUndefined();
      expect(response.output).toBe(text);
      expect(response.tokenUsage).toEqual({ total: 1100, prompt: 100, completion: 1000 });
    });

    it.each([
      { finishReason: 'MAX_TOKENS' },
      { content: { parts: [{ text: '' }] }, finishReason: 'MAX_TOKENS' },
    ])(
      'reports an error when thinking consumes the token budget before producing output',
      async (candidate) => {
        const provider = new VertexChatProvider('gemini-3.6-flash', {
          config: { region: 'global' },
        });
        const responseData = [
          {
            candidates: [candidate],
            usageMetadata: {
              promptTokenCount: 7,
              totalTokenCount: 19,
              thoughtsTokenCount: 12,
            },
          },
        ];
        reply(responseData);

        const response = await provider.callApi('test prompt');

        expect(response.error).toBe(`No output found in response: ${JSON.stringify(responseData)}`);
        expect(response.output).toBeUndefined();
      },
    );
  });
});

describe('Vertex PaLM', () => {
  it.each([
    ['false', [{ messages: [{ author: 'user', content: 'false' }] }]],
    [
      '[{"messages":[{"author":"bot","content":"hi"}]}]',
      [{ messages: [{ author: 'bot', content: 'hi' }] }],
    ],
  ])('sends %s in the PaLM instances format', async (prompt, instances) => {
    reply({ predictions: [{ candidates: [{ content: 'legacy' }] }] });
    const provider = new VertexChatProvider('chat-bison', { config: { region: 'us-central1' } });
    await provider.callApi(prompt);
    expect((await sentBody()).instances).toEqual(instances);
  });
});

describe('Vertex Llama', () => {
  it.each(['stop', 'length'])(
    'returns an empty Llama completion (finish_reason %s) as valid output',
    async (finish_reason) => {
      reply({
        choices: [{ message: { content: '' }, finish_reason }],
        usage: { total_tokens: 10, prompt_tokens: 10, completion_tokens: 0 },
      });
      const provider = new VertexChatProvider('llama-4-scout-17b-16e-instruct-maas', {
        config: { region: 'us-east5' },
      });

      const response = await provider.callApi('test prompt');

      expect(response.error).toBeUndefined();
      expect(response).toMatchObject({
        output: '',
        tokenUsage: { total: 10, prompt: 10, completion: 0 },
        finishReason: finish_reason,
      });
    },
  );

  it.each([
    { choices: [] },
    { choices: [{ message: {} }] },
    { choices: [{ message: { content: null } }] },
  ])('rejects a Llama response without string content: %j', async (data) => {
    reply(data);
    const provider = new VertexChatProvider('llama-4-scout-17b-16e-instruct-maas', {
      config: { region: 'us-east5' },
    });

    const response = await provider.callApi('test prompt');

    expect(response.error).toBe(`No output found in Llama API response: ${JSON.stringify(data)}`);
  });

  it.each([
    [64, 250, 64],
    [0, 250, 0],
    [undefined, 0, 0],
  ] as const)(
    'sends and traces the effective Llama options for nested %s and top-level %s',
    async (nested, top, limit) => {
      const spans = installTracerSpy();
      const client = new VertexChatProvider(scout, {
        config: {
          region: 'us-east5',
          temperature: 0.7,
          maxOutputTokens: top,
          generationConfig: { maxOutputTokens: nested, temperature: 0.2, topP: 0.9, topK: 40 },
        },
      });
      reply(llamaReply('ok'));
      expect((await client.callApi('hi')).output).toBe('ok');
      expect(await sentBody()).toMatchObject({
        max_tokens: limit,
        temperature: 0.2,
        top_p: 0.9,
        top_k: 40,
      });
      expect(spans.at(-1)?.attributes).toMatchObject({
        'gen_ai.request.max_tokens': limit,
        'gen_ai.request.temperature': 0.2,
        'gen_ai.request.top_p': 0.9,
        'gen_ai.request.top_k': 40,
      });
    },
  );

  it.each([
    {
      name: 'top-level prompt overrides over provider generationConfig, including zero',
      promptConfig: { maxOutputTokens: 0, temperature: 0 },
      expected: { max_tokens: 0, temperature: 0, top_p: 0.9, top_k: 40 },
    },
    {
      name: 'nested prompt generationConfig over prompt top-level aliases',
      promptConfig: {
        maxOutputTokens: 500,
        temperature: 0.8,
        generationConfig: { maxOutputTokens: 128, topP: 0.5, topK: 10 },
      },
      expected: { max_tokens: 128, temperature: 0.8, top_p: 0.5, top_k: 10 },
    },
  ])('honors prompt-level Llama sampling options ($name)', async ({ promptConfig, expected }) => {
    const spans = installTracerSpy();
    const client = new VertexChatProvider(scout, {
      config: {
        region: 'us-east5',
        generationConfig: { maxOutputTokens: 250, temperature: 0.7, topP: 0.9, topK: 40 },
      },
    });
    reply(llamaReply('ok'));

    const response = await client.callApi('hi', {
      prompt: { raw: 'hi', label: 'test', config: promptConfig },
      vars: {},
    });

    expect(response.output).toBe('ok');
    expect(await sentBody()).toMatchObject(expected);
    expect(spans.at(-1)?.attributes).toMatchObject({
      'gen_ai.request.max_tokens': expected.max_tokens,
      'gen_ai.request.temperature': expected.temperature,
      'gen_ai.request.top_p': expected.top_p,
      'gen_ai.request.top_k': expected.top_k,
    });
  });

  it('honors prompt-level llamaConfig overrides and validates them on Llama 4', async () => {
    const legacyProvider = new VertexChatProvider(legacy, {
      config: {
        region: 'us-central1',
        llamaConfig: {
          safetySettings: { enabled: false, llama_guard_settings: { mode: 'strict' } },
        },
      },
    });
    reply(llamaReply('legacy-ok'));
    const legacyResponse = await legacyProvider.callApi('question', {
      prompt: {
        raw: 'question',
        label: 'partial-override',
        config: {
          llamaConfig: { safetySettings: { llama_guard_settings: { mode: 'custom' } } },
        },
      },
      vars: {},
    });
    expect(legacyResponse.output).toBe('legacy-ok');
    expect((await sentBody()).extra_body).toEqual({
      google: {
        model_safety_settings: { enabled: false, llama_guard_settings: { mode: 'custom' } },
      },
    });

    send.mockClear();
    const scoutProvider = new VertexChatProvider(scout, { config: { region: 'us-east5' } });
    const scoutResponse = await scoutProvider.callApi('question', {
      prompt: {
        raw: 'question',
        label: 'invalid-guard',
        config: { llamaConfig: { safetySettings: { enabled: true } } },
      },
      vars: {},
    });
    expect(scoutResponse.error).toMatch(/does not support Llama Guard/i);
    expect(send).not.toHaveBeenCalled();
  });

  const legacy = 'llama-3.3-70b-instruct-maas';
  const scout = 'llama-4-scout-17b-16e-instruct-maas';
  const maverick = 'llama-4-maverick-17b-128e-instruct-maas';

  it.each([
    [legacy, 'europe-west1', 'us-central1'],
    [scout, 'us-central1', 'us-east5'],
  ])(
    'reports the supported location for %s before sending to %s',
    async (model, region, supported) => {
      const provider = new VertexChatProvider(model, { config: { region } });
      const { error } = await provider.callApi('question');
      expect(error).toContain(model === legacy ? 'Llama' : model);
      expect(error).toContain(`Current region: ${region}`);
      expect(error).toContain(`set region: '${supported}'`);
      expect(send).not.toHaveBeenCalled();
    },
  );

  it.each([
    [scout, { apiKey: 'scoped-key' }],
    [maverick, { llamaConfig: { safetySettings: { enabled: false } } }],
  ] as const)('sends %s to us-east5 without Llama Guard', async (model, config) => {
    const provider = new VertexChatProvider(model, { config });
    reply({
      choices: [{ message: { content: 'answer' } }],
      usage: { prompt_tokens: 1, completion_tokens: 2 },
    });
    expect(await provider.callApi('question')).toMatchObject({
      output: 'answer',
      tokenUsage: { prompt: 1, completion: 2 },
    });
    expect(lastRequest().url).toBe(
      'https://us-east5-aiplatform.googleapis.com/v1beta1/projects/detected/locations/us-east5/endpoints/openapi/chat/completions',
    );
    expect((await sentBody()).model).toBe(`meta/${model}`);
    expect(await sentBody()).not.toHaveProperty('extra_body');
  });

  it.each([
    [scout, { enabled: true }, /does not support Llama Guard/i],
    [scout, { llama_guard_settings: { custom: true } }, /does not support Llama Guard/i],
    [
      legacy,
      { llama_guard_settings: 'invalid' },
      /llama_guard_settings: must be an object, received string/,
    ],
  ] as const)(
    'rejects unsupported guard settings for %s before sending: %j',
    async (model, safetySettings, error) => {
      const provider = new VertexChatProvider(model, {
        config: {
          region: model === scout ? 'us-east5' : 'us-central1',
          llamaConfig: { safetySettings },
        } as GoogleProviderConfig,
      });
      expect((await provider.callApi('question')).error).toMatch(error);
      expect(send).not.toHaveBeenCalled();
    },
  );

  it('inherits the provider guard when a prompt only enables safety', async () => {
    const client = new VertexChatProvider(legacy, {
      config: {
        region: 'us-central1',
        llamaConfig: {
          safetySettings: { enabled: false, llama_guard_settings: { mode: 'strict' } },
        },
      },
    });
    reply(llamaReply('ok'));
    const result = await client.callApi('hi', {
      prompt: {
        raw: 'hi',
        label: 'override',
        config: { llamaConfig: { safetySettings: { enabled: true } } },
      },
      vars: {},
    });
    expect(result.output).toBe('ok');
    expect((await sentBody()).extra_body).toEqual({
      google: {
        model_safety_settings: { enabled: true, llama_guard_settings: { mode: 'strict' } },
      },
    });
  });

  it.each([{ guard: null }, { guard: [] }])(
    'rejects invalid prompt guard $guard instead of replacing the provider guard',
    async ({ guard }) => {
      const client = new VertexChatProvider(legacy, {
        config: {
          region: 'us-central1',
          llamaConfig: { safetySettings: { llama_guard_settings: { mode: 'strict' } } },
        },
      });
      const result = await client.callApi('hi', {
        prompt: {
          raw: 'hi',
          label: 'invalid',
          config: { llamaConfig: { safetySettings: { llama_guard_settings: guard } } },
        },
        vars: {},
      });
      expect(result.error).toMatch(/llama_guard_settings: must be an object/);
      expect(send).not.toHaveBeenCalled();
    },
  );

  it('sends disabled Llama Guard settings and conversation to the scoped host', async () => {
    const guard = { enabled: false, llama_guard_settings: { marker: 'safety setting' } };
    const provider = new VertexChatProvider(legacy, {
      config: {
        region: 'us-central1',
        maxOutputTokens: 250,
        temperature: 0.7,
        llamaConfig: { safetySettings: guard },
      },
      env: { VERTEX_API_HOST: 'llama-proxy.example.test' },
    });
    const messages = [
      { role: 'user', content: 'question' },
      { role: 'assistant', content: 'reply' },
      { role: 'user', content: 'follow up' },
    ];
    reply(llamaReply('answer'));
    expect(await provider.callApi(JSON.stringify(messages))).toEqual({
      output: 'answer',
      cached: false,
      tokenUsage: { total: 5, prompt: 2, completion: 3, numRequests: 1 },
    });
    expect(lastRequest()).toMatchObject({
      url: 'https://llama-proxy.example.test/v1beta1/projects/detected/locations/us-central1/endpoints/openapi/chat/completions',
      method: 'POST',
    });
    expect(await sentBody()).toMatchObject({
      model: `meta/${legacy}`,
      messages,
      max_tokens: 250,
      temperature: 0.7,
      extra_body: { google: { model_safety_settings: guard } },
    });
  });

  it('enables Llama Guard by default on legacy models and surfaces service errors', async () => {
    const provider = new VertexChatProvider(legacy, { config: { region: 'us-central1' } });
    reply({ error: { code: 400, message: 'Invalid request' } }, 400);
    expect((await provider.callApi('question')).error).toMatch(/API call error:.*Invalid request/);
    expect(lastRequest().url).toContain('https://us-central1-aiplatform.googleapis.com/');
    expect((await sentBody()).extra_body).toEqual({
      google: { model_safety_settings: { enabled: true, llama_guard_settings: {} } },
    });
  });
});

describe('Vertex Claude', () => {
  let provider: VertexChatProvider;

  beforeEach(() => {
    reply(claudeText());
  });

  const sonnet = 'claude-3-5-sonnet-v2@20241022';
  const sampling = { temperature: 0.5, top_p: 0.9, top_k: 40 };

  async function claudeRequest(model: string, options: GoogleProviderOptions) {
    const provider = new VertexChatProvider(model, options);
    await provider.callApi('question');
    return sentBody();
  }

  it.each([
    { name: 'an empty text block', content: [{ type: 'text', text: '' }], stop: 'end_turn' },
    { name: 'an empty content array', content: [], stop: 'end_turn' },
    {
      name: 'only thinking that used up max_tokens',
      content: [{ type: 'thinking', thinking: 'Considering...', signature: 'sig' }],
      stop: 'max_tokens',
    },
  ])(
    'returns an empty Claude completion ($name) with usage, cost, and finish reason',
    async ({ content, stop }) => {
      reply({
        id: 'test-id',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-5@20250929',
        content,
        stop_reason: stop,
        stop_sequence: null,
        usage: { input_tokens: 20, output_tokens: 10 },
      });
      const provider = new VertexChatProvider('claude-sonnet-4-5@20250929', {
        config: { region: 'global' },
      });

      const response = await provider.callApi('test prompt');

      expect(response.error).toBeUndefined();
      expect(response).toMatchObject({
        output: '',
        tokenUsage: { prompt: 20, completion: 10 },
        finishReason: stop === 'max_tokens' ? 'length' : 'stop',
      });
      // Billed tokens still cost money: 20 * $3/MTok + 10 * $15/MTok.
      expect(response.cost).toBeCloseTo(0.00021, 10);
    },
  );

  it.each([
    ['end_turn', ''],
    ['max_tokens', ''],
    ['end_turn', 'Verdict: '],
  ])(
    'grades only the final Claude answer with %s and prefix "%s" on fresh and cached responses',
    async (stop_reason, prefix) => {
      const { runAssertion } = await import('../../../src/assertions/index');
      const verdict = prefix + '{"pass":false,"reason":"final answer"}';
      const payload = {
        content: [
          { type: 'text', text: 'Checking...' },
          { type: 'server_tool_use', name: 'web_search', id: 'srv_1', input: {} },
          { type: 'web_search_tool_result', tool_use_id: 'srv_1', content: [] },
          { type: 'thinking', thinking: 'Considering...', signature: 'sig' },
          { type: 'text', text: verdict },
        ],
        stop_reason,
        usage: { input_tokens: 10, output_tokens: 5 },
      };
      reply(payload);
      const judge = new VertexChatProvider('claude-sonnet-4-6', {
        config: { region: 'global', showThinking: true },
      });
      const call = vi.spyOn(judge, 'callApi');
      for (const type of ['not-llm-rubric', 'llm-rubric'] as const) {
        const result = await runAssertion({
          assertion: { type, gradingMode: 'binary', value: 'Names a bird' },
          test: { options: { provider: judge } },
          providerResponse: { output: 'robin' },
        });
        if (stop_reason === 'max_tokens' || prefix) {
          expect(result).toMatchObject({ pass: false, score: 0, metadata: { graderError: true } });
        } else {
          expect(result).toMatchObject({ pass: type === 'not-llm-rubric', reason: 'final answer' });
        }
      }
      await expect(call.mock.results[1].value).resolves.toMatchObject({
        cached: true,
        output: verdict,
      });
      expect(send).toHaveBeenCalledOnce();
      const plain = new VertexChatProvider('claude-sonnet-4-6', {
        config: { region: 'global', showThinking: false },
      });
      const plainOutput = await plain.callApi(call.mock.calls[0][0]);
      expect(plainOutput.output).toContain('Checking...');
      expect(plainOutput.output).not.toContain('Considering...');
      const ordinary = await judge.callApi(call.mock.calls[0][0]);
      expect(ordinary.output).toContain('Considering...');
      expect(ordinary.output).toContain(verdict);
    },
  );

  it('returns Claude refusal details on fresh and cached partial answers', async () => {
    reply({
      content: [{ type: 'text', text: 'Partial response' }],
      stop_reason: 'refusal',
      stop_details: { type: 'refusal', category: 'general_harms', explanation: 'Fixture reason' },
      usage: { input_tokens: 10, output_tokens: 5 },
    });
    provider = new VertexChatProvider('claude-sonnet-4-6', { config: { region: 'global' } });
    const expected = {
      output: 'Partial response',
      finishReason: 'content_filter',
      isRefusal: true,
      guardrails: {
        flagged: true,
        reason:
          'Content refused by Anthropic safety filters — category: general_harms — explanation: Fixture reason',
      },
    };
    await expect(provider.callApi('Hello')).resolves.toMatchObject(expected);
    await expect(provider.callApi('Hello')).resolves.toMatchObject({
      ...expected,
      cached: true,
    });
    expect(send).toHaveBeenCalledOnce();
  });

  it('reports billed schema failures without caching invalid answers', async () => {
    reply({
      ...claudeText(),
      stop_reason: 'schema_enforcement_failed',
      usage: { input_tokens: 10, output_tokens: 5 },
    });
    provider = new VertexChatProvider('claude-sonnet-5-6', { config: { region: 'global' } });
    const response = await provider.callApi('Hello');
    expect(response.error).toContain('schema_enforcement_failed');
    expect(response.cost).toBeGreaterThan(0);
    reply(claudeText());
    expect((await provider.callApi('Hello')).error).toBeUndefined();
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('rejects a Claude response without a content array', async () => {
    const data = { id: 'test-id', type: 'message', role: 'assistant', stop_reason: 'end_turn' };
    reply(data);
    const provider = new VertexChatProvider('claude-3-5-sonnet-v2@20241022');

    const response = await provider.callApi('test prompt');

    expect(response.error).toBe(`No output found in Claude API response: ${JSON.stringify(data)}`);
  });

  it.each([
    {
      name: 'nested max tokens, temperature, and top_k',
      config: {
        max_tokens: 1000,
        temperature: 0.7,
        top_k: 10,
        generationConfig: { maxOutputTokens: 2048, temperature: 0.2, topK: 40 },
      },
      expected: { max_tokens: 2048, temperature: 0.2, top_k: 40 },
    },
    {
      name: 'nested top_p',
      config: { max_tokens: 1000, top_p: 0.5, generationConfig: { topP: 0.9 } },
      expected: { max_tokens: 1000, top_p: 0.9 },
    },
    {
      name: 'a nested zero max tokens',
      config: { max_tokens: 1000, generationConfig: { maxOutputTokens: 0 } },
      expected: { max_tokens: 1000 },
    },
    {
      name: 'top-level settings only',
      config: { max_tokens: 1000, temperature: 0.7 },
      expected: { max_tokens: 1000, temperature: 0.7 },
    },
  ])(
    'sends and traces the effective Claude sampling options ($name)',
    async ({ config, expected }) => {
      using span = vi.spyOn(genaiTracer, 'withGenAISpan');
      const request = mockVertexRequest({
        content: [{ type: 'text', text: 'ok' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 5, output_tokens: 1 },
      });
      provider = new VertexChatProvider('claude-sonnet-4-6', {
        config: { region: 'global', ...config },
      });

      await provider.callApi('test prompt');

      expect(request.mock.calls[0][0].data).toMatchObject(expected);
      expect(span.mock.calls[0][0]).toMatchObject({
        maxTokens: expected.max_tokens,
        temperature: expected.temperature,
        topP: expected.top_p,
        topK: expected.top_k,
      });
    },
  );

  it('keeps nested max tokens but omits nested sampling for models that deprecate it', async () => {
    const request = mockVertexRequest({
      content: [{ type: 'text', text: 'ok' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 5, output_tokens: 1 },
    });
    provider = new VertexChatProvider('claude-opus-4-7', {
      config: {
        region: 'global',
        generationConfig: { maxOutputTokens: 2048, temperature: 0.2, topP: 0.9, topK: 40 },
      },
    });

    await provider.callApi('test prompt');

    const body = request.mock.calls[0][0].data;
    expect(body.max_tokens).toBe(2048);
    expect(body).not.toHaveProperty('temperature');
    expect(body).not.toHaveProperty('top_p');
    expect(body).not.toHaveProperty('top_k');
  });

  describe('prompt config and Claude request options', () => {
    const format = { type: 'json_schema', schema: { type: 'object', properties: {} } };
    const parameters = { type: 'object', properties: { city: { type: 'string' } } };
    const weather = { name: 'get_weather', description: 'Get the weather' };
    const weatherTool = { ...weather, input_schema: parameters };
    const forcedTool = {
      tools: [{ type: 'function', function: { ...weather, parameters } }],
      tool_choice: 'required',
    };

    function vertex(config: Record<string, unknown>, model = 'claude-sonnet-4-6') {
      const provider = new VertexChatProvider(model, { config: { region: 'global', ...config } });
      return (options?: Record<string, unknown>) =>
        provider.callApi('question', {
          prompt: { raw: 'question', label: 'test', config: options },
          vars: {},
        });
    }

    it('sends and traces the prompt sampling settings over the provider defaults', async () => {
      const spans = installTracerSpy();
      const call = vertex({
        max_tokens: 1111,
        temperature: 0.1,
        top_k: 5,
        stopSequences: ['PROVIDER'],
      });

      await call({ maxOutputTokens: 2222, temperature: 0.7, top_k: 40, stop_sequences: ['END'] });

      expect(await sentBody()).toMatchObject({
        max_tokens: 2222,
        temperature: 0.7,
        top_k: 40,
        stop_sequences: ['END'],
      });
      expect(spans.at(-1)?.attributes).toMatchObject({
        'gen_ai.request.max_tokens': 2222,
        'gen_ai.request.temperature': 0.7,
        'gen_ai.request.top_k': 40,
      });
    });

    it.each([
      { stopSequences: ['END'] },
      { stop_sequences: ['END'] },
      { stopSequences: ['OTHER'], generationConfig: { stopSequences: ['END'] } },
    ])('sends provider stop sequences from %j', async (config) => {
      const body = await claudeRequest('claude-sonnet-4-6', { config });
      expect(body.stop_sequences).toEqual(['END']);
    });

    it('merges the provider format and prompt effort across native fields and aliases', async () => {
      const native = vertex({ effort: 'high', output_config: { effort: 'medium', format } });
      await native();
      expect((await sentBody()).output_config).toEqual({ effort: 'medium', format });
      await native({ effort: 'low' });
      expect((await sentBody()).output_config).toEqual({ effort: 'low', format });

      const alias = vertex({ effort: 'low', output_format: format });
      await alias({ output_config: { effort: 'high' } });
      expect((await sentBody()).output_config).toEqual({ effort: 'high', format });
    });

    it('uses prompt rates to price fresh and cached completions', async () => {
      reply(claudeText({ input_tokens: 1000, output_tokens: 100 }));
      const call = vertex({ inputCost: 1, outputCost: 1 });
      const rates = { inputCost: 1e-6, outputCost: 2e-6 };
      expect((await call(rates)).cost).toBeCloseTo(0.0012, 10);
      expect((await call({ ...rates, inputCost: 2e-6 })).cost).toBeCloseTo(0.0022, 10);
      expect((await call({ ...rates, outputCost: 1e-6 })).cost).toBeCloseTo(0.0011, 10);
      const replay = await call(rates);
      expect(replay.cached).toBe(true);
      expect(replay.cost).toBeCloseTo(0.0012, 10);
      expect(send).toHaveBeenCalledTimes(3);
    });

    it('converts OpenAI provider tools and allows native prompt tools to replace them', async () => {
      const call = vertex(forcedTool);
      const replacement = {
        tools: [{ name: 'lookup', input_schema: { type: 'object' } }],
        tool_choice: { type: 'tool', name: 'lookup' },
      };
      await call();
      expect(await sentBody()).toMatchObject({
        tools: [weatherTool],
        tool_choice: { type: 'any' },
      });
      await call(replacement);
      expect(await sentBody()).toMatchObject(replacement);
    });

    it('enables hidden thinking per prompt and warns when that precludes forced tool use', async () => {
      using warn = vi.spyOn(logger, 'warn');
      const thinking = { type: 'enabled', budget_tokens: 1024 };
      const response = claudeText();
      reply({
        ...response,
        content: [
          { type: 'thinking', thinking: 'Considering...', signature: 'sig' },
          ...response.content,
        ],
      });
      const call = vertex(
        { ...forcedTool, max_tokens: 4096, showThinking: true },
        'claude-sonnet-4-5',
      );
      const result = await call({ thinking, showThinking: false });

      expect(result.output).toBe('Response from Claude');
      const body = await sentBody();
      expect(body.thinking).toEqual(thinking);
      expect(body.tools).toEqual([weatherTool]);
      expect(body).not.toHaveProperty('tool_choice');
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('incompatible with extended thinking'),
      );
    });

    it('keeps tool declarations and warns about forced tool use on Opus 5.5', async () => {
      using warn = vi.spyOn(logger, 'warn');
      const call = vertex(forcedTool, 'claude-opus-5-5');
      await call();
      const body = await sentBody();
      expect(body.tools).toEqual([weatherTool]);
      expect(body).not.toHaveProperty('tool_choice');
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('not supported'));
    });
  });

  it('should accept anthropicVersion parameter', async () => {
    using span = vi.spyOn(genaiTracer, 'withGenAISpan');
    const request = mockVertexRequest(claudeText());
    provider = new VertexChatProvider(sonnet, {
      config: {
        anthropicVersion: 'vertex-2024-06-01',
        anthropic_version: 'vertex-2023-10-16',
        maxOutputTokens: 500,
        top_p: 0.95,
        top_k: 40,
      },
    });
    expect((await provider.callApi('question')).output).toBe('Response from Claude');
    expect(request.mock.calls[0][0].data).toMatchObject({
      anthropic_version: 'vertex-2024-06-01',
      max_tokens: 500,
      top_p: 0.95,
      top_k: 40,
    });
    expect(span.mock.calls[0][0].maxTokens).toBe(500);
  });

  function mockVertexRequest(data: unknown) {
    reply(data);
    const client: { request(options: { data: ClaudeRequest }): Promise<unknown> } = JWT.prototype;
    return vi.spyOn(client, 'request');
  }

  function expectSamplingOmitted(body: Record<string, unknown>) {
    expect(body.temperature).toBeUndefined();
    expect(body.top_p).toBeUndefined();
    expect(body.top_k).toBeUndefined();
  }

  it('uses the snake-case Claude version and max_tokens ahead of maxOutputTokens', async () => {
    const data = await claudeRequest(sonnet, {
      config: {
        anthropic_version: 'vertex-2024-08-01',
        max_tokens: 600,
        maxOutputTokens: 500,
        top_p: 0.95,
        top_k: 40,
      },
    });
    expect(data).toMatchObject({
      anthropic_version: 'vertex-2024-08-01',
      max_tokens: 600,
      top_p: 0.95,
      top_k: 40,
    });
  });

  it.each([
    { apiHost: 'gateway.example.com' },
    { env: { VERTEX_API_HOST: 'gateway.example.com' } },
    { apiHost: 'aiplatform.googleapis.com.evil.example' },
    { apiHost: 'aiplatform.mtls.googleapis.com.evil.example' },
  ])('preserves numbered Claude aliases behind custom Vertex host %j', async ({ apiHost, env }) => {
    // A gateway alias can map to a model that still accepts sampling, so the Claude 5 fallback
    // must neither drop these values nor convert manual thinking to adaptive.
    const model = 'claude-prod-5';

    const request = async (config: Record<string, unknown>) => {
      const body = await claudeRequest(model, {
        config: { apiHost, max_tokens: 10000, ...config },
        env,
      });

      expect(lastRequest().url).toContain(`https://${apiHost ?? env?.VERTEX_API_HOST}/`);
      return body;
    };

    expect(await request({ temperature: 0.5, top_k: 40 })).toMatchObject({
      temperature: 0.5,
      top_k: 40,
    });
    expect(
      await request({ top_p: 0.95, thinking: { type: 'enabled', budget_tokens: 5000 } }),
    ).toMatchObject({ top_p: 0.95, thinking: { type: 'enabled', budget_tokens: 5000 } });
  });

  // Vertex forwards the body verbatim, so Claude's own sampling rules (verified live against
  // the Messages API) must hold here too.
  it.each([
    ['temperature with top_p', { temperature: 0.5, top_p: 0.9 }, { top_p: 0.9 }],
    [
      'temperature and top_k with thinking',
      { temperature: 0, top_k: 40, thinking: { type: 'enabled', budget_tokens: 1024 } },
      {},
    ],
    [
      'a low top_p with thinking',
      { top_p: 0.5, thinking: { type: 'enabled', budget_tokens: 1024 } },
      { top_p: 0.95 },
    ],
  ] as const)(
    'sends Claude on Vertex only the sampling it accepts: %s',
    async (_, sampling, expected) => {
      const sent = await claudeRequest('claude-sonnet-4-6', {
        config: { max_tokens: 2048, ...sampling },
      });
      expect({ temperature: sent.temperature, top_p: sent.top_p, top_k: sent.top_k }).toEqual({
        temperature: undefined,
        top_p: undefined,
        top_k: undefined,
        ...expected,
      });
    },
  );

  it.each([
    { region: 'us-central1' },
    { region: 'global' },
    { region: 'global', apiHost: 'aiplatform.googleapis.com:443' },
    {
      region: 'us-central1',
      env: { VERTEX_API_HOST: 'us-central1-aiplatform.googleapis.com:443' },
    },
    { region: 'global', apiHost: 'aiplatform.mtls.googleapis.com:443' },
    {
      region: 'us-central1',
      env: { VERTEX_API_HOST: 'us-central1-aiplatform.mtls.googleapis.com' },
    },
  ])(
    'detects future Claude generations on official Vertex endpoints %j',
    async ({ region, apiHost, env }) => {
      const model = 'claude-haiku-5';
      const sentBody = await claudeRequest(model, {
        config: {
          region,
          apiHost,
          max_tokens: 10000,
          temperature: 0.5,
          top_p: 0.97,
          thinking: { type: 'enabled', budget_tokens: 5000 },
        },
        env,
      });
      expect(sentBody.temperature).toBeUndefined();
      expect(sentBody.top_p).toBeUndefined();
      expect(sentBody.thinking).toEqual({ type: 'adaptive' });
    },
  );

  it('retains explicit Claude family capabilities behind a custom Vertex host', async () => {
    const model = 'claude-opus-5';
    provider = new VertexChatProvider(model, {
      config: { apiHost: 'gateway.example.com', max_tokens: 32, temperature: 0.5 },
    });

    await provider.callApi('test prompt');

    expect((await sentBody()).temperature).toBeUndefined();
  });

  const manual = { type: 'enabled', budget_tokens: 1024 } as const;
  const disabled = { type: 'disabled' } as const;
  const between = { type: 'between_tools' } as const;
  const adaptive = { type: 'adaptive' } as const;

  it.each([
    ['claude-opus-4-7', { max_tokens: 32 }, undefined, 32],
    ['claude-opus-4-8', { max_tokens: 32 }, undefined, 32],
    ['claude-opus-4-8', {}, undefined, 512],
    ['claude-opus-4-8', { thinking: disabled }, disabled, 512],
    ['claude-opus-4-8', { thinking: { type: 'enabled', budget_tokens: 5000 } }, adaptive, 2048],
    ['claude-opus-5', {}, undefined, 2048],
    ['claude-opus-5', { max_tokens: 32, thinking: manual }, adaptive, 32],
    ['claude-opus-5', { max_tokens: 32, thinking: disabled, effort: 'high' }, disabled, 32],
    ['claude-opus-5', { max_tokens: 32, thinking: disabled, effort: 'xhigh' }, undefined, 32],
    ['claude-opus-5', { max_tokens: 32, effort: 'low' }, undefined, 32],
    ['claude-opus-5-6', { thinking: manual }, adaptive, 2048],
    ['claude-sonnet-5-6', { thinking: disabled }, undefined, 2048],
    ['claude-sonnet-5-6', { thinking: between }, undefined, 2048],
    ['claude-opus-5-5', { thinking: disabled, effort: 'low' }, undefined, 2048],
    ['claude-opus-5-5', { thinking: disabled }, undefined, 2048],
    ['claude-opus-5-5', { thinking: manual, effort: 'high' }, adaptive, 2048],
    ['claude-sonnet-5-5', { thinking: disabled }, between, 512],
    ['claude-sonnet-5-5', { thinking: disabled, effort: 'high' }, between, 512],
    ['claude-sonnet-5-5', { thinking: disabled, effort: 'max' }, undefined, 2048],
    ['claude-sonnet-5-5', { thinking: between, effort: 'xhigh' }, undefined, 2048],
    ['claude-sonnet-5-5', { thinking: manual, effort: 'high' }, adaptive, 2048],
    ['claude-fable-5', { thinking: disabled }, undefined, 2048],
    [
      'claude-fable-5',
      { thinking: { type: 'enabled', budget_tokens: 5000, display: 'summarized' } },
      { ...adaptive, display: 'summarized' },
      2048,
    ],
  ] as const)(
    'sends supported thinking, effort and answer budget to %s with %j',
    async (model, config, thinking, budget) => {
      const body = await claudeRequest(model, { config: { ...sampling, ...config } });
      expectSamplingOmitted(body);
      expect(body.thinking).toEqual(thinking);
      expect(body.output_config).toEqual(
        'effort' in config ? { effort: config.effort } : undefined,
      );
      expect(body.max_tokens).toBe(budget);
    },
  );

  function mockClaudeThinking(thinking: string) {
    reply({
      content: [
        { type: 'thinking', thinking, signature: 'sig' },
        { type: 'text', text: 'the answer' },
      ],
      usage: { input_tokens: 5, output_tokens: 1 },
    });
  }

  it('drops the empty thinking block Opus 5 returns by default', async () => {
    provider = new VertexChatProvider('claude-opus-5');
    mockClaudeThinking('');
    expect((await provider.callApi('prompt')).output).toBe('the answer');
  });

  it('renders Opus 5 reasoning by default and keeps cached reasoning out of hidden answers', async () => {
    mockClaudeThinking('considered the options');
    provider = new VertexChatProvider('claude-opus-5');
    const hidden = new VertexChatProvider('claude-opus-5', { config: { showThinking: false } });
    expect((await provider.callApi('prompt')).output).toBe(
      'Thinking: considered the options\nSignature: sig\n\nthe answer',
    );
    expect((await hidden.callApi('prompt')).output).toBe('the answer');
    expect(await hidden.callApi('prompt')).toMatchObject({ output: 'the answer', cached: true });
  });

  it.each([
    { type: 'between_tools' as const, showThinking: undefined },
    { type: 'disabled' as const, showThinking: undefined },
    { type: 'between_tools' as const, showThinking: false },
  ])(
    'renders Sonnet 5.5 between-tool progress with $type and showThinking=$showThinking',
    async ({ type, showThinking }) => {
      provider = new VertexChatProvider('claude-sonnet-5-5', {
        config: { thinking: { type }, showThinking },
      });
      mockClaudeThinking('Checking the result');

      const result = await provider.callApi('test prompt');

      expect(result.output).toBe(
        showThinking === false
          ? 'the answer'
          : 'Thinking: Checking the result\nSignature: sig\n\nthe answer',
      );
      expect(await sentBody()).toMatchObject({
        thinking: { type: 'between_tools' },
        max_tokens: 512,
      });
    },
  );

  it.each([
    {
      name: 'at the 200K boundary',
      config: { region: 'global' },
      usage: { input_tokens: 200_000, output_tokens: 10_000 },
      expectedCost: 0.75,
    },
    {
      name: 'above 200K globally',
      config: { region: 'global' },
      usage: { input_tokens: 300_000, output_tokens: 20_000 },
      expectedCost: 2.25,
    },
    {
      name: 'when cache tokens cross 200K regionally',
      config: { region: 'us-central1' },
      usage: {
        input_tokens: 150_000,
        output_tokens: 10_000,
        cache_read_input_tokens: 50_000,
        cache_creation_input_tokens: 10_000,
      },
      expectedCost: 1.353,
    },
    {
      name: 'with custom regional rates above 200K',
      config: { region: 'us-central1', inputCost: 2 / 1e6, outputCost: 7 / 1e6 },
      usage: { input_tokens: 300_000, output_tokens: 20_000 },
      expectedCost: 0.74,
    },
    {
      name: 'for the latest Vertex alias',
      model: 'claude-sonnet-4-5-latest',
      config: { region: 'global' },
      usage: { input_tokens: 150_000, output_tokens: 10_000 },
      expectedCost: 0.6,
    },
  ])(
    'prices Vertex Sonnet 4.5 $name',
    async ({ model = 'claude-sonnet-4-5@20250929', config, usage, expectedCost }) => {
      provider = new VertexChatProvider(model, { config });
      reply(claudeText(usage));

      const result = await provider.callApi('test prompt');

      expect(lastRequest().url).toContain(`/publishers/anthropic/models/${model}:rawPredict`);
      expect(result.cost).toBeCloseTo(expectedCost, 6);
    },
  );

  it.each([
    ['claude-opus-5-6', 'global', 0.00004],
    ['claude-sonnet-5-6', 'us', 0.000022],
    ['claude-fable-5', 'us-central1', 0.00011],
    ['claude-fable-5-1', 'us-central1', 0.00011],
    ['claude-fable-5-2', 'us-central1', 0.000088],
    ['claude-mythos-5-2', 'us-central1', 0.000088],
    ['claude-mythos-5-1', 'us-central1', 0.00011],
    ['claude-fable-5', 'global', 0.0001],
    ['claude-mythos-5-1', 'global', 0.0001],
    ['claude-fable-5-2', 'global', 0.00008],
    ['claude-mythos-5-2', 'global', 0.00008],
    ['claude-fable-5-1', 'global', 0.0001],
    ['claude-fable-5', 'us-central1', 0.00012, 20 / 1e6],
  ] as const)(
    'omits sampling and bills %s in %s at $%s',
    async (model, region, cost, override?: number) => {
      provider = new VertexChatProvider(model, { config: { ...sampling, region, cost: override } });
      reply(claudeText({ input_tokens: 5, output_tokens: 1 }));
      const result = await provider.callApi('question');
      expect(lastRequest().url).toContain(
        `/locations/${region}/publishers/anthropic/models/${model}:rawPredict`,
      );
      expectSamplingOmitted(await sentBody());
      expect(result.cost).toBeCloseTo(cost, 8);
    },
  );

  // Claude rejects `temperature` together with `top_p`, so each case is a request the API accepts.
  it.each([
    [
      'temperature and top_k',
      { temperature: 0, top_k: 0, topK: 40 },
      { temperature: 0, top_p: undefined, top_k: 0 },
    ],
    ['top_p', { top_p: 0, topP: 0.8 }, { temperature: undefined, top_p: 0, top_k: undefined }],
  ])('preserves zero %s for Opus 4.6 on Vertex (regression)', async (_, sampling, expected) => {
    provider = new VertexChatProvider('claude-opus-4-6', {
      config: { max_tokens: 32, ...sampling },
    });

    await provider.callApi('test prompt');

    const { temperature, top_p, top_k } = await sentBody();
    expect({ temperature, top_p, top_k }).toEqual(expected);
  });

  describe('Claude messages and thinking', () => {
    beforeEach(() => {
      provider = new VertexChatProvider(sonnet);
    });

    it('prepends the rendered instruction to the system message and sends the conversation in order', async () => {
      provider = new VertexChatProvider(sonnet, {
        config: { systemInstruction: 'Answer {{style}}.' },
      });
      const prompt = JSON.stringify([
        { role: 'system', content: 'You are a math tutor' },
        { role: 'user', content: 'What is 2+2?' },
        { role: 'assistant', content: '4' },
        { role: 'user', content: 'What about 3+3?' },
      ]);
      await provider.callApi(prompt, {
        prompt: { raw: prompt, label: 'tutoring' },
        vars: { style: 'briefly' },
      });
      const request = await sentBody();
      expect(request.system).toEqual([
        { type: 'text', text: 'Answer briefly.' },
        { type: 'text', text: 'You are a math tutor' },
      ]);
      expect(request.messages).toEqual([
        { role: 'user', content: [{ type: 'text', text: 'What is 2+2?' }] },
        { role: 'assistant', content: [{ type: 'text', text: '4' }] },
        { role: 'user', content: [{ type: 'text', text: 'What about 3+3?' }] },
      ]);
    });

    it.each(['provider', 'prompt'])(
      'loads the Claude system instruction from its %s base path',
      async (owner) => {
        const systemInstruction = 'file://instruction.txt';
        const client = await loadVertex(sonnet, {
          basePath: configDir({ 'instruction.txt': 'provider' }),
          systemInstruction,
        });
        const promptConfig = {
          basePath: configDir({ 'instruction.txt': 'prompt' }),
          ...(owner === 'prompt' && { systemInstruction }),
        };
        await client.callApi('hello', {
          prompt: { raw: 'hello', label: 'test', config: promptConfig },
          vars: {},
        });
        expect((await sentBody()).system).toEqual([{ type: 'text', text: owner }]);
      },
    );

    const fromPrompt = { type: 'enabled', budget_tokens: 5000 } as const;
    const larger = { type: 'enabled', budget_tokens: 10000 } as const;
    const visible = 'Thinking: reasoning\nSignature: sig\n\nthe answer';

    it.each([
      [{}, fromPrompt, 6024, visible],
      [{ thinking: larger }, larger, 11024, visible],
      [{ thinking: fromPrompt, max_tokens: 5000 }, fromPrompt, 6024, visible],
      [{ thinking: fromPrompt, max_tokens: 16384 }, fromPrompt, 16384, visible],
      [{ thinking: disabled }, disabled, 512, 'the answer'],
    ] as const)(
      'sends the effective thinking budget and renders the reply with override %j',
      async (config, thinking, max_tokens, output) => {
        const client = await loadVertex(sonnet, config);
        mockClaudeThinking('reasoning');
        const prompt = JSON.stringify([
          { role: 'user', content: 'Solve this step by step' },
          { thinking: fromPrompt },
        ]);
        const result = await client.callApi(prompt);
        const body = await sentBody();
        expect(body).toMatchObject({ thinking, max_tokens });
        expect(body).not.toHaveProperty('system');
        expect(body.messages).toEqual([
          { role: 'user', content: [{ type: 'text', text: 'Solve this step by step' }] },
        ]);
        expect(result.output).toBe(output);
      },
    );

    it('sends a plain prompt to the versioned Sonnet alias and prices its ordinary reply', async () => {
      const result = await provider.callApi('hello');
      const body = await sentBody();
      expect(body.messages).toEqual([{ role: 'user', content: [{ type: 'text', text: 'hello' }] }]);
      expect(body).not.toHaveProperty('system');
      expect(body.anthropic_version).toBe('vertex-2023-10-16');
      expect(body.max_tokens).toBe(512);
      expect(result.cost).toBeCloseTo(0.00051, 8);
    });

    it('preserves every configured instruction part before the system role in a YAML prompt', async () => {
      const client = await loadVertex(sonnet, {
        systemInstruction: { parts: [{ text: 'Be concise.' }, { text: 'Use examples.' }] },
      });
      await client.callApi(
        '- role: system\n  content: You are helpful\n- role: user\n  content: Hello',
      );
      const body = await sentBody();
      expect(body.system).toEqual([
        { type: 'text', text: 'Be concise.' },
        { type: 'text', text: 'Use examples.' },
        { type: 'text', text: 'You are helpful' },
      ]);
      expect(body.messages).toEqual([{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }]);
    });

    it('should return error for invalid YAML prompts', async () => {
      const invalidYaml = '- role: system\n  content: test\n- invalid: {{{';
      const result = await provider.callApi(invalidYaml);

      expect(result.error).toContain('YAML');
      expect(send).not.toHaveBeenCalled();
    });
  });

  it('bills Vertex Sonnet 5 one-hour cache writes at the one-hour rate', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-08-31T23:59:59.999Z'));
      const model = 'claude-sonnet-5';
      provider = new VertexChatProvider(model, {
        config: { region: 'global', max_tokens: 32 },
      });
      reply(
        claudeText({
          input_tokens: 0,
          output_tokens: 0,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 1_000_000,
          cache_creation: {
            ephemeral_5m_input_tokens: 0,
            ephemeral_1h_input_tokens: 1_000_000,
          },
        }),
      );

      const result = await provider.callApi('test prompt');

      expect(result.cost).toBeCloseTo(4, 10);
    } finally {
      vi.useRealTimers();
    }
  });
});
