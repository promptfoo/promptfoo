import * as fs from 'fs';
import path from 'path';

import { trace } from '@opentelemetry/api';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getCache } from '../../../src/cache';
import cliState from '../../../src/cliState';
import logger from '../../../src/logger';
import { GoogleAuthManager } from '../../../src/providers/google/auth';
import * as vertexUtil from '../../../src/providers/google/util';
import { VertexChatProvider, VertexEmbeddingProvider } from '../../../src/providers/google/vertex';
import * as genaiTracer from '../../../src/tracing/genaiTracer';
import { fetchWithProxy } from '../../../src/util/fetch';
import { mockProcessEnv } from '../../util/utils';
import type { JSONClient } from 'google-auth-library/build/src/auth/googleauth';

// Hoisted mocks for cache
const mockCacheGet = vi.hoisted(() => vi.fn());
const mockCacheSet = vi.hoisted(() => vi.fn());
const mockIsCacheEnabled = vi.hoisted(() => vi.fn());

// Hoisted mock for importModule
const mockImportModule = vi.hoisted(() => vi.fn());

// Mock database
vi.mock('libsql', () => {
  return vi.fn().mockReturnValue({
    prepare: vi.fn(),
    transaction: vi.fn(),
    exec: vi.fn(),
    close: vi.fn(),
  });
});

vi.mock('../../../src/database', async (importOriginal) => {
  return {
    ...(await importOriginal()),

    getDb: vi.fn().mockReturnValue({
      prepare: vi.fn(),
      transaction: vi.fn(),
      exec: vi.fn(),
      close: vi.fn(),
    }),
  };
});

vi.mock('csv-stringify/sync', async (importOriginal) => {
  return {
    ...(await importOriginal()),
    stringify: vi.fn().mockReturnValue('mocked,csv,output'),
  };
});

vi.mock('glob/raw', async (importOriginal) => {
  return {
    ...(await importOriginal()),
    globSync: vi.fn().mockReturnValue([]),

    hasMagic: (path: string) => {
      // Match the real hasMagic behavior: only detect patterns in forward-slash paths
      // This mimics glob's actual behavior where backslash paths return false
      return /[*?[\]{}]/.test(path) && !path.includes('\\');
    },
  };
});

vi.mock('fs', async (importOriginal) => {
  return {
    ...(await importOriginal()),
    existsSync: vi.fn(),
    readFileSync: vi.fn(),
    writeFileSync: vi.fn(),
    statSync: vi.fn(),
    mkdirSync: vi.fn(),
  };
});

vi.mock('../../../src/cache', async (importOriginal) => {
  return {
    ...(await importOriginal()),

    getCache: vi.fn().mockImplementation(() => ({
      get: mockCacheGet,
      set: mockCacheSet,
      wrap: vi.fn(),
      del: vi.fn(),
      reset: vi.fn(),
      store: {} as any,
    })),

    isCacheEnabled: mockIsCacheEnabled,
  };
});

vi.mock('../../../src/util/fetch', async (importOriginal) => ({
  ...(await importOriginal()),
  fetchWithProxy: vi.fn(),
}));

vi.mock('../../../src/providers/google/util', async () => {
  const actual = await vi.importActual<typeof import('../../../src/providers/google/util')>(
    '../../../src/providers/google/util',
  );
  return {
    ...actual,
    getGoogleClient: vi.fn(),
    loadCredentials: vi.fn(),
    resolveProjectId: vi.fn(),
  };
});

// Mock GoogleAuthManager to prevent API key detection from environment
vi.mock('../../../src/providers/google/auth', async () => {
  const actual = await vi.importActual<typeof import('../../../src/providers/google/auth')>(
    '../../../src/providers/google/auth',
  );
  return {
    ...actual,
    GoogleAuthManager: {
      ...actual.GoogleAuthManager,
      // Return no API key by default so tests use OAuth mode
      getApiKey: vi.fn().mockReturnValue({ apiKey: undefined, source: 'none' }),
      determineVertexMode: vi.fn().mockReturnValue(true),
      validateAndWarn: vi.fn(),
      resolveRegion: vi
        .fn()
        .mockImplementation(
          (
            config?: { region?: string },
            env?: { VERTEX_REGION?: string; GOOGLE_CLOUD_LOCATION?: string },
          ) =>
            config?.region ||
            env?.VERTEX_REGION ||
            env?.GOOGLE_CLOUD_LOCATION ||
            process.env.VERTEX_REGION ||
            process.env.GOOGLE_CLOUD_LOCATION ||
            'us-central1',
        ),
      resolveProjectId: vi.fn().mockResolvedValue('test-project-id'),
    },
  };
});

vi.mock('../../../src/esm', async (importOriginal) => {
  return {
    ...(await importOriginal()),
    importModule: mockImportModule,
  };
});

beforeEach(() => {
  vi.mocked(GoogleAuthManager.getApiKey)
    .mockReset()
    .mockReturnValue({ apiKey: undefined, source: 'none' });
});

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

describe('Vertex cache bypass for non-Gemini models', () => {
  beforeEach(() => {
    mockCacheGet.mockReset().mockResolvedValue(JSON.stringify({ output: 'stale' }));
    mockCacheSet.mockReset();
    mockIsCacheEnabled.mockReset().mockReturnValue(true);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    [
      'claude-3-5-sonnet-v2@20241022',
      {
        content: [{ type: 'text', text: 'Claude fresh' }],
        usage: { input_tokens: 1, output_tokens: 2 },
      },
      'Claude fresh',
    ],
    ['chat-bison', { predictions: [{ candidates: [{ content: 'PaLM fresh' }] }] }, 'PaLM fresh'],
    [
      'llama-3.3-70b-instruct-maas',
      {
        choices: [{ message: { content: 'Llama fresh' } }],
        usage: { prompt_tokens: 1, completion_tokens: 2 },
      },
      'Llama fresh',
    ],
  ] as const)('bypasses cache on %s', async (model, data, expected) => {
    vi.mocked(getCache).mockClear();
    const request = mockVertexRequest(data);
    const provider = new VertexChatProvider(model, { config: { region: 'us-central1' } });
    const response = await provider.callApi('hello', {
      prompt: { raw: 'hello', label: 'test' },
      vars: {},
      bustCache: true,
    });
    expect(response.output).toBe(expected);
    expect(request).toHaveBeenCalledOnce();
    expect(mockCacheGet).not.toHaveBeenCalled();
    expect(mockCacheSet).not.toHaveBeenCalled();
    expect(getCache).not.toHaveBeenCalled();
  });

  it.each(['claude-3-5-sonnet-v2@20241022', 'chat-bison', 'llama-3.3-70b-instruct-maas'])(
    'uses shared replay accounting for cached %s',
    async (model) => {
      mockCacheGet.mockResolvedValue(
        JSON.stringify({ output: 'replayed', tokenUsage: { prompt: 2, completion: 3, total: 5 } }),
      );
      const provider = new VertexChatProvider(model, { config: { region: 'us-central1' } });
      const result = await provider.callApi('hello');
      expect(result).toMatchObject({
        output: 'replayed',
        cached: true,
        tokenUsage: {
          prompt: 2,
          completion: 3,
          total: 5,
          cached: 5,
          numRequests: 0,
          incurredTokenUsage: {},
        },
      });
    },
  );
});

