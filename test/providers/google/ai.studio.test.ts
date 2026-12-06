import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, aroundEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as cache from '../../../src/cache';
import { withCacheEnabled, withCacheNamespace } from '../../../src/cache';
import {
  AIStudioChatProvider,
  AIStudioEmbeddingProvider,
} from '../../../src/providers/google/ai.studio';
import * as util from '../../../src/providers/google/util';
import * as templates from '../../../src/util/templates';
import { createApiKeyOptions, createImageUsageCounts } from '../../factories/literalFixtures';
import { mockProcessEnv } from '../../util/utils';
import { mockHttp } from '../mockHttp';
import { createMockFetchResponse } from '../mockProviderResponses';

import type { GoogleProviderConfig } from '../../../src/providers/google/types';

const http = mockHttp('GOOGLE_');

function reply(data: unknown, headers?: Record<string, string>) {
  http.mockResolvedValueOnce(Response.json(data, { headers }));
}

async function replay<T>(run: () => Promise<T>) {
  return withCacheEnabled(true, async () => {
    await run();
    const result = await run();
    expect(http).toHaveBeenCalledOnce();
    return result;
  });
}

function textChunk(text: string, fields: Record<string, unknown> = {}) {
  return { candidates: [{ content: { parts: [{ text }] }, ...fields }] };
}

function chat(config: GoogleProviderConfig = {}, model = 'gemini-pro') {
  return new AIStudioChatProvider(model, { config: { apiKey: 'test-key', ...config } });
}

const request = () => http.mock.lastCall![0];
const body = () => request().clone().json();

function context(config: GoogleProviderConfig = {}, vars: Record<string, string> = {}) {
  return { prompt: { raw: 'prompt', label: 'prompt', config }, vars };
}

aroundEach((run) => withCacheNamespace(randomUUID(), () => withCacheEnabled(false, run)));

