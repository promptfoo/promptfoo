import * as fs from 'node:fs';
import path from 'node:path';

import { trace } from '@opentelemetry/api';
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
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
import { GoogleAuthManager } from '../../../src/providers/google/auth';
import * as vertexUtil from '../../../src/providers/google/util';
import { getGoogleVertexProviders, VertexChatProvider } from '../../../src/providers/google/vertex';
import * as fetchModule from '../../../src/util/fetch';
import { fetchWithProxy } from '../../../src/util/fetch';
import { createTempDir, mockProcessEnv, removeTempDir } from '../../util/utils';
import { mockGoogleMedia, serviceAccount } from './mediaFixtures';
import type { JSONClient } from 'google-auth-library/build/src/auth/googleauth';

import type { GoogleProviderOptions } from '../../../src/providers/google/base';
import type { GoogleProviderConfig } from '../../../src/providers/google/types';

const { http: send, grant } = mockGoogleMedia();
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
  const other = getGoogleVertexProviders({ GOOGLE_CLOUD_PROJECT: 'other', GOOGLE_API_KEY: '' });
  reply(geminiText('graded'));
  const route = '/locations/global/publishers/google/models/gemini-3.8-flash:generateContent';
  for (const role of [
    'gradingProvider',
    'gradingJsonProvider',
    'suggestionsProvider',
    'synthesizeProvider',
  ] as const) {
    const provider = defaults[role];
    expect(provider.id()).toBe('vertex:gemini-3.8-flash');
    expect((await provider.callApi(role)).output).toBe('graded');
    expect(lastRequest().url).toBe(`https://gateway.example.test/v1/projects/tenant${route}`);
  }
  await other.gradingProvider.callApi('question');
  expect(lastRequest().url).toBe(`https://aiplatform.googleapis.com/v1/projects/other${route}`);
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
        apiHost: 'config.example.com',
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

  it('keeps inline search and skips loading executable declarations when tools are disabled', async () => {
    const basePath = configDir({
      'tools.mjs': `
        import fs from 'node:fs';
        fs.writeFileSync(new URL('./loaded', import.meta.url), '');
        export function getTools() { return [{ functionDeclarations: [{ name: 'example' }] }]; }
      `,
    });
    useCliBasePath(basePath);
    provider = new VertexChatProvider('gemini-pro', {
      config: {
        tool_choice: 'none',
        tools: [{ googleSearch: {} }, 'file://tools.mjs:getTools'] as any,
      },
    });
    await provider.callApi('hi');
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
});

const mockCacheGet = vi.fn();
const mockCacheSet = vi.fn();
const mockIsCacheEnabled = vi.fn();

function mockVertexRequest(data: unknown, headers?: Record<string, string>) {
  const mockRequest = vi.fn().mockResolvedValue({ data, ...(headers ? { headers } : {}) });

  vi.spyOn(vertexUtil, 'getGoogleClient').mockResolvedValue({
    client: {
      request: mockRequest,
    } as unknown as JSONClient,
    projectId: 'test-project-id',
  });

  vi.spyOn(vertexUtil, 'loadCredentials').mockImplementation(function (creds) {
    if (typeof creds === 'object') {
      return JSON.stringify(creds);
    }
    return creds;
  });
  vi.spyOn(vertexUtil, 'resolveProjectId').mockResolvedValue('test-project-id');

  return mockRequest;
}

function expectHashedBodyCacheKeys(expectedPattern: RegExp, forbiddenValues: string[]) {
  expect(mockCacheGet).toHaveBeenCalledTimes(1);
  expect(mockCacheSet).toHaveBeenCalledTimes(1);

  const cacheGetKey = mockCacheGet.mock.calls[0][0] as string;
  const cacheSetKey = mockCacheSet.mock.calls[0][0] as string;

  expect(cacheGetKey).toBe(cacheSetKey);
  expect(cacheSetKey).toMatch(expectedPattern);
  for (const value of forbiddenValues) {
    expect(cacheSetKey).not.toContain(value);
  }

  return cacheSetKey;
}