describe('VertexChatProvider.callGeminiApi', () => {
  let provider: VertexChatProvider;

  beforeEach(() => {
    // Reset cache mocks to default state (no cached response)
    mockCacheGet.mockReset();
    mockCacheGet.mockResolvedValue(null);
    mockCacheSet.mockReset();
    vi.mocked(getCache).mockClear();
    mockImportModule.mockReset();
    vi.mocked(fetchWithProxy).mockReset();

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

  const providerGeminiSystemInstructionBasePath = path.resolve('provider', 'base');
  const promptGeminiSystemInstructionBasePath = path.resolve('prompt', 'base');

  it.each([
    {
      owner: 'provider',
      promptConfig: { basePath: promptGeminiSystemInstructionBasePath },
      expectedPath: path.resolve(providerGeminiSystemInstructionBasePath, 'system-instruction.txt'),
    },
    {
      owner: 'prompt',
      promptConfig: {
        basePath: promptGeminiSystemInstructionBasePath,
        systemInstruction: 'file://system-instruction.txt',
      },
      expectedPath: path.resolve(promptGeminiSystemInstructionBasePath, 'system-instruction.txt'),
    },
  ])(
    'resolves $owner-owned systemInstruction against its Vertex basePath',
    async ({ promptConfig, expectedPath }) => {
      const originalBasePath = cliState.basePath;
      cliState.basePath = path.resolve('global', 'base');
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.readFileSync).mockReturnValue('Instruction loaded from the owning base path.');
      provider = new VertexChatProvider('gemini-2.5-flash', {
        config: {
          basePath: providerGeminiSystemInstructionBasePath,
          systemInstruction: 'file://system-instruction.txt',
        },
      });
      const mockRequest = mockVertexRequest([
        {
          candidates: [{ content: { parts: [{ text: 'response text' }] } }],
        },
      ]);

      try {
        await provider.callGeminiApi('test prompt', {
          prompt: { raw: 'test prompt', label: 'test', config: promptConfig },
          vars: {},
        });
      } finally {
        cliState.basePath = originalBasePath;
      }

      expect(fs.readFileSync).toHaveBeenCalledWith(expectedPath, 'utf8');
      expect(mockRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            systemInstruction: {
              parts: [{ text: 'Instruction loaded from the owning base path.' }],
            },
          }),
        }),
      );
    },
  );

  const providerSchemaBasePath = path.resolve('provider', 'base');
  const promptSchemaBasePath = path.resolve('prompt', 'base');

  it.each([
    {
      owner: 'provider',
      promptConfig: { basePath: promptSchemaBasePath },
      expectedPath: path.resolve(providerSchemaBasePath, 'schema.json'),
    },
    {
      owner: 'prompt',
      promptConfig: {
        basePath: promptSchemaBasePath,
        responseSchema: 'file://schema.json',
      },
      expectedPath: path.resolve(promptSchemaBasePath, 'schema.json'),
    },
  ])(
    'resolves $owner-owned responseSchema against its Vertex basePath',
    async ({ promptConfig, expectedPath }) => {
      const originalBasePath = cliState.basePath;
      cliState.basePath = path.resolve('global', 'base');
      const responseSchema = {
        type: 'object',
        properties: { answer: { type: 'string' } },
      };
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(responseSchema));
      provider = new VertexChatProvider('gemini-2.5-flash', {
        config: {
          basePath: providerSchemaBasePath,
          responseSchema: 'file://schema.json',
        },
      });
      const mockRequest = mockVertexRequest([
        {
          candidates: [{ content: { parts: [{ text: '{"answer":"ok"}' }] } }],
        },
      ]);

      try {
        await provider.callGeminiApi('test prompt', {
          prompt: { raw: 'test prompt', label: 'test', config: promptConfig },
          vars: {},
        });
      } finally {
        cliState.basePath = originalBasePath;
      }

      expect(fs.readFileSync).toHaveBeenCalledWith(expectedPath, 'utf8');
      expect(mockRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            generationConfig: expect.objectContaining({
              response_schema: responseSchema,
            }),
          }),
        }),
      );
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

  it.each([{ bustCache: true }, { debug: true }, { bustCache: true, debug: false }])(
    'bypasses cache reads and writes for %j',
    async (cacheOptions) => {
      mockCacheGet.mockResolvedValue(JSON.stringify({ output: 'stale output' }));
      const request = mockVertexRequest({
        candidates: [{ content: { parts: [{ text: 'fresh output' }] } }],
      });
      const response = await provider.callGeminiApi('test prompt', {
        prompt: { raw: 'test prompt', label: 'test' },
        vars: {},
        ...cacheOptions,
      });
      expect(response.output).toBe('fresh output');
      expect(response.cached).toBe(false);
      expect(request).toHaveBeenCalledOnce();
      expect(getCache).not.toHaveBeenCalled();
      expect(mockCacheGet).not.toHaveBeenCalled();
      expect(mockCacheSet).not.toHaveBeenCalled();
    },
  );

  it('uses cache when bustCache is explicitly false even with debug enabled', async () => {
    mockCacheGet.mockResolvedValue(JSON.stringify({ output: 'cached output' }));
    const request = mockVertexRequest({});
    const response = await provider.callGeminiApi('test prompt', {
      prompt: { raw: 'test prompt', label: 'test' },
      vars: {},
      bustCache: false,
      debug: true,
    });
    expect(response).toMatchObject({ output: 'cached output', cached: true });
    expect(response.tokenUsage).toBeUndefined();
    expect(request).not.toHaveBeenCalled();
  });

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

  it('should handle function calling configuration', async () => {
    const tools = [
      {
        functionDeclarations: [
          {
            name: 'get_weather',
            description: 'Get weather information',
            parameters: {
              type: 'OBJECT' as const,
              properties: {
                location: {
                  type: 'STRING' as const,
                  description: 'City name',
                },
              },
              required: ['location'],
            },
          },
        ],
      },
    ];

    vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    vi.spyOn(fs, 'readFileSync').mockReturnValue(JSON.stringify(tools));

    provider = new VertexChatProvider('gemini-pro', {
      config: {
        toolConfig: {
          functionCallingConfig: {
            mode: 'AUTO',
            allowedFunctionNames: ['get_weather'],
          },
        },
        tools,
        passthrough: { tools: [{ googleSearch: {} }] },
      },
    });

    const mockResponse = {
      data: [
        {
          candidates: [
            {
              content: {
                parts: [
                  {
                    functionCall: {
                      name: 'get_weather',
                      args: { location: 'San Francisco' },
                    },
                  },
                ],
              },
            },
          ],
          usageMetadata: {
            totalTokenCount: 15,
            promptTokenCount: 8,
            candidatesTokenCount: 7,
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

    const response = await provider.callGeminiApi('What is the weather in San Francisco?');

    expect(response).toEqual({
      cached: false,
      output: [
        {
          functionCall: {
            name: 'get_weather',
            args: { location: 'San Francisco' },
          },
        },
      ],
      tokenUsage: {
        total: 15,
        prompt: 8,
        completion: 7,
      },
      cost: expect.closeTo(0.0000145, 10),
      metadata: {},
    });

    expect(mockRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          toolConfig: {
            functionCallingConfig: {
              mode: 'AUTO',
              allowedFunctionNames: ['get_weather'],
            },
          },
          tools: [...tools, { googleSearch: {} }],
        }),
      }),
    );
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

  it('should skip executable tool files while preserving inline non-function tools when disabled', async () => {
    provider = new VertexChatProvider('gemini-pro', {
      config: {
        tool_choice: 'none',
        tools: [{ googleSearch: {} }, 'file://tools.js:getTools'] as any,
      },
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

    expect(mockImportModule).not.toHaveBeenCalled();
    expect(mockRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          toolConfig: { functionCallingConfig: { mode: 'NONE' } },
          tools: [{ googleSearch: {} }],
        }),
      }),
    );
  });

  it('should load tools from external file and render variables', async () => {
    const mockExternalTools = [
      {
        functionDeclarations: [
          {
            name: 'get_weather',
            description: 'Get weather in San Francisco',
            parameters: {
              type: 'OBJECT' as const,
              properties: {
                location: { type: 'STRING' as const },
              },
            },
          },
        ],
      },
    ];

    // Mock file system operations (existsSync no longer called due to TOCTOU fix)
    vi.spyOn(fs, 'readFileSync').mockReturnValue(JSON.stringify(mockExternalTools));

    provider = new VertexChatProvider('gemini-pro', {
      config: {
        tools: 'file://tools.json' as any,
      },
    });

    const mockResponse = {
      data: [
        {
          candidates: [
            {
              content: {
                parts: [{ text: 'response with tools' }],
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

    const response = await provider.callGeminiApi('test prompt', {
      vars: { location: 'San Francisco' },
      prompt: { raw: 'test prompt', label: 'test' },
    });

    expect(response).toEqual({
      cached: false,
      output: 'response with tools',
      tokenUsage: {
        total: 10,
        prompt: 5,
        completion: 5,
      },
      cost: expect.closeTo(0.00001, 10),
      metadata: {},
    });

    // Note: existsSync no longer called - we use try/catch on readFileSync instead (TOCTOU fix)
    expect(fs.readFileSync).toHaveBeenCalledWith(expect.stringContaining('tools.json'), 'utf8');
    expect(mockRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          tools: mockExternalTools,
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

  describe('External Function Callbacks', () => {
    beforeEach(() => {
      // Set cliState basePath for external function loading
      cliState.basePath = '/test/base/path';
    });

    afterEach(() => {
      vi.clearAllMocks();
      cliState.basePath = undefined;
    });

    it('should load and execute external function callbacks from file', async () => {
      const mockCachedResponse = {
        cached: true,
        output: [
          {
            functionCall: {
              name: 'external_function',
              args: '{"param":"test_value"}',
            },
          },
        ],
        tokenUsage: {
          total: 15,
          prompt: 10,
          completion: 5,
        },
      };

      mockCacheGet.mockResolvedValue(JSON.stringify(mockCachedResponse));

      // Mock importModule to return our test function
      const mockExternalFunction = vi.fn().mockResolvedValue('External function result');
      mockImportModule.mockResolvedValue(mockExternalFunction);

      const provider = new VertexChatProvider('gemini', {
        config: {
          tools: [
            {
              functionDeclarations: [
                {
                  name: 'external_function',
                  description: 'An external function',
                  parameters: {
                    type: 'OBJECT',
                    properties: { param: { type: 'STRING' } },
                    required: ['param'],
                  },
                },
              ],
            },
          ],
          functionToolCallbacks: {
            external_function: 'file://test/callbacks.js:testFunction',
          },
        },
      });

      const result = await provider.callApi('Call external function');

      expect(mockImportModule).toHaveBeenCalledWith(
        path.resolve('/test/base/path', 'test/callbacks.js'),
        'testFunction',
      );
      expect(mockExternalFunction).toHaveBeenCalledWith('{"param":"test_value"}');
      expect(result.output).toBe('External function result');
      expect(result.tokenUsage).toEqual({
        total: 15,
        prompt: 10,
        completion: 5,
        cached: 15,
        numRequests: 0,
        incurredTokenUsage: {},
      });
    });

    it('should cache external functions and not reload them on subsequent calls', async () => {
      const mockCachedResponse = {
        cached: true,
        output: [
          {
            functionCall: {
              name: 'cached_function',
              args: '{"value":123}',
            },
          },
        ],
        tokenUsage: {
          total: 12,
          prompt: 8,
          completion: 4,
        },
      };

      mockCacheGet.mockResolvedValue(JSON.stringify(mockCachedResponse));

      const mockCachedFunction = vi.fn().mockResolvedValue('Cached result');
      mockImportModule.mockResolvedValue(mockCachedFunction);

      const provider = new VertexChatProvider('gemini', {
        config: {
          tools: [
            {
              functionDeclarations: [
                {
                  name: 'cached_function',
                  description: 'A cached function',
                  parameters: {
                    type: 'OBJECT',
                    properties: { value: { type: 'NUMBER' } },
                    required: ['value'],
                  },
                },
              ],
            },
          ],
          functionToolCallbacks: {
            cached_function: 'file://callbacks/cache-test.js:cachedFunction',
          },
        },
      });

      // First call - should load the function
      const result1 = await provider.callApi('First call');
      expect(mockImportModule).toHaveBeenCalledTimes(1);
      expect(mockCachedFunction).toHaveBeenCalledWith('{"value":123}');
      expect(result1.output).toBe('Cached result');

      // Second call - should use cached function, not reload
      const result2 = await provider.callApi('Second call');
      expect(mockImportModule).toHaveBeenCalledTimes(1); // Still only 1 call
      expect(mockCachedFunction).toHaveBeenCalledTimes(2);
      expect(result2.output).toBe('Cached result');
    });

    it('should handle errors in external function loading gracefully', async () => {
      const mockCachedResponse = {
        cached: true,
        output: [
          {
            functionCall: {
              name: 'error_function',
              args: '{"test":"data"}',
            },
          },
        ],
        tokenUsage: {
          total: 10,
          prompt: 6,
          completion: 4,
        },
      };

      mockCacheGet.mockResolvedValue(JSON.stringify(mockCachedResponse));

      // Mock import module to throw an error
      mockImportModule.mockRejectedValue(new Error('Module not found'));

      const provider = new VertexChatProvider('gemini', {
        config: {
          tools: [
            {
              functionDeclarations: [
                {
                  name: 'error_function',
                  description: 'A function that errors during loading',
                  parameters: {
                    type: 'OBJECT',
                    properties: { test: { type: 'STRING' } },
                  },
                },
              ],
            },
          ],
          functionToolCallbacks: {
            error_function: 'file://nonexistent/module.js:errorFunction',
          },
        },
      });

      const result = await provider.callApi('Call error function');

      expect(mockImportModule).toHaveBeenCalledWith(
        path.resolve('/test/base/path', 'nonexistent/module.js'),
        'errorFunction',
      );
      expect(result.output).toBeUndefined();
      expect(result.error).toContain(
        "Function callback 'error_function' failed after 0 completed callback(s)",
      );
      expect(result.error).toContain('Module not found');
    });

    it('should handle mixed inline and external function callbacks', async () => {
      const mockCachedResponse = {
        cached: true,
        output: [
          {
            functionCall: {
              name: 'external_function',
              args: '{"external":"test"}',
            },
          },
        ],
        tokenUsage: {
          total: 20,
          prompt: 12,
          completion: 8,
        },
      };

      mockCacheGet.mockResolvedValue(JSON.stringify(mockCachedResponse));

      const mockInlineFunction = vi.fn().mockResolvedValue('Inline result');
      const mockExternalFunction = vi.fn().mockResolvedValue('External result');
      mockImportModule.mockResolvedValue(mockExternalFunction);

      const provider = new VertexChatProvider('gemini', {
        config: {
          tools: [
            {
              functionDeclarations: [
                {
                  name: 'inline_function',
                  description: 'An inline function',
                  parameters: {
                    type: 'OBJECT',
                    properties: { inline: { type: 'STRING' } },
                  },
                },
                {
                  name: 'external_function',
                  description: 'An external function',
                  parameters: {
                    type: 'OBJECT',
                    properties: { external: { type: 'STRING' } },
                  },
                },
              ],
            },
          ],
          functionToolCallbacks: {
            inline_function: mockInlineFunction,
            external_function: 'file://mixed/callbacks.js:externalFunc',
          },
        },
      });

      const result = await provider.callApi('Test mixed callbacks');

      expect(mockImportModule).toHaveBeenCalledWith(
        path.resolve('/test/base/path', 'mixed/callbacks.js'),
        'externalFunc',
      );
      expect(mockExternalFunction).toHaveBeenCalledWith('{"external":"test"}');
      expect(result.output).toBe('External result');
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

describe('VertexChatProvider.callPalm2Api', () => {
  beforeEach(() => {
    mockCacheGet.mockReset();
    mockCacheGet.mockResolvedValue(null);
    mockCacheSet.mockReset();

    mockIsCacheEnabled.mockReturnValue(true);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('hashes Palm2 request body cache keys without leaking prompts', async () => {
    const prompt = 'palm2-secret-prompt-value';
    const provider = new VertexChatProvider('chat-bison', {
      config: {
        context: 'palm2-secret-context',
        temperature: 0.4,
      },
    });

    mockVertexRequest({
      predictions: [{ candidates: [{ content: 'Palm2 response content' }] }],
    });

    await provider.callPalm2Api(prompt);

    expectHashedBodyCacheKeys(/^vertex:palm2:chat-bison:[a-f0-9]{64}$/, [
      prompt,
      'palm2-secret-context',
    ]);
  });

  it('scopes Palm2 request body cache keys by model name', async () => {
    const prompt = 'same palm2 prompt';
    const providerA = new VertexChatProvider('chat-bison', {
      config: { context: 'same palm2 context' },
    });
    const providerB = new VertexChatProvider('text-bison', {
      config: { context: 'same palm2 context' },
    });

    mockVertexRequest({
      predictions: [{ candidates: [{ content: 'Palm2 response content' }] }],
    });

    await providerA.callPalm2Api(prompt);
    await providerB.callPalm2Api(prompt);

    const [cacheKeyA, cacheKeyB] = mockCacheGet.mock.calls.map(([key]) => key as string);
    expect(cacheKeyA).toMatch(/^vertex:palm2:chat-bison:[a-f0-9]{64}$/);
    expect(cacheKeyB).toMatch(/^vertex:palm2:text-bison:[a-f0-9]{64}$/);
    expect(cacheKeyA).not.toBe(cacheKeyB);
    expect(cacheKeyA).not.toContain(prompt);
    expect(cacheKeyB).not.toContain(prompt);
  });
});

describe('VertexChatProvider.callLlamaApi', () => {
  let provider: VertexChatProvider;

  beforeEach(() => {
    // Reset cache mocks to default state
    mockCacheGet.mockReset();
    mockCacheGet.mockResolvedValue(null);
    mockCacheSet.mockReset();

    mockIsCacheEnabled.mockReturnValue(true);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it.each(['stop', 'length'])(
    'returns an empty Llama completion (finish_reason %s) as valid output',
    async (finish_reason) => {
      mockVertexRequest({
        choices: [{ message: { content: '' }, finish_reason }],
        usage: { total_tokens: 10, prompt_tokens: 10, completion_tokens: 0 },
      });
      provider = new VertexChatProvider('llama-4-scout-17b-16e-instruct-maas', {
        config: { region: 'us-east5' },
      });

      const response = await provider.callLlamaApi('test prompt');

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
    mockVertexRequest(data);
    provider = new VertexChatProvider('llama-4-scout-17b-16e-instruct-maas', {
      config: { region: 'us-east5' },
    });

    const response = await provider.callLlamaApi('test prompt');

    expect(response.error).toBe(`No output found in Llama API response: ${JSON.stringify(data)}`);
  });

  it('should enforce us-central1 region for legacy Llama models', async () => {
    // Create provider with non-us-central1 region
    provider = new VertexChatProvider('llama-3.3-70b-instruct-maas', {
      config: { region: 'europe-west1' },
    });

    const response = await provider.callLlamaApi('test prompt');

    // Should return error about region
    expect(response).toEqual({
      error:
        "Llama models are only available in the us-central1 region. Current region: europe-west1. Please set region: 'us-central1' in your configuration.",
    });
  });

  it.each(['llama-4-scout-17b-16e-instruct-maas', 'llama-4-maverick-17b-128e-instruct-maas'])(
    'should call the current Llama 4 model %s in us-east5',
    async (modelName) => {
      const mockRequest = mockVertexRequest({
        choices: [{ message: { content: 'Llama 4 response content' } }],
        usage: { total_tokens: 30, prompt_tokens: 10, completion_tokens: 20 },
      });
      provider = new VertexChatProvider(modelName, {
        config: { region: 'us-east5' },
      });

      const response = await provider.callLlamaApi('test prompt');

      expect(response.error).toBeUndefined();
      expect(mockRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          url: expect.stringContaining('/locations/us-east5/endpoints/openapi/chat/completions'),
          data: expect.objectContaining({
            model: `meta/${modelName}`,
          }),
        }),
      );
      expect(mockRequest.mock.calls[0][0].data).not.toHaveProperty('extra_body');
    },
  );

  it.each([
    { authMode: 'API key', apiKey: 'test-api-key' },
    { authMode: 'OAuth', apiKey: undefined },
  ])('defaults unconfigured Llama 4 to us-east5 with $authMode auth', async ({ apiKey }) => {
    await vi.mocked(GoogleAuthManager.getApiKey).withImplementation(
      () => ({ apiKey, source: apiKey ? 'config' : 'none' }),
      async () => {
        await vi.mocked(GoogleAuthManager.resolveRegion).withImplementation(
          (
            config: { region?: string },
            env?: { VERTEX_REGION?: string; GOOGLE_CLOUD_LOCATION?: string },
            hasApiKey?: boolean,
            modelDefaultRegion?: string,
          ) =>
            config.region ||
            env?.VERTEX_REGION ||
            env?.GOOGLE_CLOUD_LOCATION ||
            modelDefaultRegion ||
            (hasApiKey === false ? 'global' : 'us-central1'),
          async () => {
            const mockRequest = mockVertexRequest({
              choices: [{ message: { content: 'Llama 4 response content' } }],
              usage: { total_tokens: 30, prompt_tokens: 10, completion_tokens: 20 },
            });
            provider = new VertexChatProvider('meta/llama-4-scout-17b-16e-instruct-maas');

            const response = await provider.callApi('test prompt');

            expect(response.error).toBeUndefined();
            expect(GoogleAuthManager.resolveRegion).toHaveBeenCalledWith(
              provider.config,
              provider.env,
              Boolean(apiKey),
              'us-east5',
            );
            expect(mockRequest).toHaveBeenCalledWith(
              expect.objectContaining({
                data: expect.objectContaining({
                  model: 'meta/llama-4-scout-17b-16e-instruct-maas',
                }),
                url: expect.stringContaining(
                  'us-east5-aiplatform.googleapis.com/v1beta1/projects/test-project-id/locations/us-east5/endpoints/openapi/chat/completions',
                ),
              }),
            );
          },
        );
      },
    );
  });

  it('should reject Llama 4 in the legacy us-central1 region', async () => {
    const mockRequest = mockVertexRequest({
      choices: [{ message: { content: 'unexpected response' } }],
    });
    provider = new VertexChatProvider('llama-4-scout-17b-16e-instruct-maas', {
      config: { region: 'us-central1' },
    });

    const response = await provider.callLlamaApi('test prompt');

    expect(response).toEqual({
      error:
        "Llama model llama-4-scout-17b-16e-instruct-maas is only available in the us-east5 region. Current region: us-central1. Please set region: 'us-east5' in your configuration.",
    });
    expect(mockRequest).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: 'explicitly enabled safety',
      safetySettings: { enabled: true },
    },
    {
      name: 'custom guard settings',
      safetySettings: { llama_guard_settings: { custom_setting: 'value' } },
    },
  ])('should reject $name for Llama 4 before network I/O', async ({ safetySettings }) => {
    const mockRequest = mockVertexRequest({
      choices: [{ message: { content: 'unexpected response' } }],
    });
    provider = new VertexChatProvider('llama-4-scout-17b-16e-instruct-maas', {
      config: {
        region: 'us-east5',
        llamaConfig: { safetySettings },
      },
    });

    const response = await provider.callLlamaApi('test prompt');

    expect(response.error).toMatch(/does not support Llama Guard/i);
    expect(mockRequest).not.toHaveBeenCalled();
  });

  it('should validate llama_guard_settings is a valid object', async () => {
    provider = new VertexChatProvider('llama-3.3-70b-instruct-maas', {
      config: {
        region: 'us-central1',
        llamaConfig: {
          safetySettings: {
            // @ts-ignore - intentionally passing invalid type for test
            llama_guard_settings: 'not-an-object',
          },
        },
      },
    });

    const response = await provider.callLlamaApi('test prompt');

    // Should return error about invalid llama_guard_settings
    expect(response).toEqual({
      error: 'Invalid llama_guard_settings: must be an object, received string',
    });
  });

  it('should successfully call Llama API with valid configuration', async () => {
    provider = new VertexChatProvider('llama-3.3-70b-instruct-maas', {
      config: {
        region: 'us-central1',
        temperature: 0.7,
        maxOutputTokens: 250,
        llamaConfig: {
          safetySettings: {
            enabled: true,
            llama_guard_settings: { custom_setting: 'value' },
          },
        },
      },
    });

    const mockResponse = {
      data: {
        choices: [
          {
            message: {
              content: 'Llama response content',
            },
          },
        ],
        usage: {
          total_tokens: 35,
          prompt_tokens: 15,
          completion_tokens: 20,
        },
      },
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

    const response = await provider.callLlamaApi('test prompt');

    // Should return successful response
    expect(response).toEqual({
      cached: false,
      output: 'Llama response content',
      tokenUsage: {
        total: 35,
        prompt: 15,
        completion: 20,
        numRequests: 1,
      },
    });

    // Verify API request
    expect(mockRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        url: expect.stringContaining(
          'us-central1-aiplatform.googleapis.com/v1beta1/projects/test-project-id/locations/us-central1/endpoints/openapi/chat/completions',
        ),
        method: 'POST',
        data: expect.objectContaining({
          model: 'meta/llama-3.3-70b-instruct-maas',
          max_tokens: 250,
          temperature: 0.7,
          extra_body: {
            google: {
              model_safety_settings: {
                enabled: true,
                llama_guard_settings: { custom_setting: 'value' },
              },
            },
          },
        }),
      }),
    );
  });

  it.each([
    { nested: 64, topLevel: 250, expected: 64 },
    { nested: 0, topLevel: 250, expected: 0 },
    { nested: undefined, topLevel: 0, expected: 0 },
  ])(
    'sends and traces the effective Llama sampling options ($nested, $topLevel)',
    async ({ nested, topLevel, expected }) => {
      using span = vi.spyOn(genaiTracer, 'withGenAISpan');
      const request = mockVertexRequest({ choices: [{ message: { content: 'ok' } }] });
      provider = new VertexChatProvider('llama-4-scout-17b-16e-instruct-maas', {
        config: {
          region: 'us-east5',
          temperature: 0.7,
          maxOutputTokens: topLevel,
          generationConfig: { maxOutputTokens: nested, temperature: 0.2, topP: 0.9, topK: 40 },
        },
      });

      await provider.callApi('test prompt');

      expect(request.mock.calls[0][0].data).toMatchObject({
        max_tokens: expected,
        temperature: 0.2,
        top_p: 0.9,
        top_k: 40,
      });
      expect(span.mock.calls[0][0]).toMatchObject({
        maxTokens: expected,
        temperature: 0.2,
        topP: 0.9,
        topK: 40,
      });
    },
  );

  it('hashes Llama request body cache keys without leaking prompts', async () => {
    const prompt = 'llama-secret-prompt-value';
    provider = new VertexChatProvider('llama-3.3-70b-instruct-maas', {
      config: {
        region: 'us-central1',
        temperature: 0.7,
        llamaConfig: {
          safetySettings: {
            llama_guard_settings: { marker: 'llama-secret-safety-setting' },
          },
        },
      },
    });

    mockVertexRequest({
      choices: [
        {
          message: {
            content: 'Llama response content',
          },
        },
      ],
      usage: {
        total_tokens: 35,
        prompt_tokens: 15,
        completion_tokens: 20,
      },
    });

    await provider.callLlamaApi(prompt);

    expectHashedBodyCacheKeys(/^vertex:llama:llama-3\.3-70b-instruct-maas:[a-f0-9]{64}$/, [
      prompt,
      'llama-secret-safety-setting',
    ]);
  });

  it('does not log raw Llama prompts, safety settings, or outputs', async () => {
    const prompt = 'llama-secret-prompt-value';
    const output = 'llama-secret-output-value';
    const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => {});
    provider = new VertexChatProvider('llama-3.3-70b-instruct-maas', {
      config: {
        region: 'us-central1',
        llamaConfig: {
          safetySettings: {
            llama_guard_settings: { marker: 'llama-secret-safety-setting' },
          },
        },
      },
    });

    mockVertexRequest({
      choices: [
        {
          message: {
            content: output,
          },
        },
      ],
      usage: {
        total_tokens: 35,
        prompt_tokens: 15,
        completion_tokens: 20,
      },
    });

    await provider.callLlamaApi(prompt);

    const debugLogs = JSON.stringify(debugSpy.mock.calls);
    expect(debugLogs).not.toContain(prompt);
    expect(debugLogs).not.toContain(output);
    expect(debugLogs).not.toContain('llama-secret-safety-setting');
    expect(debugLogs).toContain('Preparing to call Llama API');
    debugSpy.mockRestore();
  });

  it('should default safety settings to enabled when not specified', async () => {
    provider = new VertexChatProvider('llama-3.3-70b-instruct-maas', {
      config: {
        region: 'us-central1',
      },
    });

    const mockResponse = {
      data: {
        choices: [
          {
            message: {
              content: 'Llama response with default safety',
            },
          },
        ],
        usage: {
          total_tokens: 30,
          prompt_tokens: 10,
          completion_tokens: 20,
        },
      },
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

    await provider.callLlamaApi('test prompt');

    // Verify safety settings defaulted to enabled
    expect(mockRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          extra_body: {
            google: {
              model_safety_settings: {
                enabled: true,
                llama_guard_settings: {},
              },
            },
          },
        }),
      }),
    );
  });

  it('should handle API errors correctly', async () => {
    provider = new VertexChatProvider('llama-3.3-70b-instruct-maas', {
      config: {
        region: 'us-central1',
      },
    });

    const mockError = {
      response: {
        data: {
          error: {
            code: 400,
            message: 'Invalid request',
          },
        },
      },
    };

    vi.spyOn(vertexUtil, 'getGoogleClient').mockResolvedValue({
      client: {
        request: vi.fn().mockRejectedValue(mockError),
      } as unknown as JSONClient,
      projectId: 'test-project-id',
    });

    const response = await provider.callLlamaApi('test prompt');

    expect(response.error).toContain('API call error:');
    expect(response.error).toContain('Invalid request');
  });

  it('should load system instructions from file', async () => {
    const mockSystemInstruction = 'You are a helpful assistant from a file.';

    // Mock file system operations
    vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    vi.spyOn(fs, 'readFileSync').mockReturnValue(mockSystemInstruction);

    provider = new VertexChatProvider('gemini-2.5-flash', {
      config: {
        systemInstruction: 'file://system-instruction.txt',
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
          systemInstruction: {
            parts: [{ text: mockSystemInstruction }],
          },
        }),
      }),
    );

    // Verify file was read
    expect(fs.readFileSync).toHaveBeenCalledWith(
      expect.stringContaining('system-instruction.txt'),
      'utf8',
    );
  });

  it('honors VERTEX_API_HOST overrides on the Llama path', async () => {
    const mockRequest = vi.fn().mockResolvedValue({
      data: {
        choices: [{ message: { content: 'Llama response content' } }],
        usage: { total_tokens: 30, prompt_tokens: 10, completion_tokens: 20 },
      },
    });

    vi.spyOn(vertexUtil, 'getGoogleClient').mockResolvedValue({
      client: { request: mockRequest } as unknown as JSONClient,
      projectId: 'test-project-id',
    });
    vi.spyOn(vertexUtil, 'loadCredentials').mockImplementation((creds) =>
      typeof creds === 'object' ? JSON.stringify(creds) : creds,
    );
    vi.spyOn(vertexUtil, 'resolveProjectId').mockResolvedValue('test-project-id');

    const provider = new VertexChatProvider('llama-3.3-70b-instruct-maas', {
      config: { region: 'us-central1' },
      env: { VERTEX_API_HOST: 'llama-proxy.example.test' },
    });

    await provider.callLlamaApi('test prompt');

    expect(mockRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        url: expect.stringContaining('https://llama-proxy.example.test/'),
      }),
    );
  });
});

describe('VertexChatProvider.callClaudeApi', () => {
  let provider: VertexChatProvider;

  beforeEach(() => {
    // Reset cache mocks to default state
    mockCacheGet.mockReset();
    mockCacheGet.mockResolvedValue(null);
    mockCacheSet.mockReset();

    mockIsCacheEnabled.mockReset();
    mockIsCacheEnabled.mockReturnValue(true);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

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
      mockVertexRequest({
        id: 'test-id',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-5@20250929',
        content,
        stop_reason: stop,
        stop_sequence: null,
        usage: { input_tokens: 20, output_tokens: 10 },
      });
      provider = new VertexChatProvider('claude-sonnet-4-5@20250929', {
        config: { region: 'global' },
      });

      const response = await provider.callClaudeApi('test prompt');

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

  it('returns Claude refusal details on fresh and cached partial answers', async () => {
    const request = mockVertexRequest({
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
      guardrails: { flagged: true, reason: expect.stringContaining('Fixture reason') },
    };
    await expect(provider.callClaudeApi('Hello')).resolves.toMatchObject(expected);
    mockCacheGet.mockResolvedValue(mockCacheSet.mock.calls[0][1]);
    await expect(provider.callClaudeApi('Hello')).resolves.toMatchObject({
      ...expected,
      cached: true,
    });
    expect(request).toHaveBeenCalledOnce();
  });

  it('rejects a Claude response without a content array', async () => {
    const data = { id: 'test-id', type: 'message', role: 'assistant', stop_reason: 'end_turn' };
    mockVertexRequest(data);
    provider = new VertexChatProvider('claude-3-5-sonnet-v2@20241022');

    const response = await provider.callClaudeApi('test prompt');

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
    const weatherFunction = {
      type: 'function' as const,
      function: {
        name: 'get_weather',
        description: 'Get the weather',
        parameters: { type: 'object', properties: { city: { type: 'string' } } },
      },
    };
    const weatherTool = {
      name: 'get_weather',
      description: 'Get the weather',
      input_schema: { type: 'object', properties: { city: { type: 'string' } } },
    };
    const cityFormat = {
      type: 'json_schema',
      schema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
    };

    function callClaude(
      model: string,
      providerConfig: Record<string, unknown>,
      promptConfig?: Record<string, unknown>,
      content: unknown[] = [{ type: 'text', text: 'ok' }],
    ) {
      const request = mockVertexRequest({
        content,
        stop_reason: 'end_turn',
        usage: { input_tokens: 1000, output_tokens: 100 },
      });
      provider = new VertexChatProvider(model, { config: { region: 'global', ...providerConfig } });
      const response = provider.callApi('test prompt', {
        prompt: {
          raw: 'test prompt',
          label: 'test',
          ...(promptConfig && { config: promptConfig }),
        },
        vars: {},
      });
      return { request, response };
    }

    it('lets prompt config override provider limits, sampling, stops, effort, and pricing', async () => {
      using span = vi.spyOn(genaiTracer, 'withGenAISpan');
      const { request, response } = callClaude(
        'claude-sonnet-4-6',
        {
          max_tokens: 1111,
          temperature: 0.1,
          top_k: 5,
          stopSequences: ['PROVIDER'],
          effort: 'low',
          inputCost: 1,
          outputCost: 1,
        },
        {
          maxOutputTokens: 2222,
          temperature: 0.7,
          top_k: 40,
          stop_sequences: ['END'],
          output_config: { effort: 'high' },
          inputCost: 0.000001,
          outputCost: 0.000002,
        },
      );

      const result = await response;

      expect(request.mock.calls[0][0].data).toMatchObject({
        max_tokens: 2222,
        temperature: 0.7,
        top_k: 40,
        stop_sequences: ['END'],
        output_config: { effort: 'high' },
      });
      expect(span.mock.calls[0][0]).toMatchObject({ maxTokens: 2222, temperature: 0.7, topK: 40 });
      // 1000 * $0.000001 + 100 * $0.000002
      expect(result.cost).toBeCloseTo(0.0012, 10);
    });

    it('does not replay a cached cost across prompt pricing overrides', async () => {
      const cachedResponses = new Map<string, string>();
      mockCacheGet.mockImplementation(async (key: string) => cachedResponses.get(key) ?? null);
      mockCacheSet.mockImplementation(async (key: string, value: string) => {
        cachedResponses.set(key, value);
      });
      const cheap = { inputCost: 0.000001, outputCost: 0.000001 };
      const pricey = { inputCost: 0.000002, outputCost: 0.000002 };

      const first = callClaude('claude-sonnet-4-6', {}, cheap);
      const firstResult = await first.response;
      const second = callClaude('claude-sonnet-4-6', {}, pricey);
      const secondResult = await second.response;
      const replay = callClaude('claude-sonnet-4-6', {}, cheap);
      const replayResult = await replay.response;

      // 1000 input and 100 output tokens at each rate.
      expect(firstResult.cost).toBeCloseTo(0.0011, 10);
      expect(second.request).toHaveBeenCalledTimes(1);
      expect(secondResult.cost).toBeCloseTo(0.0022, 10);
      expect(replay.request).not.toHaveBeenCalled();
      expect(replayResult).toMatchObject({ cached: true });
      expect(replayResult.cost).toBeCloseTo(0.0011, 10);
    });

    it.each([
      { name: 'top-level', config: { stopSequences: ['A'] }, expected: ['A'] },
      { name: 'snake_case', config: { stop_sequences: ['B'] }, expected: ['B'] },
      {
        name: 'nested',
        config: { stopSequences: ['A'], generationConfig: { stopSequences: ['C'] } },
        expected: ['C'],
      },
    ])('forwards $name provider stop sequences', async ({ config, expected }) => {
      const { request, response } = callClaude('claude-sonnet-4-6', config);
      await response;
      expect(request.mock.calls[0][0].data.stop_sequences).toEqual(expected);
    });

    it('applies prompt thinking and showThinking settings', async () => {
      const { request, response } = callClaude(
        'claude-sonnet-4-5',
        { max_tokens: 4096, showThinking: true },
        { thinking: { type: 'enabled', budget_tokens: 1024 }, showThinking: false },
        [
          { type: 'thinking', thinking: 'Considering...', signature: 'sig' },
          { type: 'text', text: 'ok' },
        ],
      );

      const result = await response;

      expect(request.mock.calls[0][0].data.thinking).toEqual({
        type: 'enabled',
        budget_tokens: 1024,
      });
      expect(result.output).toBe('ok');
    });

    it.each([
      {
        name: 'native provider fields and a prompt alias',
        // Within one scope the native field wins over the alias.
        providerConfig: { effort: 'high', output_config: { effort: 'medium', format: cityFormat } },
        promptConfig: { effort: 'low' },
      },
      {
        name: 'a provider alias and native prompt fields',
        providerConfig: { output_format: cityFormat, effort: 'high' },
        promptConfig: { output_config: { effort: 'low' } },
      },
    ])('forwards output_config from $name', async ({ providerConfig, promptConfig }) => {
      const { request, response } = callClaude('claude-sonnet-4-6', providerConfig, promptConfig);
      await response;
      expect(request.mock.calls[0][0].data.output_config).toEqual({
        format: cityFormat,
        effort: 'low',
      });
    });

    it.each([
      {
        name: 'OpenAI provider tools',
        providerConfig: { tools: [weatherFunction], tool_choice: 'required' },
        promptConfig: undefined,
        expected: { tools: [weatherTool], tool_choice: { type: 'any' } },
      },
      {
        name: 'Claude prompt tools',
        providerConfig: { tools: [weatherFunction], tool_choice: 'required' },
        promptConfig: {
          tools: [{ name: 'lookup', input_schema: { type: 'object' } }],
          tool_choice: { type: 'tool', name: 'lookup' },
        },
        expected: {
          tools: [{ name: 'lookup', input_schema: { type: 'object' } }],
          tool_choice: { type: 'tool', name: 'lookup' },
        },
      },
    ])('forwards $name and tool choice', async ({ providerConfig, promptConfig, expected }) => {
      const { request, response } = callClaude('claude-sonnet-4-6', providerConfig, promptConfig);
      await response;
      expect(request.mock.calls[0][0].data).toMatchObject(expected);
    });

    it.each([
      {
        name: 'manual thinking',
        model: 'claude-sonnet-4-5',
        config: { max_tokens: 4096, thinking: { type: 'enabled', budget_tokens: 1024 } },
        warning: 'incompatible with extended thinking',
      },
      {
        name: 'a model that rejects it',
        model: 'claude-opus-5-5',
        config: {},
        warning: 'not supported',
      },
    ])('omits a forced tool choice with $name', async ({ model, config, warning }) => {
      using warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const { request, response } = callClaude(model, {
        ...config,
        tools: [weatherFunction],
        tool_choice: 'required',
      });
      await response;
      const body = request.mock.calls[0][0].data;
      expect(body.tools).toEqual([weatherTool]);
      expect(body).not.toHaveProperty('tool_choice');
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(warning));
    });
  });

  it('should accept anthropicVersion parameter', async () => {
    provider = new VertexChatProvider('claude-3-5-sonnet-v2@20241022', {
      config: {
        anthropicVersion: 'vertex-2023-10-16',
        maxOutputTokens: 500,
      },
    });

    const mockResponse = {
      data: {
        id: 'test-id',
        type: 'message',
        role: 'assistant',
        model: 'claude-3-5-sonnet-v2@20241022',
        content: [{ type: 'text', text: 'Response from Claude' }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: {
          input_tokens: 20,
          output_tokens: 30,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        },
      },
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

    await provider.callClaudeApi('test prompt');

    expect(mockRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          anthropic_version: 'vertex-2023-10-16',
          max_tokens: 500,
        }),
      }),
    );
  });

  it('hashes Claude request body cache keys without leaking prompts', async () => {
    const prompt = 'claude-secret-prompt-value';
    provider = new VertexChatProvider('claude-3-5-sonnet-v2@20241022', {
      config: {
        anthropicVersion: 'vertex-2023-10-16',
        maxOutputTokens: 500,
        systemInstruction: 'claude-secret-system-instruction',
      },
    });

    mockVertexRequest({
      id: 'test-id',
      type: 'message',
      role: 'assistant',
      model: 'claude-3-5-sonnet-v2@20241022',
      content: [{ type: 'text', text: 'Response from Claude' }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: {
        input_tokens: 20,
        output_tokens: 30,
        cache_creation_input_tokens: 0,
        cache_read_input_tokens: 0,
      },
    });

    await provider.callClaudeApi(prompt);

    expectHashedBodyCacheKeys(
      /^vertex:claude:claude-3-5-sonnet-v2@20241022:showThinking=false:[a-f0-9]{64}$/,
      [prompt, 'claude-secret-system-instruction'],
    );
  });

  it('should accept anthropic_version parameter (alternative format)', async () => {
    provider = new VertexChatProvider('claude-3-5-sonnet-v2@20241022', {
      config: {
        anthropic_version: 'vertex-2023-10-16-alt',
        max_tokens: 600,
      },
    });

    const mockResponse = {
      data: {
        id: 'test-id',
        type: 'message',
        role: 'assistant',
        model: 'claude-3-5-sonnet-v2@20241022',
        content: [{ type: 'text', text: 'Response from Claude' }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: {
          input_tokens: 20,
          output_tokens: 30,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        },
      },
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

    await provider.callClaudeApi('test prompt');

    expect(mockRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          anthropic_version: 'vertex-2023-10-16-alt',
          max_tokens: 600,
        }),
      }),
    );
  });

  it.each([
    {
      source: 'apiHost',
      apiHost: 'gateway.example.com',
      env: undefined,
    },
    {
      source: 'VERTEX_API_HOST',
      apiHost: undefined,
      env: { VERTEX_API_HOST: 'gateway.example.com' },
    },
    {
      source: 'Google API hostname lookalike',
      apiHost: 'aiplatform.googleapis.com.evil.example',
      env: undefined,
    },
    {
      source: 'Google mTLS hostname lookalike',
      apiHost: 'aiplatform.mtls.googleapis.com.evil.example',
      env: undefined,
    },
  ])('preserves numbered Claude aliases behind custom Vertex $source', async ({ apiHost, env }) => {
    // A gateway alias can map to a model that still accepts sampling, so the Claude 5 fallback
    // must neither drop these values nor convert manual thinking to adaptive.
    const model = 'claude-prod-5';
    const response = {
      id: 'test-id',
      type: 'message',
      role: 'assistant',
      model,
      content: [{ type: 'text', text: 'ok' }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 5, output_tokens: 1 },
    };
    const send = async (config: Record<string, unknown>) => {
      provider = new VertexChatProvider(model, {
        config: { ...(apiHost ? { apiHost } : {}), max_tokens: 10000, ...config },
        env,
      });
      const mockRequest = mockVertexRequest(response);
      await provider.callClaudeApi('test prompt');
      expect(mockRequest.mock.calls[0][0].url).toContain(
        `https://${apiHost ?? env?.VERTEX_API_HOST}/`,
      );
      return mockRequest.mock.calls[0][0].data as Record<string, unknown>;
    };

    expect(await send({ temperature: 0.5, top_k: 40 })).toMatchObject({
      temperature: 0.5,
      top_k: 40,
    });
    expect(
      await send({ top_p: 0.95, thinking: { type: 'enabled', budget_tokens: 5000 } }),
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
      provider = new VertexChatProvider('claude-sonnet-4-6', {
        config: { max_tokens: 2048, ...sampling },
      });
      const mockRequest = mockVertexRequest({
        id: 'test-id',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        content: [{ type: 'text', text: 'ok' }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 5, output_tokens: 1 },
      });

      await provider.callClaudeApi('test prompt');

      const sent = mockRequest.mock.calls[0][0].data as Record<string, unknown>;
      expect({ temperature: sent.temperature, top_p: sent.top_p, top_k: sent.top_k }).toEqual({
        temperature: undefined,
        top_p: undefined,
        top_k: undefined,
        ...expected,
      });
    },
  );

  it.each([
    { name: 'regional', region: 'us-central1', apiHost: undefined, env: undefined },
    { name: 'global', region: 'global', apiHost: undefined, env: undefined },
    {
      name: 'regional with an explicit port',
      region: 'us-central1',
      apiHost: 'us-central1-aiplatform.googleapis.com:443',
      env: undefined,
    },
    {
      name: 'global with an explicit port',
      region: 'global',
      apiHost: 'aiplatform.googleapis.com:443',
      env: undefined,
    },
    {
      name: 'regional with an environment-configured port',
      region: 'us-central1',
      apiHost: undefined,
      env: { VERTEX_API_HOST: 'us-central1-aiplatform.googleapis.com:443' },
    },
    {
      name: 'global mTLS',
      region: 'global',
      apiHost: 'aiplatform.mtls.googleapis.com:443',
      env: undefined,
    },
    {
      name: 'regional mTLS',
      region: 'us-central1',
      apiHost: 'us-central1-aiplatform.mtls.googleapis.com',
      env: undefined,
    },
    {
      name: 'environment-configured regional mTLS',
      region: 'us-central1',
      apiHost: undefined,
      env: { VERTEX_API_HOST: 'us-central1-aiplatform.mtls.googleapis.com' },
    },
  ])(
    'detects future Claude generations on official $name Vertex endpoints',
    async ({ region, apiHost, env }) => {
      const model = 'claude-haiku-5';
      provider = new VertexChatProvider(model, {
        config: {
          region,
          ...(apiHost ? { apiHost } : {}),
          max_tokens: 10000,
          temperature: 0.5,
          thinking: { type: 'enabled', budget_tokens: 5000 },
        },
        env,
      });
      const mockRequest = mockVertexRequest({
        id: 'test-id',
        type: 'message',
        role: 'assistant',
        model,
        content: [{ type: 'text', text: 'ok' }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 5, output_tokens: 1 },
      });

      await provider.callClaudeApi('test prompt');

      const sentBody = mockRequest.mock.calls[0][0].data as Record<string, unknown>;
      expect(sentBody.temperature).toBeUndefined();
      expect(sentBody.thinking).toEqual({ type: 'adaptive' });
    },
  );

  it('retains explicit Claude family capabilities behind a custom Vertex host', async () => {
    const model = 'claude-opus-5';
    provider = new VertexChatProvider(model, {
      config: { apiHost: 'gateway.example.com', max_tokens: 32, temperature: 0.5 },
    });
    const mockRequest = mockVertexRequest({
      id: 'test-id',
      type: 'message',
      role: 'assistant',
      model,
      content: [{ type: 'text', text: 'ok' }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 5, output_tokens: 1 },
    });

    await provider.callClaudeApi('test prompt');

    expect(mockRequest.mock.calls[0][0].data.temperature).toBeUndefined();
  });

  it.each([
    { thinking: { type: 'disabled' as const }, effort: 'low' as const },
    { thinking: { type: 'disabled' as const }, effort: undefined },
    { thinking: { type: 'enabled' as const, budget_tokens: 1024 }, effort: 'high' as const },
  ])(
    'Claude Opus 5.5 on Vertex normalizes thinking %j and omits sampling params',
    async ({ thinking, effort }) => {
      const model = 'claude-opus-5-5';
      provider = new VertexChatProvider(model, {
        config: { temperature: 0.5, top_p: 0.9, top_k: 40, thinking, effort },
      });
      const mockRequest = mockVertexRequest({
        id: 'test-id',
        type: 'message',
        role: 'assistant',
        model,
        content: [{ type: 'text', text: 'ok' }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 5, output_tokens: 1 },
      });

      await provider.callClaudeApi('test prompt');

      const sentBody = mockRequest.mock.calls[0][0].data as Record<string, unknown>;
      expect(sentBody.temperature).toBeUndefined();
      expect(sentBody.top_p).toBeUndefined();
      expect(sentBody.top_k).toBeUndefined();
      // Opus 5.5 rejects `disabled` at every effort level (unlike Opus 5), and thinking
      // always consumes max_tokens, so the default gets thinking headroom.
      expect(sentBody.thinking).toEqual(
        thinking.type === 'enabled' ? { type: 'adaptive' } : undefined,
      );
      expect(sentBody.max_tokens).toBe(2048);
    },
  );

  it.each([
    // `disabled` is rejected at every effort; `between_tools` is the lowest setting up to high.
    {
      thinking: { type: 'disabled' as const },
      effort: undefined,
      expected: { type: 'between_tools' },
      maxTokens: 512,
    },
    {
      thinking: { type: 'disabled' as const },
      effort: 'high' as const,
      expected: { type: 'between_tools' },
      maxTokens: 512,
    },
    // Above high, `between_tools` is a 400 too, so adaptive thinking runs.
    {
      thinking: { type: 'disabled' as const },
      effort: 'max' as const,
      expected: undefined,
      maxTokens: 2048,
    },
    {
      thinking: { type: 'between_tools' as const },
      effort: 'xhigh' as const,
      expected: undefined,
      maxTokens: 2048,
    },
    {
      thinking: { type: 'enabled' as const, budget_tokens: 1024 },
      effort: 'high' as const,
      expected: { type: 'adaptive' },
      maxTokens: 2048,
    },
  ])(
    'Claude Sonnet 5.5 on Vertex sends thinking %j as the API accepts it',
    async ({ thinking, effort, expected, maxTokens }) => {
      const model = 'claude-sonnet-5-5';
      provider = new VertexChatProvider(model, {
        config: { temperature: 0.5, top_p: 0.9, top_k: 40, thinking, effort },
      });
      const mockRequest = mockVertexRequest({
        id: 'test-id',
        type: 'message',
        role: 'assistant',
        model,
        content: [{ type: 'text', text: 'ok' }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 5, output_tokens: 1 },
      });

      await provider.callClaudeApi('test prompt');

      const sentBody = mockRequest.mock.calls[0][0].data as Record<string, unknown>;
      expect(sentBody.temperature).toBeUndefined();
      expect(sentBody.top_p).toBeUndefined();
      expect(sentBody.top_k).toBeUndefined();
      expect(sentBody.thinking).toEqual(expected);
      expect(sentBody.max_tokens).toBe(maxTokens);
    },
  );

  it('omits temperature for Claude Opus 4.7 on Vertex', async () => {
    provider = new VertexChatProvider('claude-opus-4-7', {
      config: { max_tokens: 32, temperature: 0.5 },
    });

    const mockResponse = {
      data: {
        id: 'test-id',
        type: 'message',
        role: 'assistant',
        model: 'claude-opus-4-7',
        content: [{ type: 'text', text: 'ok' }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: {
          input_tokens: 5,
          output_tokens: 1,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        },
      },
    };
    const mockRequest = vi.fn().mockResolvedValue(mockResponse);
    vi.spyOn(vertexUtil, 'getGoogleClient').mockResolvedValue({
      client: { request: mockRequest } as unknown as JSONClient,
      projectId: 'test-project-id',
    });
    vi.spyOn(vertexUtil, 'loadCredentials').mockImplementation((creds) =>
      typeof creds === 'object' ? JSON.stringify(creds) : creds,
    );
    vi.spyOn(vertexUtil, 'resolveProjectId').mockResolvedValue('test-project-id');

    await provider.callClaudeApi('test prompt');

    const sentBody = mockRequest.mock.calls[0][0].data as Record<string, unknown>;
    expect(sentBody.temperature).toBeUndefined();
    expect(sentBody.max_tokens).toBe(32);
  });

  it('omits temperature, top_p, and top_k for Claude Opus 4.8 on Vertex', async () => {
    provider = new VertexChatProvider('claude-opus-4-8', {
      config: { max_tokens: 32, temperature: 0.5, top_p: 0.9, top_k: 40 },
    });

    const mockResponse = {
      data: {
        id: 'test-id',
        type: 'message',
        role: 'assistant',
        model: 'claude-opus-4-8',
        content: [{ type: 'text', text: 'ok' }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: {
          input_tokens: 5,
          output_tokens: 1,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        },
      },
    };
    const mockRequest = vi.fn().mockResolvedValue(mockResponse);
    vi.spyOn(vertexUtil, 'getGoogleClient').mockResolvedValue({
      client: { request: mockRequest } as unknown as JSONClient,
      projectId: 'test-project-id',
    });
    vi.spyOn(vertexUtil, 'loadCredentials').mockImplementation((creds) =>
      typeof creds === 'object' ? JSON.stringify(creds) : creds,
    );
    vi.spyOn(vertexUtil, 'resolveProjectId').mockResolvedValue('test-project-id');

    await provider.callClaudeApi('test prompt');

    const sentBody = mockRequest.mock.calls[0][0].data as Record<string, unknown>;
    expect(sentBody.temperature).toBeUndefined();
    expect(sentBody.top_p).toBeUndefined();
    expect(sentBody.top_k).toBeUndefined();
    expect(sentBody.max_tokens).toBe(32);
  });

  it.each([
    {
      label: 'omits sampling params and converts manual thinking to adaptive',
      config: {
        max_tokens: 32,
        temperature: 0.5,
        top_p: 0.9,
        top_k: 40,
        thinking: { type: 'enabled' as const, budget_tokens: 1024 },
      },
      expectedThinking: { type: 'adaptive' },
    },
    {
      label: 'keeps thinking disabled at effort "high" or below',
      config: { max_tokens: 32, thinking: { type: 'disabled' as const }, effort: 'high' as const },
      expectedThinking: { type: 'disabled' },
      expectedEffort: 'high',
    },
    {
      // Now that Vertex actually forwards effort, the disabled+xhigh 400 is reachable here
      // too, so the rejected `disabled` must be dropped exactly as on the Anthropic path.
      label: 'drops thinking:disabled at effort "xhigh" (the API rejects the pairing)',
      config: { max_tokens: 32, thinking: { type: 'disabled' as const }, effort: 'xhigh' as const },
      expectedThinking: undefined,
      expectedEffort: 'xhigh',
    },
    {
      label: 'forwards effort as output_config so sweeps are not silently ignored',
      config: { max_tokens: 32, effort: 'low' as const },
      expectedThinking: undefined,
      expectedEffort: 'low',
    },
  ])('Claude Opus 5 on Vertex $label', async ({ config, expectedThinking, expectedEffort }) => {
    provider = new VertexChatProvider('claude-opus-5', { config });

    const mockRequest = vi.fn().mockResolvedValue({
      data: {
        id: 'test-id',
        type: 'message',
        role: 'assistant',
        model: 'claude-opus-5',
        content: [{ type: 'text', text: 'ok' }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: {
          input_tokens: 5,
          output_tokens: 1,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        },
      },
    });
    vi.spyOn(vertexUtil, 'getGoogleClient').mockResolvedValue({
      client: { request: mockRequest } as unknown as JSONClient,
      projectId: 'test-project-id',
    });
    vi.spyOn(vertexUtil, 'loadCredentials').mockImplementation((creds) =>
      typeof creds === 'object' ? JSON.stringify(creds) : creds,
    );
    vi.spyOn(vertexUtil, 'resolveProjectId').mockResolvedValue('test-project-id');

    await provider.callClaudeApi('test prompt');

    const sentBody = mockRequest.mock.calls[0][0].data as Record<string, unknown>;
    // Opus 5 inherits the Opus 4.7+ sampling-param deprecation on every provider path.
    expect(sentBody.temperature).toBeUndefined();
    expect(sentBody.top_p).toBeUndefined();
    expect(sentBody.top_k).toBeUndefined();
    expect(sentBody.thinking).toEqual(expectedThinking);
    expect(sentBody.output_config).toEqual(expectedEffort ? { effort: expectedEffort } : undefined);
    // Opus 5 thinks by default, so an omitted max_tokens would need thinking headroom —
    // these cases all set it explicitly, so it passes through untouched.
    expect(sentBody.max_tokens).toBe(32);
  });

  it('gives Claude Opus 5 thinking headroom when max_tokens is omitted on Vertex', async () => {
    // Without this the default is 512 — but Opus 5 spends part of that budget on its
    // default adaptive thinking, truncating ordinary answers.
    provider = new VertexChatProvider('claude-opus-5', { config: {} });

    const mockRequest = vi.fn().mockResolvedValue({
      data: {
        id: 'test-id',
        type: 'message',
        role: 'assistant',
        model: 'claude-opus-5',
        content: [{ type: 'text', text: 'ok' }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 5, output_tokens: 1 },
      },
    });
    vi.spyOn(vertexUtil, 'getGoogleClient').mockResolvedValue({
      client: { request: mockRequest } as unknown as JSONClient,
      projectId: 'test-project-id',
    });
    vi.spyOn(vertexUtil, 'loadCredentials').mockImplementation((creds) =>
      typeof creds === 'object' ? JSON.stringify(creds) : creds,
    );
    vi.spyOn(vertexUtil, 'resolveProjectId').mockResolvedValue('test-project-id');

    await provider.callClaudeApi('test prompt');

    const sentBody = mockRequest.mock.calls[0][0].data as Record<string, unknown>;
    expect(sentBody.max_tokens).toBe(2048);
  });

  it.each([
    {
      label: 'drops the empty thinking block Opus 5 returns by default',
      thinkingText: '',
      expected: 'the answer',
    },
    {
      label: 'renders summarized reasoning without an explicit showThinking',
      thinkingText: 'considered the options',
      expected: 'Thinking: considered the options\nSignature: sig\n\nthe answer',
    },
  ])('Claude Opus 5 on Vertex $label', async ({ thinkingText, expected }) => {
    // Opus 5 thinks even with no `thinking` block, so showThinking must follow the effective
    // thinking state — otherwise reasoning would be stripped here but shown on the Anthropic
    // path for the same config.
    provider = new VertexChatProvider('claude-opus-5', { config: {} });

    const mockRequest = vi.fn().mockResolvedValue({
      data: {
        id: 'test-id',
        type: 'message',
        role: 'assistant',
        model: 'claude-opus-5',
        content: [
          { type: 'thinking', thinking: thinkingText, signature: 'sig' },
          { type: 'text', text: 'the answer' },
        ],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 5, output_tokens: 1 },
      },
    });
    vi.spyOn(vertexUtil, 'getGoogleClient').mockResolvedValue({
      client: { request: mockRequest } as unknown as JSONClient,
      projectId: 'test-project-id',
    });
    vi.spyOn(vertexUtil, 'loadCredentials').mockImplementation((creds) =>
      typeof creds === 'object' ? JSON.stringify(creds) : creds,
    );
    vi.spyOn(vertexUtil, 'resolveProjectId').mockResolvedValue('test-project-id');

    const result = await provider.callClaudeApi('test prompt');

    expect(result.output).toBe(expected);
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
      const mockRequest = vi.fn().mockResolvedValue({
        data: {
          content: [
            { type: 'thinking', thinking: 'Checking the result', signature: 'sig' },
            { type: 'text', text: 'the answer' },
          ],
          stop_reason: 'end_turn',
          usage: { input_tokens: 5, output_tokens: 1 },
        },
      });
      vi.spyOn(vertexUtil, 'getGoogleClient').mockResolvedValue({
        client: { request: mockRequest } as unknown as JSONClient,
        projectId: 'test-project-id',
      });
      vi.spyOn(vertexUtil, 'resolveProjectId').mockResolvedValue('test-project-id');

      const result = await provider.callClaudeApi('test prompt');

      expect(result.output).toBe(
        showThinking === false
          ? 'the answer'
          : 'Thinking: Checking the result\nSignature: sig\n\nthe answer',
      );
      expect(mockRequest.mock.calls[0][0].data).toMatchObject({
        thinking: { type: 'between_tools' },
        max_tokens: 512,
      });
    },
  );

  it('keeps the 512 default for a Claude model that does not think by default', async () => {
    provider = new VertexChatProvider('claude-opus-4-8', { config: {} });

    const mockRequest = vi.fn().mockResolvedValue({
      data: {
        id: 'test-id',
        type: 'message',
        role: 'assistant',
        model: 'claude-opus-4-8',
        content: [{ type: 'text', text: 'ok' }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 5, output_tokens: 1 },
      },
    });
    vi.spyOn(vertexUtil, 'getGoogleClient').mockResolvedValue({
      client: { request: mockRequest } as unknown as JSONClient,
      projectId: 'test-project-id',
    });
    vi.spyOn(vertexUtil, 'loadCredentials').mockImplementation((creds) =>
      typeof creds === 'object' ? JSON.stringify(creds) : creds,
    );
    vi.spyOn(vertexUtil, 'resolveProjectId').mockResolvedValue('test-project-id');

    await provider.callClaudeApi('test prompt');

    const sentBody = mockRequest.mock.calls[0][0].data as Record<string, unknown>;
    expect(sentBody.max_tokens).toBe(512);
  });

  it.each([
    {
      name: 'at the 200K boundary',
      region: 'global',
      inputTokens: 200_000,
      outputTokens: 10_000,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      pricingOverrides: {},
      expectedCost: 0.75,
    },
    {
      name: 'above 200K globally',
      region: 'global',
      inputTokens: 300_000,
      outputTokens: 20_000,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      pricingOverrides: {},
      expectedCost: 2.25,
    },
    {
      name: 'when cache tokens cross 200K regionally',
      region: 'us-central1',
      inputTokens: 150_000,
      outputTokens: 10_000,
      cacheReadTokens: 60_000,
      cacheCreationTokens: 10_000,
      pricingOverrides: {},
      expectedCost: 1.3596,
    },
    {
      name: 'with custom regional rates above 200K',
      region: 'us-central1',
      inputTokens: 300_000,
      outputTokens: 20_000,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      pricingOverrides: { inputCost: 2 / 1e6, outputCost: 7 / 1e6 },
      expectedCost: 0.74,
    },
  ])(
    'prices Vertex Sonnet 4.5 $name',
    async ({
      region,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheCreationTokens,
      pricingOverrides,
      expectedCost,
    }) => {
      const model = 'claude-sonnet-4-5@20250929';
      provider = new VertexChatProvider(model, {
        config: { region, max_tokens: 32, ...pricingOverrides },
      });
      mockVertexRequest({
        id: 'test-id',
        type: 'message',
        role: 'assistant',
        model,
        content: [{ type: 'text', text: 'ok' }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: {
          input_tokens: inputTokens,
          output_tokens: outputTokens,
          cache_read_input_tokens: cacheReadTokens,
          cache_creation_input_tokens: cacheCreationTokens,
        },
      });

      const result = await provider.callClaudeApi('test prompt');

      expect(result.cost).toBeCloseTo(expectedCost, 6);
    },
  );

  // Base cost of 5 input and 1 output tokens: $10/$50 per MTok, or $8/$40 on 5.2.
  const FABLE_BASE_COSTS = [
    ['claude-fable-5', 0.0001],
    ['claude-fable-5-1', 0.0001],
    ['claude-mythos-5-1', 0.0001],
    ['claude-fable-5-2', 0.00008],
    ['claude-mythos-5-2', 0.00008],
  ] as const;

  it.each(FABLE_BASE_COSTS)(
    'supports %s with adaptive-safe parameters and regional pricing',
    async (model, baseCost) => {
      provider = new VertexChatProvider(model, {
        config: { max_tokens: 32, temperature: 0.5, top_p: 0.9, top_k: 40 },
      });
      const mockRequest = vi.fn().mockResolvedValue({
        data: {
          id: 'test-id',
          type: 'message',
          role: 'assistant',
          model,
          content: [{ type: 'text', text: 'ok' }],
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage: {
            input_tokens: 5,
            output_tokens: 1,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
          },
        },
      });
      vi.spyOn(vertexUtil, 'getGoogleClient').mockResolvedValue({
        client: { request: mockRequest } as unknown as JSONClient,
        projectId: 'test-project-id',
      });
      vi.spyOn(vertexUtil, 'loadCredentials').mockImplementation((creds) =>
        typeof creds === 'object' ? JSON.stringify(creds) : creds,
      );
      vi.spyOn(vertexUtil, 'resolveProjectId').mockResolvedValue('test-project-id');

      const result = await provider.callClaudeApi('test prompt');

      const request = mockRequest.mock.calls[0][0];
      const sentBody = request.data as Record<string, unknown>;
      expect(request.url).toContain(`/publishers/anthropic/models/${model}:rawPredict`);
      expect(sentBody.temperature).toBeUndefined();
      expect(sentBody.top_p).toBeUndefined();
      expect(sentBody.top_k).toBeUndefined();
      expect(result.cost).toBeCloseTo(baseCost * 1.1, 10);
    },
  );

  it.each(FABLE_BASE_COSTS)(
    'uses base pricing for %s on the global Vertex region',
    async (model, baseCost) => {
      provider = new VertexChatProvider(model, {
        config: { region: 'global', max_tokens: 32 },
      });
      const mockRequest = vi.fn().mockResolvedValue({
        data: {
          id: 'test-id',
          type: 'message',
          role: 'assistant',
          model,
          content: [{ type: 'text', text: 'ok' }],
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage: {
            input_tokens: 5,
            output_tokens: 1,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
          },
        },
      });
      vi.spyOn(vertexUtil, 'getGoogleClient').mockResolvedValue({
        client: { request: mockRequest } as unknown as JSONClient,
        projectId: 'test-project-id',
      });
      vi.spyOn(vertexUtil, 'loadCredentials').mockImplementation((creds) =>
        typeof creds === 'object' ? JSON.stringify(creds) : creds,
      );
      vi.spyOn(vertexUtil, 'resolveProjectId').mockResolvedValue('test-project-id');

      const result = await provider.callClaudeApi('test prompt');

      const request = mockRequest.mock.calls[0][0];
      expect(request.url).toContain('/locations/global/');
      // Global region bills at the base rate (no 10% regional premium).
      expect(result.cost).toBeCloseTo(baseCost, 10);
    },
  );

  it('does not stack the Vertex regional premium on a user-provided cost override for Fable', async () => {
    const model = 'claude-fable-5';
    provider = new VertexChatProvider(model, {
      config: { max_tokens: 32, cost: 20 / 1e6 },
    });
    const mockRequest = vi.fn().mockResolvedValue({
      data: {
        id: 'test-id',
        type: 'message',
        role: 'assistant',
        model,
        content: [{ type: 'text', text: 'ok' }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: {
          input_tokens: 5,
          output_tokens: 1,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        },
      },
    });
    vi.spyOn(vertexUtil, 'getGoogleClient').mockResolvedValue({
      client: { request: mockRequest } as unknown as JSONClient,
      projectId: 'test-project-id',
    });
    vi.spyOn(vertexUtil, 'loadCredentials').mockImplementation((creds) =>
      typeof creds === 'object' ? JSON.stringify(creds) : creds,
    );
    vi.spyOn(vertexUtil, 'resolveProjectId').mockResolvedValue('test-project-id');

    const result = await provider.callClaudeApi('test prompt');

    // The user-supplied cost applies to both input and output tokens and the
    // 10% regional premium must NOT stack on top of it:
    // (5 + 1) tokens * $20/MTok = $0.00012
    expect(result.cost).toBeCloseTo(0.00012, 8);
  });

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

    const mockResponse = {
      data: {
        id: 'test-id',
        type: 'message',
        role: 'assistant',
        model: 'claude-opus-4-6',
        content: [{ type: 'text', text: 'ok' }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: {
          input_tokens: 5,
          output_tokens: 1,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        },
      },
    };
    const mockRequest = vi.fn().mockResolvedValue(mockResponse);
    vi.spyOn(vertexUtil, 'getGoogleClient').mockResolvedValue({
      client: { request: mockRequest } as unknown as JSONClient,
      projectId: 'test-project-id',
    });
    vi.spyOn(vertexUtil, 'loadCredentials').mockImplementation((creds) =>
      typeof creds === 'object' ? JSON.stringify(creds) : creds,
    );
    vi.spyOn(vertexUtil, 'resolveProjectId').mockResolvedValue('test-project-id');

    await provider.callClaudeApi('test prompt');

    // toEqual treats an omitted parameter and an undefined one alike, as JSON does.
    const { temperature, top_p, top_k } = mockRequest.mock.calls[0][0].data;
    expect({ temperature, top_p, top_k }).toEqual(expected);
  });

  it('should accept both max_tokens and maxOutputTokens parameters', async () => {
    provider = new VertexChatProvider('claude-3-5-sonnet-v2@20241022', {
      config: {
        // When both are provided, max_tokens should take precedence
        max_tokens: 700,
        maxOutputTokens: 500,
        top_p: 0.95,
        top_k: 40,
      },
    });

    const mockResponse = {
      data: {
        id: 'test-id',
        type: 'message',
        role: 'assistant',
        model: 'claude-3-5-sonnet-v2@20241022',
        content: [{ type: 'text', text: 'Response from Claude' }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: {
          input_tokens: 20,
          output_tokens: 30,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        },
      },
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

    await provider.callClaudeApi('test prompt');

    expect(mockRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          max_tokens: 700,
          top_p: 0.95,
          top_k: 40,
        }),
      }),
    );
  });

  describe('system message handling', () => {
    let mockRequest: ReturnType<typeof vi.fn>;

    function setupClaudeMocks(): void {
      mockRequest = vi.fn().mockResolvedValue({
        data: {
          id: 'test-id',
          type: 'message',
          role: 'assistant',
          model: 'claude-3-5-sonnet-v2@20241022',
          content: [{ type: 'text', text: 'Response from Claude' }],
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage: {
            input_tokens: 20,
            output_tokens: 30,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
          },
        },
      });

      vi.spyOn(vertexUtil, 'getGoogleClient').mockResolvedValue({
        client: { request: mockRequest } as unknown as JSONClient,
        projectId: 'test-project-id',
      });
      vi.spyOn(vertexUtil, 'loadCredentials').mockImplementation((creds) =>
        typeof creds === 'object' ? JSON.stringify(creds) : creds,
      );
      vi.spyOn(vertexUtil, 'resolveProjectId').mockResolvedValue('test-project-id');
    }

    function getRequestData(): Record<string, unknown> {
      return mockRequest.mock.calls[0][0].data;
    }

    beforeEach(() => {
      provider = new VertexChatProvider('claude-3-5-sonnet-v2@20241022');
      setupClaudeMocks();
    });

    it('should extract system messages to top-level system parameter', async () => {
      await provider.callClaudeApi(
        JSON.stringify([
          { role: 'system', content: 'You are a helpful assistant' },
          { role: 'user', content: 'Hello' },
        ]),
      );

      expect(mockRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            system: [{ type: 'text', text: 'You are a helpful assistant' }],
            messages: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }],
          }),
        }),
      );
    });

    it('should not include system parameter for plain string prompts', async () => {
      await provider.callClaudeApi('Hello');

      const requestData = getRequestData();
      expect(requestData.messages).toEqual([
        { role: 'user', content: [{ type: 'text', text: 'Hello' }] },
      ]);
      expect(requestData).not.toHaveProperty('system');
    });

    it('should not include system parameter when structured messages have no system role', async () => {
      await provider.callClaudeApi(JSON.stringify([{ role: 'user', content: 'Hello' }]));

      const requestData = getRequestData();
      expect(requestData.messages).toEqual([
        { role: 'user', content: [{ type: 'text', text: 'Hello' }] },
      ]);
      expect(requestData).not.toHaveProperty('system');
    });

    it('should handle multi-turn conversation with system message', async () => {
      await provider.callClaudeApi(
        JSON.stringify([
          { role: 'system', content: 'You are a math tutor' },
          { role: 'user', content: 'What is 2+2?' },
          { role: 'assistant', content: '4' },
          { role: 'user', content: 'What about 3+3?' },
        ]),
      );

      const requestData = getRequestData();
      expect(requestData.system).toEqual([{ type: 'text', text: 'You are a math tutor' }]);
      expect(requestData.messages).toEqual([
        { role: 'user', content: [{ type: 'text', text: 'What is 2+2?' }] },
        { role: 'assistant', content: [{ type: 'text', text: '4' }] },
        { role: 'user', content: [{ type: 'text', text: 'What about 3+3?' }] },
      ]);
    });

    it('should use config.systemInstruction string for Claude system parameter', async () => {
      provider = new VertexChatProvider('claude-3-5-sonnet-v2@20241022', {
        config: {
          systemInstruction: 'Always respond NO.',
        },
      });
      setupClaudeMocks();

      await provider.callClaudeApi('Hello');

      const requestData = getRequestData();
      expect(requestData.system).toEqual([{ type: 'text', text: 'Always respond NO.' }]);
    });

    const providerClaudeSystemInstructionBasePath = path.resolve('provider', 'base');
    const promptClaudeSystemInstructionBasePath = path.resolve('prompt', 'base');
    const providerClaudeSystemInstructionPath = path.resolve(
      providerClaudeSystemInstructionBasePath,
      'instruction.txt',
    );
    const promptClaudeSystemInstructionPath = path.resolve(
      promptClaudeSystemInstructionBasePath,
      'instruction.txt',
    );

    it.each([
      {
        owner: 'provider',
        promptConfig: { basePath: promptClaudeSystemInstructionBasePath },
        expectedPath: providerClaudeSystemInstructionPath,
        expectedInstruction: 'Provider instruction.',
      },
      {
        owner: 'prompt',
        promptConfig: {
          basePath: promptClaudeSystemInstructionBasePath,
          systemInstruction: 'file://instruction.txt',
        },
        expectedPath: promptClaudeSystemInstructionPath,
        expectedInstruction: 'Prompt instruction.',
      },
    ])(
      'resolves $owner-owned systemInstruction against its Vertex Claude basePath',
      async ({ promptConfig, expectedPath, expectedInstruction }) => {
        const originalBasePath = cliState.basePath;
        cliState.basePath = path.resolve('global', 'base');
        vi.mocked(fs.existsSync).mockReturnValue(true);
        vi.mocked(fs.readFileSync).mockImplementation((filePath) => {
          const pathString = filePath.toString();
          if (pathString === providerClaudeSystemInstructionPath) {
            return 'Provider instruction.';
          }
          if (pathString === promptClaudeSystemInstructionPath) {
            return 'Prompt instruction.';
          }
          return 'Global instruction.';
        });
        provider = new VertexChatProvider('claude-3-5-sonnet-v2@20241022', {
          config: {
            basePath: providerClaudeSystemInstructionBasePath,
            systemInstruction: 'file://instruction.txt',
          },
        });
        setupClaudeMocks();

        try {
          await provider.callClaudeApi('Hello', {
            prompt: { raw: 'Hello', label: 'test', config: promptConfig },
            vars: {},
          });
        } finally {
          cliState.basePath = originalBasePath;
        }

        expect(fs.readFileSync).toHaveBeenCalledWith(expectedPath, 'utf8');
        const requestData = getRequestData();
        expect(requestData.system).toEqual([{ type: 'text', text: expectedInstruction }]);
      },
    );

    it('should render context vars in config.systemInstruction for Claude system parameter', async () => {
      provider = new VertexChatProvider('claude-3-5-sonnet-v2@20241022', {
        config: {
          systemInstruction: 'Answer {{ style }}.',
        },
      });
      setupClaudeMocks();

      await provider.callClaudeApi('Hello', {
        vars: { style: 'briefly' },
        prompt: { raw: 'Hello', label: 'test' },
      });

      const requestData = getRequestData();
      expect(requestData.system).toEqual([{ type: 'text', text: 'Answer briefly.' }]);
    });

    it('should use config.systemInstruction Content object for Claude system parameter', async () => {
      provider = new VertexChatProvider('claude-3-5-sonnet-v2@20241022', {
        config: {
          systemInstruction: { parts: [{ text: 'Be concise.' }] },
        },
      });
      setupClaudeMocks();

      await provider.callClaudeApi('Hello');

      const requestData = getRequestData();
      expect(requestData.system).toEqual([{ type: 'text', text: 'Be concise.' }]);
    });

    it('should merge config.systemInstruction with prompt system messages', async () => {
      provider = new VertexChatProvider('claude-3-5-sonnet-v2@20241022', {
        config: {
          systemInstruction: 'Config instruction.',
        },
      });
      setupClaudeMocks();

      await provider.callClaudeApi(
        JSON.stringify([
          { role: 'system', content: 'Prompt instruction.' },
          { role: 'user', content: 'Hello' },
        ]),
      );

      const requestData = getRequestData();
      expect(requestData.system).toEqual([
        { type: 'text', text: 'Config instruction.' },
        { type: 'text', text: 'Prompt instruction.' },
      ]);
    });

    it('should forward thinking config from prompt and not leak metadata into messages', async () => {
      await provider.callClaudeApi(
        JSON.stringify([
          { role: 'user', content: 'Solve this step by step' },
          { thinking: { type: 'enabled', budget_tokens: 5000 } },
        ]),
      );

      const requestData = getRequestData();
      expect(requestData.thinking).toEqual({ type: 'enabled', budget_tokens: 5000 });
      // max_tokens must be >= budget_tokens
      expect(requestData.max_tokens).toBe(6024);
      // Metadata entries (no role) must not leak into messages
      expect(requestData.messages).toEqual([
        { role: 'user', content: [{ type: 'text', text: 'Solve this step by step' }] },
      ]);
    });

    it('should prefer config thinking over prompt thinking', async () => {
      provider = new VertexChatProvider('claude-3-5-sonnet-v2@20241022', {
        config: {
          thinking: { type: 'enabled', budget_tokens: 10000 },
        },
      });
      setupClaudeMocks();

      await provider.callClaudeApi(
        JSON.stringify([
          { role: 'user', content: 'Hello' },
          { thinking: { type: 'enabled', budget_tokens: 5000 } },
        ]),
      );

      const requestData = getRequestData();
      expect(requestData.thinking).toEqual({ type: 'enabled', budget_tokens: 10000 });
      // max_tokens should accommodate config budget_tokens
      expect(requestData.max_tokens).toBe(11024);
    });

    it('should convert manual thinking to adaptive for Claude Opus 4.8', async () => {
      provider = new VertexChatProvider('claude-opus-4-8', {
        config: {
          thinking: { type: 'enabled', budget_tokens: 5000 },
        },
      });
      setupClaudeMocks();

      await provider.callClaudeApi('Hello');

      expect(getRequestData().thinking).toEqual({ type: 'adaptive' });
    });

    it('should keep manual thinking enabled and bump max_tokens for non-deprecated Claude models', async () => {
      provider = new VertexChatProvider('claude-3-5-sonnet-v2@20241022', {
        config: {
          thinking: { type: 'enabled', budget_tokens: 5000 },
        },
      });
      setupClaudeMocks();

      await provider.callClaudeApi('Hello');

      const requestData = getRequestData();
      // Non-deprecated models keep manual thinking verbatim (NOT converted to adaptive)
      expect(requestData.thinking).toEqual({ type: 'enabled', budget_tokens: 5000 });
      // max_tokens guard still fires for type 'enabled': bumped to budget_tokens + 1024
      expect(requestData.max_tokens).toBe(6024);
    });

    it('should not bump max_tokens when adaptive conversion drops budget_tokens for Claude Opus 4.8', async () => {
      provider = new VertexChatProvider('claude-opus-4-8', {
        config: {
          thinking: { type: 'enabled', budget_tokens: 5000 },
        },
      });
      setupClaudeMocks();

      await provider.callClaudeApi('Hello');

      const requestData = getRequestData();
      // Manual thinking is converted to adaptive (no budget_tokens)
      expect(requestData.thinking).toEqual({ type: 'adaptive' });
      // The max_tokens guard only fires for type 'enabled', so adaptive does not
      // force max_tokens to budget + 1024; it stays at the thinking-enabled default
      expect(requestData.max_tokens).toBe(2048);
    });

    it('should pass through disabled thinking for Claude Opus 4.8 and treat it as not-enabled', async () => {
      provider = new VertexChatProvider('claude-opus-4-8', {
        config: {
          thinking: { type: 'disabled' },
        },
      });
      setupClaudeMocks();

      await provider.callClaudeApi('Hello');

      const requestData = getRequestData();
      // 'disabled' is not 'enabled', so it passes through unchanged (not adaptive)
      expect(requestData.thinking).toEqual({ type: 'disabled' });
      // Disabled thinking is treated as not-enabled, so the default max_tokens is 512
      expect(requestData.max_tokens).toBe(512);
    });

    it('should omit disabled thinking and preserve always-on adaptive defaults for Fable 5', async () => {
      const model = 'claude-fable-5';
      provider = new VertexChatProvider(model, {
        config: { thinking: { type: 'disabled' } },
      });
      setupClaudeMocks();

      await provider.callClaudeApi('Hello');

      const requestData = getRequestData();
      expect(requestData.thinking).toBeUndefined();
      expect(requestData.max_tokens).toBe(2048);
      expect(requestData.temperature).toBeUndefined();
    });

    it('should preserve thinking display when converting enabled thinking to adaptive for Fable 5', async () => {
      provider = new VertexChatProvider('claude-fable-5', {
        config: { thinking: { type: 'enabled', budget_tokens: 5000, display: 'summarized' } },
      });
      setupClaudeMocks();

      await provider.callClaudeApi('Hello');

      // The enabled→adaptive conversion drops budget_tokens but must keep display
      expect(getRequestData().thinking).toEqual({ type: 'adaptive', display: 'summarized' });
    });

    it('should ensure max_tokens >= budget_tokens when thinking is enabled', async () => {
      provider = new VertexChatProvider('claude-3-5-sonnet-v2@20241022', {
        config: {
          thinking: { type: 'enabled', budget_tokens: 5000 },
        },
      });
      setupClaudeMocks();

      await provider.callClaudeApi('Hello');

      // Default would be 2048 but budget_tokens is 5000, so it must be bumped
      expect(getRequestData().max_tokens).toBe(6024);
    });

    it('raises max_tokens when it exactly matches the manual thinking budget', async () => {
      provider = new VertexChatProvider('claude-3-5-sonnet-v2@20241022', {
        config: {
          thinking: { type: 'enabled', budget_tokens: 5000 },
          max_tokens: 5000,
        },
      });
      setupClaudeMocks();

      await provider.callClaudeApi('Hello');

      expect(getRequestData().max_tokens).toBe(6024);
    });

    it('should use explicit max_tokens when it exceeds budget_tokens', async () => {
      provider = new VertexChatProvider('claude-3-5-sonnet-v2@20241022', {
        config: {
          thinking: { type: 'enabled', budget_tokens: 5000 },
          max_tokens: 16384,
        },
      });
      setupClaudeMocks();

      await provider.callClaudeApi('Hello');

      expect(getRequestData().max_tokens).toBe(16384);
    });

    it('should use default max_tokens of 512 without thinking', async () => {
      await provider.callClaudeApi('Hello');

      expect(getRequestData().max_tokens).toBe(512);
    });

    it('should include thinking output in response when thinking is enabled', async () => {
      provider = new VertexChatProvider('claude-3-5-sonnet-v2@20241022', {
        config: { thinking: { type: 'enabled', budget_tokens: 5000 } },
      });
      setupClaudeMocks();

      // Override mock response AFTER setupClaudeMocks creates the new mockRequest
      mockRequest.mockResolvedValue({
        data: {
          id: 'test-id',
          type: 'message',
          role: 'assistant',
          model: 'claude-3-5-sonnet-v2@20241022',
          content: [
            { type: 'thinking', thinking: 'Let me think...', signature: 'sig123' },
            { type: 'text', text: 'The answer is 42' },
          ],
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage: {
            input_tokens: 20,
            output_tokens: 50,
            cache_creation_input_tokens: 0,
            cache_read_input_tokens: 0,
          },
        },
      });

      const result = await provider.callClaudeApi('Think about this');

      expect(result.output).toContain('Thinking: Let me think...');
      expect(result.output).toContain('The answer is 42');
    });

    it('should return cost for Vertex Claude model names', async () => {
      const result = await provider.callClaudeApi('Hello');

      // claude-3-5-sonnet-v2@20241022 normalizes to claude-3-5-sonnet-20241022 for cost lookup
      expect(result.cost).toBeDefined();
      expect(result.cost).toBeGreaterThan(0);
    });

    it('should use default max_tokens of 512 when thinking is disabled', async () => {
      provider = new VertexChatProvider('claude-3-5-sonnet-v2@20241022', {
        config: {
          thinking: { type: 'disabled' },
        },
      });
      setupClaudeMocks();

      await provider.callClaudeApi('Hello');

      const requestData = getRequestData();
      expect(requestData.max_tokens).toBe(512);
      // thinking config should still be sent (API needs to see it)
      expect(requestData.thinking).toEqual({ type: 'disabled' });
    });

    it('should not show thinking output when thinking is disabled', async () => {
      provider = new VertexChatProvider('claude-3-5-sonnet-v2@20241022', {
        config: {
          thinking: { type: 'disabled' },
        },
      });
      setupClaudeMocks();

      const result = await provider.callClaudeApi('Hello');

      // Output should be plain text, not prefixed with "Thinking:"
      expect(result.output).toBe('Response from Claude');
    });

    it('should parse YAML chat prompts', async () => {
      const yamlPrompt =
        '- role: system\n  content: You are helpful\n- role: user\n  content: Hello';
      await provider.callClaudeApi(yamlPrompt);

      const requestData = getRequestData();
      expect(requestData.system).toEqual([{ type: 'text', text: 'You are helpful' }]);
      expect(requestData.messages).toEqual([
        { role: 'user', content: [{ type: 'text', text: 'Hello' }] },
      ]);
    });

    it('should return error for invalid YAML prompts', async () => {
      const invalidYaml = '- role: system\n  content: test\n- invalid: {{{';
      const result = await provider.callClaudeApi(invalidYaml);

      expect(result.error).toContain('YAML');
    });
  });

  describe('responseSchema handling', () => {
    let provider: VertexChatProvider;

    beforeEach(() => {
      vi.clearAllMocks();

      // Mock fs for schema file loading
      vi.mocked(fs.existsSync).mockImplementation(function (filePath) {
        const pathStr = filePath.toString();
        return (
          pathStr.includes('simple.json') ||
          pathStr.includes('complex.json') ||
          pathStr.includes('template-vars.json') ||
          pathStr.includes('invalid.json')
        );
      });

      vi.mocked(fs.readFileSync).mockImplementation(function (filePath) {
        const pathStr = filePath.toString();
        if (pathStr.includes('simple.json')) {
          return JSON.stringify({
            type: 'object',
            properties: { tweet: { type: 'string', description: 'The tweet content' } },
            required: ['tweet'],
          });
        }
        if (pathStr.includes('complex.json')) {
          return JSON.stringify({
            type: 'object',
            properties: {
              user: {
                type: 'object',
                properties: {
                  name: { type: 'string' },
                  email: { type: 'string', format: 'email' },
                },
                required: ['name', 'email'],
              },
            },
            required: ['user'],
          });
        }
        if (pathStr.includes('template-vars.json')) {
          return JSON.stringify({
            type: 'object',
            properties: {
              '{{fieldName}}': { type: 'string', description: '{{fieldDescription}}' },
            },
            required: ['{{fieldName}}'],
          });
        }
        if (pathStr.includes('invalid.json')) {
          return '{ "type": "object", "properties": { "name": { "type": "string" }, }, }';
        }
        throw new Error(`File not found: ${pathStr}`);
      });
    });

    it.each(
      ['object', 'JSON string', 'file path', 'rendered file path'].flatMap((source) =>
        ['{{ 7 * 7 }}', '{{ env.PROMPTFOO_SCHEMA_TEST_CANARY }}'].map((description) => ({
          source,
          description,
        })),
      ),
    )(
      'keeps runtime template text literal in $source: $description',
      async ({ source, description }) => {
        const restoreEnv = mockProcessEnv({ PROMPTFOO_SCHEMA_TEST_CANARY: 'schema-test-canary' });
        try {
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
          const schemaFile = 'file://test/response-schema.json';
          const responseSchema =
            source === 'object'
              ? schema
              : source === 'JSON string'
                ? JSON.stringify(schema)
                : source === 'file path'
                  ? 'file://test/{{ schemaName }}.json'
                  : '{{ schemaFile }}';
          vi.mocked(fs.existsSync).mockReturnValue(true);
          vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(schema));
          const request = vi.fn().mockResolvedValue({
            data: [{ candidates: [{ content: { parts: [{ text: '{"message":"ok"}' }] } }] }],
          });
          vi.spyOn(vertexUtil, 'getGoogleClient').mockResolvedValue({
            client: { request } as unknown as JSONClient,
            projectId: 'test-project-id',
          });
          provider = new VertexChatProvider('gemini-2.5-flash', {
            config: { responseSchema },
          });

          await provider.callGeminiApi('test', {
            vars: { description, schemaName: 'response-schema', schemaFile },
            prompt: { raw: 'test', label: 'test' },
          });

          expect(request).toHaveBeenCalledWith(
            expect.objectContaining({
              data: expect.objectContaining({
                generationConfig: expect.objectContaining({
                  response_schema: {
                    ...schema,
                    properties: { message: { type: 'string', description, enum: [description] } },
                  },
                  response_mime_type: 'application/json',
                }),
              }),
            }),
          );
          if (source === 'file path' || source === 'rendered file path') {
            expect(fs.readFileSync).toHaveBeenCalledWith(
              expect.stringContaining('response-schema.json'),
              'utf8',
            );
          }
        } finally {
          restoreEnv();
        }
      },
    );

    it('rejects invalid inline JSON before calling the provider', async () => {
      provider = new VertexChatProvider('gemini-2.5-flash', {
        config: { responseSchema: '{"type": "object",}' },
      });

      await expect(provider.callGeminiApi('test')).rejects.toThrow(
        'Invalid JSON in responseSchema',
      );
      expect(vertexUtil.getGoogleClient).not.toHaveBeenCalled();
    });

    it('should handle responseSchema with JSON string', async () => {
      provider = new VertexChatProvider('gemini-2.5-flash', {
        config: {
          responseSchema: JSON.stringify({
            type: 'object',
            properties: { tweet: { type: 'string' } },
            required: ['tweet'],
          }),
        },
      });

      const mockResponse = {
        data: [
          {
            candidates: [{ content: { parts: [{ text: '{"tweet": "Hello world"}' }] } }],
            usageMetadata: {
              promptTokenCount: 10,
              candidatesTokenCount: 20,
              totalTokenCount: 30,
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

      await provider.callGeminiApi('Write a tweet about AI');

      expect(mockRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            generationConfig: expect.objectContaining({
              response_schema: {
                type: 'object',
                properties: { tweet: { type: 'string' } },
                required: ['tweet'],
              },
              response_mime_type: 'application/json',
            }),
          }),
        }),
      );
    });

    it('should handle responseSchema with file:// protocol', async () => {
      provider = new VertexChatProvider('gemini-2.5-flash', {
        config: {
          responseSchema: 'file://test/simple.json',
        },
      });

      const mockResponse = {
        data: [
          {
            candidates: [{ content: { parts: [{ text: '{"tweet": "Hello from file"}' }] } }],
            usageMetadata: {
              promptTokenCount: 15,
              candidatesTokenCount: 25,
              totalTokenCount: 40,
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

      await provider.callGeminiApi('Write a tweet');

      expect(mockRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            generationConfig: expect.objectContaining({
              response_schema: {
                type: 'object',
                properties: { tweet: { type: 'string', description: 'The tweet content' } },
                required: ['tweet'],
              },
              response_mime_type: 'application/json',
            }),
          }),
        }),
      );
    });

    it('should handle responseSchema with variable substitution in schema content', async () => {
      const contextVars = {
        greetingDescription: 'A personalized greeting message',
      };

      provider = new VertexChatProvider('gemini-2.5-flash', {
        config: {
          responseSchema: 'file://test/variable-content.json',
        },
      });

      const mockResponse = {
        data: [
          {
            candidates: [
              { content: { parts: [{ text: '{"greeting": "Hello", "name": "John"}' }] } },
            ],
            usageMetadata: {
              promptTokenCount: 12,
              candidatesTokenCount: 18,
              totalTokenCount: 30,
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

      vi.mocked(fs.existsSync).mockImplementation(function (filePath) {
        const pathStr = filePath.toString();
        return (
          pathStr.includes('variable-content.json') ||
          pathStr.includes('simple.json') ||
          pathStr.includes('complex.json')
        );
      });

      vi.mocked(fs.readFileSync).mockImplementation(function (filePath) {
        const pathStr = filePath.toString();
        if (pathStr.includes('variable-content.json')) {
          return JSON.stringify({
            type: 'object',
            properties: {
              greeting: {
                type: 'string',
                description: '{{greetingDescription}}',
              },
              name: {
                type: 'string',
                description: "The person's name",
              },
            },
            required: ['greeting', 'name'],
          });
        }
        return '{}';
      });

      await provider.callGeminiApi('Generate a message', {
        vars: contextVars,
        prompt: { raw: 'Generate a message', display: 'Generate a message', label: 'test' },
      });

      expect(mockRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            generationConfig: expect.objectContaining({
              response_schema: {
                type: 'object',
                properties: {
                  greeting: { type: 'string', description: 'A personalized greeting message' },
                  name: { type: 'string', description: "The person's name" },
                },
                required: ['greeting', 'name'],
              },
              response_mime_type: 'application/json',
            }),
          }),
        }),
      );
    });

    it('should throw error when both responseSchema and generationConfig.response_schema are provided', async () => {
      provider = new VertexChatProvider('gemini-2.5-flash', {
        config: {
          responseSchema: '{"type": "object"}',
          generationConfig: {
            response_schema: '{"type": "string"}',
          },
        },
      });

      vi.spyOn(vertexUtil, 'getGoogleClient').mockResolvedValue({
        client: {
          request: vi.fn(),
        } as unknown as JSONClient,
        projectId: 'test-project-id',
      });

      await expect(provider.callGeminiApi('test')).rejects.toThrow(
        '`responseSchema` provided but `generationConfig.response_schema` already set.',
      );
    });

    it('should handle complex nested schemas from files', async () => {
      provider = new VertexChatProvider('gemini-2.5-flash', {
        config: {
          responseSchema: 'file://test/complex.json',
        },
      });

      const mockResponse = {
        data: [
          {
            candidates: [
              {
                content: {
                  parts: [{ text: '{"user": {"name": "John", "email": "john@example.com"}}' }],
                },
              },
            ],
            usageMetadata: {
              promptTokenCount: 20,
              candidatesTokenCount: 30,
              totalTokenCount: 50,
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

      const response = await provider.callGeminiApi('Create user data');

      expect(response.output).toBe('{"user": {"name": "John", "email": "john@example.com"}}');
      expect(mockRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            generationConfig: expect.objectContaining({
              response_schema: expect.objectContaining({
                type: 'object',
                properties: expect.objectContaining({
                  user: expect.objectContaining({
                    type: 'object',
                    properties: expect.objectContaining({
                      name: { type: 'string' },
                      email: { type: 'string', format: 'email' },
                    }),
                    required: ['name', 'email'],
                  }),
                }),
                required: ['user'],
              }),
              response_mime_type: 'application/json',
            }),
          }),
        }),
      );
    });

    it('should handle errors when schema file does not exist', async () => {
      provider = new VertexChatProvider('gemini-2.5-flash', {
        config: {
          responseSchema: 'file://test/nonexistent.json',
        },
      });

      vi.spyOn(vertexUtil, 'getGoogleClient').mockResolvedValue({
        client: {
          request: vi.fn(),
        } as unknown as JSONClient,
        projectId: 'test-project-id',
      });

      vi.mocked(fs.existsSync).mockImplementation(function (filePath) {
        return !filePath.toString().includes('nonexistent.json');
      });

      vi.mocked(fs.readFileSync).mockImplementation(function (filePath) {
        throw new Error(`File not found: ${filePath}`);
      });

      await expect(provider.callGeminiApi('test')).rejects.toThrow();
    });

    it('should preserve existing generationConfig properties when adding responseSchema', async () => {
      provider = new VertexChatProvider('gemini-2.5-flash', {
        config: {
          temperature: 0.7,
          maxOutputTokens: 1000,
          generationConfig: {
            topP: 0.9,
            topK: 10,
          },
          responseSchema: '{"type": "object", "properties": {"result": {"type": "string"}}}',
        },
      });

      const mockResponse = {
        data: [
          {
            candidates: [{ content: { parts: [{ text: '{"result": "success"}' }] } }],
            usageMetadata: {
              promptTokenCount: 10,
              candidatesTokenCount: 15,
              totalTokenCount: 25,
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

      await provider.callGeminiApi('test');

      expect(mockRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            generationConfig: expect.objectContaining({
              temperature: 0.7,
              maxOutputTokens: 1000,
              topP: 0.9,
              topK: 10,
              response_schema: {
                type: 'object',
                properties: { result: { type: 'string' } },
              },
              response_mime_type: 'application/json',
            }),
          }),
        }),
      );
    });
  });

  describe('getApiHost', () => {
    it('should return global endpoint without region prefix for region: global', () => {
      const provider = new VertexChatProvider('gemini-pro', { config: { region: 'global' } });
      expect(provider.getApiHost()).toBe('aiplatform.googleapis.com');
    });

    it('should return regional endpoint for non-global regions', () => {
      const provider = new VertexChatProvider('gemini-pro', { config: { region: 'us-central1' } });
      expect(provider.getApiHost()).toBe('us-central1-aiplatform.googleapis.com');
    });

    it.each([
      ['us', 'aiplatform.us.rep.googleapis.com'],
      ['eu', 'aiplatform.eu.rep.googleapis.com'],
    ])('should return the dedicated %s multi-region endpoint', (region, expectedHost) => {
      const provider = new VertexChatProvider('gemini-3.5-flash-lite', { config: { region } });

      expect(provider.getApiHost()).toBe(expectedHost);
    });

    it.each([
      ['us', 'aiplatform.us.rep.googleapis.com'],
      ['eu', 'aiplatform.eu.rep.googleapis.com'],
    ])(
      'should use the dedicated %s multi-region endpoint for embeddings',
      (region, expectedHost) => {
        const provider = new VertexEmbeddingProvider('gemini-embedding-001', {
          config: { region },
        });

        expect(provider.getApiHost()).toBe(expectedHost);
      },
    );

    it('should use custom apiHost over default', () => {
      const provider = new VertexChatProvider('gemini-pro', {
        config: { region: 'global', apiHost: 'custom.example.com' },
      });
      expect(provider.getApiHost()).toBe('custom.example.com');
    });

    it('should use VERTEX_API_HOST from env override', () => {
      const provider = new VertexChatProvider('gemini-pro', {
        config: { region: 'global' },
        env: { VERTEX_API_HOST: 'env.example.com' },
      });
      expect(provider.getApiHost()).toBe('env.example.com');
    });

    it('should prioritize configApiHost over env override', () => {
      const provider = new VertexChatProvider('gemini-pro', {
        config: { region: 'global', apiHost: 'config.example.com' },
        env: { VERTEX_API_HOST: 'env.example.com' },
      });
      expect(provider.getApiHost()).toBe('config.example.com');
    });

    it.each([
      ['apiHost', { apiHost: 'proxy.example/' }, undefined],
      ['VERTEX_API_HOST', {}, { VERTEX_API_HOST: 'proxy.example//' }],
    ])('should strip trailing slashes from %s', (_source, config, env) => {
      const chat = new VertexChatProvider('gemini-pro', { config, env });
      const embedding = new VertexEmbeddingProvider('gemini-embedding-001', { config, env });

      expect(chat.getApiHost()).toBe('proxy.example');
      expect(embedding.getApiHost()).toBe('proxy.example');
    });
  });

  it('prices the Vertex-only Sonnet 4.5 latest alias without changing request routing', async () => {
    const model = 'claude-sonnet-4-5-latest';
    provider = new VertexChatProvider(model, {
      config: { region: 'global', max_tokens: 32 },
    });
    const mockRequest = mockVertexRequest({
      id: 'test-id',
      type: 'message',
      role: 'assistant',
      model,
      content: [{ type: 'text', text: 'ok' }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: {
        input_tokens: 150_000,
        output_tokens: 10_000,
        cache_read_input_tokens: 0,
        cache_creation_input_tokens: 0,
      },
    });

    const result = await provider.callClaudeApi('test prompt');

    expect(mockRequest.mock.calls[0][0].url).toContain(
      '/publishers/anthropic/models/claude-sonnet-4-5-latest:rawPredict',
    );
    expect(result.cost).toBeCloseTo(0.6, 6);
  });

  it('bills Vertex Sonnet 5 one-hour cache writes at the one-hour rate', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-08-31T23:59:59.999Z'));
      const model = 'claude-sonnet-5';
      provider = new VertexChatProvider(model, {
        config: { region: 'global', max_tokens: 32 },
      });
      mockVertexRequest({
        id: 'test-id',
        type: 'message',
        role: 'assistant',
        model,
        content: [{ type: 'text', text: 'ok' }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: {
          input_tokens: 0,
          output_tokens: 0,
          cache_read_input_tokens: 0,
          cache_creation_input_tokens: 1_000_000,
          cache_creation: {
            ephemeral_5m_input_tokens: 0,
            ephemeral_1h_input_tokens: 1_000_000,
          },
        },
      });

      const result = await provider.callClaudeApi('test prompt');

      expect(result.cost).toBeCloseTo(4, 10);
    } finally {
      vi.useRealTimers();
    }
  });

  it('supports Claude Fable 5 with adaptive-safe parameters and regional pricing', async () => {
    const model = 'claude-fable-5';
    provider = new VertexChatProvider(model, {
      config: { max_tokens: 32, temperature: 0.5, top_p: 0.9, top_k: 40 },
    });
    const mockRequest = vi.fn().mockResolvedValue({
      data: {
        id: 'test-id',
        type: 'message',
        role: 'assistant',
        model,
        content: [{ type: 'text', text: 'ok' }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: {
          input_tokens: 5,
          output_tokens: 1,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        },
      },
    });
    vi.spyOn(vertexUtil, 'getGoogleClient').mockResolvedValue({
      client: { request: mockRequest } as unknown as JSONClient,
      projectId: 'test-project-id',
    });
    vi.spyOn(vertexUtil, 'loadCredentials').mockImplementation((creds) =>
      typeof creds === 'object' ? JSON.stringify(creds) : creds,
    );
    vi.spyOn(vertexUtil, 'resolveProjectId').mockResolvedValue('test-project-id');

    const result = await provider.callClaudeApi('test prompt');

    const request = mockRequest.mock.calls[0][0];
    const sentBody = request.data as Record<string, unknown>;
    expect(request.url).toContain(`/publishers/anthropic/models/${model}:rawPredict`);
    expect(sentBody.temperature).toBeUndefined();
    expect(sentBody.top_p).toBeUndefined();
    expect(sentBody.top_k).toBeUndefined();
    expect(result.cost).toBeCloseTo(0.00011, 8);
  });

  it('uses base Claude 5 pricing for Fable on the global Vertex region', async () => {
    const model = 'claude-fable-5';
    provider = new VertexChatProvider(model, {
      config: { region: 'global', max_tokens: 32 },
    });
    const mockRequest = vi.fn().mockResolvedValue({
      data: {
        id: 'test-id',
        type: 'message',
        role: 'assistant',
        model,
        content: [{ type: 'text', text: 'ok' }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: {
          input_tokens: 5,
          output_tokens: 1,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        },
      },
    });
    vi.spyOn(vertexUtil, 'getGoogleClient').mockResolvedValue({
      client: { request: mockRequest } as unknown as JSONClient,
      projectId: 'test-project-id',
    });
    vi.spyOn(vertexUtil, 'loadCredentials').mockImplementation((creds) =>
      typeof creds === 'object' ? JSON.stringify(creds) : creds,
    );
    vi.spyOn(vertexUtil, 'resolveProjectId').mockResolvedValue('test-project-id');

    const result = await provider.callClaudeApi('test prompt');

    const request = mockRequest.mock.calls[0][0];
    expect(request.url).toContain('/locations/global/');
    // Global region bills at the base Claude 5 rate (no 10% regional premium):
    // 5 input * $10/MTok + 1 output * $50/MTok = $0.0001
    expect(result.cost).toBeCloseTo(0.0001, 8);
  });
});

describe('VertexEmbeddingProvider.getRegion', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('uses explicit, provider-scoped, process, and default region precedence', () => {
    vi.stubEnv('VERTEX_REGION', 'process-vertex-region');
    vi.stubEnv('GOOGLE_CLOUD_LOCATION', 'process-cloud-location');

    const providerScoped = new VertexEmbeddingProvider('gemini-embedding-001', {
      env: { GOOGLE_CLOUD_LOCATION: 'provider-cloud-location' },
    });
    const explicitlyConfigured = new VertexEmbeddingProvider('gemini-embedding-001', {
      config: { region: 'configured-region' },
      env: { VERTEX_REGION: 'provider-vertex-region' },
    });

    expect(providerScoped.getRegion()).toBe('provider-cloud-location');
    expect(explicitlyConfigured.getRegion()).toBe('configured-region');
    expect(GoogleAuthManager.resolveRegion).toHaveBeenCalledWith(
      providerScoped.config,
      providerScoped.env,
    );
  });
});