beforeEach(() => {
  http.mockImplementation(async () => Response.json(textChunk('answer')));
  return mockProcessEnv({}, { clearPrefixes: ['VERTEX_', 'GEMINI_', 'PALM_'] });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('AI Studio chat requests', () => {
  it('renders an inline schema once and requests JSON', async () => {
    const provider = chat({ responseSchema: '{"type":"string","enum":["{{label}}"]}' });
    await provider.callApi('hi', context({}, { label: '{{name}}', name: 'wrong' }));
    expect((await body()).generationConfig).toMatchObject({
      response_schema: { type: 'string', enum: ['{{name}}'] },
      response_mime_type: 'application/json',
    });
  });

  it('forwards a schema supplied directly in generationConfig', async () => {
    const generationConfig = {
      response_schema: '{"type":"string"}',
      response_mime_type: 'application/json',
    };
    await chat({ generationConfig }).callApi('hi');
    expect((await body()).generationConfig).toMatchObject(generationConfig);
  });
});

describe('AI Studio tools', () => {
  const declaration = {
    name: 'weather',
    description: 'Get weather',
    parameters: {
      type: 'OBJECT' as const,
      properties: { city: { type: 'STRING' as const, description: 'City name' } },
      required: ['city'],
    },
  };
  const tool = { functionDeclarations: [declaration] };
  const snakeTool = { function_declarations: [{ name: 'weather' }] };

  it.each(['canonical', 'alias'])(
    'merges declaration spellings with %s first (#10982)',
    async (first) => {
      const canonical = { ...declaration, behavior: 'NON_BLOCKING' as const };
      const alias = { name: 'weather', behavior: 'BLOCKING' as const };
      const legacy = { name: 'legacy' };
      const provided = {
        ...canonical,
        parameters: { ...canonical.parameters, additionalProperties: false },
      };
      const merged = { functionDeclarations: [provided], function_declarations: [alias, legacy] };
      const other = { function_declarations: [alias], googleSearch: {} };
      const tools = first === 'canonical' ? [merged, other] : [other, merged];
      const original = structuredClone(tools);
      await chat({ tools }).callApi('hi');
      const expected = { functionDeclarations: [canonical, legacy] };
      const search = { googleSearch: {} };
      expect((await body()).tools).toEqual(
        first === 'canonical' ? [expected, search] : [search, expected],
      );
      expect(tools).toEqual(original);
    },
  );

  it.each(['functionDeclarations', 'function_declarations'] as const)(
    'keeps the first %s entry of each name',
    async (key) => {
      const later = { name: 'weather', description: 'Duplicate' };
      const distinct = { name: 'dinner' };
      const tools = [
        { [key]: [declaration, later] },
        { [key]: [later] },
        { [key]: [later], codeExecution: {} },
        { [key]: [distinct] },
      ];
      await chat({ tools }).callApi('hi');
      expect((await body()).tools).toEqual([
        tool,
        { codeExecution: {} },
        { functionDeclarations: [distinct] },
      ]);
    },
  );

  it('sends a supported Gemini schema for a legacy declaration', async () => {
    const date = { type: 'STRING', format: 'date-time', nullable: true };
    const label = { enum: ['a', 'b'], description: 'Label' };
    const limits = { minItems: 1, maxItems: 10 };
    const parameters = {
      type: 'object',
      $schema: 'http://json-schema.org/draft-07/schema#',
      oneOf: [{ type: 'object' }],
      allOf: [{ required: ['labels'] }],
      required: ['labels'],
      additionalProperties: false,
      properties: {
        labels: { type: 'array', ...limits, items: { type: 'string', ...label, default: 'a' } },
        date,
        temperature: { type: 'number', default: 0.7 },
        count: { type: 'integer' },
        enabled: { type: 'boolean' },
        value: { type: 'null', anyOf: [{ type: 'string' }, { type: 'null' }] },
      },
    };
    const fn = { name: 'save', behavior: 'NON_BLOCKING' };
    const tools = [{ function_declarations: [{ ...fn, parameters }] }];
    await chat({ tools: tools as unknown as GoogleProviderConfig['tools'] }).callApi('hi');
    const expected = {
      type: 'OBJECT',
      required: ['labels'],
      properties: {
        labels: { type: 'ARRAY', ...limits, items: { type: 'STRING', ...label } },
        date,
        temperature: { type: 'NUMBER' },
        count: { type: 'INTEGER' },
        enabled: { type: 'BOOLEAN' },
        value: { type: 'STRING' },
      },
    };
    expect((await body()).tools).toEqual([
      { functionDeclarations: [{ ...fn, parameters: expected }] },
    ]);
  });

  it('returns a streamed call and text for manual execution along with the original chunks', async () => {
    const call = { functionCall: { name: 'weather', args: { city: 'Boston' } } };
    const chunks = [{ candidates: [{ content: { parts: [call] } }] }, textChunk('done')];
    reply(chunks);
    const toolConfig = {
      functionCallingConfig: { mode: 'AUTO' as const, allowedFunctionNames: ['weather'] },
    };
    const result = await chat({ streaming: true, toolConfig, tools: [tool] }).callApi('hi');
    expect(await body()).toMatchObject({ toolConfig, tools: [tool] });
    expect(result.output).toEqual([call, { text: 'done' }]);
    expect(result.raw).toEqual(chunks);
  });

  it.each([false, true])(
    'stops after partial callback failure and preserves accounting (cached=%s)',
    async (cached) => {
      const succeed = vi.fn(async () => 'completed');
      const fail = vi.fn().mockRejectedValue(new Error('callback failed'));
      const later = vi.fn();
      const data = {
        candidates: [
          {
            content: {
              parts: [
                {
                  functionCall: { name: 'succeed', args: { city: 'Boston' } },
                  thoughtSignature: 'signature',
                },
                { functionCall: { name: 'fail', args: { city: 'Seattle' } } },
                { functionCall: { name: 'later', args: {} } },
              ],
            },
          },
        ],
        usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
      };
      reply(data);
      const run = () => chat({ functionToolCallbacks: { succeed, fail, later } }).callApi('hi');
      const result = cached ? await replay(run) : await run();
      expect(succeed).toHaveBeenCalledTimes(cached ? 2 : 1);
      expect(succeed).toHaveBeenLastCalledWith('{"city":"Boston"}');
      expect(fail).toHaveBeenCalledTimes(cached ? 2 : 1);
      expect(fail).toHaveBeenLastCalledWith('{"city":"Seattle"}');
      expect(later).not.toHaveBeenCalled();
      expect(result.error).toContain(
        "Function callback 'fail' failed after 1 completed callback(s)",
      );
      expect(result.error).toContain('Check for side effects before retrying');
      expect(result.error).toContain('callback failed');
      expect(result.output).toBeUndefined();
      expect(result).toMatchObject({
        cached,
        raw: data,
        metadata: { thoughtSignatures: ['signature'] },
      });
      expect(result.cost).toBeCloseTo(0.0000125, 10);
      expect(result.tokenUsage).toEqual({
        prompt: 10,
        completion: 5,
        total: 15,
        ...(cached ? { cached: 15, numRequests: 0, incurredTokenUsage: {} } : { numRequests: 1 }),
      });
    },
  );

  it('retains Maps widget and location settings', async () => {
    const tools = [{ googleMaps: { enableWidget: true } }];
    const toolConfig = {
      retrievalConfig: { latLng: { latitude: 42.36, longitude: -71.06 } },
      includeServerSideToolInvocations: true,
    };
    await chat({ tools, toolConfig }, 'gemini-3.5-flash-lite').callApi('hi');
    expect(await body()).toMatchObject({ tools, toolConfig });
  });

  it('sends dynamic Search settings and returns grounding from a single candidate', async () => {
    const retrieval = { dynamicRetrievalConfig: { mode: 'MODE_DYNAMIC', dynamicThreshold: 0 } };
    const options = { excludeDomains: ['example.test'] };
    const tools = [
      { google_search_retrieval: retrieval },
      { code_execution: {} },
      { google_search: {}, ...tool },
      { google_search: {}, googleSearch: options },
    ];
    const groundingMetadata = {
      webSearchQueries: ['query'],
      groundingChunks: [{ web: { uri: 'https://a.test', title: 'source' } }],
    };
    reply(textChunk('result', { groundingMetadata }));
    const result = await chat(
      { tools: tools as GoogleProviderConfig['tools'] },
      'gemini-2.5-flash',
    ).callApi('hi');
    expect((await body()).tools).toEqual([
      { googleSearchRetrieval: retrieval },
      { codeExecution: {} },
      { googleSearch: {}, ...tool },
      { googleSearch: options },
    ]);
    expect(result.metadata?.groundingMetadata).toEqual(groundingMetadata);
  });

  it('normalizes snake_case NONE and filters functions from both sources', async () => {
    const provider = chat({
      tools: [tool, { googleSearch: {} }],
      passthrough: {
        tools: [snakeTool, { functionDeclarations: [] }, { ...tool, codeExecution: {} }],
      },
      tool_config: { function_calling_config: { mode: 'none' } },
    });
    await provider.callApi('hi');
    const sent = await body();
    expect(sent.toolConfig).toEqual({ functionCallingConfig: { mode: 'NONE' } });
    expect(sent.tools).toEqual([{ googleSearch: {} }, { codeExecution: {} }]);
  });

  it('strips functions from a single mixed passthrough tool when disabled', async () => {
    await chat({
      tool_choice: 'none',
      passthrough: { tools: { ...snakeTool, codeExecution: {} } },
    }).callApi('hi');
    expect((await body()).tools).toEqual([{ codeExecution: {} }]);
  });

  it('appends a single enabled passthrough tool to configured tools', async () => {
    await chat({
      tools: [{ googleSearch: {} }],
      passthrough: { tools: { codeExecution: {} } },
    }).callApi('hi');
    expect((await body()).tools).toEqual([{ googleSearch: {} }, { codeExecution: {} }]);
  });

  it('forwards an explicitly empty passthrough tool list', async () => {
    await chat({ passthrough: { tools: [] } }).callApi('hi');
    expect((await body()).tools).toEqual([]);
  });

  const auto = { functionCallingConfig: { mode: 'AUTO' as const } };
  const off = { functionCallingConfig: { mode: 'NONE' as const } };
  const required = { functionCallingConfig: { mode: 'ANY' as const } };
  const named = {
    functionCallingConfig: { mode: 'ANY' as const, allowedFunctionNames: ['weather'] },
  };
  const location = { latitude: 42.36, longitude: -71.06 };
  const maps = {
    retrievalConfig: { languageCode: 'en', latLng: location },
    includeServerSideToolInvocations: true,
  };
  const snakeMaps = {
    retrieval_config: { language_code: 'en', lat_lng: location },
    include_server_side_tool_invocations: true,
  };

  it.each([
    ['explicit auto over tool_choice', { tool_choice: 'none', toolConfig: auto }, auto],
    [
      'passthrough over explicit mode',
      { toolConfig: off, passthrough: { toolConfig: named } },
      named,
    ],
    [
      'camel alias over snake mode',
      {
        passthrough: {
          toolConfig: maps,
          tool_config: { function_calling_config: { mode: 'NONE' } },
        },
      },
      maps,
    ],
    [
      'required choice over invalid mode',
      {
        tool_choice: 'required',
        toolConfig: {
          functionCallingConfig: { mode: 'BOGUS' as never, streamFunctionCallArguments: true },
        },
      },
      { functionCallingConfig: { mode: 'ANY', streamFunctionCallArguments: true } },
    ],
    [
      'named choice with snake_case streaming',
      {
        tool_choice: { type: 'function', function: { name: 'weather' } },
        tool_config: { function_calling_config: { stream_function_call_arguments: true } },
      },
      {
        functionCallingConfig: {
          ...named.functionCallingConfig,
          streamFunctionCallArguments: true,
        },
      },
    ],
  ] as const)(
    'sends declarations with the resolved policy for %s',
    async (_label, config, toolConfig) => {
      await chat({ tools: [tool], ...config }).callApi('hi');
      const actual = await body();
      expect(actual.toolConfig).toEqual(toolConfig);
      expect(actual.tools).toEqual([tool]);
      expect(actual).not.toHaveProperty('tool_config');
    },
  );

  const camelFlags = {
    ...maps,
    functionCallingConfig: { mode: 'ANY' as const, streamFunctionCallArguments: true },
  };
  const snakeFlags = {
    ...snakeMaps,
    function_calling_config: { mode: 'ANY' as const, stream_function_call_arguments: true },
  };
  const spellings = [
    ['camel case', { toolConfig: camelFlags }],
    ['snake case', { tool_config: snakeFlags }],
  ] as const;
  it.each(spellings)(
    'merges explicit names with %s passthrough policy',
    async (_label, passthrough) => {
      await chat({
        tools: [tool],
        tool_choice: 'auto',
        toolConfig: { functionCallingConfig: { allowedFunctionNames: ['weather'] } },
        passthrough,
      }).callApi('hi');
      const sent = await body();
      expect(sent.toolConfig).toEqual({
        ...maps,
        functionCallingConfig: {
          ...named.functionCallingConfig,
          streamFunctionCallArguments: true,
        },
      });
      expect(sent.tools).toEqual([tool]);
    },
  );

  const providerPolicy = {
    ...maps,
    functionCallingConfig: {
      mode: 'NONE' as const,
      allowedFunctionNames: ['old'],
      streamFunctionCallArguments: true,
    },
  };
  const legacyPolicy = {
    ...snakeMaps,
    function_calling_config: {
      mode: 'NONE' as const,
      allowed_function_names: ['old'],
      stream_function_call_arguments: true,
    },
  };
  const search = { googleSearch: {} };
  it.each([
    [
      'required',
      { toolConfig: providerPolicy, tool_config: snakeFlags },
      { tool_choice: 'required', passthrough: undefined },
      required,
    ],
    ['camel case', { tool_config: legacyPolicy }, { toolConfig: named }, named],
    [
      'snake case',
      { toolConfig: providerPolicy },
      {
        tool_config: {
          function_calling_config: { mode: 'ANY', allowed_function_names: ['weather'] },
        },
      },
      named,
    ],
  ] satisfies [string, GoogleProviderConfig['passthrough'], GoogleProviderConfig, object][])(
    'replaces inherited passthrough policy for one prompt using %s',
    async (_label, policy, prompt, expected) => {
      const provider = chat({
        tools: [tool],
        passthrough: { ...policy, tools: [search], customField: 'retained' },
      });
      await provider.callApi('first', context(prompt));
      const first = await body();
      expect(first.toolConfig).toEqual({ ...maps, ...expected });
      expect(first.tools).toEqual([tool, search]);
      expect(first.customField).toBe('retained');

      await provider.callApi('next', context({ tool_choice: undefined }));
      const next = await body();
      expect(next.toolConfig).toEqual(providerPolicy);
      expect(next.tools).toEqual([search]);
    },
  );

  it('replaces provider passthrough fields with the prompt passthrough object', async () => {
    const provider = chat({
      tools: [tool],
      passthrough: { toolConfig: auto, customField: 'provider' },
    });
    await provider.callApi('empty', context({ tool_choice: 'none', passthrough: {} }));
    const empty = await body();
    expect(empty.toolConfig).toEqual(off);
    expect(empty).not.toHaveProperty('tools');
    expect(empty).not.toHaveProperty('customField');

    await provider.callApi(
      'named',
      context({ tool_choice: 'none', passthrough: { toolConfig: named } }),
    );
    const explicit = await body();
    expect(explicit.toolConfig).toEqual(named);
    expect(explicit.tools).toEqual([tool]);
    expect(explicit).not.toHaveProperty('customField');
  });

  it('lets a prompt disable inherited declarations and tool modes (#10890)', async () => {
    const provider = chat({
      tools: [tool],
      toolConfig: auto,
      tool_config: snakeFlags,
      passthrough: {
        toolConfig: camelFlags,
        tools: [{ functionDeclarations: [{ name: 'other' }] }, { googleSearch: {} }],
      },
    });
    await provider.callApi('hi', context({ tool_choice: 'none' }));
    const sent = await body();
    expect(sent.toolConfig).toEqual({ ...maps, ...off });
    expect(sent.tools).toEqual([{ googleSearch: {} }]);
  });

  it.each(spellings)(
    'keeps %s provider Maps settings under a prompt override',
    async (_label, config) => {
      const provider = chat({ tools: [tool], ...config });
      await provider.callApi('hi', context({ tool_choice: 'none' }));
      const sent = await body();
      expect(sent.toolConfig).toEqual({ ...maps, ...off });
      expect(sent).not.toHaveProperty('tools');
    },
  );
});

describe('AI Studio file inputs', () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'studio-'));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('skips a single executable tools file when passthrough disables functions', async () => {
    const file = path.join(root, 'tools.mjs');
    await writeFile(file, 'throw new Error("loaded an executable");');
    const provider = chat({
      tools: `file://${file}:load` as unknown as GoogleProviderConfig['tools'],
      passthrough: { toolConfig: { functionCallingConfig: { mode: 'NONE' } } },
    });
    expect((await provider.callApi('hi')).output).toBe('answer');
    expect(await body()).not.toHaveProperty('tools');
  });

  it('loads inline, JSON and YAML tools while skipping executable entries in a disabled list', async () => {
    await writeFile(path.join(root, 'tools.json'), JSON.stringify({ googleSearch: {} }));
    await writeFile(path.join(root, 'tools.yaml'), 'codeExecution: {}');
    await writeFile(path.join(root, 'tools.js'), 'throw new Error("loaded a JS tool");');
    await writeFile(path.join(root, 'tools.py'), 'raise Exception("loaded a Python tool")');
    const tools = [
      { googleMaps: {} },
      'file://{{root}}/tools.js:load',
      'file://{{root}}/tools.json',
      'file://{{root}}/tools.py:load',
      'file://{{root}}/tools.yaml',
    ];
    const provider = chat({ tools: tools as GoogleProviderConfig['tools'], tool_choice: 'none' });
    expect((await provider.callApi('hi', context({}, { root }))).output).toBe('answer');
    expect((await body()).tools).toEqual([
      { googleMaps: {} },
      { googleSearch: {} },
      { codeExecution: {} },
    ]);
  });

  it('loads a variable-selected tools file and keeps data-only tools with functions disabled', async () => {
    const tools = [{ functionDeclarations: [{ name: 'weather' }] }, { googleSearch: {} }];
    await writeFile(path.join(root, 'tools.json'), JSON.stringify(tools));
    const provider = chat({
      // File references are supported in YAML.
      tools: 'file://{{file}}' as unknown as GoogleProviderConfig['tools'],
    });
    const vars = { file: path.join(root, 'tools.json') };
    await provider.callApi('hi', context({}, vars));
    expect((await body()).tools).toEqual(tools);
    await provider.callApi('hi', context({ tool_choice: 'none' }, vars));
    expect((await body()).tools).toEqual([{ googleSearch: {} }]);
  });

  it.each([
    {
      instructionOwner: 'provider',
      schemaOwner: 'prompt',
      override: { responseSchema: 'file://schema.json' },
    },
    {
      instructionOwner: 'prompt',
      schemaOwner: 'provider',
      override: { systemInstruction: 'file://system.txt' },
    },
  ])(
    'resolves the $instructionOwner instruction and $schemaOwner schema alongside explicit audio',
    async ({ instructionOwner, schemaOwner, override }) => {
      for (const name of ['provider', 'prompt']) {
        const dir = path.join(root, name);
        await mkdir(dir);
        await writeFile(path.join(dir, 'system.txt'), name);
        await writeFile(
          path.join(dir, 'schema.json'),
          JSON.stringify({ type: 'string', enum: [name] }),
        );
      }
      const provider = chat({
        basePath: path.join(root, 'provider'),
        systemInstruction: 'file://system.txt',
        responseSchema: 'file://schema.json',
      });
      const data = Buffer.from('....ftypisom........').toString('base64');
      const audio = `data:audio/mp4;base64,${data}`;
      await provider.callApi(audio, {
        prompt: {
          raw: '{{audio}}',
          label: 'Audio',
          config: { basePath: path.join(root, 'prompt'), ...override },
        },
        vars: { audio },
        test: { vars: { audio: 'file://recording.m4a' } },
      });
      const sent = await body();
      expect(sent.contents[0].parts).toEqual([{ inlineData: { mimeType: 'audio/mp4', data } }]);
      expect(sent.system_instruction).toEqual({ parts: [{ text: instructionOwner }] });
      expect(sent.generationConfig.response_schema).toEqual({
        type: 'string',
        enum: [schemaOwner],
      });
    },
  );
});