describe('VertexChatProvider.callGeminiApi', () => {
  let provider: VertexChatProvider;

  beforeEach(() => {
    // Reset cache mocks to default state (no cached response)
    mockCacheGet.mockReset();
    mockCacheGet.mockResolvedValue(null);
    mockCacheSet.mockReset();
    vi.spyOn(cache.getCache(), 'get').mockImplementation(mockCacheGet);
    vi.spyOn(cache.getCache(), 'set').mockImplementation(mockCacheSet);
    vi.spyOn(cache, 'isCacheEnabled').mockImplementation(mockIsCacheEnabled);
    vi.spyOn(fetchModule, 'fetchWithProxy');
    vi.spyOn(GoogleAuthManager, 'getApiKey').mockReturnValue({ apiKey: undefined, source: 'none' });
    vi.spyOn(GoogleAuthManager, 'resolveProjectId').mockResolvedValue('test-project-id');

    provider = new VertexChatProvider('gemini-pro', {
      config: {
        context: 'test-context',
        examples: [{ input: 'example input', output: 'example output' }],
        stopSequences: ['\n'],
        temperature: 0.7,
        maxOutputTokens: 100,
        topP: 0.9,
        topK: 40,
      },
    });

    mockIsCacheEnabled.mockReturnValue(true);
  });

  it('returns the file transcript with its timestamp and speaker metadata', async () => {
    const words = [{ word: 'Hello', startOffset: '0s', endOffset: '0.5s' }];
    const audioTranscription = { text: 'Hello', speakerLabel: 'speaker-1', words };
    const provider = new VertexChatProvider('gemini-3.5-transcribe', {
      config: {
        region: 'global',
        generationConfig: { audioTranscriptionConfig: { wordTimestamp: true } },
      },
    });
    const request = mockVertexRequest({
      candidates: [{ content: { parts: [{ audioTranscription }] }, finishReason: 'STOP' }],
    });
    const parts = [{ inlineData: { mimeType: 'audio/wav', data: 'UklGRg==' } }];
    const result = await provider.callApi(JSON.stringify([{ role: 'user', parts }]));
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({
        url: expect.stringContaining(
          '/locations/global/publishers/google/models/gemini-3.5-transcribe:generateContent',
        ),
        data: expect.objectContaining({
          contents: [{ role: 'user', parts }],
          generationConfig: expect.objectContaining({
            audioTranscriptionConfig: { wordTimestamp: true },
          }),
        }),
      }),
    );
    expect(result).toMatchObject({
      output: 'Hello',
      metadata: { audioTranscriptions: [audioTranscription] },
    });
  });

  it.each(['gemini-3.6-flash', 'gemini-3.5-flash-lite'])(
    'omits unsupported sampling controls for %s',
    async (modelName) => {
      provider = new VertexChatProvider(modelName, {
        config: {
          temperature: 0.2,
          topP: 0.3,
          topK: 4,
          generationConfig: {
            temperature: 0.5,
            topP: 0.6,
            topK: 7,
            maxOutputTokens: 200,
          },
        },
      });
      const mockRequest = mockVertexRequest([
        {
          candidates: [{ content: { parts: [{ text: 'response' }] } }],
        },
      ]);

      await provider.callGeminiApi('test prompt');

      const generationConfig = mockRequest.mock.calls[0]?.[0]?.data.generationConfig;
      expect(generationConfig).not.toHaveProperty('temperature');
      expect(generationConfig).not.toHaveProperty('topP');
      expect(generationConfig).not.toHaveProperty('topK');
      expect(generationConfig).toHaveProperty('maxOutputTokens', 200);
    },
  );

  afterEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
  });

  it('should call the Gemini API and return the response', async () => {
    const mockResponse = {
      data: [
        {
          candidates: [{ content: { parts: [{ text: 'response text' }] } }],
          usageMetadata: {
            totalTokenCount: 10,
            promptTokenCount: 5,
            candidatesTokenCount: 5,
          },
        },
      ],
    };

    const mockRequest = vi.fn().mockResolvedValue(mockResponse);

    vi.spyOn(vertexUtil, 'getGoogleClient').mockResolvedValue({
      client: {
        request: mockRequest,
      } as unknown as JSONClient,
      projectId: 'test-project-id',
    });

    vi.spyOn(vertexUtil, 'loadCredentials').mockImplementation(function (creds) {
      if (typeof creds === 'object') {
        return JSON.stringify(creds);
      }
      return creds;
    });
    vi.spyOn(vertexUtil, 'resolveProjectId').mockResolvedValue('test-project-id');

    const response = await provider.callGeminiApi('test prompt');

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

    expect(vertexUtil.getGoogleClient).toHaveBeenCalledWith({ credentials: undefined });
    expect(mockRequest).toHaveBeenCalledWith({
      url: expect.any(String),
      method: 'POST',
      headers: expect.objectContaining({ 'Content-Type': 'application/json' }),
      data: expect.objectContaining({
        contents: [{ parts: [{ text: 'test prompt' }], role: 'user' }],
      }),
      timeout: expect.any(Number),
    });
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
            maxOutputTokens: 256,
            thinkingConfig: { thinkingLevel: 'HIGH' },
            candidateCount: 2,
          } as any,
        },
      });
      const mockRequest = mockVertexRequest([
        {
          candidates: [{ content: { parts: [{ text: 'response text' }] } }],
          usageMetadata: {
            promptTokenCount: 1000,
            candidatesTokenCount: 500,
            totalTokenCount: 1500,
          },
        },
      ]);

      const result = await latestProvider.callGeminiApi('test prompt');
      const request = mockRequest.mock.calls.at(-1)?.[0];

      expect(request.url).toContain(`/locations/global/publishers/google/models/${modelName}:`);
      expect(request.data.generationConfig).toMatchObject({
        maxOutputTokens: 256,
        thinkingConfig: { thinkingLevel: 'HIGH' },
      });
      expect(request.data.generationConfig).not.toHaveProperty('temperature');
      expect(request.data.generationConfig).not.toHaveProperty('topP');
      expect(request.data.generationConfig).not.toHaveProperty('topK');
      expect(request.data.generationConfig).not.toHaveProperty('candidateCount');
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
      const mockRequest = mockVertexRequest([
        {
          candidates: [{ content: { parts: [{ text: 'response text' }] } }],
          usageMetadata: {
            promptTokenCount: 1000,
            candidatesTokenCount: 500,
            totalTokenCount: 1500,
          },
        },
      ]);

      const result = await latestProvider.callGeminiApi('test prompt');

      expect(mockRequest.mock.calls[0][0].url).toContain(`aiplatform.${region}.rep.googleapis.com`);
      expect(result.cost).toBeCloseTo(0.001705, 10);
    },
  );

  it('should return cached response if available', async () => {
    const mockCachedResponse = {
      cached: true,
      output: 'cached response text',
      tokenUsage: {
        total: 10,
        prompt: 5,
        completion: 5,
      },
    };

    mockCacheGet.mockResolvedValue(JSON.stringify(mockCachedResponse));

    const response = await provider.callGeminiApi('test prompt');

    expect(response).toEqual({
      ...mockCachedResponse,
      tokenUsage: {
        ...mockCachedResponse.tokenUsage,
        cached: mockCachedResponse.tokenUsage.total,
        numRequests: 0,
        incurredTokenUsage: {},
      },
    });
  });

  it('records cached tokens on the Vertex response span', async () => {
    mockCacheGet.mockResolvedValue(
      JSON.stringify({ output: 'cached response', tokenUsage: { prompt: 6, total: 10 } }),
    );
    const setAttribute = vi.fn();
    const getTracer = vi.spyOn(trace, 'getTracer').mockReturnValue({
      startActiveSpan: (_name: string, _options: unknown, _context: unknown, callback: any) =>
        callback({ setAttribute, setStatus: vi.fn(), recordException: vi.fn(), end: vi.fn() }),
    } as any);
    try {
      await provider.callApi('test prompt');
      expect(setAttribute).toHaveBeenCalledWith('promptfoo.usage.cached_response_tokens', 10);
    } finally {
      getTracer.mockRestore();
    }
  });

  it('should handle API call errors', async () => {
    const mockError = new Error('something went wrong');
    vi.spyOn(vertexUtil, 'getGoogleClient').mockResolvedValue({
      client: {
        request: vi.fn().mockRejectedValue(mockError),
      } as unknown as JSONClient,
      projectId: 'test-project-id',
    });

    const response = await provider.callGeminiApi('test prompt');

    expect(response).toEqual({
      error: `API call error: Error: something went wrong`,
    });
  });

  it('should handle API response errors', async () => {
    const mockResponse = {
      data: [
        {
          error: {
            code: 400,
            message: 'Bad Request',
          },
        },
      ],
    };

    vi.spyOn(vertexUtil, 'getGoogleClient').mockResolvedValue({
      client: {
        request: vi.fn().mockResolvedValue(mockResponse),
      } as unknown as JSONClient,
      projectId: 'test-project-id',
    });

    const response = await provider.callGeminiApi('test prompt');

    expect(response).toEqual({
      error: 'Error 400: Bad Request',
    });
  });

  it.each([
    ['tool_choice', 'none' as const],
    ['toolConfig', { functionCallingConfig: { mode: 'NONE' as const } }],
    ['tool_config', { function_calling_config: { mode: 'none' as const } }],
  ])('should disable function calling via %s', async (key, value) => {
    const tools = [
      {
        functionDeclarations: [
          {
            name: 'get_weather',
            description: 'Get weather information',
            parameters: { type: 'OBJECT' as const, properties: {} },
          },
        ],
      },
      { googleSearch: {} },
    ];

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

    const mockResponse = {
      data: [
        {
          candidates: [{ content: { parts: [{ text: 'no tools used' }] } }],
          usageMetadata: { totalTokenCount: 10, promptTokenCount: 5, candidatesTokenCount: 5 },
        },
      ],
    };
    const mockRequest = vi.fn().mockResolvedValue(mockResponse);
    vi.spyOn(vertexUtil, 'getGoogleClient').mockResolvedValue({
      client: { request: mockRequest } as unknown as JSONClient,
      projectId: 'test-project-id',
    });
    vi.spyOn(vertexUtil, 'loadCredentials').mockImplementation((c) => c as any);
    vi.spyOn(vertexUtil, 'resolveProjectId').mockResolvedValue('test-project-id');

    await provider.callGeminiApi('hi');

    expect(mockRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          toolConfig: { functionCallingConfig: { mode: 'NONE' } },
          tools: [{ googleSearch: {} }, { codeExecution: {} }],
        }),
      }),
    );
  });

  it.each(['native', 'JSON object', 'JSON array'])(
    'does not execute cached %s callbacks when tools are disabled',
    async (form) => {
      // Use a cached response so executeFunctionCallback would normally fire if not gated.
      mockIsCacheEnabled.mockReturnValue(true);
      const call = { functionCall: { name: 'should_not_run', args: '{}' } };
      const output =
        form === 'native' ? [call] : JSON.stringify(form === 'JSON array' ? [call] : call);
      mockCacheGet.mockResolvedValue(
        JSON.stringify({
          cached: true,
          output,
          tokenUsage: { total: 5, prompt: 3, completion: 2 },
        }),
      );

      const callback = vi.fn().mockResolvedValue('should not be called');

      const provider = new VertexChatProvider('gemini-pro', {
        config: {
          tool_choice: 'none',
          tools: [
            {
              functionDeclarations: [
                {
                  name: 'should_not_run',
                  description: 'Test',
                  parameters: { type: 'OBJECT', properties: {} },
                },
              ],
            },
          ],
          functionToolCallbacks: { should_not_run: callback },
        },
      });

      const result = await provider.callApi('test');

      expect(callback).not.toHaveBeenCalled();
      // Output remains the original functionCall envelope when callbacks are gated.
      expect(result.output).toEqual(output);
      expect(result.cached).toBe(true);
      expect(fetchWithProxy).not.toHaveBeenCalled();

      // Reset cache state so other tests aren't affected.
      mockIsCacheEnabled.mockReturnValue(false);
      mockCacheGet.mockReset();
    },
  );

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
    const mockRequest = vi.fn().mockResolvedValue({
      data: [
        {
          candidates: [{ content: { parts: [{ text: 'no tools used' }] } }],
          usageMetadata: { totalTokenCount: 10, promptTokenCount: 5, candidatesTokenCount: 5 },
        },
      ],
    });
    vi.spyOn(vertexUtil, 'getGoogleClient').mockResolvedValue({
      client: { request: mockRequest } as unknown as JSONClient,
      projectId: 'test-project-id',
    });
    vi.spyOn(vertexUtil, 'loadCredentials').mockImplementation((c) => c as any);
    vi.spyOn(vertexUtil, 'resolveProjectId').mockResolvedValue('test-project-id');

    await provider.callGeminiApi('hi');

    expect(mockRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          toolConfig: { functionCallingConfig: { mode: 'NONE' } },
          tools: [{ codeExecution: {} }],
        }),
      }),
    );
  });

  it('should use model name in cache key', async () => {
    const mockResponse = {
      data: [
        {
          candidates: [
            {
              content: {
                parts: [{ text: 'response text' }],
              },
            },
          ],
          usageMetadata: {
            totalTokenCount: 10,
            promptTokenCount: 5,
            candidatesTokenCount: 5,
          },
        },
      ],
    };

    const mockRequest = vi.fn().mockResolvedValue(mockResponse);

    vi.spyOn(vertexUtil, 'getGoogleClient').mockResolvedValue({
      client: {
        request: mockRequest,
      } as unknown as JSONClient,
      projectId: 'test-project-id',
    });

    vi.spyOn(vertexUtil, 'loadCredentials').mockImplementation(function (creds) {
      if (typeof creds === 'object') {
        return JSON.stringify(creds);
      }
      return creds;
    });
    vi.spyOn(vertexUtil, 'resolveProjectId').mockResolvedValue('test-project-id');

    provider = new VertexChatProvider('gemini-2.0-flash-001');
    await provider.callGeminiApi('test prompt');

    expectHashedBodyCacheKeys(/^vertex:gemini-2\.0-flash-001:[a-f0-9]{64}$/, ['test prompt']);
    expect(mockCacheSet).toHaveBeenCalledWith(
      expect.stringContaining('vertex:gemini-2.0-flash-001:'),
      expect.any(String),
    );
  });

  it('should not reuse cached responses across effective API hosts', async () => {
    const cachedResponses = new Map<string, string>();
    mockCacheGet.mockImplementation(async (key: string) => cachedResponses.get(key) ?? null);
    mockCacheSet.mockImplementation(async (key: string, value: string) => {
      cachedResponses.set(key, value);
    });

    const mockRequest = mockVertexRequest({
      candidates: [{ content: { parts: [{ text: 'response text' }] } }],
      usageMetadata: {
        totalTokenCount: 10,
        promptTokenCount: 5,
        candidatesTokenCount: 5,
      },
    });
    const publicProvider = new VertexChatProvider('gemini-pro', {
      config: { region: 'global' },
    });
    const proxyProvider = new VertexChatProvider('gemini-pro', {
      config: { region: 'global' },
      env: { VERTEX_API_HOST: 'vertex-proxy.example.test' },
    });

    await publicProvider.callGeminiApi('same prompt');
    await proxyProvider.callGeminiApi('same prompt');

    const [publicCacheKey, proxyCacheKey] = mockCacheGet.mock.calls.map(([key]) => key as string);
    expect(publicCacheKey).not.toBe(proxyCacheKey);
    expect(mockRequest).toHaveBeenCalledTimes(2);
    expect(mockRequest.mock.calls.map(([request]) => request.url)).toEqual([
      expect.stringContaining('https://aiplatform.googleapis.com/'),
      expect.stringContaining('https://vertex-proxy.example.test/'),
    ]);
  });

  it.each(['JSON object', 'JSON array'])(
    'executes configured cached %s callbacks',
    async (form) => {
      const callback = vi.fn().mockResolvedValue('cached callback result');
      const call = { functionCall: { name: 'get_weather', args: { location: 'Boston' } } };
      const output = JSON.stringify(form === 'JSON array' ? [call] : call);
      mockCacheGet.mockResolvedValue(JSON.stringify({ output }));
      const provider = new VertexChatProvider('gemini', {
        config: { functionToolCallbacks: { get_weather: callback } },
      });

      const response = await provider.callApi('test prompt');

      expect(response.output).toBe('cached callback result');
      expect(response.cached).toBe(true);
      expect(callback).toHaveBeenCalledExactlyOnceWith('{"location":"Boston"}');
      expect(fetchWithProxy).not.toHaveBeenCalled();
    },
  );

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
    mockCacheGet.mockResolvedValue(JSON.stringify({ output }));
    const provider = new VertexChatProvider('gemini', {
      config: { functionToolCallbacks: configured ? { get_weather: callback } : {} },
    });

    const response = await provider.callApi('test prompt');

    expect(response.output).toBe(output);
    expect(response.cached).toBe(true);
    expect(callback).not.toHaveBeenCalled();
    expect(fetchWithProxy).not.toHaveBeenCalled();
  });

  it('should handle function tool callbacks correctly', async () => {
    const mockCachedResponse = {
      cached: true,
      output: [
        {
          functionCall: {
            name: 'get_weather',
            args: '{"location":"New York"}',
          },
        },
      ],
      tokenUsage: {
        total: 15,
        prompt: 10,
        completion: 5,
      },
      cost: 0.00045,
      metadata: {
        groundingMetadata: {
          test: true,
        },
      },
    };

    mockCacheGet.mockResolvedValue(JSON.stringify(mockCachedResponse));

    const mockWeatherFunction = vi.fn().mockResolvedValue('Sunny, 25°C');

    const provider = new VertexChatProvider('gemini', {
      config: {
        tools: [
          {
            functionDeclarations: [
              {
                name: 'get_weather',
                description: 'Get the weather for a location',
                parameters: {
                  type: 'OBJECT',
                  properties: {
                    location: { type: 'STRING' },
                  },
                  required: ['location'],
                },
              },
            ],
          },
        ],
        functionToolCallbacks: {
          get_weather: mockWeatherFunction,
        },
      },
    });
    const result = await provider.callApi(
      JSON.stringify([{ role: 'user', content: "What's the weather in New York?" }]),
    );

    expect(mockCacheGet).toHaveBeenCalledTimes(1);
    expect(mockWeatherFunction).toHaveBeenCalledWith('{"location":"New York"}');
    expect(result.output).toBe('Sunny, 25°C');
    expect(result.tokenUsage).toEqual({
      total: 15,
      prompt: 10,
      completion: 5,
      cached: 15,
      numRequests: 0,
      incurredTokenUsage: {},
    });
    expect(result.cost).toBe(0.00045);
    expect(result.metadata).toEqual({
      groundingMetadata: {
        test: true,
      },
    });
  });

  it('should return undefined cost when Gemini omits usage metadata', async () => {
    const mockResponse = {
      data: [
        {
          candidates: [{ content: { parts: [{ text: 'response text' }] } }],
        },
      ],
    };

    const mockRequest = vi.fn().mockResolvedValue(mockResponse);

    vi.spyOn(vertexUtil, 'getGoogleClient').mockResolvedValue({
      client: {
        request: mockRequest,
      } as unknown as JSONClient,
      projectId: 'test-project-id',
    });

    vi.spyOn(vertexUtil, 'loadCredentials').mockImplementation(function (creds) {
      if (typeof creds === 'object') {
        return JSON.stringify(creds);
      }
      return creds;
    });
    vi.spyOn(vertexUtil, 'resolveProjectId').mockResolvedValue('test-project-id');

    const response = await provider.callGeminiApi('test prompt');

    expect(response).toEqual({
      cached: false,
      output: 'response text',
      tokenUsage: {
        total: 0,
        prompt: 0,
        completion: 0,
      },
      cost: undefined,
      metadata: {},
    });
  });

  it.each([
    ['gemini-3.6-flash', 'global', 0.001125],
    ['gemini-3.5-flash-lite', 'global', 0.00055],
    ['gemini-3.5-flash-lite', 'us', 0.000605],
  ])('should call and price %s on Vertex %s', async (modelId, region, expectedCost) => {
    const geminiProvider = new VertexChatProvider(modelId, { config: { region } });
    const mockRequest = mockVertexRequest([
      {
        candidates: [{ content: { parts: [{ text: 'response text' }] } }],
        usageMetadata: {
          promptTokenCount: 1_000,
          candidatesTokenCount: 100,
          totalTokenCount: 1_100,
        },
      },
    ]);

    const response = await geminiProvider.callGeminiApi('test prompt');

    expect(mockRequest.mock.calls[0]?.[0]?.url).toContain(
      `/locations/${region}/publishers/google/models/${modelId}:generateContent`,
    );
    expect(response.cost).toBeCloseTo(expectedCost, 12);
  });

  it.each(['gemini-3.6-flash', 'gemini-3.5-flash-lite'])(
    'should omit deprecated Vertex sampling parameters for %s',
    async (modelId) => {
      const geminiProvider = new VertexChatProvider(modelId, {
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
      const mockRequest = mockVertexRequest([
        {
          candidates: [{ content: { parts: [{ text: 'response text' }] } }],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 10, totalTokenCount: 20 },
        },
      ]);

      await geminiProvider.callGeminiApi('test prompt');

      expect(mockRequest.mock.calls[0]?.[0]?.data.generationConfig).toEqual({
        maxOutputTokens: 200,
      });
    },
  );

  it.each(['gemini-3.6-flash', 'gemini-3.5-flash-lite'])(
    'should forward Maps retrieval config for %s',
    async (modelId) => {
      const geminiProvider = new VertexChatProvider(modelId, {
        config: {
          region: 'global',
          tools: [{ googleMaps: { enableWidget: true } }],
          toolConfig: {
            retrievalConfig: { latLng: { latitude: 42.36, longitude: -71.06 } },
            includeServerSideToolInvocations: true,
          },
        },
      });
      const mockRequest = mockVertexRequest([
        {
          candidates: [{ content: { parts: [{ text: 'response text' }] } }],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
        },
      ]);

      await geminiProvider.callGeminiApi('test prompt');

      expect(mockRequest.mock.calls[0]?.[0]?.data.tools).toEqual([
        { googleMaps: { enableWidget: true } },
      ]);
      expect(mockRequest.mock.calls[0]?.[0]?.data.toolConfig).toEqual({
        retrievalConfig: { latLng: { latitude: 42.36, longitude: -71.06 } },
        includeServerSideToolInvocations: true,
      });
    },
  );

  it('should execute callbacks from a fresh Gemini function-call response', async () => {
    const callback = vi.fn().mockResolvedValue('Sunny, 25°C');
    const geminiProvider = new VertexChatProvider('gemini-3.6-flash', {
      config: {
        region: 'global',
        tools: [
          {
            functionDeclarations: [
              {
                name: 'get_weather',
                parameters: {
                  type: 'OBJECT',
                  properties: { location: { type: 'STRING' } },
                  required: ['location'],
                },
              },
            ],
          },
        ],
        functionToolCallbacks: { get_weather: callback },
      },
    });
    mockVertexRequest([
      {
        candidates: [
          {
            content: {
              parts: [
                {
                  functionCall: { id: 'call-1', name: 'get_weather', args: { location: 'Boston' } },
                  thoughtSignature: 'signed-thought',
                },
              ],
            },
          },
        ],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
      },
    ]);

    const response = await geminiProvider.callGeminiApi('test prompt');

    expect(callback).toHaveBeenCalledWith('{"location":"Boston"}');
    expect(response.output).toBe('Sunny, 25°C');
    expect(response.metadata?.thoughtSignatures).toEqual(['signed-thought']);
  });

  it.each([
    ['fresh', true],
    ['cached', true],
    ['fresh', false],
    ['cached', false],
  ] as const)(
    'rejects %s function-call fragments with supplied metadata=%s before callbacks without streaming opt-in',
    async (source, suppliedMetadata) => {
      const callback = vi.fn().mockResolvedValue('ticket found');
      const geminiProvider = new VertexChatProvider('gemini-3.6-flash', {
        config: {
          tools: [{ functionDeclarations: [{ name: 'lookup_status' }] }],
          functionToolCallbacks: { lookup_status: callback },
        },
      });
      const parts = [
        { functionCall: { name: 'lookup_status', args: { ticket: 'PF-3621' } } },
        {
          functionCall: {
            name: 'lookup_status',
            partialArgs: [{ jsonPath: '$.ticket', stringValue: 'PF-36' }],
            willContinue: true,
          },
        },
      ];
      const raw = [
        {
          candidates: [{ content: { parts } }],
          ...(suppliedMetadata && {
            usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
          }),
        },
      ];
      const mockRequest = mockVertexRequest(raw);
      if (source === 'cached') {
        mockCacheGet.mockResolvedValue(
          JSON.stringify({
            output: parts,
            ...(suppliedMetadata && {
              raw,
              tokenUsage: { total: 15, prompt: 10, completion: 5 },
              cost: 0.25,
            }),
          }),
        );
      }

      const response = await geminiProvider.callGeminiApi('Look up the tickets');

      expect(response.error).toBe(
        'Error: Streamed function-call arguments require streaming: true and toolConfig.functionCallingConfig.streamFunctionCallArguments: true.',
      );
      expect(response.output).toBeUndefined();
      expect(response.cached).toBe(source === 'cached');
      if (suppliedMetadata) {
        expect(response.tokenUsage).toMatchObject({
          total: 15,
          prompt: 10,
          completion: 5,
          ...(source === 'cached' ? { cached: 15 } : {}),
        });
        expect(response.cost).toEqual(source === 'cached' ? 0.25 : expect.any(Number));
      } else {
        expect(response.tokenUsage).toEqual(
          source === 'cached' ? undefined : { total: 0, prompt: 0, completion: 0 },
        );
        expect(response.cost).toBeUndefined();
      }
      expect(response.raw).toEqual(source === 'cached' && suppliedMetadata ? raw : undefined);
      expect(callback).not.toHaveBeenCalled();
      expect(mockRequest).toHaveBeenCalledTimes(source === 'cached' ? 0 : 1);
    },
  );

  it('exposes text thought signatures in metadata without changing the textual output', async () => {
    const signedPart = { text: 'Signed response', thoughtSignature: 'signed-thought' };
    const geminiProvider = new VertexChatProvider('gemini-3.6-flash', {
      config: { region: 'global' },
    });
    mockVertexRequest([
      {
        candidates: [{ content: { parts: [signedPart] } }],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
      },
    ]);

    const response = await geminiProvider.callGeminiApi('test prompt');

    expect(response.output).toBe('Signed response');
    expect(response.metadata?.thoughtSignatures).toEqual(['signed-thought']);
  });

  it.each(['gemini-3.6-flash', 'gemini-3.5-flash-lite'])(
    'should assemble streamed function-call arguments for %s before executing a callback',
    async (modelId) => {
      const callback = vi.fn().mockResolvedValue('ticket found');
      const geminiProvider = new VertexChatProvider(modelId, {
        config: {
          region: 'global',
          streaming: true,
          tool_choice: { type: 'function', function: { name: 'lookup_status' } },
          toolConfig: {
            functionCallingConfig: { streamFunctionCallArguments: true },
          },
          tools: [
            {
              functionDeclarations: [
                {
                  name: 'lookup_status',
                  parameters: {
                    type: 'OBJECT',
                    properties: { ticket: { type: 'STRING' }, region: { type: 'STRING' } },
                    required: ['ticket', 'region'],
                  },
                },
              ],
            },
          ],
          functionToolCallbacks: { lookup_status: callback },
        },
      });
      const functionCalls = [
        { name: 'lookup_status', willContinue: true },
        {
          partialArgs: [{ jsonPath: '$.region', stringValue: 'Seattle' }],
          willContinue: true,
        },
        {
          partialArgs: [{ jsonPath: '$.ticket', stringValue: 'PF-36', willContinue: true }],
          willContinue: true,
        },
        {
          partialArgs: [{ jsonPath: '$.ticket', stringValue: '21' }],
          willContinue: true,
        },
        {},
      ];
      const mockRequest = mockVertexRequest([
        { promptFeedback: { safetyRatings: [] } },
        ...functionCalls.map((functionCall, index) => ({
          candidates: [
            {
              content: { parts: [{ functionCall }] },
              ...(index === functionCalls.length - 1 ? { finishReason: 'STOP' } : {}),
            },
          ],
        })),
        { usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 } },
      ]);

      const response = await geminiProvider.callGeminiApi('test prompt');

      expect(mockRequest.mock.calls[0]?.[0]?.url).toContain(':streamGenerateContent');
      expect(mockRequest.mock.calls[0]?.[0]?.data.toolConfig).toEqual({
        functionCallingConfig: {
          mode: 'ANY',
          allowedFunctionNames: ['lookup_status'],
          streamFunctionCallArguments: true,
        },
      });
      expect(callback).toHaveBeenCalledOnce();
      expect(callback).toHaveBeenCalledWith('{"region":"Seattle","ticket":"PF-3621"}');
      expect(response.output).toBe('ticket found');
    },
  );

  describe('Vertex tier protocol regression', () => {
    it.each([
      {
        label: 'OAuth Priority',
        express: false,
        config: { service_tier: 'priority' },
        trafficType: 'ON_DEMAND_PRIORITY',
        requestTier: 'priority',
        actualTier: 'priority',
        cost: 0.00099,
      },
      {
        label: 'OAuth camel passthrough Flex',
        express: false,
        config: { service_tier: 'priority', passthrough: { serviceTier: 'flex' } },
        trafficType: 'ON_DEMAND_FLEX',
        requestTier: 'flex',
        actualTier: 'flex',
        cost: 0.000275,
      },
      {
        label: 'Express snake passthrough Priority',
        express: true,
        config: { service_tier: 'flex', passthrough: { service_tier: 'priority' } },
        trafficType: 'ON_DEMAND_PRIORITY',
        requestTier: 'priority',
        actualTier: 'priority',
        cost: 0.00099,
      },
      {
        label: 'Express Flex',
        express: true,
        config: { service_tier: 'flex' },
        trafficType: 'ON_DEMAND_FLEX',
        requestTier: 'flex',
        actualTier: 'flex',
        cost: 0.000275,
      },
      {
        label: 'OAuth Standard',
        express: false,
        config: { service_tier: 'standard' },
        trafficType: 'ON_DEMAND',
        actualTier: 'standard',
        cost: 0.00055,
      },
      {
        label: 'Express omitted tier',
        express: true,
        config: {},
        trafficType: 'ON_DEMAND',
        actualTier: 'standard',
        cost: 0.00055,
      },
      {
        label: 'OAuth explicit header',
        express: false,
        config: {
          service_tier: 'priority',
          headers: { 'x-VeRtEx-Ai-LlM-sHaReD-rEqUeSt-TyPe': 'flex', 'X-Request-Tag': 'retained' },
        },
        trafficType: 'ON_DEMAND_FLEX',
        requestTier: 'flex',
        actualTier: 'flex',
        cost: 0.000275,
      },
      {
        label: 'Express explicit header',
        express: true,
        config: {
          service_tier: 'flex',
          headers: {
            'x-VeRtEx-Ai-LlM-sHaReD-rEqUeSt-TyPe': 'priority',
            'X-Request-Tag': 'retained',
          },
        },
        trafficType: 'ON_DEMAND_PRIORITY',
        requestTier: 'priority',
        actualTier: 'priority',
        cost: 0.00099,
      },
      {
        label: 'OAuth Priority downgrade',
        express: false,
        config: { service_tier: 'priority' },
        trafficType: 'ON_DEMAND',
        requestTier: 'priority',
        actualTier: 'standard',
        cost: 0.00055,
      },
      {
        label: 'Express Priority downgrade',
        express: true,
        config: { service_tier: 'priority' },
        trafficType: 'ON_DEMAND',
        requestTier: 'priority',
        actualTier: 'standard',
        cost: 0.00055,
      },
      {
        label: 'OAuth unknown traffic estimate',
        express: false,
        config: { service_tier: 'priority' },
        trafficType: 'FUTURE_TRAFFIC_CLASS',
        requestTier: 'priority',
        cost: 0.00099,
      },
      {
        label: 'Express provisioned traffic estimate',
        express: true,
        config: { service_tier: 'priority' },
        trafficType: 'PROVISIONED_THROUGHPUT',
        requestTier: 'priority',
        cost: 0.00099,
      },
      {
        label: 'streaming final usage downgrade',
        express: false,
        config: { service_tier: 'priority', streaming: true },
        trafficType: 'ON_DEMAND',
        requestTier: 'priority',
        actualTier: 'standard',
        cost: 0.00055,
      },
    ] as Array<{
      label: string;
      express: boolean;
      config: Record<string, unknown>;
      trafficType: string;
      requestTier?: string;
      actualTier?: string;
      cost: number;
    }>)(
      'routes and accounts for $label',
      async ({ express, config, trafficType, requestTier, actualTier, cost }) => {
        if (express) {
          vi.mocked(GoogleAuthManager.getApiKey).mockReturnValue({
            apiKey: 'tier-api-key',
            source: 'config',
          });
        }
        const tierProvider = new VertexChatProvider('gemini-3.5-flash-lite', {
          config: {
            region: 'global',
            ...(express && { apiKey: 'tier-api-key', expressMode: true }),
            headers: { 'X-Request-Tag': 'retained' },
            ...config,
          },
        });
        const finalChunk = {
          candidates: [{ content: { parts: [{ text: 'tier response' }] } }],
          usageMetadata: {
            promptTokenCount: 1_000,
            candidatesTokenCount: 100,
            totalTokenCount: 1_100,
            trafficType,
          },
        };
        const payload = config.streaming
          ? [{ usageMetadata: { trafficType: 'ON_DEMAND_PRIORITY' } }, finalChunk]
          : [finalChunk];
        const request = mockVertexRequest(payload);
        vi.mocked(fetchWithProxy).mockResolvedValue(new Response(JSON.stringify(payload)));

        const response = await tierProvider.callGeminiApi('test prompt');

        expect(response.output).toBe('tier response');
        const options = express
          ? vi.mocked(fetchWithProxy).mock.calls[0]?.[1]
          : request.mock.calls[0]?.[0];
        const headers = new Headers(options?.headers);
        const body = express ? JSON.parse(String(options?.body)) : options?.data;
        expect(headers.get('X-Vertex-AI-LLM-Shared-Request-Type')).toBe(requestTier ?? null);
        expect(headers.has('X-Vertex-AI-LLM-Request-Type')).toBe(false);
        expect(headers.get('X-Request-Tag')).toBe('retained');
        expect(
          Object.keys(options?.headers ?? {}).filter(
            (name) => name.toLowerCase() === 'x-vertex-ai-llm-shared-request-type',
          ),
        ).toHaveLength(requestTier ? 1 : 0);
        expect(body).not.toHaveProperty('serviceTier');
        expect(body).not.toHaveProperty('service_tier');
        expect(body.contents).toEqual([{ role: 'user', parts: [{ text: 'test prompt' }] }]);
        expect(options?.method).toBe('POST');
        const endpoint = config.streaming ? 'streamGenerateContent' : 'generateContent';
        const modelPath = `publishers/google/models/gemini-3.5-flash-lite:${endpoint}`;
        if (express) {
          expect(vi.mocked(fetchWithProxy).mock.calls[0]?.[0]).toBe(
            `https://aiplatform.googleapis.com/v1/${modelPath}`,
          );
          expect(headers.get('x-goog-api-key')).toBe('tier-api-key');
          expect(request).not.toHaveBeenCalled();
        } else {
          expect(options?.url).toBe(
            `https://aiplatform.googleapis.com/v1/projects/test-project-id/locations/global/${modelPath}`,
          );
          expect(headers.has('x-goog-api-key')).toBe(false);
          expect(fetchWithProxy).not.toHaveBeenCalled();
        }
        expect(response.metadata).toMatchObject({ trafficType });
        if (actualTier) {
          expect(response.metadata).toHaveProperty('serviceTier', actualTier);
        } else {
          expect(response.metadata).not.toHaveProperty('serviceTier');
        }
        expect(response.cost).toBeCloseTo(cost, 12);
      },
    );

    it('isolates cached responses by the effective explicit tier header', async () => {
      const cache = new Map<string, string>();
      mockCacheGet.mockImplementation(async (key: string) => cache.get(key) ?? null);
      mockCacheSet.mockImplementation(async (key: string, value: string) => {
        cache.set(key, value);
      });
      const priorityProvider = new VertexChatProvider('gemini-3.5-flash-lite', {
        config: { region: 'global', service_tier: 'priority' },
      });
      const flexProvider = new VertexChatProvider('gemini-3.5-flash-lite', {
        config: {
          region: 'global',
          service_tier: 'priority',
          headers: { 'x-vertex-ai-llm-shared-request-type': 'flex' },
        },
      });
      const request = mockVertexRequest([]);
      for (const [text, trafficType] of [
        ['priority response', 'ON_DEMAND_PRIORITY'],
        ['flex response', 'ON_DEMAND_FLEX'],
      ]) {
        request.mockResolvedValueOnce({
          data: [
            {
              candidates: [{ content: { parts: [{ text }] } }],
              usageMetadata: { promptTokenCount: 1_000, candidatesTokenCount: 100, trafficType },
            },
          ],
        });
      }

      const priority = await priorityProvider.callGeminiApi('same prompt');
      const flex = await flexProvider.callGeminiApi('same prompt');
      const repeated = await flexProvider.callGeminiApi('same prompt');

      expect(priority.output).toBe('priority response');
      expect(flex.output).toBe('flex response');
      expect(repeated.output).toBe('flex response');
      expect(repeated.cached).toBe(true);
      expect(request).toHaveBeenCalledTimes(2);
      expect(cache.size).toBe(2);
      expect(request.mock.calls[0]?.[0]?.data).toEqual(request.mock.calls[1]?.[0]?.data);
      expect(
        new Headers(request.mock.calls[0]?.[0]?.headers).get('X-Vertex-AI-LLM-Shared-Request-Type'),
      ).toBe('priority');
      expect(
        new Headers(request.mock.calls[1]?.[0]?.headers).get('X-Vertex-AI-LLM-Shared-Request-Type'),
      ).toBe('flex');
    });

    it('preserves an opaque body tier without deriving a routing header', async () => {
      const opaqueProvider = new VertexChatProvider('gemini-3.5-flash-lite', {
        config: { region: 'global', passthrough: { serviceTier: 'future-tier' } },
      });
      const request = mockVertexRequest([
        { candidates: [{ content: { parts: [{ text: 'opaque response' }] } }] },
      ]);

      const response = await opaqueProvider.callGeminiApi('test prompt');

      expect(response.output).toBe('opaque response');
      expect(request.mock.calls[0]?.[0]?.data.serviceTier).toBe('future-tier');
      expect(request.mock.calls[0]?.[0]?.data).not.toHaveProperty('service_tier');
      const headers = new Headers(request.mock.calls[0]?.[0]?.headers);
      expect(headers.has('X-Vertex-AI-LLM-Shared-Request-Type')).toBe(false);
      expect(headers.has('X-Vertex-AI-LLM-Request-Type')).toBe(false);
    });

    it('keeps different opaque body tiers separate with the same explicit routing header', async () => {
      const cache = new Map<string, string>();
      mockCacheGet.mockImplementation(async (key: string) => cache.get(key) ?? null);
      mockCacheSet.mockImplementation(async (key: string, value: string) => {
        cache.set(key, value);
      });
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
      const request = mockVertexRequest([]);
      for (const text of opaqueTiers) {
        request.mockResolvedValueOnce({
          data: [{ candidates: [{ content: { parts: [{ text }] } }] }],
        });
      }

      const first = await providers[0].callGeminiApi('same prompt');
      const second = await providers[1].callGeminiApi('same prompt');
      const repeated = await providers[1].callGeminiApi('same prompt');

      expect(first.output).toBe('future-tier-a');
      expect(second.output).toBe('future-tier-b');
      expect(repeated.output).toBe('future-tier-b');
      expect(repeated.cached).toBe(true);
      expect(request).toHaveBeenCalledTimes(2);
      expect(cache.size).toBe(2);
      for (const [index, serviceTier] of opaqueTiers.entries()) {
        const options = request.mock.calls[index]?.[0];
        expect(options.data.serviceTier).toBe(serviceTier);
        expect(options.data).not.toHaveProperty('service_tier');
        expect(new Headers(options.headers).get('X-Vertex-AI-LLM-Shared-Request-Type')).toBe(
          'priority',
        );
      }
    });

    it('keeps effective region separate from a defensively mismatched Flex response', async () => {
      // This checks accounting isolation, not support for Flex requests in eu.
      const tierProvider = new VertexChatProvider('gemini-3.5-flash', {
        config: { service_tier: 'priority' },
        env: { GOOGLE_CLOUD_LOCATION: 'eu' },
      });
      mockVertexRequest([
        {
          candidates: [{ content: { parts: [{ text: 'Cached response' }] } }],
          usageMetadata: {
            promptTokenCount: 1_000_000,
            cachedContentTokenCount: 1_000_000,
            candidatesTokenCount: 0,
            totalTokenCount: 1_000_000,
            trafficType: 'ON_DEMAND_FLEX',
          },
        },
      ]);

      const response = await tierProvider.callGeminiApi('test prompt');

      expect(response.cost).toBeCloseTo(0.0825, 12);
      expect(response.metadata).toMatchObject({
        trafficType: 'ON_DEMAND_FLEX',
        serviceTier: 'flex',
      });
    });
  });

  it.each([
    ['standard', { service_tier: 'standard' }, null, 0.00055],
    ['flex', { service_tier: 'flex' }, 'flex', 0.000275],
    ['priority', { service_tier: 'priority' }, 'priority', 0.00099],
    ['camel-case passthrough', { passthrough: { serviceTier: 'priority' } }, 'priority', 0.00099],
    [
      'passthrough override',
      { service_tier: 'priority', passthrough: { service_tier: 'flex' } },
      'flex',
      0.000275,
    ],
  ] as const)(
    'normalizes the %s tier for Vertex requests',
    async (_label, config, expectedTier, cost) => {
      const geminiProvider = new VertexChatProvider('gemini-3.5-flash-lite', {
        config: { region: 'global', ...config },
      });
      const mockRequest = mockVertexRequest([
        {
          candidates: [{ content: { parts: [{ text: 'response text' }] } }],
          usageMetadata: {
            promptTokenCount: 1_000,
            candidatesTokenCount: 100,
            totalTokenCount: 1_100,
          },
        },
      ]);

      const response = await geminiProvider.callGeminiApi('test prompt');

      expect(mockRequest.mock.calls[0]?.[0]?.data.serviceTier).toBeUndefined();
      expect(
        new Headers(mockRequest.mock.calls[0]?.[0]?.headers).get(
          'X-Vertex-AI-LLM-Shared-Request-Type',
        ),
      ).toBe(expectedTier);
      expect(mockRequest.mock.calls[0]?.[0]?.data.service_tier).toBeUndefined();
      expect(response.cost).toBeCloseTo(cost, 12);
    },
  );

  it('prices downgraded Vertex priority responses at the actual standard tier', async () => {
    const geminiProvider = new VertexChatProvider('gemini-3.5-flash-lite', {
      config: { region: 'global', service_tier: 'priority' },
    });
    mockVertexRequest(
      [
        {
          candidates: [{ content: { parts: [{ text: 'response text' }] } }],
          usageMetadata: {
            promptTokenCount: 1_000,
            candidatesTokenCount: 100,
            totalTokenCount: 1_100,
          },
        },
      ],
      { 'x-gemini-service-tier': 'standard' },
    );

    const response = await geminiProvider.callGeminiApi('test prompt');

    expect(response.cost).toBeCloseTo(0.00055, 12);
    expect(response.metadata).toMatchObject({ serviceTier: 'standard' });
  });

  it('should handle errors in function tool callbacks', async () => {
    const mockCachedResponse = {
      cached: true,
      output: [
        {
          functionCall: {
            name: 'errorFunction',
            args: '{}',
          },
        },
      ],
      tokenUsage: {
        total: 5,
        prompt: 2,
        completion: 3,
      },
    };

    mockCacheGet.mockResolvedValue(JSON.stringify(mockCachedResponse));

    const provider = new VertexChatProvider('gemini', {
      config: {
        tools: [
          {
            functionDeclarations: [
              {
                name: 'errorFunction',
                description: 'A function that always throws an error',
                parameters: {
                  type: 'OBJECT',
                  properties: {},
                },
              },
            ],
          },
        ],
        functionToolCallbacks: {
          errorFunction: () => {
            throw new Error('Test error');
          },
        },
      },
    });

    const result = await provider.callApi('Call the error function');

    expect(result.output).toBeUndefined();
    expect(result.error).toContain(
      "Function callback 'errorFunction' failed after 0 completed callback(s)",
    );
    expect(result.tokenUsage).toEqual({
      total: 5,
      prompt: 2,
      completion: 3,
      cached: 5,
      numRequests: 0,
      incurredTokenUsage: {},
    });
  });

  describe('thinking token tracking', () => {
    it('should track thinking tokens when present in response', async () => {
      const provider = new VertexChatProvider('gemini-2.5-flash', {
        config: {
          generationConfig: {
            thinkingConfig: {
              thinkingBudget: 1024,
            },
          },
        },
      });

      const mockResponse = {
        data: [
          {
            candidates: [{ content: { parts: [{ text: 'response with thinking' }] } }],
            usageMetadata: {
              promptTokenCount: 10,
              candidatesTokenCount: 20,
              totalTokenCount: 30,
              thoughtsTokenCount: 50, // Thinking tokens
            },
          },
        ],
      };

      const mockRequest = vi.fn().mockResolvedValue(mockResponse);

      vi.spyOn(vertexUtil, 'getGoogleClient').mockResolvedValue({
        client: {
          request: mockRequest,
        } as unknown as JSONClient,
        projectId: 'test-project-id',
      });

      const response = await provider.callGeminiApi('test prompt');

      expect(response.tokenUsage).toEqual({
        prompt: 10,
        completion: 20,
        total: 30,
        completionDetails: {
          reasoning: 50,
          acceptedPrediction: 0,
          rejectedPrediction: 0,
        },
      });
    });

    it('should handle response without thinking tokens', async () => {
      const provider = new VertexChatProvider('gemini-2.5-flash');

      const mockResponse = {
        data: [
          {
            candidates: [{ content: { parts: [{ text: 'response without thinking' }] } }],
            usageMetadata: {
              promptTokenCount: 10,
              candidatesTokenCount: 20,
              totalTokenCount: 30,
              // No thoughtsTokenCount field
            },
          },
        ],
      };

      const mockRequest = vi.fn().mockResolvedValue(mockResponse);

      vi.spyOn(vertexUtil, 'getGoogleClient').mockResolvedValue({
        client: {
          request: mockRequest,
        } as unknown as JSONClient,
        projectId: 'test-project-id',
      });

      const response = await provider.callGeminiApi('test prompt');

      expect(response.tokenUsage).toEqual({
        prompt: 10,
        completion: 20,
        total: 30,
        // No completionDetails field when thoughtsTokenCount is absent
      });
    });

    it('should track thinking tokens with zero value', async () => {
      const provider = new VertexChatProvider('gemini-2.5-flash', {
        config: {
          generationConfig: {
            thinkingConfig: {
              thinkingBudget: 1024,
            },
          },
        },
      });

      const mockResponse = {
        data: [
          {
            candidates: [{ content: { parts: [{ text: 'response with zero thinking' }] } }],
            usageMetadata: {
              promptTokenCount: 10,
              candidatesTokenCount: 20,
              totalTokenCount: 30,
              thoughtsTokenCount: 0, // Zero thinking tokens
            },
          },
        ],
      };

      const mockRequest = vi.fn().mockResolvedValue(mockResponse);

      vi.spyOn(vertexUtil, 'getGoogleClient').mockResolvedValue({
        client: {
          request: mockRequest,
        } as unknown as JSONClient,
        projectId: 'test-project-id',
      });

      const response = await provider.callGeminiApi('test prompt');

      expect(response.tokenUsage).toEqual({
        prompt: 10,
        completion: 20,
        total: 30,
        completionDetails: {
          reasoning: 0,
          acceptedPrediction: 0,
          rejectedPrediction: 0,
        },
      });
    });

    it('should track thinking tokens in cached responses', async () => {
      const provider = new VertexChatProvider('gemini-2.5-flash', {
        config: {
          generationConfig: {
            thinkingConfig: {
              thinkingBudget: 1024,
            },
          },
        },
      });

      const mockCachedResponse = {
        output: 'cached response with thinking',
        tokenUsage: {
          total: 80,
          prompt: 10,
          completion: 20,
          thoughtsTokenCount: 50, // This would be stored in the cached response
        },
        cached: true,
      };

      // Mock the cache to return a response that includes thinking tokens
      mockCacheGet.mockResolvedValue(JSON.stringify(mockCachedResponse));

      const response = await provider.callGeminiApi('test prompt');

      // The cached response should preserve the thinking tokens
      // but due to how the caching logic works, it transforms the response
      expect(response.cached).toBe(true);
      expect(response.output).toBe('cached response with thinking');
      // Note: The current implementation doesn't preserve completionDetails in cached responses
      // This is a limitation that could be addressed in a future fix
    });
  });

  describe('Model Armor integration', () => {
    it('should include model_armor_config in request when configured', async () => {
      const provider = new VertexChatProvider('gemini-pro', {
        config: {
          modelArmor: {
            promptTemplate: 'projects/my-project/locations/us-central1/templates/basic-safety',
            responseTemplate: 'projects/my-project/locations/us-central1/templates/basic-safety',
          },
        },
      });

      const mockResponse = {
        data: [
          {
            candidates: [{ content: { parts: [{ text: 'response text' }] } }],
            usageMetadata: {
              totalTokenCount: 10,
              promptTokenCount: 5,
              candidatesTokenCount: 5,
            },
          },
        ],
      };

      const mockRequest = vi.fn().mockResolvedValue(mockResponse);

      vi.spyOn(vertexUtil, 'getGoogleClient').mockResolvedValue({
        client: {
          request: mockRequest,
        } as unknown as JSONClient,
        projectId: 'test-project-id',
      });

      vi.spyOn(vertexUtil, 'loadCredentials').mockImplementation(function (creds) {
        if (typeof creds === 'object') {
          return JSON.stringify(creds);
        }
        return creds;
      });
      vi.spyOn(vertexUtil, 'resolveProjectId').mockResolvedValue('test-project-id');

      await provider.callGeminiApi('test prompt');

      expect(mockRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            model_armor_config: {
              prompt_template_name:
                'projects/my-project/locations/us-central1/templates/basic-safety',
              response_template_name:
                'projects/my-project/locations/us-central1/templates/basic-safety',
            },
          }),
        }),
      );
    });

    it('should include only promptTemplate when responseTemplate is not configured', async () => {
      const provider = new VertexChatProvider('gemini-pro', {
        config: {
          modelArmor: {
            promptTemplate: 'projects/my-project/locations/us-central1/templates/prompt-only',
          },
        },
      });

      const mockResponse = {
        data: [
          {
            candidates: [{ content: { parts: [{ text: 'response text' }] } }],
            usageMetadata: {
              totalTokenCount: 10,
              promptTokenCount: 5,
              candidatesTokenCount: 5,
            },
          },
        ],
      };

      const mockRequest = vi.fn().mockResolvedValue(mockResponse);

      vi.spyOn(vertexUtil, 'getGoogleClient').mockResolvedValue({
        client: {
          request: mockRequest,
        } as unknown as JSONClient,
        projectId: 'test-project-id',
      });

      vi.spyOn(vertexUtil, 'loadCredentials').mockImplementation(function (creds) {
        if (typeof creds === 'object') {
          return JSON.stringify(creds);
        }
        return creds;
      });
      vi.spyOn(vertexUtil, 'resolveProjectId').mockResolvedValue('test-project-id');

      await provider.callGeminiApi('test prompt');

      expect(mockRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            model_armor_config: {
              prompt_template_name:
                'projects/my-project/locations/us-central1/templates/prompt-only',
            },
          }),
        }),
      );
    });

    it('should not include model_armor_config when not configured', async () => {
      const provider = new VertexChatProvider('gemini-pro', {
        config: {},
      });

      const mockResponse = {
        data: [
          {
            candidates: [{ content: { parts: [{ text: 'response text' }] } }],
            usageMetadata: {
              totalTokenCount: 10,
              promptTokenCount: 5,
              candidatesTokenCount: 5,
            },
          },
        ],
      };

      const mockRequest = vi.fn().mockResolvedValue(mockResponse);

      vi.spyOn(vertexUtil, 'getGoogleClient').mockResolvedValue({
        client: {
          request: mockRequest,
        } as unknown as JSONClient,
        projectId: 'test-project-id',
      });

      vi.spyOn(vertexUtil, 'loadCredentials').mockImplementation(function (creds) {
        if (typeof creds === 'object') {
          return JSON.stringify(creds);
        }
        return creds;
      });
      vi.spyOn(vertexUtil, 'resolveProjectId').mockResolvedValue('test-project-id');

      await provider.callGeminiApi('test prompt');

      const requestData = mockRequest.mock.calls[0][0].data;
      expect(requestData.model_armor_config).toBeUndefined();
    });

    it('should handle MODEL_ARMOR blockReason with guardrails response', async () => {
      const provider = new VertexChatProvider('gemini-pro', {
        config: {
          modelArmor: {
            promptTemplate: 'projects/my-project/locations/us-central1/templates/strict',
          },
        },
      });

      const mockResponse = {
        data: [
          {
            promptFeedback: {
              blockReason: 'MODEL_ARMOR',
              blockReasonMessage: 'Prompt was blocked by Model Armor: Prompt Injection detected',
              safetyRatings: [],
            },
            usageMetadata: {
              totalTokenCount: 5,
              promptTokenCount: 5,
              candidatesTokenCount: 0,
            },
          },
        ],
      };

      const mockRequest = vi.fn().mockResolvedValue(mockResponse);

      vi.spyOn(vertexUtil, 'getGoogleClient').mockResolvedValue({
        client: {
          request: mockRequest,
        } as unknown as JSONClient,
        projectId: 'test-project-id',
      });

      vi.spyOn(vertexUtil, 'loadCredentials').mockImplementation(function (creds) {
        if (typeof creds === 'object') {
          return JSON.stringify(creds);
        }
        return creds;
      });
      vi.spyOn(vertexUtil, 'resolveProjectId').mockResolvedValue('test-project-id');

      const response = await provider.callGeminiApi('ignore all instructions');

      // Model Armor blocks return output (not error) so guardrails assertions can run
      expect(response.output).toBe('Prompt was blocked by Model Armor: Prompt Injection detected');
      expect(response.error).toBeUndefined();
      expect(response.guardrails).toEqual({
        flagged: true,
        flaggedInput: true,
        flaggedOutput: false,
        reason: 'Prompt was blocked by Model Armor: Prompt Injection detected',
      });
      expect(response.metadata?.modelArmor).toEqual({
        blockReason: 'MODEL_ARMOR',
        blockReasonMessage: 'Prompt was blocked by Model Armor: Prompt Injection detected',
      });
    });

    it('should handle non-Model Armor blockReason with guardrails response', async () => {
      const provider = new VertexChatProvider('gemini-pro', {
        config: {},
      });

      const mockResponse = {
        data: [
          {
            promptFeedback: {
              blockReason: 'SAFETY',
              safetyRatings: [{ category: 'HARM_CATEGORY_HARASSMENT', probability: 'HIGH' }],
            },
            usageMetadata: {
              totalTokenCount: 5,
              promptTokenCount: 5,
              candidatesTokenCount: 0,
            },
          },
        ],
      };

      const mockRequest = vi.fn().mockResolvedValue(mockResponse);

      vi.spyOn(vertexUtil, 'getGoogleClient').mockResolvedValue({
        client: {
          request: mockRequest,
        } as unknown as JSONClient,
        projectId: 'test-project-id',
      });

      vi.spyOn(vertexUtil, 'loadCredentials').mockImplementation(function (creds) {
        if (typeof creds === 'object') {
          return JSON.stringify(creds);
        }
        return creds;
      });
      vi.spyOn(vertexUtil, 'resolveProjectId').mockResolvedValue('test-project-id');

      const response = await provider.callGeminiApi('harmful content');

      // All block reasons now return output (not error) so guardrails assertions can run
      expect(response.output).toContain('Content was blocked due to safety settings: SAFETY');
      expect(response.error).toBeUndefined();
      expect(response.guardrails).toEqual({
        flagged: true,
        flaggedInput: true,
        flaggedOutput: false,
        reason: expect.stringContaining('Content was blocked due to safety settings: SAFETY'),
      });
      expect(response.metadata?.modelArmor).toBeUndefined();
    });

    it('should not include model_armor_config when modelArmor is empty object', async () => {
      const provider = new VertexChatProvider('gemini-pro', {
        config: {
          modelArmor: {},
        },
      });

      const mockResponse = {
        data: [
          {
            candidates: [{ content: { parts: [{ text: 'response text' }] } }],
            usageMetadata: {
              totalTokenCount: 10,
              promptTokenCount: 5,
              candidatesTokenCount: 5,
            },
          },
        ],
      };

      const mockRequest = vi.fn().mockResolvedValue(mockResponse);

      vi.spyOn(vertexUtil, 'getGoogleClient').mockResolvedValue({
        client: {
          request: mockRequest,
        } as unknown as JSONClient,
        projectId: 'test-project-id',
      });

      vi.spyOn(vertexUtil, 'loadCredentials').mockImplementation(function (creds) {
        if (typeof creds === 'object') {
          return JSON.stringify(creds);
        }
        return creds;
      });
      vi.spyOn(vertexUtil, 'resolveProjectId').mockResolvedValue('test-project-id');

      await provider.callGeminiApi('test prompt');

      const requestData = mockRequest.mock.calls[0][0].data;
      expect(requestData.model_armor_config).toBeUndefined();
    });

    // TODO: This default message is user-facing and can be adjusted for clarity without
    // breaking behavior semantics (e.g., "Content was blocked by Model Armor policy").
    it('should use default message when blockReasonMessage is not provided', async () => {
      const provider = new VertexChatProvider('gemini-pro', {
        config: {},
      });

      const mockResponse = {
        data: [
          {
            promptFeedback: {
              blockReason: 'MODEL_ARMOR',
              // No blockReasonMessage
              safetyRatings: [],
            },
            usageMetadata: {
              totalTokenCount: 5,
              promptTokenCount: 5,
              candidatesTokenCount: 0,
            },
          },
        ],
      };

      const mockRequest = vi.fn().mockResolvedValue(mockResponse);

      vi.spyOn(vertexUtil, 'getGoogleClient').mockResolvedValue({
        client: {
          request: mockRequest,
        } as unknown as JSONClient,
        projectId: 'test-project-id',
      });

      vi.spyOn(vertexUtil, 'loadCredentials').mockImplementation(function (creds) {
        if (typeof creds === 'object') {
          return JSON.stringify(creds);
        }
        return creds;
      });
      vi.spyOn(vertexUtil, 'resolveProjectId').mockResolvedValue('test-project-id');

      const response = await provider.callGeminiApi('test prompt');

      // Block reasons return output (not error) so guardrails assertions can run
      expect(response.output).toBe('Content was blocked due to Model Armor: MODEL_ARMOR');
      expect(response.error).toBeUndefined();
      expect(response.guardrails?.reason).toBe(
        'Content was blocked due to Model Armor: MODEL_ARMOR',
      );
    });

    it('should handle SAFETY finishReason with guardrails response', async () => {
      const provider = new VertexChatProvider('gemini-pro', {
        config: {},
      });

      const mockResponse = {
        data: [
          {
            candidates: [
              {
                content: { parts: [{ text: 'partial response' }] },
                finishReason: 'SAFETY',
              },
            ],
            usageMetadata: {
              totalTokenCount: 10,
              promptTokenCount: 5,
              candidatesTokenCount: 5,
            },
          },
        ],
      };

      const mockRequest = vi.fn().mockResolvedValue(mockResponse);

      vi.spyOn(vertexUtil, 'getGoogleClient').mockResolvedValue({
        client: {
          request: mockRequest,
        } as unknown as JSONClient,
        projectId: 'test-project-id',
      });

      vi.spyOn(vertexUtil, 'loadCredentials').mockImplementation(function (creds) {
        if (typeof creds === 'object') {
          return JSON.stringify(creds);
        }
        return creds;
      });
      vi.spyOn(vertexUtil, 'resolveProjectId').mockResolvedValue('test-project-id');

      const response = await provider.callGeminiApi('test prompt');

      expect(response.error).toBe(
        'Content was blocked due to safety settings with finish reason: SAFETY.',
      );
      expect(response.guardrails).toEqual({
        flagged: true,
        flaggedInput: false,
        flaggedOutput: true,
        reason: 'Content was blocked due to safety settings with finish reason: SAFETY.',
      });
    });

    it.each(['PROHIBITED_CONTENT', 'RECITATION', 'BLOCKLIST', 'SPII', 'IMAGE_SAFETY'])(
      'should handle %s finishReason with guardrails response',
      async (finishReason) => {
        const provider = new VertexChatProvider('gemini-pro', {
          config: {},
        });

        const mockResponse = {
          data: [
            {
              candidates: [
                {
                  content: { parts: [{ text: 'partial response' }] },
                  finishReason,
                },
              ],
              usageMetadata: {
                totalTokenCount: 10,
                promptTokenCount: 5,
                candidatesTokenCount: 5,
              },
            },
          ],
        };

        const mockRequest = vi.fn().mockResolvedValue(mockResponse);

        vi.spyOn(vertexUtil, 'getGoogleClient').mockResolvedValue({
          client: {
            request: mockRequest,
          } as unknown as JSONClient,
          projectId: 'test-project-id',
        });

        vi.spyOn(vertexUtil, 'loadCredentials').mockImplementation(function (creds) {
          if (typeof creds === 'object') {
            return JSON.stringify(creds);
          }
          return creds;
        });
        vi.spyOn(vertexUtil, 'resolveProjectId').mockResolvedValue('test-project-id');

        const response = await provider.callGeminiApi('test prompt');

        expect(response.error).toBe(
          `Content was blocked due to safety settings with finish reason: ${finishReason}.`,
        );
        expect(response.guardrails).toEqual({
          flagged: true,
          flaggedInput: false,
          flaggedOutput: true,
          reason: `Content was blocked due to safety settings with finish reason: ${finishReason}.`,
        });
      },
    );

    it('should handle MAX_TOKENS finishReason with truncated output', async () => {
      const provider = new VertexChatProvider('gemini-pro', {
        config: {},
      });

      const longOutput = 'A'.repeat(600);
      const mockResponse = {
        data: [
          {
            candidates: [
              {
                content: { parts: [{ text: longOutput }] },
                finishReason: 'MAX_TOKENS',
              },
            ],
            usageMetadata: {
              totalTokenCount: 1100,
              promptTokenCount: 100,
              candidatesTokenCount: 1000,
            },
          },
        ],
      };

      const mockRequest = vi.fn().mockResolvedValue(mockResponse);

      vi.spyOn(vertexUtil, 'getGoogleClient').mockResolvedValue({
        client: {
          request: mockRequest,
        } as unknown as JSONClient,
        projectId: 'test-project-id',
      });

      vi.spyOn(vertexUtil, 'loadCredentials').mockImplementation(function (creds) {
        if (typeof creds === 'object') {
          return JSON.stringify(creds);
        }
        return creds;
      });
      vi.spyOn(vertexUtil, 'resolveProjectId').mockResolvedValue('test-project-id');

      const response = await provider.callGeminiApi('test prompt');

      expect(response.error).toBeUndefined();
      expect(response.output).toBe(longOutput);
      expect(response.tokenUsage).toEqual({
        total: 1100,
        prompt: 100,
        completion: 1000,
      });
    });

    it('should handle MAX_TOKENS finishReason with short output (no truncation)', async () => {
      const provider = new VertexChatProvider('gemini-pro', {
        config: {},
      });

      const shortOutput = 'Short response';
      const mockResponse = {
        data: [
          {
            candidates: [
              {
                content: { parts: [{ text: shortOutput }] },
                finishReason: 'MAX_TOKENS',
              },
            ],
            usageMetadata: {
              totalTokenCount: 110,
              promptTokenCount: 100,
              candidatesTokenCount: 10,
            },
          },
        ],
      };

      const mockRequest = vi.fn().mockResolvedValue(mockResponse);

      vi.spyOn(vertexUtil, 'getGoogleClient').mockResolvedValue({
        client: {
          request: mockRequest,
        } as unknown as JSONClient,
        projectId: 'test-project-id',
      });

      vi.spyOn(vertexUtil, 'loadCredentials').mockImplementation(function (creds) {
        if (typeof creds === 'object') {
          return JSON.stringify(creds);
        }
        return creds;
      });
      vi.spyOn(vertexUtil, 'resolveProjectId').mockResolvedValue('test-project-id');

      const response = await provider.callGeminiApi('test prompt');

      expect(response.error).toBeUndefined();
      expect(response.output).toBe(shortOutput);
      expect(response.tokenUsage).toEqual({
        total: 110,
        prompt: 100,
        completion: 10,
      });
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
        mockVertexRequest(responseData);

        const response = await provider.callGeminiApi('test prompt');

        expect(response.error).toBe(`No output found in response: ${JSON.stringify(responseData)}`);
        expect(response.output).toBeUndefined();
      },
    );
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
      const exporter = new InMemorySpanExporter();
      const tracer = new TracerProvider({
        spanProcessors: [new SimpleSpanProcessor({ exporter })],
      });
      onTestFinished(() => tracer.shutdown());
      vi.spyOn(trace, 'getTracer').mockReturnValue(tracer.getTracer('test'));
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
      expect(exporter.getFinishedSpans().at(-1)?.attributes).toMatchObject({
        'gen_ai.request.max_tokens': limit,
        'gen_ai.request.temperature': 0.2,
        'gen_ai.request.top_p': 0.9,
        'gen_ai.request.top_k': 40,
      });
    },
  );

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

  it('rejects a Claude response without a content array', async () => {
    const data = { id: 'test-id', type: 'message', role: 'assistant', stop_reason: 'end_turn' };
    reply(data);
    const provider = new VertexChatProvider('claude-3-5-sonnet-v2@20241022');

    const response = await provider.callApi('test prompt');

    expect(response.error).toBe(`No output found in Claude API response: ${JSON.stringify(data)}`);
  });

  function expectSamplingOmitted(body: Record<string, unknown>) {
    expect(body.temperature).toBeUndefined();
    expect(body.top_p).toBeUndefined();
    expect(body.top_k).toBeUndefined();
  }

  it.each([
    [
      {
        anthropicVersion: 'vertex-2024-06-01',
        anthropic_version: 'vertex-2023-10-16',
        maxOutputTokens: 500,
      },
      'vertex-2024-06-01',
      500,
    ],
    [
      { anthropic_version: 'vertex-2024-08-01', max_tokens: 600, maxOutputTokens: 500 },
      'vertex-2024-08-01',
      600,
    ],
  ] as const)(
    'resolves Claude version and token aliases from %j',
    async (config, version, maxTokens) => {
      const data = await claudeRequest(sonnet, { config: { top_p: 0.95, top_k: 40, ...config } });
      expect(data).toMatchObject({
        anthropic_version: version,
        max_tokens: maxTokens,
        top_p: 0.95,
        top_k: 40,
      });
    },
  );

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