const createOkGeminiFetchResponse = () => ({
  data: { candidates: [{ content: { parts: [{ text: 'ok' }] } }] },
  cached: false,
  status: 200,
  statusText: 'OK',
  headers: {},
});

const createGeminiUsageResponse = () => ({
  data: {
    candidates: [{ content: { parts: [{ text: 'response text' }] } }],
    usageMetadata: createImageUsageCounts(5, 15),
  },
  cached: false,
});

const createBudgetedThinkingOptions = () => ({
  config: {
    apiKey: 'test-key',
    generationConfig: { thinkingConfig: { thinkingBudget: 1024 } },
  },
});

const createGeminiTextResponse = (text: string = 'response text') => ({
  data: {
    candidates: [{ content: { parts: [{ text }] } }],
  },
  cached: false,
});

const createThinkingTokenUsage = () => ({
  promptTokenCount: 10,
  candidatesTokenCount: 5,
  totalTokenCount: 315,
  thoughtsTokenCount: 300,
});

const createPreparedPrompt = (text: string) => ({
  contents: [{ role: 'user' as const, parts: [{ text }] }],
  coerced: false,
  systemInstruction: undefined,
});

function createPreparedTestPrompt() {
  return createPreparedPrompt('test prompt');
}

describe('AIStudioChatProvider', () => {
  let provider: AIStudioChatProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(cache, 'fetchWithCache');
    vi.spyOn(util, 'maybeCoerceToGeminiFormat');

    provider = new AIStudioChatProvider('gemini-pro', {
      config: {
        temperature: 0.7,
        maxOutputTokens: 100,
        topP: 0.9,
        topK: 40,
      },
    });
  });

  describe('constructor and configuration', () => {
    it('should handle API key from different sources and render with Nunjucks', () => {
      const mockRenderString = vi.fn((str) => (str ? `rendered-${str}` : str));
      vi.spyOn(templates, 'getNunjucksEngine').mockImplementation(function () {
        return {
          renderString: mockRenderString,
        } as any;
      });

      // From config
      const providerWithConfigKey = new AIStudioChatProvider('gemini-pro', {
        config: { apiKey: 'config-key' },
      });
      expect(providerWithConfigKey.getApiKey()).toBe('rendered-config-key');
      expect(mockRenderString).toHaveBeenCalledWith('config-key', {});

      // From env override
      const providerWithEnvOverride = new AIStudioChatProvider('gemini-pro', {
        env: { GOOGLE_API_KEY: 'env-key' },
      });
      expect(providerWithEnvOverride.getApiKey()).toBe('rendered-env-key');
      expect(mockRenderString).toHaveBeenCalledWith('env-key', {});

      // No API key
      mockProcessEnv({ GEMINI_API_KEY: undefined });
      mockProcessEnv({ GOOGLE_API_KEY: undefined });
      mockProcessEnv({ PALM_API_KEY: undefined });
      const providerWithNoKey = new AIStudioChatProvider('gemini-pro');
      expect(providerWithNoKey.getApiKey()).toBeUndefined();
    });

    it('should resolve API endpoint correctly', () => {
      // Test that getApiEndpoint returns correct URL with model and action
      const provider = new AIStudioChatProvider('gemini-pro', createApiKeyOptions());

      // Check endpoint format (v1beta for standard models)
      const endpoint = provider.getApiEndpoint('generateContent');
      expect(endpoint).toContain('/v1beta/models/gemini-pro:generateContent');
      expect(endpoint).toContain('generativelanguage.googleapis.com');
    });

    it('should use custom apiHost in endpoint', () => {
      const provider = new AIStudioChatProvider('gemini-pro', {
        config: {
          apiKey: 'test-key',
          apiHost: 'custom.host.com',
        },
      });

      const endpoint = provider.getApiEndpoint('generateContent');
      expect(endpoint).toContain('custom.host.com');
    });

    it('should use apiBaseUrl when apiHost is not set', () => {
      const provider = new AIStudioChatProvider('gemini-pro', {
        config: {
          apiKey: 'test-key',
          apiBaseUrl: 'https://base.url.com',
        },
      });

      const endpoint = provider.getApiEndpoint('generateContent');
      expect(endpoint).toContain('base.url.com');
    });

    it('should prioritize apiHost over apiBaseUrl', () => {
      const provider = new AIStudioChatProvider('gemini-pro', {
        config: {
          apiKey: 'test-key',
          apiHost: 'host.googleapis.com',
          apiBaseUrl: 'https://base.googleapis.com',
        },
      });
      const endpoint = provider.getApiEndpoint('generateContent');
      expect(endpoint).toContain('host.googleapis.com');
      expect(endpoint).not.toContain('base.googleapis.com');
    });

    it('should handle custom provider ID', () => {
      const customId = 'custom-google-provider';
      const providerWithCustomId = new AIStudioChatProvider('gemini-pro', {
        id: customId,
      });
      expect(providerWithCustomId.id()).toBe(customId);
    });

    it('should handle configuration with safety settings', () => {
      const providerWithSafety = new AIStudioChatProvider('gemini-pro', {
        config: {
          safetySettings: [
            { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_MEDIUM_AND_ABOVE' },
          ],
        },
      });
      expect(providerWithSafety).toBeDefined();
    });
  });

  describe('error handling', () => {
    it('should throw error when API key is not set', async () => {
      mockProcessEnv({ GEMINI_API_KEY: undefined });
      mockProcessEnv({ GOOGLE_API_KEY: undefined });
      mockProcessEnv({ PALM_API_KEY: undefined });
      provider = new AIStudioChatProvider('gemini-pro', {});
      await expect(provider.callApi('test')).rejects.toThrow(
        'Google API key is not set. Set the GOOGLE_API_KEY or GEMINI_API_KEY environment variable or add `apiKey` to the provider config.',
      );
    });

    it('should handle empty candidate responses', async () => {
      const provider = new AIStudioChatProvider('gemini-pro', createApiKeyOptions());

      vi.mocked(util.maybeCoerceToGeminiFormat).mockImplementationOnce(createPreparedTestPrompt);

      vi.mocked(cache.fetchWithCache).mockResolvedValueOnce({
        data: {
          candidates: [],
        },
        cached: false,
        status: 200,
        statusText: 'OK',
        headers: {},
      });

      const response = await provider.callGemini('test prompt');
      expect(response.error).toContain('No candidates returned in API response');
      expect(response.error).toContain('Got response:');
    });

    it('should handle malformed API responses', async () => {
      const provider = new AIStudioChatProvider('gemini-pro', createApiKeyOptions());

      vi.mocked(util.maybeCoerceToGeminiFormat).mockImplementationOnce(createPreparedTestPrompt);

      const mockResponse = {
        candidates: [
          {
            content: {
              parts: null,
            },
          },
        ],
      };

      vi.mocked(cache.fetchWithCache).mockResolvedValueOnce({
        data: mockResponse,
        cached: false,
        status: 200,
        statusText: 'OK',
        headers: {},
      });

      const response = await provider.callGemini('test prompt');

      expect(response).toEqual({
        error: 'Error: No output found in response: {"content":{"parts":null}}',
      });
    });

    it('should accumulate incremental chunks in array responses', async () => {
      const provider = new AIStudioChatProvider('gemini-pro', createApiKeyOptions());

      vi.mocked(cache.fetchWithCache).mockResolvedValueOnce({
        data: [
          {
            candidates: [{ content: { parts: [{ text: 'Hello ' }] } }],
          },
          {
            candidates: [{ content: { parts: [{ text: 'world' }] } }],
          },
          {
            usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 },
          },
        ],
        cached: false,
        status: 200,
        statusText: 'OK',
        headers: {},
      });

      const response = await provider.callGemini('test prompt');

      expect(response.error).toBeUndefined();
      expect(response.output).toBe('Hello world');
      expect(response.tokenUsage).toEqual({
        prompt: 3,
        completion: 2,
        total: 5,
        numRequests: 1,
      });
    });

    it('should preserve grounding metadata from earlier incremental chunks', async () => {
      const provider = new AIStudioChatProvider('gemini-pro', createApiKeyOptions());
      const groundingMetadata = {
        webSearchQueries: ['source query'],
      };

      vi.mocked(cache.fetchWithCache).mockResolvedValueOnce({
        data: [
          {
            candidates: [
              {
                content: { parts: [{ text: 'Grounded ' }] },
                groundingMetadata,
              },
            ],
          },
          {
            candidates: [{ content: { parts: [{ text: 'answer' }] }, finishReason: 'STOP' }],
            usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 },
          },
        ],
        cached: false,
        status: 200,
        statusText: 'OK',
        headers: {},
      });

      const response = await provider.callGemini('test prompt');

      expect(response.error).toBeUndefined();
      expect(response.output).toBe('Grounded answer');
      expect(response.metadata?.groundingMetadata).toEqual(groundingMetadata);
    });

    it('should merge grounding metadata distributed across multiple chunks', async () => {
      const provider = new AIStudioChatProvider('gemini-pro', createApiKeyOptions());

      vi.mocked(cache.fetchWithCache).mockResolvedValueOnce({
        data: [
          {
            candidates: [
              {
                content: { parts: [{ text: 'First ' }] },
                groundingMetadata: {
                  webSearchQueries: ['query A'],
                  groundingChunks: [{ web: { uri: 'https://a.example' } }],
                  searchEntryPoint: { renderedContent: '<div>a</div>' },
                },
              },
            ],
          },
          {
            candidates: [
              {
                content: { parts: [{ text: 'second ' }] },
                groundingMetadata: {
                  webSearchQueries: ['query B'],
                  groundingChunks: [{ web: { uri: 'https://b.example' } }],
                  groundingSupports: [{ segment: { startIndex: 0, endIndex: 5 } }],
                  searchEntryPoint: { renderedContent: '<div>b</div>' },
                },
              },
            ],
          },
          {
            candidates: [{ content: { parts: [{ text: 'third' }] }, finishReason: 'STOP' }],
            usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 6, totalTokenCount: 9 },
          },
        ],
        cached: false,
        status: 200,
        statusText: 'OK',
        headers: {},
      });

      const response = await provider.callGemini('test prompt');

      expect(response.error).toBeUndefined();
      expect(response.output).toBe('First second third');
      const merged = response.metadata?.groundingMetadata as Record<string, any>;
      expect(merged.webSearchQueries).toEqual(['query A', 'query B']);
      expect(merged.groundingChunks).toEqual([
        { web: { uri: 'https://a.example' } },
        { web: { uri: 'https://b.example' } },
      ]);
      expect(merged.groundingSupports).toEqual([{ segment: { startIndex: 0, endIndex: 5 } }]);
      // Last-wins for non-array refinement fields.
      expect(merged.searchEntryPoint).toEqual({ renderedContent: '<div>b</div>' });
    });

    it('should aggregate flat grounding fields when present on multiple candidates', async () => {
      const provider = new AIStudioChatProvider('gemini-pro', createApiKeyOptions());

      vi.mocked(cache.fetchWithCache).mockResolvedValueOnce({
        data: [
          {
            candidates: [
              {
                content: { parts: [{ text: 'A ' }] },
                webSearchQueries: ['q1'],
                groundingChunks: [{ web: { uri: 'https://1.example' } }],
              },
            ],
          },
          {
            candidates: [
              {
                content: { parts: [{ text: 'B' }] },
                finishReason: 'STOP',
                webSearchQueries: ['q2'],
                groundingChunks: [{ web: { uri: 'https://2.example' } }],
              },
            ],
            usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
          },
        ],
        cached: false,
        status: 200,
        statusText: 'OK',
        headers: {},
      });

      const response = await provider.callGemini('test prompt');

      expect(response.error).toBeUndefined();
      expect(response.output).toBe('A B');
      expect(response.metadata?.webSearchQueries).toEqual(['q1', 'q2']);
      expect(response.metadata?.groundingChunks).toEqual([
        { web: { uri: 'https://1.example' } },
        { web: { uri: 'https://2.example' } },
      ]);
    });

    it('should ignore terminal STOP chunks without parts after streamed output', async () => {
      const provider = new AIStudioChatProvider('gemini-pro', createApiKeyOptions());

      vi.mocked(cache.fetchWithCache).mockResolvedValueOnce({
        data: [
          {
            candidates: [{ content: { parts: [{ text: 'streamed response' }] } }],
          },
          {
            candidates: [{ finishReason: 'STOP' }],
            usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2, totalTokenCount: 6 },
          },
        ],
        cached: false,
        status: 200,
        statusText: 'OK',
        headers: {},
      });

      const response = await provider.callGemini('test prompt');

      expect(response.error).toBeUndefined();
      expect(response.output).toBe('streamed response');
      expect(response.tokenUsage).toEqual({
        prompt: 4,
        completion: 2,
        total: 6,
        numRequests: 1,
      });
    });

    it('should preserve prompt safety ratings from separate streaming chunks', async () => {
      const provider = new AIStudioChatProvider('gemini-pro', createApiKeyOptions());

      vi.mocked(cache.fetchWithCache).mockResolvedValueOnce({
        data: [
          {
            promptFeedback: {
              safetyRatings: [{ category: 'HARM_CATEGORY_HARASSMENT', probability: 'HIGH' }],
            },
          },
          {
            candidates: [
              {
                content: { parts: [{ text: 'safe response' }] },
                safetyRatings: [
                  { category: 'HARM_CATEGORY_HARASSMENT', probability: 'NEGLIGIBLE' },
                ],
              },
            ],
          },
          {
            usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 2, totalTokenCount: 5 },
          },
        ],
        cached: false,
        status: 200,
        statusText: 'OK',
        headers: {},
      });

      const response = await provider.callGemini('test prompt');

      expect(response.error).toBeUndefined();
      expect(response.output).toBe('safe response');
      expect(response.guardrails).toEqual({
        flaggedInput: true,
        flaggedOutput: false,
        flagged: true,
      });
    });

    it('should reject array responses that never provide output', async () => {
      const provider = new AIStudioChatProvider('gemini-pro', createApiKeyOptions());

      vi.mocked(cache.fetchWithCache).mockResolvedValueOnce({
        data: [
          {
            usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 0, totalTokenCount: 3 },
          },
        ],
        cached: false,
        status: 200,
        statusText: 'OK',
        headers: {},
      });

      const response = await provider.callGemini('test prompt');

      expect(response.error).toContain('No output found in response');
    });

    it('rejects MAX_TOKENS responses that contain only an empty text part', async () => {
      const provider = new AIStudioChatProvider('gemini-3.6-flash', createApiKeyOptions());
      vi.mocked(cache.fetchWithCache).mockResolvedValueOnce({
        data: {
          candidates: [{ content: { parts: [{ text: '' }] }, finishReason: 'MAX_TOKENS' }],
          usageMetadata: { promptTokenCount: 7, totalTokenCount: 19, thoughtsTokenCount: 12 },
        },
        cached: false,
        status: 200,
        statusText: 'OK',
        headers: {},
      });

      const response = await provider.callGemini('test prompt');

      expect(response.error).toContain('No output found in response');
      expect(response.output).toBeUndefined();
    });

    it('should handle responses blocked with promptFeedback', async () => {
      const provider = new AIStudioChatProvider('gemini-pro', createApiKeyOptions());

      vi.mocked(util.maybeCoerceToGeminiFormat).mockImplementationOnce(createPreparedTestPrompt);

      vi.mocked(cache.fetchWithCache).mockResolvedValueOnce({
        data: {
          candidates: [],
          promptFeedback: {
            blockReason: 'PROHIBITED_CONTENT',
            safetyRatings: [
              { category: 'HARM_CATEGORY_HATE_SPEECH', probability: 'HIGH' },
              { category: 'HARM_CATEGORY_HARASSMENT', probability: 'NEGLIGIBLE' },
            ],
          },
        },
        cached: false,
        status: 200,
        statusText: 'OK',
        headers: {},
      });

      const response = await provider.callGemini('test prompt');
      expect(response.error).toContain('Response blocked: PROHIBITED_CONTENT');
      expect(response.error).toContain('HARM_CATEGORY_HATE_SPEECH: HIGH');
      // NEGLIGIBLE should be filtered out from the safety ratings summary
      expect(response.error).toMatch(/Safety ratings: HARM_CATEGORY_HATE_SPEECH: HIGH\)/);
      expect(response.error).not.toMatch(/Safety ratings:.*HARM_CATEGORY_HARASSMENT.*HIGH/); // Only check it's not in the summary with HIGH
    });

    it('should handle candidates blocked with finish reason', async () => {
      const provider = new AIStudioChatProvider('gemini-pro', createApiKeyOptions());

      vi.mocked(util.maybeCoerceToGeminiFormat).mockImplementationOnce(createPreparedTestPrompt);

      vi.mocked(cache.fetchWithCache).mockResolvedValueOnce({
        data: {
          candidates: [
            {
              content: { parts: [{ text: '' }] },
              finishReason: 'RECITATION',
              safetyRatings: [
                {
                  category: 'HARM_CATEGORY_DANGEROUS_CONTENT',
                  probability: 'MEDIUM',
                  blocked: false,
                },
              ],
            },
          ],
        },
        cached: false,
        status: 200,
        statusText: 'OK',
        headers: {},
      });

      const response = await provider.callGemini('test prompt');
      expect(response.error).toContain('Response was blocked with finish reason: RECITATION');
      expect(response.error).toContain("too similar to content from the model's training data");
      expect(response.error).toContain('HARM_CATEGORY_DANGEROUS_CONTENT: MEDIUM');
    });
  });

  describe('non-Gemini models', () => {
    beforeEach(() => {
      provider = new AIStudioChatProvider('palm2', {
        config: {
          temperature: 0.7,
          maxOutputTokens: 100,
        },
      });
    });

    it('should handle errors for non-Gemini models', async () => {
      const provider = new AIStudioChatProvider('palm2', createApiKeyOptions());

      vi.mocked(cache.fetchWithCache).mockResolvedValueOnce({
        data: {
          error: {
            message: 'Model not found',
          },
        },
        cached: false,
        status: 404,
        statusText: 'Not Found',
        headers: {},
      });

      const response = await provider.callApi('test prompt');
      expect(response.error).toContain('Model not found');
    });

    it('preserves usage without charging a replayed legacy response', async () => {
      const provider = new AIStudioChatProvider('palm2', { config: { apiKey: 'test-key' } });
      vi.mocked(cache.fetchWithCache).mockResolvedValueOnce({
        data: {
          candidates: [{ content: 'cached legacy response' }],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
        },
        cached: true,
      } as any);

      const response = await provider.callApi('test prompt');
      expect(response).toMatchObject({
        cached: true,
        tokenUsage: {
          prompt: 10,
          completion: 5,
          cached: 15,
          numRequests: 0,
          incurredTokenUsage: {},
        },
      });
    });

    it('should call the correct API endpoint for non-Gemini models', async () => {
      const provider = new AIStudioChatProvider('palm2', createApiKeyOptions());

      await provider.callApi('test prompt');

      expect(cache.fetchWithCache).toHaveBeenCalledWith(
        expect.stringContaining('v1beta3/models/palm2:generateMessage'),
        expect.objectContaining({
          method: 'POST',
          headers: expect.any(Object),
          body: expect.any(String),
        }),
        expect.any(Number),
        'json',
        false,
      );
    });
  });

  describe('Gemma models', () => {
    it('should route Gemma 4 models to the generateContent API', async () => {
      const provider = new AIStudioChatProvider('gemma-4-31b-it', createApiKeyOptions());

      vi.mocked(cache.fetchWithCache).mockResolvedValueOnce({
        data: {
          candidates: [{ content: { parts: [{ text: 'gemma response' }] } }],
          usageMetadata: {
            promptTokenCount: 8,
            candidatesTokenCount: 4,
            totalTokenCount: 12,
          },
        },
        cached: false,
        status: 200,
        statusText: 'OK',
        headers: {},
      });

      const response = await provider.callApi('test prompt');

      expect(response.output).toBe('gemma response');
      expect(cache.fetchWithCache).toHaveBeenCalledWith(
        expect.stringContaining('/v1beta/models/gemma-4-31b-it:generateContent'),
        expect.objectContaining({
          method: 'POST',
          body: expect.stringContaining(
            '"contents":[{"parts":[{"text":"test prompt"}],"role":"user"}]',
          ),
        }),
        expect.any(Number),
        'json',
        false,
      );
    });

    it('should preserve cache busting for Gemma models routed through generateContent', async () => {
      const provider = new AIStudioChatProvider('gemma-4-31b-it', createApiKeyOptions());

      vi.mocked(cache.fetchWithCache).mockResolvedValueOnce({
        data: {
          candidates: [{ content: { parts: [{ text: 'fresh gemma response' }] } }],
        },
        cached: false,
        status: 200,
        statusText: 'OK',
        headers: {},
      });

      const response = await provider.callApi('test prompt', {
        bustCache: true,
        prompt: {
          raw: 'test prompt',
          label: 'test prompt',
        },
        vars: {},
      });

      expect(response.output).toBe('fresh gemma response');
      expect(cache.fetchWithCache).toHaveBeenCalledWith(
        expect.any(String),
        expect.any(Object),
        expect.any(Number),
        'json',
        true,
      );
    });
  });

  describe('callGemini', () => {
    beforeEach(() => {
      // Baseline fixtures exercise the original Gemini 2.5 request format and tariffs.
      vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 10, 5));
      provider = new AIStudioChatProvider('gemini-pro', {
        config: {
          apiKey: 'test-key',
          temperature: 0.7,
          maxOutputTokens: 100,
          topP: 0.9,
          topK: 40,
        },
      });
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('should pass API key in x-goog-api-key header instead of URL query param', async () => {
      const mockResponse = {
        data: {
          candidates: [{ content: { parts: [{ text: 'response text' }] } }],
          usageMetadata: { totalTokenCount: 15 },
        },
        cached: false,
      };

      vi.mocked(cache.fetchWithCache).mockResolvedValue(mockResponse as any);
      vi.mocked(util.maybeCoerceToGeminiFormat).mockImplementation(createPreparedTestPrompt);

      await provider.callGemini('test prompt');

      // Verify API key is NOT in URL
      const calledUrl = vi.mocked(cache.fetchWithCache).mock.calls[0][0] as string;
      expect(calledUrl).not.toContain('?key=');
      expect(calledUrl).not.toContain('&key=');

      // Verify API key IS in headers
      const calledOptions = vi.mocked(cache.fetchWithCache).mock.calls[0][1] as any;
      expect(calledOptions.headers['x-goog-api-key']).toBe('test-key');
    });

    it.each([
      ['gemini-3.8-flash', 0.002625],
      ['gemini-3.7-flash', 0.002625],
      ['gemini-3.6-flash', 0.002625],
      ['gemini-3.5-flash-lite', 0.00155],
    ])(
      'normalizes generation controls and calculates cost for %s',
      async (modelName, expectedCost) => {
        vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 0, 1));

        const latestProvider = new AIStudioChatProvider(modelName, {
          config: {
            apiKey: 'test-key',
            temperature: 0.7,
            topP: 0.9,
            topK: 40,
            generationConfig: {
              temperature: 0.6,
              topP: 0.8,
              topK: 30,
              maxOutputTokens: 256,
              thinkingConfig: { thinkingLevel: 'HIGH' },
              candidateCount: 2,
            } as any,
          },
        });
        vi.mocked(cache.fetchWithCache).mockResolvedValueOnce(
          createMockFetchResponse({
            candidates: [{ content: { parts: [{ text: 'response text' }] } }],
            usageMetadata: {
              promptTokenCount: 1000,
              candidatesTokenCount: 500,
              totalTokenCount: 1500,
            },
          }),
        );

        const result = await latestProvider.callGemini('test prompt');
        const request = vi.mocked(cache.fetchWithCache).mock.calls.at(-1);
        const body = JSON.parse(request?.[1]?.body as string);

        expect(request?.[0]).toContain(`/v1beta/models/${modelName}:generateContent`);
        expect(body.generationConfig).toEqual({
          maxOutputTokens: 256,
          thinkingConfig: { thinkingLevel: 'HIGH' },
        });
        expect(result.cost).toBeCloseTo(expectedCost, 10);
      },
    );

    it.each([
      { model: 'gemini-3.5-flash', from: Date.UTC(2026, 9, 8) },
      { model: 'gemini-2.5-pro', from: Date.UTC(2026, 11, 1) },
      { model: 'gemini-2.5-flash', from: Date.UTC(2026, 11, 1) },
    ])(
      'uses the serving model controls at the $model cutover without rewriting the URL',
      async ({ model, from }) => {
        const provider = new AIStudioChatProvider(model, {
          config: {
            apiKey: 'test-key',
            passthrough: {
              generationConfig: { temperature: 0.7, candidateCount: 2, maxOutputTokens: 200 },
            },
          },
        });
        vi.mocked(cache.fetchWithCache).mockResolvedValue(createOkGeminiFetchResponse());
        for (const now of [from - 1, from]) {
          vi.spyOn(Date, 'now').mockReturnValue(now);
          await provider.callGemini('test');
          const [url, request] = vi.mocked(cache.fetchWithCache).mock.lastCall!;
          expect(url).toContain(`/models/${model}:generateContent`);
          expect(JSON.parse(request?.body as string).generationConfig).toEqual(
            now < from
              ? { temperature: 0.7, candidateCount: 2, maxOutputTokens: 200 }
              : { maxOutputTokens: 200 },
          );
        }
      },
    );

    it('rejects a legacy thinking budget on the redirected Gemini 2.5 Pro ID before transport', async () => {
      vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 11, 1));
      const provider = new AIStudioChatProvider('gemini-2.5-pro', createBudgetedThinkingOptions());
      await expect(provider.callGemini('test')).rejects.toThrow(
        'gemini-2.5-pro does not support thinkingBudget',
      );
      expect(cache.fetchWithCache).not.toHaveBeenCalled();
    });

    it.each(['gemini-3.8-flash', 'gemini-3.7-flash'])(
      'rejects unsupported MINIMAL thinking before requesting %s',
      async (modelName) => {
        const latestProvider = new AIStudioChatProvider(modelName, {
          config: {
            apiKey: 'test-key',
            generationConfig: { thinkingConfig: { thinkingLevel: 'MINIMAL' } },
          },
        });

        await expect(latestProvider.callGemini('test prompt')).rejects.toThrow(
          `${modelName} does not support MINIMAL thinking`,
        );
        expect(cache.fetchWithCache).not.toHaveBeenCalled();
      },
    );

    it.each(['gemini-3.8-flash', 'gemini-3.7-flash'])(
      'rejects deprecated thinking budgets before requesting %s',
      async (modelName) => {
        const latestProvider = new AIStudioChatProvider(modelName, createBudgetedThinkingOptions());

        await expect(latestProvider.callGemini('test prompt')).rejects.toThrow(
          `${modelName} does not support thinkingBudget. Use thinkingLevel`,
        );
        expect(cache.fetchWithCache).not.toHaveBeenCalled();
      },
    );

    it('should normalize Gemini TTS audio and send the required audio generation config', async () => {
      const ttsProvider = new AIStudioChatProvider('gemini-2.5-flash-preview-tts', {
        config: { apiKey: 'test-key', generationConfig: { response_modalities: ['audio'] } },
      });
      const pcm = Buffer.from([1, 2, 3, 4]);
      vi.mocked(cache.fetchWithCache).mockResolvedValueOnce(
        createMockFetchResponse({
          candidates: [
            {
              content: {
                parts: [
                  {
                    inlineData: {
                      mimeType: 'audio/L16;codec=pcm;rate=24000',
                      data: pcm.toString('base64'),
                    },
                  },
                ],
              },
            },
          ],
          usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5, totalTokenCount: 15 },
        }),
      );

      const result = await ttsProvider.callApi('Say hello.');

      expect(result.audio).toMatchObject({ format: 'wav', sampleRate: 24_000, channels: 1 });
      const wav = Buffer.from(result.audio?.data ?? '', 'base64');
      expect(wav.subarray(0, 4).toString()).toBe('RIFF');
      expect(wav.subarray(8, 12).toString()).toBe('WAVE');
      expect(wav.subarray(44)).toEqual(pcm);
      const body = JSON.parse(
        vi.mocked(cache.fetchWithCache).mock.calls.at(-1)?.[1]?.body as string,
      );
      expect(body.generationConfig).toMatchObject({
        responseModalities: ['AUDIO'],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: 'Kore' } } },
      });
      expect(body.generationConfig.response_modalities).toBeUndefined();
    });

    it('should call the Gemini API and return the response with token usage', async () => {
      const mockResponse = createGeminiUsageResponse();

      vi.mocked(cache.fetchWithCache).mockResolvedValue(mockResponse as any);
      vi.mocked(util.maybeCoerceToGeminiFormat).mockImplementation(createPreparedTestPrompt);

      const response = await provider.callGemini('test prompt');

      // gemini-pro: input=0.5/1M, output=1.5/1M -> (10*0.5 + 5*1.5)/1M = 12.5/1M
      expect(response.cost).toBeCloseTo(0.0000125, 10);
      expect(response).toMatchObject({
        output: 'response text',
        tokenUsage: {
          prompt: 10,
          completion: 5,
          total: 15,
          numRequests: 1,
        },
        raw: mockResponse.data,
        cached: false,
        metadata: {},
      });

      expect(cache.fetchWithCache).toHaveBeenCalledWith(
        expect.stringContaining('v1beta/models/gemini-pro:generateContent'),
        expect.objectContaining({
          method: 'POST',
          body: expect.stringContaining(
            '"contents":[{"parts":[{"text":"test prompt"}],"role":"user"}]',
          ),
        }),
        expect.any(Number),
        'json',
        false,
      );
    });

    it('should handle cached responses correctly', async () => {
      const mockResponse = {
        data: {
          candidates: [{ content: { parts: [{ text: 'cached response' }] } }],
          usageMetadata: {
            totalTokenCount: 15,
          },
        },
        cached: true,
      };

      vi.mocked(cache.fetchWithCache).mockResolvedValue(mockResponse as any);
      vi.mocked(util.maybeCoerceToGeminiFormat).mockImplementation(createPreparedTestPrompt);

      const response = await provider.callGemini('test prompt');

      expect(response).toMatchObject({
        output: 'cached response',
        tokenUsage: {
          cached: 15,
          total: 15,
          numRequests: 0,
          incurredTokenUsage: {},
        },
        raw: mockResponse.data,
        cached: true,
        metadata: {},
      });
    });

    it('should use v1alpha API for thinking model', async () => {
      provider = new AIStudioChatProvider('gemini-2.0-flash-thinking-exp', createApiKeyOptions());
      const mockResponse = {
        data: {
          candidates: [{ content: { parts: [{ text: 'thinking response' }] } }],
        },
        cached: false,
      };

      vi.mocked(cache.fetchWithCache).mockResolvedValue(mockResponse as any);
      vi.mocked(util.maybeCoerceToGeminiFormat).mockImplementation(createPreparedTestPrompt);

      await provider.callGemini('test prompt');

      expect(cache.fetchWithCache).toHaveBeenCalledWith(
        expect.stringContaining('v1alpha/models/gemini-2.0-flash-thinking-exp:generateContent'),
        expect.any(Object),
        expect.any(Number),
        'json',
        false,
      );
    });

    it.each(['gemini-3-flash-preview', 'gemini-3.6-flash', 'gemini-3.5-flash-lite'])(
      'should use v1beta API for %s',
      async (modelId) => {
        // Regression: all Gemini 3.x models use v1beta, including dash-named
        // gemini-3-* preview IDs that were previously forced onto v1alpha.
        provider = new AIStudioChatProvider(modelId, createApiKeyOptions());
        const mockResponse = {
          data: {
            candidates: [{ content: { parts: [{ text: 'gemini 3 response' }] } }],
          },
          cached: false,
        };

        vi.mocked(cache.fetchWithCache).mockResolvedValue(mockResponse as any);
        vi.mocked(util.maybeCoerceToGeminiFormat).mockImplementation(createPreparedTestPrompt);

        await provider.callGemini('test prompt');

        expect(cache.fetchWithCache).toHaveBeenCalledWith(
          expect.stringContaining(`v1beta/models/${modelId}:generateContent`),
          expect.any(Object),
          expect.any(Number),
          'json',
          false,
        );
      },
    );

    it('should handle API call errors', async () => {
      const provider = new AIStudioChatProvider('gemini-pro', createApiKeyOptions());

      vi.mocked(util.maybeCoerceToGeminiFormat).mockImplementationOnce(createPreparedTestPrompt);

      vi.mocked(cache.fetchWithCache).mockRejectedValueOnce(new Error('API call failed'));

      const response = await provider.callGemini('test prompt');
      expect(response.error).toContain('API call failed');
    });

    it('should handle safety ratings', async () => {
      const mockResponse = {
        data: {
          candidates: [
            {
              content: { parts: [{ text: 'response text' }] },
              safetyRatings: [{ category: 'HARM_CATEGORY', probability: 'HIGH' }],
            },
          ],
          promptFeedback: {
            safetyRatings: [{ category: 'HARM_CATEGORY', probability: 'NEGLIGIBLE' }],
          },
        },
        cached: false,
      };

      vi.mocked(cache.fetchWithCache).mockResolvedValue(mockResponse as any);
      vi.mocked(util.maybeCoerceToGeminiFormat).mockImplementation(createPreparedTestPrompt);

      const response = await provider.callGemini('test prompt');

      expect(response.guardrails).toEqual({
        flaggedInput: false,
        flaggedOutput: true,
        flagged: true,
      });
    });

    it('should handle structured output with response schema', async () => {
      provider = new AIStudioChatProvider('gemini-pro', {
        config: {
          apiKey: 'test-key',
          generationConfig: {
            response_mime_type: 'application/json',
            response_schema: '{"type":"object","properties":{"name":{"type":"string"}}}',
          },
        },
      });

      const mockResponse = {
        data: {
          candidates: [
            {
              content: {
                parts: [{ text: '{"name":"John"}' }],
                role: 'model',
              },
              finishReason: 'STOP',
            },
          ],
          usageMetadata: createImageUsageCounts(5, 15),
        },
        cached: false,
      };

      vi.mocked(cache.fetchWithCache).mockResolvedValue(mockResponse as any);
      vi.mocked(util.maybeCoerceToGeminiFormat).mockImplementation(createPreparedTestPrompt);

      const response = await provider.callGemini('test prompt');

      expect(response.tokenUsage).toEqual({
        prompt: 10,
        completion: 5,
        total: 15,
        numRequests: 1,
      });

      expect(cache.fetchWithCache).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          body: expect.stringContaining('"response_mime_type":"application/json"'),
        }),
        expect.any(Number),
        'json',
        false,
      );
    });

    it('should handle multipart messages', async () => {
      const mockResponse = {
        data: {
          candidates: [{ content: { parts: [{ text: 'multipart response' }] } }],
        },
        cached: false,
      };

      vi.mocked(cache.fetchWithCache).mockResolvedValue(mockResponse as any);
      vi.mocked(util.maybeCoerceToGeminiFormat).mockImplementation(function () {
        return {
          contents: [
            {
              role: 'user',
              parts: [{ text: 'First part' }, { text: 'Second part' }],
            },
          ],
          coerced: false,
          systemInstruction: undefined,
        };
      });

      const response = await provider.callGemini('First part\nSecond part');

      expect(response.output).toBe('multipart response');
      expect(cache.fetchWithCache).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          body: expect.stringMatching(/parts.*First part.*Second part/),
        }),
        expect.any(Number),
        'json',
        false,
      );
    });

    it('should handle additional configuration options', async () => {
      provider = new AIStudioChatProvider('gemini-pro', {
        config: {
          apiKey: 'test-key',
          generationConfig: {
            temperature: 0.9,
            topP: 0.95,
            topK: 50,
            maxOutputTokens: 200,
            stopSequences: ['END'],
          },
        },
      });

      const mockResponse = createGeminiTextResponse();

      vi.mocked(cache.fetchWithCache).mockResolvedValue(mockResponse as any);
      vi.mocked(util.maybeCoerceToGeminiFormat).mockImplementation(createPreparedTestPrompt);

      await provider.callGemini('test prompt');

      expect(cache.fetchWithCache).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          body: expect.stringContaining(
            '"generationConfig":{"temperature":0.9,"topP":0.95,"topK":50,"maxOutputTokens":200,"stopSequences":["END"]}',
          ),
        }),
        expect.any(Number),
        'json',
        false,
      );
    });

    it.each(['gemini-3.6-flash', 'gemini-3.5-flash-lite'])(
      'should omit deprecated sampling parameters for %s',
      async (modelId) => {
        provider = new AIStudioChatProvider(modelId, {
          config: {
            apiKey: 'test-key',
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
        vi.mocked(cache.fetchWithCache).mockResolvedValue(createGeminiTextResponse() as any);
        vi.mocked(util.maybeCoerceToGeminiFormat).mockReturnValue({
          contents: [{ role: 'user', parts: [{ text: 'test prompt' }] }],
          coerced: false,
          systemInstruction: undefined,
        });

        await provider.callGemini('test prompt');

        const body = JSON.parse(
          vi.mocked(cache.fetchWithCache).mock.calls.at(-1)?.[1]?.body as string,
        );
        expect(body.generationConfig).toEqual({ maxOutputTokens: 200 });
      },
    );

    it('should handle API version selection', async () => {
      const v1alphaProvider = new AIStudioChatProvider(
        'gemini-2.0-flash-thinking-exp',
        createApiKeyOptions(),
      );
      const v1betaProvider = new AIStudioChatProvider('gemini-pro', createApiKeyOptions());

      const mockResponse = createGeminiTextResponse('response');

      vi.mocked(cache.fetchWithCache).mockResolvedValue(mockResponse as any);
      vi.mocked(util.maybeCoerceToGeminiFormat).mockImplementation(createPreparedTestPrompt);

      await v1alphaProvider.callGemini('test prompt');
      await v1betaProvider.callGemini('test prompt');

      expect(cache.fetchWithCache).toHaveBeenNthCalledWith(
        1,
        expect.stringContaining('v1alpha'),
        expect.any(Object),
        expect.any(Number),
        'json',
        false,
      );

      expect(cache.fetchWithCache).toHaveBeenNthCalledWith(
        2,
        expect.stringContaining('v1beta'),
        expect.any(Object),
        expect.any(Number),
        'json',
        false,
      );
    });

    it('should allow explicit apiVersion override', async () => {
      // Test that config.apiVersion takes precedence over auto-detection
      const providerWithOverride = new AIStudioChatProvider('gemini-pro', {
        config: {
          apiKey: 'test-key',
          apiVersion: 'v1', // Override default v1beta
        },
      });

      const mockResponse = createGeminiTextResponse('response');

      vi.mocked(cache.fetchWithCache).mockResolvedValue(mockResponse as any);
      vi.mocked(util.maybeCoerceToGeminiFormat).mockImplementation(createPreparedTestPrompt);

      await providerWithOverride.callGemini('test prompt');

      // Should use v1 instead of auto-detected v1beta
      expect(cache.fetchWithCache).toHaveBeenCalledWith(
        expect.stringContaining('/v1/models/gemini-pro:generateContent'),
        expect.any(Object),
        expect.any(Number),
        'json',
        false,
      );
      // Ensure it's not using the auto-detected version
      expect(cache.fetchWithCache).not.toHaveBeenCalledWith(
        expect.stringContaining('v1beta'),
        expect.any(Object),
        expect.any(Number),
        expect.any(String),
        expect.any(Boolean),
      );
    });

    it('should pass custom headers to the Gemini API', async () => {
      provider = new AIStudioChatProvider('gemini-pro', {
        config: {
          apiKey: 'test-key',
          headers: {
            'X-Custom-Header1': 'custom-value1',
            'X-Custom-Header2': 'custom-value2',
            'X-Custom-Header3': 'custom-value3',
          },
        },
      });

      const mockResponse = createGeminiUsageResponse();

      vi.mocked(cache.fetchWithCache).mockResolvedValue(mockResponse as any);
      vi.mocked(util.maybeCoerceToGeminiFormat).mockImplementation(createPreparedTestPrompt);

      await provider.callGemini('test prompt');

      expect(cache.fetchWithCache).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          headers: expect.objectContaining({
            'Content-Type': 'application/json',
            'X-Custom-Header1': 'custom-value1',
            'X-Custom-Header2': 'custom-value2',
            'X-Custom-Header3': 'custom-value3',
          }),
        }),
        expect.any(Number),
        'json',
        false,
      );
    });

    describe('thinking token tracking', () => {
      it('should track thinking tokens when present in response', async () => {
        const provider = new AIStudioChatProvider(
          'gemini-2.5-flash',
          createBudgetedThinkingOptions(),
        );

        const mockResponse = {
          data: {
            candidates: [{ content: { parts: [{ text: 'response with thinking' }] } }],
            usageMetadata: {
              promptTokenCount: 10,
              candidatesTokenCount: 20,
              totalTokenCount: 30,
              thoughtsTokenCount: 50, // Thinking tokens
            },
          },
          cached: false,
        };

        vi.mocked(cache.fetchWithCache).mockResolvedValue(mockResponse as any);
        vi.mocked(util.maybeCoerceToGeminiFormat).mockImplementation(createPreparedTestPrompt);

        const response = await provider.callGemini('test prompt');

        expect(response.tokenUsage).toEqual({
          prompt: 10,
          completion: 20,
          total: 30,
          numRequests: 1,
          completionDetails: {
            reasoning: 50,
            acceptedPrediction: 0,
            rejectedPrediction: 0,
          },
        });
      });

      it('should handle response without thinking tokens', async () => {
        const provider = new AIStudioChatProvider('gemini-2.5-flash', createApiKeyOptions());

        const mockResponse = {
          data: {
            candidates: [{ content: { parts: [{ text: 'response without thinking' }] } }],
            usageMetadata: {
              promptTokenCount: 10,
              candidatesTokenCount: 20,
              totalTokenCount: 30,
              // No thoughtsTokenCount field
            },
          },
          cached: false,
        };

        vi.mocked(cache.fetchWithCache).mockResolvedValue(mockResponse as any);
        vi.mocked(util.maybeCoerceToGeminiFormat).mockImplementation(createPreparedTestPrompt);

        const response = await provider.callGemini('test prompt');

        expect(response.tokenUsage).toEqual({
          prompt: 10,
          completion: 20,
          total: 30,
          numRequests: 1,
          // No completionDetails field when thoughtsTokenCount is absent
        });
      });

      it('should track thinking tokens with zero value', async () => {
        const provider = new AIStudioChatProvider(
          'gemini-2.5-flash',
          createBudgetedThinkingOptions(),
        );

        const mockResponse = {
          data: {
            candidates: [{ content: { parts: [{ text: 'response with zero thinking' }] } }],
            usageMetadata: {
              promptTokenCount: 10,
              candidatesTokenCount: 20,
              totalTokenCount: 30,
              thoughtsTokenCount: 0, // Zero thinking tokens
            },
          },
          cached: false,
        };

        vi.mocked(cache.fetchWithCache).mockResolvedValue(mockResponse as any);
        vi.mocked(util.maybeCoerceToGeminiFormat).mockImplementation(createPreparedTestPrompt);

        const response = await provider.callGemini('test prompt');

        expect(response.tokenUsage).toEqual({
          prompt: 10,
          completion: 20,
          total: 30,
          numRequests: 1,
          completionDetails: {
            reasoning: 0,
            acceptedPrediction: 0,
            rejectedPrediction: 0,
          },
        });
      });

      it('should track thinking tokens in cached responses', async () => {
        const provider = new AIStudioChatProvider(
          'gemini-2.5-flash',
          createBudgetedThinkingOptions(),
        );

        const mockResponse = {
          data: {
            candidates: [{ content: { parts: [{ text: 'cached response with thinking' }] } }],
            usageMetadata: {
              promptTokenCount: 10,
              candidatesTokenCount: 20,
              totalTokenCount: 80,
              thoughtsTokenCount: 50, // Thinking tokens in cached response
            },
          },
          cached: true,
        };

        vi.mocked(cache.fetchWithCache).mockResolvedValue(mockResponse as any);
        vi.mocked(util.maybeCoerceToGeminiFormat).mockImplementation(createPreparedTestPrompt);

        const response = await provider.callGemini('test prompt');

        expect(response.tokenUsage).toEqual({
          cached: 80,
          prompt: 10,
          completion: 20,
          total: 80,
          numRequests: 0,
          incurredTokenUsage: {},
          completionDetails: {
            reasoning: 50,
            acceptedPrediction: 0,
            rejectedPrediction: 0,
          },
        });
      });
    });

    it.each([
      { date: 'Wed, 07 Oct 2026 12:00:00 GMT', now: Date.UTC(2026, 9, 9), cost: 0.006 },
      { date: 'Fri, 09 Oct 2026 12:00:00 GMT', now: Date.UTC(2026, 9, 9), cost: 0.002625 },
      { date: 'Thu, 31 Dec 2026 12:00:00 GMT', now: Date.UTC(2027, 0, 2), cost: 0.002625 },
      { date: undefined, now: Date.UTC(2026, 9, 9), cost: 0.002625 },
      { date: 'not-a-date', now: Date.UTC(2026, 9, 9), cost: 0.002625 },
      {
        date: 'Fri, 09 Oct 2026 12:00:00 GMT',
        now: Date.UTC(2026, 9, 9),
        cost: 0.002625,
        cached: false,
      },
      { date: undefined, now: Date.UTC(2027, 0, 2), cost: 0.00525, cached: false },
    ])(
      'prices cached Gemini responses using their original HTTP date: %j',
      async ({ date, now, cost, cached = true }) => {
        vi.spyOn(Date, 'now').mockReturnValue(now);
        const provider = new AIStudioChatProvider('gemini-3.5-flash', createApiKeyOptions());
        vi.mocked(cache.fetchWithCache).mockResolvedValueOnce({
          ...createMockFetchResponse({
            candidates: [{ content: { parts: [{ text: 'cached response' }] } }],
            usageMetadata: {
              promptTokenCount: 1000,
              candidatesTokenCount: 500,
              totalTokenCount: 1500,
            },
          }),
          cached,
          headers: date === undefined ? {} : { date },
        });

        const result = await provider.callGemini('test prompt');

        expect(result.cost).toBeCloseTo(cost, 10);
        expect(result.cached).toBe(cached);
        expect(result.tokenUsage).toMatchObject({ total: 1500, numRequests: cached ? 0 : 1 });
      },
    );

    it('preserves custom costs when a cached response has a historical HTTP date', async () => {
      vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2027, 0, 2));
      const provider = new AIStudioChatProvider('gemini-3.5-flash', {
        config: { apiKey: 'test-key', inputCost: 0.00001, outputCost: 0.00002 },
      });
      vi.mocked(cache.fetchWithCache).mockResolvedValueOnce({
        ...createMockFetchResponse({
          candidates: [{ content: { parts: [{ text: 'cached response' }] } }],
          usageMetadata: {
            promptTokenCount: 1000,
            candidatesTokenCount: 500,
            totalTokenCount: 1500,
          },
        }),
        cached: true,
        headers: { date: 'Wed, 07 Oct 2026 12:00:00 GMT' },
      });

      const result = await provider.callGemini('test prompt');

      expect(result.cost).toBeCloseTo(0.02, 10);
      expect(result.cached).toBe(true);
    });

    it('should not double-count tool-use prompt tokens when pricing a standard Gemini response', async () => {
      const provider = new AIStudioChatProvider('gemini-2.5-flash', createApiKeyOptions());
      vi.mocked(cache.fetchWithCache).mockResolvedValueOnce(
        createMockFetchResponse({
          candidates: [{ content: { parts: [{ text: 'response' }] } }],
          usageMetadata: {
            promptTokenCount: 1_000,
            toolUsePromptTokenCount: 400,
            candidatesTokenCount: 500,
            totalTokenCount: 1_900,
          },
        }),
      );

      vi.mocked(util.maybeCoerceToGeminiFormat).mockReturnValue({
        contents: [{ role: 'user', parts: [{ text: 'test prompt' }] }],
        coerced: false,
        systemInstruction: undefined,
      });

      const result = await provider.callGemini('test prompt');

      expect(result.tokenUsage).toMatchObject({ prompt: 1_400, completion: 500, total: 1_900 });
      expect(result.cost).toBeCloseTo((1_400 * 0.3 + 500 * 2.5) / 1e6, 12);
    });

    describe('thinking token cost calculation', () => {
      it('should include thinking tokens in cost calculation', async () => {
        const provider = new AIStudioChatProvider('gemini-2.5-flash', createApiKeyOptions());

        const mockResponse = {
          data: {
            candidates: [{ content: { parts: [{ text: 'response with thinking' }] } }],
            usageMetadata: createThinkingTokenUsage(),
          },
          cached: false,
        };

        vi.mocked(cache.fetchWithCache).mockResolvedValue(mockResponse as any);
        vi.mocked(util.maybeCoerceToGeminiFormat).mockImplementation(createPreparedTestPrompt);

        const response = await provider.callGemini('test prompt');

        // gemini-2.5-flash: input=0.3/1e6, output=2.5/1e6
        // completionForCost = candidatesTokenCount + thoughtsTokenCount = 5 + 300 = 305
        // cost = 0.3e-6 * 10 + 2.5e-6 * 305 = 0.000003 + 0.0007625 = 0.0007655
        expect(response.cost).toBeCloseTo(0.0007655, 10);
      });

      it('should price cached and audio usage for AI Studio responses', async () => {
        // Exercise the original 3.5 rates before the Gemini API redirected this ID.
        vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 8, 1));
        const provider = new AIStudioChatProvider('gemini-3.5-flash', {
          config: { apiKey: 'test-key', passthrough: { service_tier: 'priority' } },
        });
        vi.mocked(cache.fetchWithCache).mockResolvedValue({
          data: {
            candidates: [{ content: { parts: [{ text: 'response' }] } }],
            usageMetadata: {
              promptTokenCount: 1_000,
              candidatesTokenCount: 500,
              totalTokenCount: 1_500,
              cachedContentTokenCount: 500,
              promptTokensDetails: [
                { modality: 'TEXT', tokenCount: 600 },
                { modality: 'AUDIO', tokenCount: 400 },
              ],
              cacheTokensDetails: [
                { modality: 'TEXT', tokenCount: 200 },
                { modality: 'AUDIO', tokenCount: 300 },
              ],
            },
          },
          cached: false,
        } as any);
        vi.mocked(util.maybeCoerceToGeminiFormat).mockImplementation(createPreparedTestPrompt);

        const response = await provider.callGemini('test prompt');

        expect(response.tokenUsage).toMatchObject({ prompt: 1_000, completion: 500, cached: 500 });
        expect(response.cost).toBeCloseTo(
          (1.8 * (400 * 1.5 + 200 * 0.15 + 100 * 1.5 + 300 * 0.15 + 500 * 9)) / 1e6,
          12,
        );
        const requestBody = JSON.parse(
          vi.mocked(cache.fetchWithCache).mock.calls.at(-1)?.[1]?.body as string,
        );
        expect(requestBody.service_tier).toBe('priority');
        expect(requestBody.serviceTier).toBeUndefined();
      });

      it('prices downgraded priority responses at the actual standard tier', async () => {
        const provider = new AIStudioChatProvider('gemini-3.5-flash-lite', {
          config: { apiKey: 'test-key', service_tier: 'priority' },
        });
        vi.mocked(cache.fetchWithCache).mockResolvedValue({
          data: {
            candidates: [{ content: { parts: [{ text: 'response' }] } }],
            usageMetadata: {
              promptTokenCount: 1_000,
              candidatesTokenCount: 100,
              totalTokenCount: 1_100,
            },
          },
          cached: false,
          headers: { 'x-gemini-service-tier': 'standard' },
        } as any);

        const response = await provider.callGemini('test prompt');

        expect(response.cost).toBeCloseTo(0.00055, 12);
        expect(response.metadata).toMatchObject({ serviceTier: 'standard' });
      });

      it('preserves the estimated cost for a cached thinking response', async () => {
        const provider = new AIStudioChatProvider('gemini-2.5-flash', createApiKeyOptions());

        const mockResponse = {
          data: {
            candidates: [{ content: { parts: [{ text: 'cached response' }] } }],
            usageMetadata: createThinkingTokenUsage(),
          },
          cached: true,
        };

        vi.mocked(cache.fetchWithCache).mockResolvedValue(mockResponse as any);
        vi.mocked(util.maybeCoerceToGeminiFormat).mockImplementation(createPreparedTestPrompt);

        const response = await provider.callGemini('test prompt');

        expect(response.cost).toBeCloseTo(0.0007655);
        expect(response.tokenUsage).toMatchObject({ numRequests: 0, incurredTokenUsage: {} });
      });

      it('should calculate cost correctly when thoughtsTokenCount is absent', async () => {
        const provider = new AIStudioChatProvider('gemini-2.5-flash', createApiKeyOptions());

        const mockResponse = {
          data: {
            candidates: [{ content: { parts: [{ text: 'response' }] } }],
            usageMetadata: {
              promptTokenCount: 10,
              candidatesTokenCount: 5,
              totalTokenCount: 15,
              // No thoughtsTokenCount field
            },
          },
          cached: false,
        };

        vi.mocked(cache.fetchWithCache).mockResolvedValue(mockResponse as any);
        vi.mocked(util.maybeCoerceToGeminiFormat).mockImplementation(createPreparedTestPrompt);

        const response = await provider.callGemini('test prompt');

        // gemini-2.5-flash: input=0.3/1e6, output=2.5/1e6
        // completionForCost = 5 + 0 = 5 (thoughtsTokenCount defaults to 0)
        // cost = 0.3e-6 * 10 + 2.5e-6 * 5 = 0.000003 + 0.0000125 = 0.0000155
        expect(response.cost).toBeCloseTo(0.0000155, 10);
      });
    });
  });
});

describe('AIStudioEmbeddingProvider', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(cache, 'fetchWithCache');
    vi.spyOn(util, 'maybeCoerceToGeminiFormat');
    vi.mocked(cache.fetchWithCache).mockReset();
    mockProcessEnv({ GOOGLE_API_KEY: 'test-key' });
  });

  function embeddingResponse(values: number[], promptTokenCount?: number) {
    return {
      data: {
        embedding: { values, shape: [1, values.length] },
        ...(promptTokenCount !== undefined && { usageMetadata: { promptTokenCount } }),
      },
      cached: false,
    };
  }

  it('returns a google:embedding: prefixed id', () => {
    const provider = new AIStudioEmbeddingProvider('gemini-embedding-001');
    expect(provider.id()).toBe('google:embedding:gemini-embedding-001');
    expect(provider.toString()).toBe('[Google AI Studio Embedding Provider gemini-embedding-001]');
  });

  it('honors a caller-supplied custom id override', () => {
    const provider = new AIStudioEmbeddingProvider('gemini-embedding-001', {
      id: 'custom-embed',
    });
    expect(provider.id()).toBe('custom-embed');
  });

  it('POSTs to the :embedContent endpoint and returns the values array', async () => {
    vi.mocked(cache.fetchWithCache).mockResolvedValue(embeddingResponse([0.1, 0.2, 0.3], 7) as any);

    const provider = new AIStudioEmbeddingProvider('gemini-embedding-001');
    const response = await provider.callEmbeddingApi('hello world');

    expect(cache.fetchWithCache).toHaveBeenCalledOnce();
    const [url, init] = vi.mocked(cache.fetchWithCache).mock.calls[0];
    expect(url).toContain('/v1beta/models/gemini-embedding-001:embedContent');
    const body = JSON.parse((init as any).body);
    expect(body).toEqual({ content: { parts: [{ text: 'hello world' }] } });
    expect((init as any).headers['x-goog-api-key']).toBe('test-key');

    expect(response.embedding).toEqual([0.1, 0.2, 0.3]);
    expect(response.tokenUsage).toEqual({ total: 7, numRequests: 1 });
  });

  it('sends instructions as text and dimensions as a top-level field for Embedding 2', async () => {
    vi.mocked(cache.fetchWithCache).mockResolvedValue(embeddingResponse([0.1, 0.2]) as any);
    const provider = new AIStudioEmbeddingProvider('gemini-embedding-2', {
      config: { outputDimensionality: 256 },
    });
    const input = 'task: search result | query: electric cars';
    expect((await provider.callEmbeddingApi(input)).embedding).toEqual([0.1, 0.2]);
    const [url, init] = vi.mocked(cache.fetchWithCache).mock.calls[0];
    expect(url).toMatch(/models\/gemini-embedding-2:embedContent$/);
    expect(JSON.parse(String(init?.body))).toEqual({
      content: { parts: [{ text: input }] },
      outputDimensionality: 256,
    });
  });

  it.each([
    [
      { taskType: 'RETRIEVAL_QUERY' },
      'taskType. Include the task or title in the input text instead.',
    ],
    [{ title: 'Manual' }, 'title. Include the task or title in the input text instead.'],
    [{ autoTruncate: false }, 'autoTruncate. Omit this option when using embedContent.'],
  ] as const)(
    'rejects unsupported Embedding 2 options before sending a request: %j',
    async (config, message) => {
      const provider = new AIStudioEmbeddingProvider('gemini-embedding-2', { config });
      expect(await provider.callEmbeddingApi('text')).toEqual({
        error: `gemini-embedding-2 does not support ${message}`,
      });
      expect(cache.fetchWithCache).not.toHaveBeenCalled();
    },
  );

  it.each([{ values: [] }, { values: [null] }, { values: ['0.1'] }, { values: 'string' }])(
    'rejects malformed embedding values: %j',
    async ({ values }) => {
      const data = { embedding: { values } };
      vi.mocked(cache.fetchWithCache).mockResolvedValue({ data, cached: false } as any);
      const provider = new AIStudioEmbeddingProvider('gemini-embedding-2');
      expect(await provider.callEmbeddingApi('text')).toEqual({
        error: 'No valid embedding vector in Google AI Studio response.',
      });
    },
  );

  it('reports cost for priced embedding models', async () => {
    vi.mocked(cache.fetchWithCache).mockResolvedValue(embeddingResponse([0.1, 0.2], 10_000) as any);

    const provider = new AIStudioEmbeddingProvider('embedding-2-preview');
    const response = await provider.callEmbeddingApi('hello world');

    // $0.20 per 1M input tokens
    expect(response.cost).toBeCloseTo(0.002, 10);
  });

  it('preserves estimated cost for cached embedding responses', async () => {
    vi.mocked(cache.fetchWithCache).mockResolvedValue({
      data: {
        embedding: { values: [0.1, 0.2] },
        usageMetadata: { promptTokenCount: 10_000 },
      },
      cached: true,
    } as any);

    const provider = new AIStudioEmbeddingProvider('embedding-2-preview');
    const response = await provider.callEmbeddingApi('hello world');

    expect(response.cached).toBe(true);
    expect(response.cost).toBeCloseTo(0.002, 10);
    expect(response.tokenUsage).toMatchObject({ numRequests: 0, incurredTokenUsage: {} });
  });

  it('omits cost when the response has no usage metadata', async () => {
    vi.mocked(cache.fetchWithCache).mockResolvedValue(embeddingResponse([0.1, 0.2]) as any);

    const provider = new AIStudioEmbeddingProvider('embedding-2-preview');
    const response = await provider.callEmbeddingApi('hello world');

    expect(response.cost).toBeUndefined();
    expect(response.tokenUsage).toEqual({ numRequests: 1 });
  });

  it('forwards taskType, outputDimensionality, and title from config', async () => {
    vi.mocked(cache.fetchWithCache).mockResolvedValue(embeddingResponse([0.1], 1) as any);

    const provider = new AIStudioEmbeddingProvider('gemini-embedding-001', {
      config: {
        taskType: 'RETRIEVAL_DOCUMENT',
        outputDimensionality: 256,
        title: 'My Doc',
      } as any,
    });
    await provider.callEmbeddingApi('x');

    const body = JSON.parse((vi.mocked(cache.fetchWithCache).mock.calls[0][1] as any).body);
    expect(body).toMatchObject({
      content: { parts: [{ text: 'x' }] },
      taskType: 'RETRIEVAL_DOCUMENT',
      outputDimensionality: 256,
      title: 'My Doc',
    });
  });

  it('returns a clear error when no API key is configured', async () => {
    mockProcessEnv({
      GOOGLE_API_KEY: undefined,
      GEMINI_API_KEY: undefined,
      PALM_API_KEY: undefined,
    });
    const provider = new AIStudioEmbeddingProvider('gemini-embedding-001');
    const response = await provider.callEmbeddingApi('hello');
    expect(response.error).toContain('Google API key is not set');
    expect(cache.fetchWithCache).not.toHaveBeenCalled();
  });

  it('rejects non-string embedding inputs before making a request', async () => {
    const provider = new AIStudioEmbeddingProvider('gemini-embedding-001');
    const response = await provider.callEmbeddingApi(123 as any);

    expect(response.error).toContain('Invalid input type for embedding API');
    expect(cache.fetchWithCache).not.toHaveBeenCalled();
  });

  it('surfaces fetch failures as API call errors', async () => {
    vi.mocked(cache.fetchWithCache).mockRejectedValue(new Error('network down'));

    const provider = new AIStudioEmbeddingProvider('gemini-embedding-001');
    const response = await provider.callEmbeddingApi('hello');

    expect(response.embedding).toBeUndefined();
    expect(response.error).toContain('API call error: Error: network down');
  });

  it('preserves Google API error details when the response has no values', async () => {
    vi.mocked(cache.fetchWithCache).mockResolvedValue({
      data: { error: { message: 'bad' } },
      cached: false,
    } as any);

    const provider = new AIStudioEmbeddingProvider('gemini-embedding-001');
    const response = await provider.callEmbeddingApi('hello');
    expect(response.embedding).toBeUndefined();
    expect(response.error).toBe('Google AI Studio embedding API error: bad');
  });

  it('marks responses as cached without a new request', async () => {
    vi.mocked(cache.fetchWithCache).mockResolvedValue({
      ...(embeddingResponse([0.1, 0.2], 3) as any),
      cached: true,
    });

    const provider = new AIStudioEmbeddingProvider('gemini-embedding-001');
    const response = await provider.callEmbeddingApi('hello');

    expect(response.cached).toBe(true);
    expect(response.tokenUsage).toEqual({
      cached: 3,
      total: 3,
      numRequests: 0,
      incurredTokenUsage: {},
    });
  });

  it('does not support text inference via callApi', async () => {
    const provider = new AIStudioEmbeddingProvider('gemini-embedding-001');
    const response = await provider.callApi('hello');
    expect(response.error).toContain('embedding provider');
  });
});
