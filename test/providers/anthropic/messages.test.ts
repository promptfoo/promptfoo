import path from 'node:path';

import { satisfies } from 'semver';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearCache,
  disableCache,
  enableCache,
  getCache,
  withCacheNamespace,
} from '../../../src/cache';
import cliState from '../../../src/cliState';
import { getEnvOverridesProvider, setEnvOverridesProvider } from '../../../src/envOverrides';
import logger from '../../../src/logger';
import * as oauth from '../../../src/providers/anthropic/claudeCodeAuth';
import { AnthropicCompletionProvider } from '../../../src/providers/anthropic/completion';
import { hashAnthropicCacheValue } from '../../../src/providers/anthropic/generic';
import { AnthropicMessagesProvider } from '../../../src/providers/anthropic/messages';
import { loadApiProvider } from '../../../src/providers/index';
import { MCPClient } from '../../../src/providers/mcp/client';
import { providerRegistry } from '../../../src/providers/providerRegistry';
import { checkProviderApiKeys } from '../../../src/util/provider';
import { createMcpServerOptions } from '../../factories/literalFixtures';
import { mockProcessEnv } from '../../util/utils';
import { mockHttp } from '../mockHttp';
import { message, streamed, textResponse, type WireMessage } from './wireMessage';
import type Anthropic from '@anthropic-ai/sdk';
import type { ClientOptions } from '@anthropic-ai/sdk';
import type { Mocked } from 'vitest';

import type { AnthropicMessageOptions } from '../../../src/providers/anthropic/types';
import type { EnvOverrides } from '../../../src/types/env';

const { createProxyAgentFactory } = await vi.hoisted(() => import('../../factories/moduleMocks'));

const createSearchToolUse = (query: string) => ({
  type: 'tool_use' as const,
  id: 'toolu_search',
  name: 'search_companies',
  input: { query },
});

const createSearchTurn = (
  id: string = 'toolu_first',
  query: string = 'clean energy',
  inputTokens: number = 10,
  outputTokens: number = 5,
) => ({
  content: [
    {
      type: 'tool_use' as const,
      id,
      name: 'search_companies',
      input: { query },
    },
  ],
  stop_reason: 'tool_use',
  usage: { input_tokens: inputTokens, output_tokens: outputTokens, server_tool_use: null },
});

const createAnswerOutputFormat = () => ({
  output_format: {
    type: 'json_schema' as const,
    schema: { type: 'object' as const, properties: { answer: { type: 'string' as const } } },
  },
});

const createWeatherToolUse = () => ({
  type: 'tool_use' as const,
  id: 'toolu_weather',
  name: 'get_weather',
  input: { location: 'San Francisco' },
});

const createOptionalApiKeyOptions = () => ({
  config: { apiKeyRequired: false },
});

const mcpMocks = vi.hoisted(() => {
  const initialize = vi.fn();
  const cleanup = vi.fn();
  const getAllTools = vi.fn().mockReturnValue([]);
  const callTool = vi.fn();
  const instances: any[] = [];

  class MockMCPClient {
    initialize = initialize;
    cleanup = cleanup;
    getAllTools = getAllTools;
    callTool = callTool;

    constructor() {
      instances.push(this);
    }
  }

  return { callTool, cleanup, getAllTools, initialize, instances, MockMCPClient };
});

const claudeCodeAuthMocks = vi.hoisted(() => ({
  loadClaudeCodeCredential: vi.fn(),
}));

vi.mock('../../../src/providers/anthropic/claudeCodeAuth', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    loadClaudeCodeCredential: claudeCodeAuthMocks.loadClaudeCodeCredential,
  };
});

vi.mock('proxy-agent', createProxyAgentFactory());

vi.mock('../../../src/providers/mcp/client', async (importOriginal) => {
  return {
    ...(await importOriginal()),
    MCPClient: mcpMocks.MockMCPClient,
  };
});

const TEST_API_KEY = 'test-api-key';
const originalEnv = { ...process.env };
let mockMCPClient: Mocked<MCPClient> | undefined;

const createProvider = (
  model = 'claude-sonnet-4-6',
  options?: ConstructorParameters<typeof AnthropicMessagesProvider>[1],
): AnthropicMessagesProvider => {
  const created = new AnthropicMessagesProvider(model, options);
  created.label ||= `test:${model}`;
  const lastInstance = mcpMocks.instances[mcpMocks.instances.length - 1] as
    | Mocked<MCPClient>
    | undefined;
  if (lastInstance) {
    mockMCPClient = lastInstance;
  }
  return created;
};

const anthropicCacheIdentityHash = () =>
  hashAnthropicCacheValue({
    apiBaseUrl: undefined,
  });

const anthropicMessagesCacheKey = (modelName: string, params: unknown) =>
  `anthropic:messages:${modelName}:${anthropicCacheIdentityHash()}:${hashAnthropicCacheValue({ providerId: `anthropic:${modelName}`, providerLabel: `test:${modelName}` })}:${hashAnthropicCacheValue(params)}`;

const createMcpOptions = () => ({
  config: {
    mcp: createMcpServerOptions(),
  },
});

const http = mockHttp('ANTHROPIC_');

function reply(...messages: unknown[]) {
  for (const message of messages) {
    http.mockResolvedValueOnce(message instanceof Response ? message : Response.json(message));
  }
}

function rejection(message: string) {
  return Response.json(
    { type: 'error', error: { type: 'invalid_request_error', message } },
    { status: 400 },
  );
}

function body(index = 0) {
  return http.mock.calls[index][0].clone().json();
}

function bodies() {
  return Promise.all(http.mock.calls.map((_, i) => body(i)));
}

function sentHeaders(index = 0) {
  return Object.fromEntries(http.mock.calls[index][0].headers);
}

function replyWithTurns(stream: boolean, messages: WireMessage[]) {
  reply(...messages.map((message) => (stream ? streamed(message) : message)));
}

const statusFormat = {
  type: 'json_schema',
  schema: {
    type: 'object',
    properties: { status: { type: 'string' } },
    required: ['status'],
    additionalProperties: false,
  },
} satisfies AnthropicMessageOptions['output_format'];

const upload = { type: 'container_upload', file_id: 'file_upload' };

function codeFiles(...ids: string[]) {
  return ids.map((file_id) => ({ type: 'code_execution_output', file_id }));
}

const bashFiles = [
  { type: 'bash_code_execution_output', file_id: 'file_bash' },
  { type: 'bash_code_execution_output', file_id: 'file_chart' },
];

const pythonFiles = codeFiles('file_python', 'file_report');

const encryptedFiles = codeFiles('file_encrypted', 'file_table');

const execution = { stderr: 'Warning', return_code: 0 };

const bashResult = {
  type: 'bash_code_execution_tool_result',
  tool_use_id: 'srvtoolu_bash',
  content: {
    type: 'bash_code_execution_result',
    stdout: 'Bash log',
    ...execution,
    content: bashFiles,
  },
};

const pythonResult = {
  type: 'code_execution_tool_result',
  tool_use_id: 'srvtoolu_python',
  content: {
    type: 'code_execution_result',
    stdout: 'Python log',
    ...execution,
    content: pythonFiles,
  },
};

const encryptedResult = {
  type: 'code_execution_tool_result',
  tool_use_id: 'srvtoolu_encrypted',
  content: {
    type: 'encrypted_code_execution_result',
    encrypted_stdout: 'Encrypted payload',
    ...execution,
    content: encryptedFiles,
  },
};

async function requestParams(model: string, config?: AnthropicMessageOptions, env?: EnvOverrides) {
  const provider = createProvider(model, { config, env });
  const result = await provider.callApi('Test prompt');
  expect(result.error).toBeUndefined();
  return body(http.mock.calls.length - 1);
}

const weatherTools: Anthropic.Tool[] = [{ name: 'get_weather', input_schema: { type: 'object' } }];

const legacySearchKey =
  'anthropic:messages:claude-sonnet-4-6:69266b738600992b474e878e4557602e11e8ac3fc6b690d9e0115bcc5916f9d3:e273f053ec58c7da61244c3a76fadaf53a8d4742a9ac724658a411e704a1c314:ff54c95f8b888fc56516792d8e0d9b8878310500321b829b160f814d15d219ed';

describe('AnthropicMessagesProvider', () => {
  let provider: AnthropicMessagesProvider;

  beforeEach(() => {
    vi.clearAllMocks();
    http.mockImplementation(async () => Response.json(textResponse()));
    mockProcessEnv({ ...originalEnv, ANTHROPIC_API_KEY: TEST_API_KEY }, { clear: true });
    mockMCPClient = undefined;
    mcpMocks.instances.length = 0;
    mcpMocks.initialize.mockReset().mockResolvedValue(undefined);
    mcpMocks.cleanup.mockReset().mockResolvedValue(undefined);
    mcpMocks.callTool.mockReset();
    mcpMocks.getAllTools.mockReset();
    mcpMocks.getAllTools.mockReturnValue([]);
    claudeCodeAuthMocks.loadClaudeCodeCredential.mockReset();
  });

  afterEach(async () => {
    await providerRegistry.shutdownAll();
    enableCache();
    vi.clearAllMocks();
    await clearCache();
    mockProcessEnv(originalEnv, { clear: true });
    mcpMocks.instances.length = 0;
  });

  it('keeps cache policy independent of transport-managed authentication', async () => {
    class TransportAuthenticatedProvider extends AnthropicMessagesProvider {
      protected override validateAuthentication(): void {}
      protected override buildAnthropicClientOptions(options: ClientOptions) {
        return { ...options, authToken: 'managed-session' };
      }
    }
    const restore = mockProcessEnv({ ANTHROPIC_API_KEY: undefined });
    try {
      enableCache();
      const provider = new TransportAuthenticatedProvider('claude-3-5-sonnet-20241022', {
        config: { stream: false },
      });
      reply(textResponse('Paris'));
      await withCacheNamespace('transport-auth-policy', async () => {
        expect((await provider.callApi('Capital?')).output).toBe('Paris');
        expect((await provider.callApi('Capital?')).cached).toBe(true);
      });
      expect(http).toHaveBeenCalledTimes(1);
    } finally {
      restore();
    }
  });

  it('still validates credentials when an adapter disables response caching', async () => {
    class UncachedProvider extends AnthropicMessagesProvider {
      protected override shouldCacheResponses(): boolean {
        return false;
      }
    }
    const restore = mockProcessEnv({ ANTHROPIC_API_KEY: undefined });
    try {
      const provider = new UncachedProvider('claude-3-5-sonnet-20241022');
      await expect(provider.callApi('hello')).rejects.toThrow('Anthropic API key is not set');
    } finally {
      restore();
    }
  });

  describe('callApi', () => {
    const tools = weatherTools;
    let provider: AnthropicMessagesProvider;

    beforeEach(() => {
      provider = createProvider('claude-3-5-sonnet-20241022', {
        config: { tools },
      });
    });

    it('sends default message options and replays text with consecutive tool calls', async () => {
      const prompt = 'What is the forecast?';
      const first = { ...createWeatherToolUse(), caller: { type: 'direct' } };
      const second = { ...first, id: 'toolu_second', input: { location: 'London' } };
      reply({
        content: [
          { type: 'text', text: 'Checking.' },
          first,
          second,
          { type: 'text', text: 'Done.' },
        ],
        stop_reason: 'tool_use',
      });
      const fresh = await provider.callApi(prompt);
      expect(await body()).toEqual({
        model: 'claude-3-5-sonnet-20241022',
        max_tokens: 1024,
        temperature: 0,
        stream: false,
        tools,
        messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      });
      const output = ['Checking.', JSON.stringify(first), JSON.stringify(second), 'Done.'].join(
        '\n\n',
      );
      expect(fresh.output).toBe(output);
      expect(fresh.cost).toBeUndefined();
      expect(fresh.tokenUsage).toEqual({});
      const cached = await provider.callApi(prompt);
      expect(cached).toMatchObject({ cached: true, output });
      expect(http).toHaveBeenCalledOnce();

      disableCache();
      expect((await provider.callApi(prompt)).output).toBe('ok');
      expect(http).toHaveBeenCalledTimes(2);
    });

    it('forwards configured message options and merges extra_body into the request', async () => {
      const options = {
        tools,
        tool_choice: { type: 'tool' as const, name: 'get_weather' },
        cache_control: { type: 'ephemeral' as const },
        stop_sequences: ['\n\nHuman:', 'STOP'],
      };
      const extra_body = { top_p: 0.9, custom_param: 'test_value' };
      const params = await requestParams('claude-sonnet-4-6', { ...options, extra_body });
      expect(params).toMatchObject({ ...options, ...extra_body });
      expect(params).not.toHaveProperty('extra_body');
    });

    it('sends metadata without including it in the cache key', async () => {
      provider.config.metadata = { user_id: 'user-123' };
      reply({
        ...textResponse(),
        usage: { input_tokens: 10, output_tokens: 5, output_tokens_details: null },
      });
      const result = await provider.callApi('Test prompt');
      expect(result.tokenUsage).toEqual({ total: 15, prompt: 10, completion: 5 });
      expect((await body()).metadata).toEqual({ user_id: 'user-123' });
      provider.config.metadata = { user_id: 'user-456' };
      expect(await provider.callApi('Test prompt')).toMatchObject({ cached: true, output: 'ok' });
      expect(http).toHaveBeenCalledTimes(1);
    });

    it('separates replies when only the beta header changes and keeps the header out of the key', async () => {
      const provider = createProvider('claude-sonnet-4-6', {
        config: { beta: ['private-beta-a', 'second-beta'] },
      });
      const cache = await getCache();
      const set = vi.spyOn(cache, 'set');
      reply(textResponse('first'), textResponse('next'));

      expect((await provider.callApi('private prompt')).output).toBe('first');
      expect(sentHeaders()['anthropic-beta']).toBe('private-beta-a,second-beta');
      provider.config.beta = ['private-beta-b'];
      expect((await provider.callApi('private prompt')).output).toBe('next');
      expect(await provider.callApi('private prompt')).toMatchObject({
        output: 'next',
        cached: true,
      });
      expect(set).toHaveBeenCalledTimes(2);
      expect(set.mock.calls.map(([key]) => key).join(' ')).not.toMatch(
        /private-beta|private prompt/,
      );
    });

    it.each([
      { 'x-api-key': 'secret' },
      { 'x-api-key': 'secret', 'X-API-Key': 'duplicate' },
    ] satisfies Record<string, string>[])(
      'bypasses the response cache for prompt-level auth headers %j',
      async (headers) => {
        const provider = createProvider();
        const cache = await getCache();
        const get = vi.spyOn(cache, 'get');
        const set = vi.spyOn(cache, 'set');
        reply(textResponse('first'), textResponse('second'));

        const context = { prompt: { raw: 'Q', label: 'Q', config: { headers } }, vars: {} };
        expect((await provider.callApi('Q', context)).output).toBe('first');
        expect((await provider.callApi('Q', context)).output).toBe('second');
        expect(get).not.toHaveBeenCalled();
        expect(set).not.toHaveBeenCalled();
      },
    );

    it('keeps prompts and output out of debug logs', async () => {
      const debugSpy = vi.spyOn(logger, 'debug');
      reply(textResponse('Generated secret response'));
      const result = await provider.callApi('Sensitive prompt with sk-ant-secret');
      expect(result.output).toBe('Generated secret response');
      const debugLogs = JSON.stringify(debugSpy.mock.calls);
      expect(debugLogs).not.toContain('Sensitive prompt');
      expect(debugLogs).not.toContain('sk-ant-secret');
      expect(debugLogs).not.toContain('Generated secret response');
    });

    it('returns a plain-string cache entry with no usage', async () => {
      const provider = createProvider('claude-sonnet-4-6', { label: 'legacy' });
      await getCache().set(legacySearchKey, 'Old reply');
      expect(await provider.callApi('Search')).toMatchObject({
        output: 'Old reply',
        cached: true,
        tokenUsage: { numRequests: 0 },
      });
      expect(http).not.toHaveBeenCalled();
    });

    it('bills custom rates and reports zero reasoning without cache details', async () => {
      const provider = createProvider('claude-3-5-sonnet-20241022', { config: { cost: 0.015 } });
      reply({
        ...textResponse(),
        usage: {
          input_tokens: 50,
          output_tokens: 50,
          output_tokens_details: { thinking_tokens: 0 },
        },
      });
      const result = await provider.callApi('Forecast?');
      expect(result.cost).toBe(1.5);
      expect(result.tokenUsage).toEqual({
        total: 100,
        prompt: 50,
        completion: 50,
        completionDetails: { reasoning: 0 },
      });
    });

    it('uses a thinking budget embedded in a JSON prompt and excludes it from message content', async () => {
      const provider = createProvider('claude-3-7-sonnet-20250219');
      const thinking = { type: 'enabled', budget_tokens: 3000 };
      await provider.callApi(JSON.stringify([{ role: 'user', content: 'Question?', thinking }]));
      const params = await body();
      expect(params.thinking).toEqual(thinking);
      expect(params.max_tokens).toBe(4024);
      expect(params.messages).toEqual([
        { role: 'user', content: [{ type: 'text', text: 'Question?' }] },
      ]);
      expect(params).not.toHaveProperty('system');
    });

    it.each([
      [
        undefined,
        'Start\n\nThinking: Checking...\nSignature: sig\n\nRedacted Thinking: encrypted\n\nEnd',
      ],
      [false, 'Start\n\nEnd'],
    ] as const)('renders thinking with showThinking=%s', async (showThinking, expected) => {
      reply({
        content: [
          { type: 'text', text: 'Start' },
          { type: 'thinking', thinking: 'Checking...', signature: 'sig' },
          { type: 'redacted_thinking', data: 'encrypted' },
          { type: 'thinking', thinking: '', signature: 'hidden' },
          { type: 'text', text: 'End' },
        ],
      });
      const provider = createProvider('claude-sonnet-4-6', { config: { showThinking } });
      expect((await provider.callApi('Question')).output).toBe(expected);
    });

    it('omits completed search blocks and joins citation fragments within a paragraph', async () => {
      const citations = [{ type: 'web_search_result_location', url: 'https://example.com' }];
      reply({
        stop_reason: 'end_turn',
        content: [
          { type: 'thinking', thinking: '', signature: 'sig' },
          { type: 'text', text: 'Searching.' },
          {
            type: 'server_tool_use',
            id: 'srvtoolu_1',
            name: 'web_search',
            input: { query: 'population' },
          },
          { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_1', content: [] },
          { type: 'text', text: '| Tokyo | ' },
          { type: 'text', text: '14.2 million', citations },
          { type: 'text', text: ' |\n| Delhi | ' },
          { type: 'text', text: '34.6 million', citations },
          { type: 'text', text: ' |' },
        ],
      });
      expect((await provider.callApi('Population?')).output).toBe(
        'Searching.\n\n| Tokyo | 14.2 million |\n| Delhi | 34.6 million |',
      );
    });

    it('adjusts sampling for manual thinking and allows tool_choice none', async () => {
      const warn = vi.spyOn(logger, 'warn');
      const params = await requestParams('claude-3-7-sonnet-20250219', {
        thinking: { type: 'enabled', budget_tokens: 2048 },
        temperature: 0,
        top_k: 40,
        top_p: 0.5,
        tools,
        tool_choice: 'none',
      });
      expect(params).toMatchObject({
        thinking: { type: 'enabled', budget_tokens: 2048 },
        max_tokens: 3072,
        tool_choice: { type: 'none' },
        top_p: 0.95,
      });
      for (const key of ['temperature', 'top_k']) {
        expect(params).not.toHaveProperty(key);
        expect(warn).toHaveBeenCalledWith(expect.stringContaining(key + ' is incompatible'));
      }
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('top_p must be between 0.95 and 1.0'),
      );
    });

    it('allows temperature and top_k when thinking is explicitly disabled', async () => {
      expect(
        await requestParams('claude-sonnet-4-6', {
          thinking: { type: 'disabled' },
          temperature: 0.7,
          top_k: 40,
        }),
      ).toMatchObject({
        thinking: { type: 'disabled' },
        temperature: 0.7,
        top_k: 40,
        max_tokens: 1024,
      });
    });

    it.each([undefined, 0.7])(
      'keeps top_p unclamped with disabled thinking, omitting temperature %s',
      async (temperature) => {
        const warn = vi.spyOn(logger, 'warn');
        const params = await requestParams('claude-opus-4-6', {
          thinking: { type: 'disabled' },
          temperature,
          top_p: 0.5,
          top_k: 40,
        });
        const diagnostic = expect.stringContaining('temperature is incompatible with top_p');
        if (temperature === undefined) {
          expect(warn).not.toHaveBeenCalledWith(diagnostic);
        } else {
          expect(warn).toHaveBeenCalledWith(diagnostic);
        }
        expect(params).toMatchObject({ top_p: 0.5, top_k: 40 });
        expect(params).not.toHaveProperty('temperature');
      },
    );

    it('prices fresh and cached replies with cache writes in the workspace inference region', async () => {
      const provider = createProvider('claude-opus-4-8');
      reply({
        ...textResponse(),
        usage: {
          input_tokens: 50,
          output_tokens: 20,
          cache_read_input_tokens: 100,
          cache_creation_input_tokens: 30,
          output_tokens_details: { thinking_tokens: 3 },
          inference_geo: 'us',
        },
      });
      const fresh = await provider.callApi('Forecast?');
      const cached = await provider.callApi('Forecast?');
      expect(fresh.guardrails).toBeUndefined();
      expect(fresh.tokenUsage).toEqual({
        prompt: 180,
        completion: 20,
        total: 200,
        completionDetails: {
          reasoning: 3,
          cacheReadInputTokens: 100,
          cacheCreationInputTokens: 30,
        },
      });
      // $5 input + $25 output + $0.50 reads + $6.25 writes per MTok. US inference adds 10%.
      expect(fresh.cost).toBeCloseTo(0.00108625, 10);
      expect(cached).toMatchObject({ cached: true, finishReason: 'stop' });
      expect(cached.tokenUsage).toEqual({ cached: 200, total: 200 });
      expect(cached.cost).toBeCloseTo(0.00108625, 10);
      expect(http).toHaveBeenCalledOnce();
    });

    it.each([
      ['model_context_window_exceeded', 'length'],
      [null, undefined],
      ['unknown_reason', 'unknown_reason'],
    ])('handles stop_reason %s', async (stop_reason, finishReason) => {
      reply({
        ...textResponse(),
        stop_reason,
      });
      const result = await provider.callApi('Test prompt');
      expect(result.output).toBe('ok');
      expect(result.finishReason).toBe(finishReason);
    });
  });

  describe('message input', () => {
    async function submit(raw: string) {
      await createProvider().callApi(raw);
      return body();
    }
    const text = (text: string) => ({ type: 'text', text });

    it('sends empty text as a user message', async () => {
      const prompt = '';
      expect(await submit(prompt)).toMatchObject({
        messages: [{ role: 'user', content: [text(prompt)] }],
      });
    });

    it('reads role headers, keeping repeated turns and continuation lines', async () => {
      const prompt = [
        'system: Be brief.',
        'user: Question: what season?',
        'In London.',
        'user: What month?',
        'assistant: Winter.',
        'December.',
      ].join('\n');
      expect(await submit(prompt)).toMatchObject({
        system: [text('Be brief.')],
        messages: [
          { role: 'user', content: [text('Question: what season?\nIn London.')] },
          { role: 'user', content: [text('What month?')] },
          { role: 'assistant', content: [text('Winter.\nDecember.')] },
        ],
      });
    });

    it('keeps a system-only prompt out of the user turns', async () => {
      expect(await submit('system: Be brief.')).toMatchObject({
        system: [text('Be brief.')],
        messages: [],
      });
    });

    it('preserves mixed JSON content, decoding data URLs and keeping bare image data', async () => {
      const barePng = {
        type: 'image',
        source: { type: 'base64', media_type: 'image/png', data: 'iVBORw==' },
      };
      const bareJpeg = {
        type: 'image',
        source: { type: 'base64', media_type: 'image/jpeg', data: '/9j/' },
      };
      const pngUrl = {
        type: 'image',
        source: { type: 'base64', data: 'data:image/png;base64,iVBORw==' },
      };
      const prompt = JSON.stringify([
        { role: 'system', content: 'Compare them.' },
        { role: 'user', content: [text('Describe these:'), bareJpeg, barePng, pngUrl] },
        { role: 'assistant', content: 'Two portraits.' },
      ]);

      expect(await submit(prompt)).toMatchObject({
        system: [text('Compare them.')],
        messages: [
          {
            role: 'user',
            content: [text('Describe these:'), bareJpeg, barePng, barePng],
          },
          { role: 'assistant', content: [text('Two portraits.')] },
        ],
      });
    });

    it('preserves separate system blocks and wraps plain JSON message text', async () => {
      const system = [text('Be brief.'), text('Use French.')];
      const prompt = JSON.stringify([
        { role: 'system', content: system },
        { role: 'user', content: 'Hi' },
      ]);
      expect(await submit(prompt)).toMatchObject({
        system,
        messages: [{ role: 'user', content: [text('Hi')] }],
      });
    });
  });

  describe('tool options and beta headers', () => {
    async function dispatch(tools: Anthropic.Messages.ToolUnion[]) {
      const params = await requestParams('claude-sonnet-4-6', { tools });
      const beta = sentHeaders()['anthropic-beta'];
      return { tools: params.tools, betas: beta ? beta.split(',') : [] };
    }
    const fetchBeta = 'web-fetch-2025-09-10';
    const structuredBeta = 'structured-outputs-2025-11-13';
    const custom: Anthropic.Tool = {
      name: 'get_weather',
      description: 'Get weather information',
      input_schema: {
        type: 'object',
        properties: { location: { type: 'string' } },
        required: ['location'],
      },
    };

    it('omits the empty tool list and beta header', async () => {
      expect(await dispatch([])).toEqual({ tools: undefined, betas: [] });
    });

    it('passes through custom and memory tools without enabling strict mode', async () => {
      const tools: Anthropic.Messages.ToolUnion[] = [
        custom,
        { ...custom, name: 'second_tool', strict: false },
        {
          type: 'memory_20250818',
          name: 'memory',
          allowed_callers: ['direct'],
          defer_loading: true,
          input_examples: [{ command: 'view', path: 'memories/project.md' }],
        },
      ];
      expect(await dispatch(structuredClone(tools))).toEqual({
        tools: tools,
        betas: [],
      });
    });

    it('passes through tool types that collide with Object.prototype members', async () => {
      const tools = ['constructor', '__proto__'].map((type) => ({
        type,
        name: 'custom',
        max_uses: 1,
      }));
      expect(await dispatch(tools as unknown as Anthropic.Tool[])).toEqual({
        tools: tools,
        betas: [],
      });
    });

    it.each([
      ['web_fetch_20250910', {}, [fetchBeta]],
      ['web_fetch_20260209', {}, []],
      ['web_fetch_20260309', { use_cache: false }, []],
      ['web_fetch_20260318', { use_cache: false, response_inclusion: 'excluded' }, []],
    ] as const)(
      'forwards the supported options and URL restrictions for %s',
      async (type, options, betas) => {
        const expected = {
          type,
          name: 'web_fetch',
          allowed_callers: ['direct', 'code_execution_20260521'],
          max_uses: 10,
          allowed_domains: ['docs.example.com', 'help.example.com'],
          blocked_domains: ['ads.example.com'],
          citations: { enabled: true },
          defer_loading: true,
          max_content_tokens: 50000,
          cache_control: { type: 'ephemeral' },
          strict: false,
          url_sources: { user_input: { type: 'none' }, server_tool_results: { type: 'all' } },
          ...options,
        } satisfies Anthropic.Messages.ToolUnion;
        // YAML config can contain a custom name and options introduced after this tool version.
        const config = {
          ...structuredClone(expected),
          name: 'fetch',
          use_cache: false,
          response_inclusion: 'excluded',
        };
        expect(await dispatch([config as Anthropic.Messages.ToolUnion])).toEqual({
          tools: [expected],
          betas: betas,
        });
      },
    );

    it.each([
      ['web_search_20250305', {}],
      ['web_search_20260209', {}],
      ['web_search_20260318', { response_inclusion: 'excluded' }],
    ] as const)('forwards the supported options for %s without a beta', async (type, options) => {
      const expected = {
        type,
        name: 'web_search',
        allowed_callers: ['direct', 'code_execution_20260521'],
        allowed_domains: ['docs.example.com', 'help.example.com'],
        blocked_domains: ['ads.example.com'],
        cache_control: { type: 'ephemeral' },
        defer_loading: true,
        max_uses: 3,
        user_location: { type: 'approximate', city: 'San Francisco', country: 'US' },
        ...options,
      } satisfies Anthropic.Messages.ToolUnion;
      const config = {
        ...structuredClone(expected),
        name: 'search',
        response_inclusion: 'excluded',
      };
      expect(await dispatch([config as Anthropic.Messages.ToolUnion])).toEqual({
        tools: [expected],
        betas: [],
      });
    });

    it('preserves mixed tools in order and requests each required beta once', async () => {
      const tools: Anthropic.Messages.ToolUnion[] = [
        { ...custom, strict: true },
        { type: 'web_fetch_20250910', name: 'web_fetch' },
        { type: 'web_fetch_20260309', name: 'web_fetch', use_cache: true },
        { type: 'web_fetch_20250910', name: 'web_fetch', max_uses: 2 },
        { type: 'web_search_20250305', name: 'web_search' },
        { ...custom, name: 'second_tool', strict: true },
      ];
      const { tools: processedTools, betas: requiredBetaFeatures } = await dispatch(
        structuredClone(tools),
      );
      expect(processedTools).toEqual(tools);
      expect(requiredBetaFeatures).toHaveLength(2);
      expect(requiredBetaFeatures).toEqual(expect.arrayContaining([fetchBeta, structuredBeta]));
    });

    it('adds the structured outputs beta for a strict server tool alone', async () => {
      const tool = { type: 'web_search_20250305', name: 'web_search', strict: true } as const;
      expect(await dispatch([{ ...tool }])).toEqual({
        tools: [tool],
        betas: [structuredBeta],
      });
    });
  });

  describe('MCP tool execution', () => {
    const mcpTool = {
      name: 'search_companies',
      description: 'Search sample company records.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string' },
        },
        required: ['query'],
      },
    };

    beforeEach(() => {
      disableCache();
      mcpMocks.getAllTools.mockReturnValue([mcpTool]);
    });

    afterEach(() => {
      enableCache();
    });

    it('executes MCP tool_use blocks and continues the Anthropic conversation with tool_result', async () => {
      provider = createProvider('claude-sonnet-4-6', createMcpOptions());

      mcpMocks.callTool.mockResolvedValueOnce({
        content: 'Found Acme Solar and Gridwise.',
      });

      const createSpy = vi
        .spyOn(provider.anthropic.messages, 'create')
        .mockResolvedValueOnce({
          content: [createSearchToolUse('clean energy')],
          stop_reason: 'tool_use',
          usage: { input_tokens: 10, output_tokens: 5, server_tool_use: null },
        } as Anthropic.Messages.Message)
        .mockResolvedValueOnce({
          content: [{ type: 'text', text: 'Acme Solar and Gridwise match your query.' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 7, output_tokens: 4, server_tool_use: null },
        } as Anthropic.Messages.Message);

      const result = await provider.callApi('Find clean energy companies');

      expect(result.output).toBe('Acme Solar and Gridwise match your query.');
      expect(result.finishReason).toBe('stop');
      expect(result.tokenUsage).toMatchObject({
        prompt: 17,
        completion: 9,
        total: 26,
      });
      expect(mcpMocks.callTool).toHaveBeenCalledWith('search_companies', {
        query: 'clean energy',
      });
      expect(createSpy).toHaveBeenCalledTimes(2);

      const secondRequest = createSpy.mock.calls[1][0] as Anthropic.Messages.MessageCreateParams;
      expect(secondRequest.messages.slice(-2)).toEqual([
        {
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 'toolu_search',
              name: 'search_companies',
              input: { query: 'clean energy' },
            },
          ],
        },
        {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu_search',
              content: 'Found Acme Solar and Gridwise.',
            },
          ],
        },
      ]);
    });

    it.each([
      { label: 'between_tools', stream: false },
      { label: 'streaming between_tools', stream: true },
      { label: 'summarized adaptive thinking', adaptive: true },
      { label: 'hidden thinking', showThinking: false },
      { label: 'structured output', structured: true },
      { label: 'an older model', model: 'claude-sonnet-4-6' },
      { label: 'previously combined progress', combined: true },
    ])('preserves MCP progress for Sonnet 5.5 with $label', async (options) => {
      const model = options.model ?? 'claude-sonnet-5-5';
      provider = createProvider(model, {
        config: {
          stream: options.stream,
          showThinking: options.showThinking,
          thinking: options.adaptive
            ? { type: 'adaptive', display: 'summarized' }
            : { type: 'between_tools' },
          ...(options.structured && createAnswerOutputFormat()),
          mcp: { enabled: true, server: { command: 'npm', args: ['start'] } },
        },
      });
      const messages: Anthropic.Messages.Message[] = [0, 1, 2].map((round) => ({
        id: `msg_${round}`,
        type: 'message',
        role: 'assistant',
        model,
        container: null,
        diagnostics: null,
        stop_details: null,
        stop_reason: round < 2 ? 'tool_use' : 'end_turn',
        stop_sequence: null,
        content: [
          { type: 'thinking', thinking: `Progress ${round}`, signature: `sig_${round}` },
          ...(round < 2
            ? ([
                {
                  type: 'tool_use',
                  id: `toolu_${round}`,
                  name: 'search_companies',
                  input: { query: `query ${round}` },
                  caller: { type: 'direct' },
                },
              ] satisfies Anthropic.Messages.ContentBlock[])
            : ([
                {
                  type: 'text',
                  text: options.structured ? '{"answer":"Acme Solar"}' : 'Acme Solar',
                  citations: null,
                },
              ] satisfies Anthropic.Messages.ContentBlock[])),
        ],
        usage: {
          input_tokens: 10,
          output_tokens: 5,
          cache_creation: null,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
          inference_geo: null,
          output_tokens_details: null,
          server_tool_use: null,
          service_tier: null,
          speed: null,
        },
      }));
      if (options.combined) {
        // Aggregated responses reuse blocks; distinct blocks can still have identical text.
        messages[0].content[0] = { ...messages[1].content[0] };
        messages[2].content.unshift(messages[1].content[0]);
      }
      const createSpy = vi.spyOn(provider.anthropic.messages, 'create');
      const streamSpy = vi.spyOn(provider.anthropic.messages, 'stream');
      for (const message of messages) {
        createSpy.mockResolvedValueOnce(message);
        streamSpy.mockReturnValueOnce({
          finalMessage: async () => message,
        } as ReturnType<typeof provider.anthropic.messages.stream>);
      }
      mcpMocks.callTool.mockResolvedValue({ content: 'Acme Solar' });

      const result = await provider.callApi('Find companies');

      const expectedProgress = (options.model ? [2] : options.combined ? [1, 1, 2] : [0, 1, 2])
        .map((round) => `Thinking: Progress ${round}\nSignature: sig_${round}`)
        .join('\n\n');
      expect(result.output).toEqual(
        options.structured
          ? { answer: 'Acme Solar' }
          : options.showThinking === false
            ? 'Acme Solar'
            : `${expectedProgress}\n\nAcme Solar`,
      );
      expect(result.tokenUsage).toMatchObject({ prompt: 30, completion: 15, total: 45 });
      expect(result.metadata?.toolCalls).toHaveLength(2);
      expect(result.error).toBeUndefined();
      const calls = options.stream ? streamSpy.mock.calls : createSpy.mock.calls;
      expect(calls).toHaveLength(3);
      expect(calls[2][0].messages.slice(-4)).toMatchObject([
        { role: 'assistant', content: messages[0].content },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_0' }] },
        { role: 'assistant', content: messages[1].content },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1' }] },
      ]);
    });

    it.each([
      ['cyber', 0.006],
      ['bio', 0.014],
    ] as const)(
      'prices each MCP request separately when the final request refuses %s',
      async (category, cost) => {
        provider = createProvider('claude-opus-5-5', createMcpOptions());
        mcpMocks.callTool.mockResolvedValueOnce({ content: 'Company details' });
        vi.spyOn(provider.anthropic.messages, 'create')
          .mockResolvedValueOnce({
            content: [
              { type: 'tool_use', id: 'toolu_search', name: 'search_companies', input: {} },
            ],
            stop_reason: 'tool_use',
            usage: { input_tokens: 1000, output_tokens: 100 },
          } as Anthropic.Messages.Message)
          .mockResolvedValueOnce({
            content: [],
            model: 'claude-opus-5-5',
            stop_reason: 'refusal',
            stop_details: { type: 'refusal', category, explanation: null },
            usage: { input_tokens: 2000, output_tokens: 0 },
          } as unknown as Anthropic.Messages.Message);

        const result = await provider.callApi('Find companies');

        expect(result.cost).toBeCloseTo(cost, 10);
        expect(result.tokenUsage).toMatchObject({ prompt: 3000, completion: 100, total: 3100 });
        expect(result.finishReason).toBe('content_filter');
      },
    );

    it('sums thinking tokens across MCP continuation rounds', async () => {
      provider = createProvider('claude-sonnet-4-6', createMcpOptions());

      mcpMocks.callTool.mockResolvedValueOnce({
        content: 'Found Acme Solar and Gridwise.',
      });

      vi.spyOn(provider.anthropic.messages, 'create')
        .mockResolvedValueOnce({
          content: [createSearchToolUse('clean energy')],
          stop_reason: 'tool_use',
          usage: {
            input_tokens: 10,
            output_tokens: 5,
            output_tokens_details: { thinking_tokens: 3 },
            server_tool_use: null,
          },
        } as Anthropic.Messages.Message)
        .mockResolvedValueOnce({
          content: [{ type: 'text', text: 'Acme Solar and Gridwise match your query.' }],
          stop_reason: 'end_turn',
          usage: {
            input_tokens: 7,
            output_tokens: 4,
            output_tokens_details: { thinking_tokens: 2 },
            server_tool_use: null,
          },
        } as Anthropic.Messages.Message);

      const result = await provider.callApi('Find clean energy companies');

      // Reasoning must aggregate like output_tokens does, not report the last round only
      expect(result.tokenUsage).toMatchObject({
        prompt: 17,
        completion: 9,
        total: 26,
        completionDetails: { reasoning: 5 },
      });
    });

    it('preserves cache TTL usage across MCP continuation rounds for billing', async () => {
      provider = createProvider('claude-opus-4-8', {
        config: {
          mcp: {
            enabled: true,
            server: {
              command: 'npm',
              args: ['start'],
            },
          },
        },
      });

      mcpMocks.callTool.mockResolvedValueOnce({ content: 'Found Acme Solar.' });

      vi.spyOn(provider.anthropic.messages, 'create')
        .mockResolvedValueOnce({
          content: [
            {
              type: 'tool_use',
              id: 'toolu_search',
              name: 'search_companies',
              input: { query: 'clean energy' },
            },
          ],
          stop_reason: 'tool_use',
          usage: {
            input_tokens: 10,
            output_tokens: 5,
            cache_read_input_tokens: 2,
            cache_creation_input_tokens: 7,
            cache_creation: {
              ephemeral_5m_input_tokens: 3,
              ephemeral_1h_input_tokens: 4,
            },
            server_tool_use: null,
          },
        } as Anthropic.Messages.Message)
        .mockResolvedValueOnce({
          content: [{ type: 'text', text: 'Acme Solar matches your query.' }],
          stop_reason: 'end_turn',
          usage: {
            input_tokens: 7,
            output_tokens: 4,
            cache_read_input_tokens: 1,
            cache_creation_input_tokens: 5,
            cache_creation: {
              ephemeral_5m_input_tokens: 2,
              ephemeral_1h_input_tokens: 3,
            },
            server_tool_use: null,
          },
        } as Anthropic.Messages.Message);

      const result = await provider.callApi('Find clean energy companies');

      expect(result.tokenUsage).toMatchObject({
        prompt: 32,
        completion: 9,
        total: 41,
        completionDetails: {
          cacheReadInputTokens: 3,
          cacheCreationInputTokens: 12,
        },
      });
      expect(result.cost).toBeCloseTo(0.00041275, 10);
    });

    it('does not cache MCP continuation results by default', async () => {
      enableCache();
      provider = createProvider('claude-sonnet-4-6', createMcpOptions());

      mcpMocks.callTool.mockResolvedValue({
        content: 'Fresh tool output.',
      });

      const createSpy = vi
        .spyOn(provider.anthropic.messages, 'create')
        .mockResolvedValueOnce({
          content: [
            {
              type: 'tool_use',
              id: 'toolu_first_cache',
              name: 'search_companies',
              input: { query: 'clean energy' },
            },
          ],
          stop_reason: 'tool_use',
          usage: { input_tokens: 10, output_tokens: 5, server_tool_use: null },
        } as Anthropic.Messages.Message)
        .mockResolvedValueOnce({
          content: [{ type: 'text', text: 'First fresh answer.' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 7, output_tokens: 4, server_tool_use: null },
        } as Anthropic.Messages.Message)
        .mockResolvedValueOnce({
          content: [
            {
              type: 'tool_use',
              id: 'toolu_second_cache',
              name: 'search_companies',
              input: { query: 'clean energy' },
            },
          ],
          stop_reason: 'tool_use',
          usage: { input_tokens: 11, output_tokens: 6, server_tool_use: null },
        } as Anthropic.Messages.Message)
        .mockResolvedValueOnce({
          content: [{ type: 'text', text: 'Second fresh answer.' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 8, output_tokens: 4, server_tool_use: null },
        } as Anthropic.Messages.Message);
      const cache = await getCache();
      const getSpy = vi.spyOn(cache, 'get');
      const setSpy = vi.spyOn(cache, 'set');

      const firstResult = await provider.callApi('Find clean energy companies');
      const secondResult = await provider.callApi('Find clean energy companies');

      expect(firstResult.output).toBe('First fresh answer.');
      expect(secondResult.output).toBe('Second fresh answer.');
      expect(createSpy).toHaveBeenCalledTimes(4);
      expect(mcpMocks.callTool).toHaveBeenCalledTimes(2);
      expect(getSpy).not.toHaveBeenCalled();
      expect(setSpy).not.toHaveBeenCalled();
    });

    it('leaves mixed MCP and non-MCP tool_use blocks on the existing output path', async () => {
      provider = createProvider('claude-sonnet-4-6', createMcpOptions());

      vi.spyOn(provider.anthropic.messages, 'create').mockResolvedValueOnce({
        content: [createSearchToolUse('clean energy'), createWeatherToolUse()],
        stop_reason: 'tool_use',
        usage: { input_tokens: 10, output_tokens: 5, server_tool_use: null },
      } as Anthropic.Messages.Message);

      const result = await provider.callApi('Find companies and weather');

      expect(mcpMocks.callTool).not.toHaveBeenCalled();
      expect(provider.anthropic.messages.create).toHaveBeenCalledTimes(1);
      expect(result.finishReason).toBe('tool_calls');
      expect(result.output).toContain('"name":"search_companies"');
      expect(result.output).toContain('"name":"get_weather"');
    });

    it('drops forced tool_choice on MCP continuation requests', async () => {
      provider = createProvider('claude-sonnet-4-6', {
        config: {
          tool_choice: 'required' as any,
          mcp: createMcpServerOptions(),
        },
      });

      mcpMocks.callTool.mockResolvedValueOnce({
        content: 'Found Acme Solar.',
      });

      const createSpy = vi
        .spyOn(provider.anthropic.messages, 'create')
        .mockResolvedValueOnce({
          content: [
            {
              type: 'tool_use',
              id: 'toolu_required',
              name: 'search_companies',
              input: { query: 'solar' },
            },
          ],
          stop_reason: 'tool_use',
          usage: { input_tokens: 10, output_tokens: 5, server_tool_use: null },
        } as Anthropic.Messages.Message)
        .mockResolvedValueOnce({
          content: [{ type: 'text', text: 'Acme Solar is a match.' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 7, output_tokens: 4, server_tool_use: null },
        } as Anthropic.Messages.Message);

      const result = await provider.callApi('Find solar companies');

      expect(result.output).toBe('Acme Solar is a match.');
      expect(createSpy).toHaveBeenCalledTimes(2);
      expect(createSpy.mock.calls[0][0]).toMatchObject({
        tool_choice: { type: 'any' },
      });
      expect(createSpy.mock.calls[1][0]).not.toHaveProperty('tool_choice');
    });

    it.each([
      {
        label: 'isError result with content',
        mcpResult: { content: 'lookup failed', isError: true },
        expectedContent: 'MCP Tool Error (search_companies): lookup failed',
      },
      {
        label: 'thrown error surfaced via the error field',
        mcpResult: { content: '', error: 'lookup failed' },
        expectedContent: 'MCP Tool Error (search_companies): lookup failed',
      },
      {
        label: 'error result without content',
        mcpResult: { content: '', isError: true },
        expectedContent: 'MCP Tool Error (search_companies): Tool returned an error result',
      },
    ])(
      'marks MCP tool_result blocks as errors before continuing the Anthropic conversation ($label)',
      async ({ mcpResult, expectedContent }) => {
        provider = createProvider('claude-sonnet-4-6', createMcpOptions());

        mcpMocks.callTool.mockResolvedValueOnce(mcpResult);

        const createSpy = vi
          .spyOn(provider.anthropic.messages, 'create')
          .mockResolvedValueOnce({
            content: [
              {
                type: 'tool_use',
                id: 'toolu_error',
                name: 'search_companies',
                input: { query: 'grid storage' },
              },
            ],
            stop_reason: 'tool_use',
            usage: { input_tokens: 10, output_tokens: 5, server_tool_use: null },
          } as Anthropic.Messages.Message)
          .mockResolvedValueOnce({
            content: [{ type: 'text', text: 'I could not complete that lookup.' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 7, output_tokens: 4, server_tool_use: null },
          } as Anthropic.Messages.Message);

        const result = await provider.callApi('Find grid storage companies');

        expect(result.output).toBe('I could not complete that lookup.');
        const secondRequest = createSpy.mock.calls[1][0] as Anthropic.Messages.MessageCreateParams;
        expect(secondRequest.messages.slice(-1)).toEqual([
          {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'toolu_error',
                content: expectedContent,
                is_error: true,
              },
            ],
          },
        ]);
      },
    );

    it('leaves non-MCP Anthropic tool_use blocks on the existing output path', async () => {
      provider = createProvider('claude-sonnet-4-6', createMcpOptions());

      vi.spyOn(provider.anthropic.messages, 'create').mockResolvedValueOnce({
        content: [createWeatherToolUse()],
        stop_reason: 'tool_use',
        usage: { input_tokens: 10, output_tokens: 5, server_tool_use: null },
      } as Anthropic.Messages.Message);

      const result = await provider.callApi('What is the weather?');

      expect(mcpMocks.callTool).not.toHaveBeenCalled();
      expect(provider.anthropic.messages.create).toHaveBeenCalledTimes(1);
      expect(result.finishReason).toBe('tool_calls');
      expect(result.output).toContain('"name":"get_weather"');
    });

    it('publishes executed MCP tool calls as metadata.toolCalls across rounds', async () => {
      provider = createProvider('claude-sonnet-4-6', createMcpOptions());

      mcpMocks.callTool
        .mockResolvedValueOnce({ content: 'Acme Solar, Helio Grid' })
        .mockResolvedValueOnce({ content: 'Acme Solar: 412 employees' });

      vi.spyOn(provider.anthropic.messages, 'create')
        .mockResolvedValueOnce({
          content: [
            {
              type: 'tool_use',
              id: 'toolu_1',
              name: 'search_companies',
              input: { query: 'solar' },
            },
          ],
          stop_reason: 'tool_use',
          usage: { input_tokens: 10, output_tokens: 5, server_tool_use: null },
        } as Anthropic.Messages.Message)
        .mockResolvedValueOnce({
          content: [
            {
              type: 'tool_use',
              id: 'toolu_2',
              name: 'search_companies',
              input: { query: 'Acme Solar headcount' },
            },
          ],
          stop_reason: 'tool_use',
          usage: { input_tokens: 8, output_tokens: 4, server_tool_use: null },
        } as Anthropic.Messages.Message)
        .mockResolvedValueOnce({
          content: [{ type: 'text', text: 'Acme Solar has 412 employees.' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 6, output_tokens: 3, server_tool_use: null },
        } as Anthropic.Messages.Message);

      const result = await provider.callApi('How big is Acme Solar?');

      // Both rounds are present, in call order, so a routing assertion can check
      // which tool ran and with what arguments.
      expect(result.metadata?.toolCalls).toEqual([
        {
          id: 'toolu_1',
          name: 'search_companies',
          input: { query: 'solar' },
          output: 'Acme Solar, Helio Grid',
          is_error: false,
        },
        {
          id: 'toolu_2',
          name: 'search_companies',
          input: { query: 'Acme Solar headcount' },
          output: 'Acme Solar: 412 employees',
          is_error: false,
        },
      ]);
    });

    it('marks a failed MCP tool call as is_error in metadata.toolCalls', async () => {
      provider = createProvider('claude-sonnet-4-6', createMcpOptions());

      mcpMocks.callTool.mockRejectedValueOnce(new Error('upstream refused'));

      vi.spyOn(provider.anthropic.messages, 'create')
        .mockResolvedValueOnce({
          content: [
            {
              type: 'tool_use',
              id: 'toolu_err',
              name: 'search_companies',
              input: { query: 'solar' },
            },
          ],
          stop_reason: 'tool_use',
          usage: { input_tokens: 10, output_tokens: 5, server_tool_use: null },
        } as Anthropic.Messages.Message)
        .mockResolvedValueOnce({
          content: [{ type: 'text', text: 'I could not reach the tool.' }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 6, output_tokens: 3, server_tool_use: null },
        } as Anthropic.Messages.Message);

      const result = await provider.callApi('How big is Acme Solar?');

      expect(result.metadata?.toolCalls).toMatchObject([
        { id: 'toolu_err', name: 'search_companies', is_error: true },
      ]);
      expect((result.metadata?.toolCalls as any[])[0].output).toContain('upstream refused');
    });

    it('omits metadata.toolCalls entirely when no MCP tool ran', async () => {
      provider = createProvider('claude-sonnet-4-6', createMcpOptions());

      vi.spyOn(provider.anthropic.messages, 'create').mockResolvedValue({
        content: [{ type: 'text', text: 'No tool needed.' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 4, output_tokens: 2, server_tool_use: null },
      } as Anthropic.Messages.Message);

      const result = await provider.callApi('Say hi');

      // An always-present empty array would break `metadata?.toolCalls?.length > 0`
      // filters, so the key is absent rather than empty.
      expect(result.metadata?.toolCalls).toBeUndefined();
    });

    it('keeps tool calls made before the max_tool_calls bail-out', async () => {
      provider = createProvider('claude-sonnet-4-6', {
        config: {
          max_tool_calls: 1,
          mcp: { enabled: true, server: { command: 'npm', args: ['start'] } },
        },
      });

      mcpMocks.callTool.mockResolvedValue({ content: 'Still needs another lookup.' });

      vi.spyOn(provider.anthropic.messages, 'create')
        .mockResolvedValueOnce(createSearchTurn() as Anthropic.Messages.Message)
        .mockResolvedValueOnce(
          createSearchTurn('toolu_second', 'solar', 8, 4) as Anthropic.Messages.Message,
        );

      const result = await provider.callApi('Find clean energy companies');

      // The run failed on the cap, but the first round did execute — that is the
      // evidence you need to debug why the cap was hit.
      expect(result.error).toContain('exceeded max_tool_calls=1');
      expect(result.metadata?.toolCalls).toMatchObject([
        { id: 'toolu_first', name: 'search_companies', is_error: false },
      ]);
    });

    it('returns an error when MCP tool execution exceeds max_tool_calls', async () => {
      provider = createProvider('claude-sonnet-4-6', {
        config: {
          max_tool_calls: 1,
          mcp: createMcpServerOptions(),
        },
      });

      mcpMocks.callTool.mockResolvedValue({
        content: 'Still needs another lookup.',
      });

      vi.spyOn(provider.anthropic.messages, 'create')
        .mockResolvedValueOnce(createSearchTurn() as Anthropic.Messages.Message)
        .mockResolvedValueOnce(
          createSearchTurn('toolu_second', 'solar', 8, 4) as Anthropic.Messages.Message,
        );

      const result = await provider.callApi('Find clean energy companies');

      expect(result.error).toContain('Anthropic MCP tool execution exceeded max_tool_calls=1');
      expect(result.tokenUsage).toMatchObject({
        prompt: 18,
        completion: 9,
        total: 27,
      });
      // Cost should still be tracked even when the loop cap aborts the eval —
      // tokens were spent across both rounds.
      expect(result.cost).toBeGreaterThan(0);
    });

    it('disables MCP tool execution when max_tool_calls is 0', async () => {
      // Regression: max_tool_calls: 0 is an explicit "do not auto-execute MCP
      // tools" guard, but 0 was treated as invalid and silently widened to the
      // default of 8, so tools ran anyway.
      provider = createProvider('claude-sonnet-4-6', {
        config: {
          max_tool_calls: 0,
          mcp: createMcpServerOptions(),
        },
      });

      const createSpy = vi.spyOn(provider.anthropic.messages, 'create').mockResolvedValueOnce({
        content: [createSearchToolUse('clean energy')],
        stop_reason: 'tool_use',
        usage: { input_tokens: 10, output_tokens: 5, server_tool_use: null },
      } as Anthropic.Messages.Message);

      const result = await provider.callApi('Find clean energy companies');

      // No tool was executed and no continuation request was made.
      expect(mcpMocks.callTool).not.toHaveBeenCalled();
      expect(createSpy).toHaveBeenCalledTimes(1);
      // The initial response is returned on the normal output path, not as an error.
      expect(result.error).toBeUndefined();
      expect(result.tokenUsage).toMatchObject({ prompt: 10, completion: 5 });
    });

    it('blocks parallel MCP tool execution when it would exceed max_tool_calls', async () => {
      provider = createProvider('claude-sonnet-4-6', {
        config: {
          max_tool_calls: 1,
          mcp: createMcpServerOptions(),
        },
      });

      vi.spyOn(provider.anthropic.messages, 'create').mockResolvedValueOnce({
        content: [
          {
            type: 'tool_use',
            id: 'toolu_first',
            name: 'search_companies',
            input: { query: 'solar' },
          },
          {
            type: 'tool_use',
            id: 'toolu_second',
            name: 'search_companies',
            input: { query: 'wind' },
          },
        ],
        stop_reason: 'tool_use',
        usage: { input_tokens: 10, output_tokens: 5, server_tool_use: null },
      } as Anthropic.Messages.Message);

      const result = await provider.callApi('Find clean energy companies');

      expect(result.error).toContain('Anthropic MCP tool execution exceeded max_tool_calls=1');
      expect(mcpMocks.callTool).not.toHaveBeenCalled();
      expect(result.cost).toBeGreaterThan(0);
    });

    it('resumes a follow-up turn that pauses after an MCP tool call', async () => {
      provider = createProvider('claude-sonnet-4-6', createMcpOptions());
      mcpMocks.callTool.mockResolvedValueOnce({ content: 'Found Acme Solar.' });
      const toolUseTurn = {
        content: [createSearchToolUse('solar')],
        stop_reason: 'tool_use',
        usage: { input_tokens: 10, output_tokens: 5 },
      } as Anthropic.Messages.Message;
      const pausedFollowUp = {
        content: [{ type: 'server_tool_use', id: 'srvtoolu_news', name: 'web_search', input: {} }],
        stop_reason: 'pause_turn',
        usage: { input_tokens: 20, output_tokens: 3 },
      } as unknown as Anthropic.Messages.Message;
      const create = vi
        .spyOn(provider.anthropic.messages, 'create')
        .mockResolvedValueOnce(toolUseTurn)
        .mockResolvedValueOnce(pausedFollowUp)
        .mockResolvedValueOnce({
          content: [
            { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_news', content: [] },
            { type: 'text', text: 'Acme Solar is expanding.' },
          ],
          stop_reason: 'end_turn',
          usage: { input_tokens: 30, output_tokens: 6 },
        } as unknown as Anthropic.Messages.Message);

      const result = await provider.callApi('Find solar companies in the news');

      expect(create).toHaveBeenCalledTimes(3);
      const resume = create.mock.calls[2][0] as Anthropic.Messages.MessageCreateParams;
      expect(resume.messages.slice(-3)).toEqual([
        { role: 'assistant', content: toolUseTurn.content },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'toolu_search', content: 'Found Acme Solar.' },
          ],
        },
        { role: 'assistant', content: pausedFollowUp.content },
      ]);
      expect(result.output).toContain('Acme Solar is expanding.');
      expect(result.metadata?.toolCalls).toHaveLength(1);
      expect(result.tokenUsage).toMatchObject({ prompt: 60, completion: 14, total: 74 });
    });

    it.each([
      { stream: false, structured: false },
      { stream: true, structured: false },
      { stream: false, structured: true },
      { stream: true, structured: true },
    ])(
      'retains paused files across an MCP handoff (stream: $stream, structured: $structured)',
      async ({ stream, structured }) => {
        enableCache();
        provider = createProvider('claude-sonnet-4-6', {
          config: {
            stream,
            mcp: { enabled: true, server: { command: 'npm', args: ['start'] } },
            ...(structured && createAnswerOutputFormat()),
          },
        });
        mcpMocks.callTool.mockResolvedValueOnce({ content: 'Found Acme Solar.' });
        const fileReferences = [
          { type: 'container_upload', file_id: 'file_paused' },
          { type: 'bash_code_execution_output', file_id: 'file_resumed' },
          { type: 'code_execution_output', file_id: 'file_final' },
        ] as const;
        const responses = [
          {
            content: [{ type: 'text', text: 'Preparing the report.' }, fileReferences[0]],
            stop_reason: 'pause_turn',
            usage: { input_tokens: 10, output_tokens: 5 },
          },
          {
            content: [
              {
                type: 'bash_code_execution_tool_result',
                tool_use_id: 'srvtoolu_report',
                content: {
                  type: 'bash_code_execution_result',
                  stdout: '',
                  stderr: '',
                  return_code: 0,
                  content: [fileReferences[1]],
                },
              },
              createSearchToolUse('solar'),
            ],
            stop_reason: 'tool_use',
            usage: { input_tokens: 20, output_tokens: 5 },
          },
          {
            content: [
              {
                type: 'code_execution_tool_result',
                tool_use_id: 'srvtoolu_summary',
                content: {
                  type: 'code_execution_result',
                  stdout: '',
                  stderr: '',
                  return_code: 0,
                  content: [fileReferences[2]],
                },
              },
              { type: 'text', text: structured ? '{"answer":"solar"}' : 'Solar report ready.' },
            ],
            stop_reason: 'end_turn',
            usage: { input_tokens: 30, output_tokens: 5 },
          },
        ] as Anthropic.Messages.Message[];
        const create = vi.spyOn(provider.anthropic.messages, 'create');
        const streamed = vi.spyOn(provider.anthropic.messages, 'stream');
        for (const response of responses) {
          if (stream) {
            streamed.mockReturnValueOnce({
              finalMessage: vi.fn().mockResolvedValue(response),
            } as unknown as ReturnType<typeof provider.anthropic.messages.stream>);
          } else {
            create.mockResolvedValueOnce(response);
          }
        }

        const result = await provider.callApi('Create a solar report');

        expect(result.output).toEqual(
          structured
            ? { answer: 'solar' }
            : `${JSON.stringify(fileReferences[2])}\n\nSolar report ready.`,
        );
        expect(result.metadata?.fileReferences).toEqual(fileReferences);
        expect(result.metadata?.toolCalls).toHaveLength(1);
        expect(result.tokenUsage).toMatchObject({ prompt: 60, completion: 15, total: 75 });
        expect(result.cost).toBeCloseTo(0.000405, 10);
        expect(result.cached).not.toBe(true);
        expect(result.error).toBeUndefined();
        expect(stream ? streamed : create).toHaveBeenCalledTimes(3);
      },
    );

    it.each([false, true])(
      'retains the latest container across paused and MCP turns with null containers (stream: %s)',
      async (stream) => {
        provider = createProvider('claude-sonnet-4-6', {
          config: {
            stream,
            mcp: { enabled: true, server: { command: 'npm', args: ['start'] } },
          },
        });
        mcpMocks.callTool.mockResolvedValue({ content: 'Found Acme Solar.' });
        const responses = [
          {
            content: [{ type: 'text', text: 'Preparing the search.' }],
            container: { id: 'container_turn', expires_at: '2026-09-30T00:00:00Z', skills: null },
            stop_reason: 'pause_turn',
          },
          {
            content: [createSearchToolUse('solar')],
            container: null,
            stop_reason: 'tool_use',
          },
          {
            content: [{ type: 'text', text: 'Checking the results.' }],
            container: {
              id: 'container_updated',
              expires_at: '2026-09-30T00:00:00Z',
              skills: null,
            },
            stop_reason: 'pause_turn',
          },
          {
            content: [
              {
                type: 'tool_use',
                id: 'toolu_details',
                name: 'search_companies',
                input: { query: 'Acme Solar' },
              },
            ],
            container: null,
            stop_reason: 'tool_use',
          },
          {
            content: [{ type: 'text', text: 'Acme Solar is a match.' }],
            container: null,
            stop_reason: 'end_turn',
          },
        ].map((response) => ({
          ...response,
          usage: { input_tokens: 10, output_tokens: 5 },
        })) as Anthropic.Messages.Message[];
        const create = vi.spyOn(provider.anthropic.messages, 'create');
        const streamed = vi.spyOn(provider.anthropic.messages, 'stream');
        for (const response of responses) {
          if (stream) {
            streamed.mockReturnValueOnce({
              finalMessage: vi.fn().mockResolvedValue(response),
            } as unknown as ReturnType<typeof provider.anthropic.messages.stream>);
          } else {
            create.mockResolvedValueOnce(response);
          }
        }

        const result = await provider.callApi('Find solar companies');

        const calls = stream ? streamed.mock.calls : create.mock.calls;
        expect(calls.map(([params]) => params.container)).toEqual([
          undefined,
          'container_turn',
          'container_turn',
          'container_updated',
          'container_updated',
        ]);
        expect(mcpMocks.callTool).toHaveBeenCalledTimes(2);
        expect(result.output).toBe('Acme Solar is a match.');
        expect(result.error).toBeUndefined();
      },
    );

    it('continues MCP tool execution through the streaming path', async () => {
      provider = createProvider('claude-sonnet-4-6', {
        config: {
          stream: true,
          mcp: createMcpServerOptions(),
        },
      });

      mcpMocks.callTool.mockResolvedValueOnce({
        content: 'Found Acme Solar.',
      });

      const streamSpy = vi
        .spyOn(provider.anthropic.messages, 'stream')
        .mockResolvedValueOnce({
          finalMessage: vi.fn().mockResolvedValue({
            content: [
              {
                type: 'tool_use',
                id: 'toolu_stream',
                name: 'search_companies',
                input: { query: 'solar' },
              },
            ],
            stop_reason: 'tool_use',
            usage: { input_tokens: 10, output_tokens: 5, server_tool_use: null },
          } as Anthropic.Messages.Message),
        } as any)
        .mockResolvedValueOnce({
          finalMessage: vi.fn().mockResolvedValue({
            content: [{ type: 'text', text: 'Acme Solar is a match.' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 7, output_tokens: 4, server_tool_use: null },
          } as Anthropic.Messages.Message),
        } as any);

      const result = await provider.callApi('Find solar companies');

      expect(result.output).toBe('Acme Solar is a match.');
      expect(streamSpy).toHaveBeenCalledTimes(2);
      const secondRequest = streamSpy.mock.calls[1][0] as Anthropic.Messages.MessageCreateParams;
      expect(secondRequest.messages.slice(-1)).toEqual([
        {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu_stream',
              content: 'Found Acme Solar.',
            },
          ],
        },
      ]);
    });

    describe('streamed tool argument parsing', () => {
      const createStreamResponse = (fragments?: string[]) => {
        const events = [
          {
            type: 'message_start',
            message: {
              id: 'msg_stream',
              type: 'message',
              role: 'assistant',
              model: 'claude-sonnet-4-6',
              content: [],
              stop_reason: null,
              stop_sequence: null,
              usage: { input_tokens: 10, output_tokens: 0 },
            },
          },
          {
            type: 'content_block_start',
            index: 0,
            content_block: fragments
              ? { type: 'tool_use', id: 'toolu_json', name: 'search_companies', input: {} }
              : { type: 'text', text: '' },
          },
          ...(fragments
            ? fragments.map((partial_json) => ({
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'input_json_delta', partial_json },
              }))
            : [
                {
                  type: 'content_block_delta',
                  index: 0,
                  delta: { type: 'text_delta', text: 'Final answer' },
                },
              ]),
          { type: 'content_block_stop', index: 0 },
          {
            type: 'message_delta',
            delta: { stop_reason: fragments ? 'tool_use' : 'end_turn', stop_sequence: null },
            usage: { output_tokens: 5 },
          },
          { type: 'message_stop' },
        ];
        return new Response(
          events
            .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
            .join(''),
          { headers: { 'Content-Type': 'text/event-stream' } },
        );
      };

      beforeEach(() => {
        provider = createProvider('claude-sonnet-4-6', {
          config: { stream: true, mcp: createMcpServerOptions() },
        });
        mcpMocks.callTool.mockResolvedValue({ content: 'Found Acme Solar.' });
      });

      it('assembles streamed JSON before dispatching an MCP tool and continuing the conversation', async () => {
        const fetch = vi
          .fn<typeof globalThis.fetch>()
          .mockResolvedValueOnce(createStreamResponse(['{"query":', '"clean ', 'energy"}']))
          .mockResolvedValueOnce(createStreamResponse());
        // Keep the SDK's SSE decoder and tool-input parser on the real provider path.
        provider.anthropic = provider.anthropic.withOptions({ fetch, maxRetries: 0 });

        const result = await provider.callApi('Find clean energy companies');

        expect(result.error).toBeUndefined();
        expect(result.output).toBe('Final answer');
        expect(fetch).toHaveBeenCalledTimes(2);
        expect(mcpMocks.callTool).toHaveBeenCalledExactlyOnceWith('search_companies', {
          query: 'clean energy',
        });
        const continuation = JSON.parse(String(fetch.mock.calls[1][1]?.body));
        expect(continuation.messages.at(-1)).toEqual({
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'toolu_json', content: 'Found Acme Solar.' },
          ],
        });
        expect(result.metadata?.toolCalls).toEqual([
          {
            id: 'toolu_json',
            name: 'search_companies',
            input: { query: 'clean energy' },
            output: 'Found Acme Solar.',
            is_error: false,
          },
        ]);
      });

      it.each([
        ['adjacent numbers', '{"query": 12 3}'],
        ['a JavaScript comment', '{"query": /* ignored */ "clean energy"}'],
      ])('rejects streamed tool JSON containing %s before MCP dispatch', async (_label, json) => {
        const fetch = vi
          .fn<typeof globalThis.fetch>()
          .mockResolvedValue(createStreamResponse([json]));
        provider.anthropic = provider.anthropic.withOptions({ fetch, maxRetries: 0 });

        const result = await provider.callApi('Find clean energy companies');

        expect(result.error).toMatch(/^API call error: .*JSON/s);
        expect(result.output).toBeUndefined();
        expect(mcpMocks.callTool).not.toHaveBeenCalled();
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(result.metadata?.toolCalls).toBeUndefined();
      });
    });

    it('returns a streaming error once further MCP execution exceeds max_tool_calls', async () => {
      provider = createProvider('claude-sonnet-4-6', {
        config: {
          max_tool_calls: 1,
          stream: true,
          mcp: createMcpServerOptions(),
        },
      });

      mcpMocks.callTool.mockResolvedValue({
        content: 'Still needs another lookup.',
      });

      vi.spyOn(provider.anthropic.messages, 'stream')
        .mockResolvedValueOnce({
          finalMessage: vi.fn().mockResolvedValue({
            content: [
              {
                type: 'tool_use',
                id: 'toolu_stream_first',
                name: 'search_companies',
                input: { query: 'solar' },
              },
            ],
            stop_reason: 'tool_use',
            usage: { input_tokens: 10, output_tokens: 5, server_tool_use: null },
          } as Anthropic.Messages.Message),
        } as any)
        .mockResolvedValueOnce({
          finalMessage: vi.fn().mockResolvedValue({
            content: [
              {
                type: 'tool_use',
                id: 'toolu_stream_second',
                name: 'search_companies',
                input: { query: 'wind' },
              },
            ],
            stop_reason: 'tool_use',
            usage: { input_tokens: 8, output_tokens: 4, server_tool_use: null },
          } as Anthropic.Messages.Message),
        } as any);

      const result = await provider.callApi('Find clean energy companies');

      expect(result.error).toContain('Anthropic MCP tool execution exceeded max_tool_calls=1');
      expect(mcpMocks.callTool).toHaveBeenCalledTimes(1);
      expect(result.tokenUsage).toMatchObject({
        prompt: 18,
        completion: 9,
        total: 27,
      });
      expect(result.cost).toBeGreaterThan(0);
    });
  });

  describe('pause_turn continuation', () => {
    const pausedTurn: Anthropic.Messages.Message = {
      id: 'msg_paused',
      model: 'claude-sonnet-4-6',
      type: 'message',
      role: 'assistant',
      container: null,
      diagnostics: null,
      stop_details: null,
      stop_sequence: null,
      content: [
        { type: 'text', text: 'Searching for sources.', citations: null },
        {
          type: 'server_tool_use',
          id: 'srvtoolu_1',
          name: 'web_search',
          input: { query: 'solar' },
          caller: { type: 'direct' },
        },
      ],
      stop_reason: 'pause_turn',
      usage: {
        input_tokens: 1000,
        output_tokens: 100,
        cache_creation: null,
        cache_creation_input_tokens: null,
        cache_read_input_tokens: null,
        inference_geo: null,
        output_tokens_details: null,
        server_tool_use: null,
        service_tier: null,
        speed: null,
      },
    };
    const finishedTurn: Anthropic.Messages.Message = {
      ...pausedTurn,
      id: 'msg_finished',
      content: [
        {
          type: 'web_search_tool_result',
          tool_use_id: 'srvtoolu_1',
          content: [],
          caller: { type: 'direct' },
        },
        { type: 'text', text: 'Solar leads new capacity.', citations: null },
      ],
      stop_reason: 'end_turn',
      usage: { ...pausedTurn.usage, input_tokens: 1500, output_tokens: 200 },
    };

    it('resumes a paused turn and reports the whole turn', async () => {
      provider = createProvider('claude-sonnet-4-6', {
        config: { tools: [{ type: 'web_search_20260209', name: 'web_search' }] },
      });
      const create = vi
        .spyOn(provider.anthropic.messages, 'create')
        .mockResolvedValueOnce(pausedTurn)
        .mockResolvedValueOnce(finishedTurn);

      const result = await provider.callApi('What leads new power capacity?');

      expect(create).toHaveBeenCalledTimes(2);
      const [request, resume] = create.mock.calls.map(
        ([params]) => params as Anthropic.Messages.MessageCreateParams,
      );
      expect(resume).toEqual({
        ...request,
        messages: [...request.messages, { role: 'assistant', content: pausedTurn.content }],
      });
      expect(result.output).toContain('Searching for sources.');
      expect(result.output).toContain('Solar leads new capacity.');
      expect(result.finishReason).toBe('stop');
      expect(result.tokenUsage).toMatchObject({ prompt: 2500, completion: 300, total: 2800 });
      // $3/$15 per MTok: 1000 in + 100 out, then 1500 in + 200 out.
      expect(result.cost).toBeCloseTo(0.012, 10);
    });

    it.each([
      ['names the paused container', undefined, 'container_paused'],
      ['keeps the caller-pinned container', 'container_pinned', 'container_pinned'],
      [
        'keeps the caller-pinned container and skills',
        { id: 'container_pinned', skills: [{ type: 'anthropic', skill_id: 'xlsx' }] },
        { id: 'container_pinned', skills: [{ type: 'anthropic', skill_id: 'xlsx' }] },
      ],
      [
        'keeps the requested skills in the paused container',
        { skills: [{ type: 'anthropic', skill_id: 'xlsx', version: 'latest' }] },
        {
          id: 'container_paused',
          skills: [{ type: 'anthropic', skill_id: 'xlsx', version: 'latest' }],
        },
      ],
    ])('%s when resuming', async (_name, requested, expected) => {
      provider = createProvider('claude-sonnet-4-6', {
        config: { extra_body: requested ? { container: requested } : {} },
      });
      const create = vi
        .spyOn(provider.anthropic.messages, 'create')
        .mockResolvedValueOnce({
          ...pausedTurn,
          container: { id: 'container_paused', expires_at: '2026-09-30T00:00:00Z', skills: null },
        })
        .mockResolvedValueOnce(pausedTurn)
        .mockResolvedValueOnce(finishedTurn);

      await provider.callApi('Build the spreadsheet');

      expect(create).toHaveBeenCalledTimes(3);
      expect(create.mock.calls.slice(1).map(([params]) => params.container)).toEqual([
        expected,
        expected,
      ]);
    });

    it('stops resuming after five pauses and keeps the partial turn', async () => {
      provider = createProvider('claude-sonnet-4-6');
      const warnSpy = vi.spyOn(logger, 'warn');
      const create = vi.spyOn(provider.anthropic.messages, 'create');
      for (const n of [1, 2, 3, 4, 5, 6]) {
        create.mockResolvedValueOnce({
          content: [
            { type: 'server_tool_use', id: `srvtoolu_${n}`, name: 'web_search', input: {} },
          ],
          stop_reason: 'pause_turn',
          usage: { input_tokens: 10, output_tokens: 1 },
        } as unknown as Anthropic.Messages.Message);
      }

      const result = await provider.callApi('Research everything');

      expect(create).toHaveBeenCalledTimes(6);
      const lastRequest = create.mock.calls[5][0] as Anthropic.Messages.MessageCreateParams;
      expect(lastRequest.messages.at(-1)).toEqual({
        role: 'assistant',
        content: [1, 2, 3, 4, 5].map((n) => expect.objectContaining({ id: `srvtoolu_${n}` })),
      });
      expect(result.error).toBeUndefined();
      expect(result.finishReason).toBe('pause_turn');
      expect(result.tokenUsage).toMatchObject({ prompt: 60, completion: 6, total: 66 });
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('still paused'));
      expect(warnSpy).toHaveBeenCalledTimes(1);
    });

    it('keeps the paused output when the resume request fails', async () => {
      provider = createProvider('claude-sonnet-4-6');
      const warnSpy = vi.spyOn(logger, 'warn');
      vi.spyOn(provider.anthropic.messages, 'create')
        .mockResolvedValueOnce(pausedTurn)
        .mockRejectedValueOnce(new Error('400 The conversation must end with a user message.'));

      const result = await provider.callApi('What leads new power capacity?');

      expect(result.error).toBeUndefined();
      expect(result.output).toContain('Searching for sources.');
      expect(result.finishReason).toBe('pause_turn');
      expect(result.tokenUsage).toMatchObject({ prompt: 1000, completion: 100, total: 1100 });
      expect(result.cost).toBeCloseTo(0.0045, 10);
      expect(warnSpy).toHaveBeenCalledWith(
        'Could not resume a paused Claude turn, so the output may be incomplete: 400 The conversation must end with a user message.',
      );
      expect(warnSpy).toHaveBeenCalledTimes(1);
    });

    it('retries an incomplete turn instead of serving its partial output from cache', async () => {
      enableCache();
      provider = createProvider('claude-sonnet-4-6');
      const create = vi
        .spyOn(provider.anthropic.messages, 'create')
        .mockResolvedValueOnce(pausedTurn)
        .mockRejectedValueOnce(new Error('Connection lost'))
        .mockResolvedValueOnce(finishedTurn);

      const partial = await provider.callApi('Research solar capacity');
      const retried = await provider.callApi('Research solar capacity');

      expect(partial.finishReason).toBe('pause_turn');
      expect(retried.cached).not.toBe(true);
      expect(retried.output).toBe('Solar leads new capacity.');
      expect(create).toHaveBeenCalledTimes(3);
    });

    it('does not start an already cancelled turn', async () => {
      provider = createProvider('claude-sonnet-4-6');
      const create = vi.spyOn(provider.anthropic.messages, 'create');
      const controller = new AbortController();
      controller.abort();

      const result = await provider.callApi('Research solar capacity', undefined, {
        abortSignal: controller.signal,
      });

      expect(result.error).toBe('Operation aborted');
      expect(create).not.toHaveBeenCalled();
    });

    it('ignores incomplete turns cached before automatic resumption was supported', async () => {
      enableCache();
      provider = createProvider('claude-sonnet-4-6');
      const prompt = 'Research solar capacity';
      const cache = await getCache();
      await cache.set(
        anthropicMessagesCacheKey('claude-sonnet-4-6', {
          model: 'claude-sonnet-4-6',
          max_tokens: 1024,
          messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
          stream: false,
          temperature: 0,
        }),
        JSON.stringify(pausedTurn),
      );
      const create = vi
        .spyOn(provider.anthropic.messages, 'create')
        .mockResolvedValueOnce(finishedTurn);

      const result = await provider.callApi(prompt);

      expect(result.cached).not.toBe(true);
      expect(result.output).toBe('Solar leads new capacity.');
      expect(create).toHaveBeenCalledTimes(1);
    });

    it('does not resume or cache a turn cancelled after its first response', async () => {
      enableCache();
      provider = createProvider('claude-sonnet-4-6');
      const controller = new AbortController();
      const create = vi.spyOn(provider.anthropic.messages, 'create');
      create.mockImplementationOnce((_params, options) => {
        expect(options?.signal).toBe(controller.signal);
        controller.abort(new Error('Evaluation cancelled'));
        return Promise.resolve(pausedTurn) as ReturnType<typeof provider.anthropic.messages.create>;
      });
      create.mockResolvedValueOnce(finishedTurn);

      const cancelled = await provider.callApi('Research solar capacity', undefined, {
        abortSignal: controller.signal,
      });
      expect(cancelled.error).toContain('Evaluation cancelled');
      expect(cancelled.output).toBeUndefined();
      expect(cancelled.tokenUsage).toMatchObject({ prompt: 1000, completion: 100, total: 1100 });
      expect(cancelled.cost).toBeCloseTo(0.0045, 10);
      expect(create).toHaveBeenCalledTimes(1);

      const retried = await provider.callApi('Research solar capacity');
      expect(retried.cached).not.toBe(true);
      expect(retried.output).toBe('Solar leads new capacity.');
      expect(create).toHaveBeenCalledTimes(2);
    });

    it('passes cancellation to an active resume instead of returning a partial success', async () => {
      enableCache();
      provider = createProvider('claude-sonnet-4-6');
      const controller = new AbortController();
      const warn = vi.spyOn(logger, 'warn');
      const create = vi.spyOn(provider.anthropic.messages, 'create');
      create
        .mockResolvedValueOnce(pausedTurn)
        .mockResolvedValueOnce({
          ...pausedTurn,
          usage: {
            ...pausedTurn.usage,
            input_tokens: 400,
            output_tokens: 40,
            cache_read_input_tokens: 300,
            cache_creation_input_tokens: 200,
          },
        })
        .mockImplementationOnce((_params, options) => {
          expect(options?.signal).toBe(controller.signal);
          controller.abort(new Error('Resume cancelled'));
          return Promise.reject(controller.signal.reason) as ReturnType<
            typeof provider.anthropic.messages.create
          >;
        })
        .mockResolvedValueOnce(finishedTurn);

      const result = await provider.callApi('Research solar capacity', undefined, {
        abortSignal: controller.signal,
      });

      expect(result.error).toContain('Resume cancelled');
      expect(result.output).toBeUndefined();
      expect(result.tokenUsage).toMatchObject({
        prompt: 1900,
        completion: 140,
        total: 2040,
        completionDetails: { cacheReadInputTokens: 300, cacheCreationInputTokens: 200 },
      });
      expect(result.cost).toBeCloseTo(0.00714, 10);
      expect(create).toHaveBeenCalledTimes(3);
      expect(warn).not.toHaveBeenCalled();

      const retried = await provider.callApi('Research solar capacity');
      expect(retried.cached).not.toBe(true);
      expect(retried.output).toBe('Solar leads new capacity.');
      expect(create).toHaveBeenCalledTimes(4);
    });

    it('retains completed request usage when a streamed resume is cancelled', async () => {
      provider = createProvider('claude-sonnet-4-6', { config: { stream: true } });
      const controller = new AbortController();
      const stream = vi
        .spyOn(provider.anthropic.messages, 'stream')
        .mockReturnValueOnce({
          finalMessage: vi.fn().mockResolvedValue(pausedTurn),
        } as unknown as ReturnType<typeof provider.anthropic.messages.stream>)
        .mockImplementationOnce((_params, options) => {
          expect(options?.signal).toBe(controller.signal);
          return {
            finalMessage: async () => {
              controller.abort(new Error('Stream cancelled'));
              throw controller.signal.reason;
            },
          } as unknown as ReturnType<typeof provider.anthropic.messages.stream>;
        });

      const result = await provider.callApi('Research solar capacity', undefined, {
        abortSignal: controller.signal,
      });

      expect(result.error).toContain('Stream cancelled');
      expect(result.output).toBeUndefined();
      expect(result.tokenUsage).toMatchObject({ prompt: 1000, completion: 100, total: 1100 });
      expect(result.cost).toBeCloseTo(0.0045, 10);
      expect(stream).toHaveBeenCalledTimes(2);
    });

    it('parses only the final JSON while retaining files from the whole resumed turn', async () => {
      enableCache();
      provider = createProvider('claude-sonnet-4-6', {
        config: createAnswerOutputFormat(),
      });
      const fileReferences = [
        { type: 'container_upload', file_id: 'file_paused' },
        { type: 'code_execution_output', file_id: 'file_final' },
      ] as const;
      const create = vi
        .spyOn(provider.anthropic.messages, 'create')
        .mockResolvedValueOnce({
          ...pausedTurn,
          content: [...pausedTurn.content, fileReferences[0]],
        })
        .mockResolvedValueOnce({
          ...finishedTurn,
          content: [
            {
              type: 'code_execution_tool_result',
              tool_use_id: 'srvtoolu_report',
              content: {
                type: 'code_execution_result',
                stdout: 'Execution log',
                stderr: '',
                return_code: 0,
                content: [fileReferences[1]],
              },
            },
            { type: 'text', text: '{"answer":"solar"}', citations: null },
          ],
        });

      const fresh = await provider.callApi('Create a solar report');
      const cached = await provider.callApi('Create a solar report');

      for (const result of [fresh, cached]) {
        expect(result.output).toEqual({ answer: 'solar' });
        expect(result.metadata?.fileReferences).toEqual(fileReferences);
        expect(result.cost).toBeCloseTo(0.012, 10);
      }
      expect(cached.cached).toBe(true);
      expect(create).toHaveBeenCalledTimes(2);
    });

    it('prices a cached resumed turn per request, like the fresh call', async () => {
      provider = createProvider('claude-opus-5-5');
      const create = vi
        .spyOn(provider.anthropic.messages, 'create')
        .mockResolvedValueOnce(pausedTurn)
        .mockResolvedValueOnce({
          content: [],
          model: 'claude-opus-5-5',
          stop_reason: 'refusal',
          stop_details: { type: 'refusal', category: 'cyber', explanation: null },
          usage: { input_tokens: 2000, output_tokens: 0 },
        } as unknown as Anthropic.Messages.Message);

      const fresh = await provider.callApi('Research the exploit');
      const cached = await provider.callApi('Research the exploit');

      expect(create).toHaveBeenCalledTimes(2);
      expect(cached.cached).toBe(true);
      // Only the paused request is billed: the API doesn't charge a cyber refusal before output.
      expect(fresh.cost).toBeCloseTo(0.006, 10);
      expect(cached.cost).toBeCloseTo(0.006, 10);
    });

    it('resumes a paused turn through the streaming path', async () => {
      provider = createProvider('claude-sonnet-4-6', { config: { stream: true } });
      const stream = vi
        .spyOn(provider.anthropic.messages, 'stream')
        .mockResolvedValueOnce({ finalMessage: vi.fn().mockResolvedValue(pausedTurn) } as any)
        .mockResolvedValueOnce({ finalMessage: vi.fn().mockResolvedValue(finishedTurn) } as any);

      const result = await provider.callApi('What leads new power capacity?');

      expect(stream).toHaveBeenCalledTimes(2);
      const resume = stream.mock.calls[1][0] as Anthropic.Messages.MessageCreateParams;
      expect(resume.messages.at(-1)).toEqual({ role: 'assistant', content: pausedTurn.content });
      expect(result.output).toContain('Solar leads new capacity.');
      expect(result.finishReason).toBe('stop');
      expect(result.tokenUsage).toMatchObject({ prompt: 2500, completion: 300, total: 2800 });
    });
  });

  describe('cleanup', () => {
    it('should handle cleanup when MCP is not enabled', async () => {
      provider = createProvider('claude-sonnet-4-6', {
        config: {
          mcp: {
            enabled: false,
          },
        },
      });

      await provider.cleanup();

      expect(mockMCPClient).toBeUndefined();
    });

    it('should handle cleanup errors gracefully', async () => {
      provider = createProvider('claude-sonnet-4-6', createMcpOptions());

      const client = mockMCPClient;
      expect(client).toBeDefined();

      client!.cleanup.mockRejectedValueOnce(new Error('Cleanup failed'));

      await expect(provider.cleanup()).rejects.toThrow('Cleanup failed');
    });
  });

  describe('Structured Outputs - output_format', () => {
    it.each([
      ['file://{{ format }}.json'],
      [{ type: 'json_schema', schema: 'file://{{ schema }}.json' }],
    ])('loads the nested schema from %j and parses the response', async (format) => {
      const provider = createProvider('claude-opus-4-6', {
        config: {
          output_format: format as unknown as AnthropicMessageOptions['output_format'],
          effort: 'high',
        },
      });
      const customer = {
        customer_name: 'Alice',
        customer_email: 'alice@example.org',
        current_plan: 'free',
        requested_plan: 'pro',
        demo_requested: true,
      };
      reply(textResponse(JSON.stringify(customer)));
      const example = path.resolve(__dirname, '../../../examples/anthropic/structured-outputs');
      const result = await cliState.withBasePath(example, () =>
        provider.callApi('Extract customer', {
          prompt: { raw: 'Extract customer', label: 'customer' },
          vars: { format: 'nested_format', schema: 'customer_schema' },
        }),
      );

      const params = await body();
      expect(params.output_config).toMatchObject({
        effort: 'high',
        format: {
          type: 'json_schema',
          schema: {
            type: 'object',
            properties: { demo_requested: { type: 'boolean' } },
            required: expect.arrayContaining(['demo_requested']),
            additionalProperties: false,
          },
        },
      });
      expect(sentHeaders()).toMatchObject({ 'anthropic-beta': 'structured-outputs-2025-11-13' });
      expect(result.output).toEqual(customer);
      expect(result.metadata?.fileReferences).toBeUndefined();
    });

    it.each([true, false])(
      'retains generated files in fresh and cached answers (structured: %s)',
      async (structured) => {
        const provider = createProvider('claude-sonnet-5', {
          config: { output_format: structured ? statusFormat : undefined },
        });
        const fileReferences = [upload, ...bashFiles, ...pythonFiles, ...encryptedFiles];
        reply(
          message([
            { type: 'thinking', thinking: 'Checking files.', signature: 'sig' },
            { type: 'text', text: '{"status":"com' },
            upload,
            bashResult,
            pythonResult,
            encryptedResult,
            { type: 'text', text: 'plete"}' },
          ]),
        );
        const text = [
          '{"status":"com',
          ...fileReferences.map((f) => JSON.stringify(f)),
          'plete"}',
        ].join('\n\n');
        const status = { status: 'complete' };
        const fresh = await provider.callApi('Create reports');
        provider.config.showThinking = false;
        const cached = await provider.callApi('Create reports');
        expect(fresh.output).toEqual(
          structured ? status : 'Thinking: Checking files.\nSignature: sig\n\n' + text,
        );
        expect(cached.output).toEqual(structured ? status : text);
        expect(fresh.metadata?.fileReferences).toEqual(fileReferences);
        expect(cached.metadata?.fileReferences).toEqual(fileReferences);
        expect(cached.cached).toBe(true);
        expect(http).toHaveBeenCalledOnce();
      },
    );

    it('omits execution diagnostics from completed results without generated files', async () => {
      reply({
        stop_reason: 'end_turn',
        content: [
          ...[bashResult, pythonResult, encryptedResult].map((result) => ({
            ...result,
            content: { ...result.content, content: [] },
          })),
          {
            type: 'bash_code_execution_tool_result',
            tool_use_id: 'bash_error',
            content: { type: 'bash_code_execution_tool_result_error', error_code: 'unavailable' },
          },
          {
            type: 'code_execution_tool_result',
            tool_use_id: 'python_error',
            content: { type: 'code_execution_tool_result_error', error_code: 'unavailable' },
          },
          { type: 'text', text: 'Done' },
        ],
      });
      const provider = createProvider('claude-sonnet-5', { config: { showThinking: false } });
      const result = await provider.callApi('Create reports');
      expect(result.output).toBe('Done');
      expect(result.metadata?.fileReferences).toBeUndefined();
    });

    it.each([
      {
        stopReason: 'tool_use',
        block: {
          type: 'tool_use',
          id: 'toolu_report',
          name: 'create_report',
          input: {},
        },
      },
      {
        stopReason: 'pause_turn',
        block: {
          type: 'server_tool_use',
          id: 'srvtoolu_report',
          name: 'code_execution',
          input: {},
        },
      },
    ] as const)(
      'preserves pending $stopReason tool blocks with structured JSON text',
      async ({ stopReason, block }) => {
        const provider = createProvider('claude-sonnet-5', {
          config: {
            output_format: statusFormat,
          },
        });
        const text = '{"status":"pending"}';
        reply(
          {
            content: [{ type: 'text', text, citations: null }, block],
            stop_reason: stopReason,
            usage: { input_tokens: 10, output_tokens: 8 },
          },
          rejection('Resume failed'),
        );

        const result = await provider.callApi('Create a report');

        expect(result.output).toBe(`${text}\n\n${JSON.stringify(block)}`);
      },
    );

    it('returns raw text when structured JSON parsing fails', async () => {
      const provider = createProvider('claude-sonnet-4-6', {
        config: { output_format: statusFormat },
      });
      reply(textResponse('Invalid JSON {status}'));
      expect((await provider.callApi('Extract status')).output).toBe('Invalid JSON {status}');
    });

    it('separates streamed replies by rendered schema and effort with a strict tool', async () => {
      const provider = createProvider('claude-sonnet-4-6', {
        config: {
          stream: true,
          tools: [
            {
              name: 'calculate',
              strict: true,
              input_schema: { type: 'object', additionalProperties: false },
            },
          ],
        },
      });
      const output_format = {
        type: 'json_schema',
        schema: {
          type: 'object',
          properties: { value: { type: '{{ kind }}' } },
          additionalProperties: false,
        },
      };
      const ask = (kind: string, effort = 'low') =>
        provider.callApi('Calculate', {
          prompt: { raw: 'Calculate', label: 'p', config: { output_format, effort } },
          vars: { kind },
        });
      replyWithTurns(true, [
        textResponse('{"value":2}'),
        textResponse('{"value":"two"}'),
        textResponse('{"value":3}'),
      ]);
      expect((await ask('number')).output).toEqual({ value: 2 });
      expect((await ask('string')).output).toEqual({ value: 'two' });
      expect((await ask('number', 'high')).output).toEqual({ value: 3 });
      expect(await ask('number')).toMatchObject({ output: { value: 2 }, cached: true });
      expect(
        (await bodies()).map(({ output_config: { format, effort } }) => [
          format.schema.properties.value.type,
          effort,
        ]),
      ).toEqual([
        ['number', 'low'],
        ['string', 'low'],
        ['number', 'high'],
      ]);
      expect(sentHeaders()['anthropic-beta']).toBe('structured-outputs-2025-11-13');
    });
  });

  describe('scoped sampling controls', () => {
    it.each([
      [0, '0.9', 0],
      [undefined, '0.42', 0.42],
      [undefined, '0', 0],
      [undefined, '', 0],
      [undefined, 'invalid', 0],
    ] as const)(
      'resolves config %s and provider env %j over suite temperature',
      async (temperature, scoped, expected) => {
        const params = await cliState.withEnv({ ANTHROPIC_TEMPERATURE: '0.8' }, () =>
          requestParams('claude-sonnet-4-6', { temperature }, { ANTHROPIC_TEMPERATURE: scoped }),
        );
        expect(params).toHaveProperty('temperature', expected);
      },
    );

    it.each(['suite', 'file'] as const)(
      'warns for deprecated sampling supplied by the %s layer',
      async (layer) => {
        const provider = createProvider('claude-sonnet-5');
        const warn = vi.spyOn(logger, 'warn');
        const run =
          layer === 'suite'
            ? cliState.withEnv.bind(cliState)
            : cliState.withEnvFileOverrides.bind(cliState);
        await run({ ANTHROPIC_TEMPERATURE: '0.3' }, () => provider.callApi('Scoped sampling test'));
        expect(await body()).not.toHaveProperty('temperature');
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining('temperature is deprecated on Claude Sonnet 5'),
        );
      },
    );

    it.each(['', 'invalid'])(
      'stays silent for masked deprecated sampling %j',
      async (temperature) => {
        const warn = vi.spyOn(logger, 'warn');
        const params = await cliState.withEnv({ ANTHROPIC_TEMPERATURE: '0.9' }, () =>
          requestParams('claude-sonnet-5', {}, { ANTHROPIC_TEMPERATURE: temperature }),
        );
        expect(params).not.toHaveProperty('temperature');
        expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('temperature is deprecated'));
      },
    );

    it('warns for a provider-scoped temperature on Opus 4.8', async () => {
      const warn = vi.spyOn(logger, 'warn');
      const params = await requestParams('claude-opus-4-8', {}, { ANTHROPIC_TEMPERATURE: '0' });
      expect(params).not.toHaveProperty('temperature');
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('temperature is deprecated on Claude Opus 4.7 and 4.8'),
      );
    });
  });

  describe('Claude generation detection with Anthropic-compatible gateways', () => {
    const apiBaseUrl = 'https://gateway.example.com/v1';

    it('keeps sampling on a numbered gateway alias', async () => {
      const params = await requestParams('claude-prod-5', {
        apiBaseUrl,
        temperature: 0.5,
        top_k: 40,
      });
      expect(params).toMatchObject({ model: 'claude-prod-5', temperature: 0.5, top_k: 40 });
    });

    it('keeps manual thinking and top_p on a numbered alias with a scoped gateway URL', async () => {
      const params = await requestParams(
        'claude-prod-5',
        {
          thinking: { type: 'enabled', budget_tokens: 5000 },
          top_p: 0.97,
        },
        { ANTHROPIC_BASE_URL: apiBaseUrl },
      );
      expect(params).toMatchObject({
        thinking: { type: 'enabled', budget_tokens: 5000 },
        top_p: 0.97,
      });
    });

    it.each([
      ['claude-haiku-5', 'https://api.anthropic.com/v1'],
      ['claude-opus-5', apiBaseUrl],
    ])('recognizes %s on %s', async (model, url) => {
      const params = await requestParams(model, {
        apiBaseUrl: url,
        temperature: 0.5,
        thinking: { type: 'enabled', budget_tokens: 8000 },
      });
      expect(params.thinking).toEqual({ type: 'adaptive' });
      expect(params).not.toHaveProperty('temperature');
    });
  });

  describe('thinking budgets and sampling', () => {
    it.each([
      [undefined, 9024],
      [8000, 9024],
      [9000, 9000],
    ] as const)(
      'reserves room for the answer with a manual budget and max_tokens %s',
      async (max_tokens, expected) => {
        const params = await requestParams('claude-opus-4-6', {
          thinking: { type: 'enabled', budget_tokens: 8000 },
          max_tokens,
        });
        expect(params).toMatchObject({
          thinking: { type: 'enabled', budget_tokens: 8000 },
          max_tokens: expected,
        });
      },
    );

    it.each([
      ['claude-opus-4-7', 1024],
      ['claude-opus-4-8', 1024],
      ['claude-sonnet-5', 2048],
      ['claude-opus-5', 2048],
      ['claude-sonnet-5-5', 2048],
      ['claude-haiku-5-5', 2048],
    ] as const)(
      'sizes the default budget for %s and omits deprecated sampling',
      async (model, expected) => {
        const params = await requestParams(model);
        expect(params.max_tokens).toBe(expected);
        expect(params).not.toHaveProperty('thinking');
        expect(params).not.toHaveProperty('temperature');
        expect(params).not.toHaveProperty('top_p');
        expect(params).not.toHaveProperty('top_k');
        expect(params).not.toHaveProperty('output_config');
      },
    );

    it('warns once per provider for explicit zero on Opus 4.7', async () => {
      const warn = vi.spyOn(logger, 'warn');
      const provider = createProvider('claude-opus-4-7', { config: { temperature: 0 } });
      await provider.callApi('First');
      await provider.callApi('Second');
      expect(await body()).not.toHaveProperty('temperature');
      expect(await body(1)).not.toHaveProperty('temperature');
      const warnings = warn.mock.calls.filter(([message]) =>
        String(message).includes('temperature is deprecated on Claude Opus 4.7'),
      );
      expect(warnings).toHaveLength(1);
    });

    it.each([
      ['claude-opus-4-8', 'Claude Opus 4.7 and 4.8', { top_p: 0.9 }],
      ['claude-sonnet-5', 'Claude Sonnet 5', { temperature: 0.5, top_p: 0.9, top_k: 40 }],
      ['claude-haiku-5-5', 'Claude Haiku 5.5', { temperature: 0.5, top_p: 0.9, top_k: 40 }],
      ['claude-opus-5', 'Claude Opus 5', { temperature: 0.5 }],
      ['claude-sonnet-5-5', 'Claude Sonnet 5.5', { temperature: 0.5, top_p: 0.9, top_k: 40 }],
    ] as const)(
      'converts a manual budget before sizing %s and warns about dropped settings',
      async (model, name, sampling) => {
        const warn = vi.spyOn(logger, 'warn');
        const params = await requestParams(model, {
          thinking: { type: 'enabled', budget_tokens: 8000, display: 'summarized' },
          ...sampling,
        });
        expect(params.thinking).toEqual({ type: 'adaptive', display: 'summarized' });
        expect(params.max_tokens).toBe(2048);
        expect(params).not.toHaveProperty('temperature');
        expect(params).not.toHaveProperty('top_p');
        expect(params).not.toHaveProperty('top_k');
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining(`temperature is deprecated on ${name}`),
        );
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining(`not supported on ${name} and has been converted`),
        );
      },
    );

    it('keeps thinking disabled on Opus 5 at high effort', async () => {
      expect(
        await requestParams('claude-opus-5', { thinking: { type: 'disabled' }, effort: 'high' }),
      ).toMatchObject({ thinking: { type: 'disabled' }, output_config: { effort: 'high' } });
    });

    it('drops disabled thinking on Opus 5 at xhigh effort', async () => {
      const warn = vi.spyOn(logger, 'warn');
      const params = await requestParams('claude-opus-5', {
        thinking: { type: 'disabled' },
        effort: 'xhigh',
      });
      expect(params).not.toHaveProperty('thinking');
      expect(params.output_config?.effort).toBe('xhigh');
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('Claude Opus 5 only accepts thinking.type "disabled" at effort'),
      );
    });

    it('keeps forced tool_choice and thinking headroom on Opus 5 with default thinking', async () => {
      const params = await requestParams('claude-opus-5', {
        tools: weatherTools,
        tool_choice: { type: 'any' },
      });
      expect(params).toMatchObject({ tool_choice: { type: 'any' }, max_tokens: 2048 });
    });

    it.each(['claude-opus-5', 'claude-opus-4-8', 'claude-opus-4-6', 'claude-sonnet-4-6'])(
      'supports adaptive thinking with forced tool choice on %s',
      async (model) => {
        const params = await requestParams(model, {
          thinking: { type: 'adaptive' },
          tools: weatherTools,
          tool_choice: { type: 'any' },
        });
        expect(params).toMatchObject({
          thinking: { type: 'adaptive' },
          tool_choice: { type: 'any' },
          max_tokens: 2048,
        });
        expect(params).not.toHaveProperty('temperature');
      },
    );

    it('keeps forced tool_choice for Fable 5 with always-on thinking', async () => {
      const params = await requestParams('claude-fable-5', {
        tools: weatherTools,
        tool_choice: { type: 'any' },
      });
      expect(params.tool_choice).toEqual({ type: 'any' });
    });

    it('drops forced tool_choice for legacy budget-based thinking after translating required', async () => {
      const warn = vi.spyOn(logger, 'warn');
      const params = await requestParams('claude-opus-4-6', {
        thinking: { type: 'enabled', budget_tokens: 2048 },
        tool_choice: 'required',
        tools: weatherTools,
      });
      expect(params).not.toHaveProperty('tool_choice');
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('forced tool use) is incompatible with extended thinking'),
      );
    });
  });

  describe('refusal stop_details handling', () => {
    it.each([
      ['bio', 0, 0.004],
      ['frontier_llm', 0, 0.004],
      ['reasoning_extraction', 0, 0.004],
      ['cyber', 0, 0],
      ['general_harms', 0, 0],
      [null, 0, 0],
      ['cyber', 100, 0.006],
      ['bio', 100, 0.006],
    ] as const)(
      'prices %s refusals with %i output tokens at $%s',
      async (category, outputTokens, cost) => {
        const provider = createProvider('claude-opus-5-5', { config: {} });
        reply({
          content: [],
          model: 'claude-opus-5-5',
          stop_reason: 'refusal',
          stop_details: { type: 'refusal', category, explanation: null },
          usage: { input_tokens: 1000, output_tokens: outputTokens },
        });

        const result = await provider.callApi('Refused request');

        expect(result.cost).toBeCloseTo(cost, 10);
        expect(result.output).toBe('');
        if (category === null) {
          expect(result.guardrails?.reason).toBe('Content refused by Anthropic safety filters');
        } else {
          expect(result.guardrails?.reason).toContain('category: ' + category);
        }
        expect(result.finishReason).toBe('content_filter');
        expect(result.tokenUsage?.prompt).toBe(1000);
      },
    );

    it('exposes the refusal category and explanation in guardrails', async () => {
      const provider = createProvider();
      reply({
        ...textResponse(''),
        stop_reason: 'refusal',
        stop_details: {
          type: 'refusal',
          category: 'general_harms',
          explanation: 'Harmful request',
        },
      });
      const result = await provider.callApi('Refused request');
      expect(result.guardrails?.flagged).toBe(true);
      expect(result.guardrails?.reason).toContain('category: general_harms');
      expect(result.guardrails?.reason).toContain('explanation: Harmful request');
      expect(result.finishReason).toBe('content_filter');
    });

    it('recognizes a cached cyber refusal in the legacy message format', async () => {
      const provider = createProvider('claude-sonnet-4-6', { label: 'legacy' });
      await getCache().set(
        legacySearchKey,
        '{"stop_reason":"refusal","content":[{"type":"text","text":""}],"stop_details":{"type":"refusal","category":"cyber","explanation":"Prohibited content"},"usage":{"input_tokens":10,"output_tokens":0}}',
      );

      expect(await provider.callApi('Search')).toMatchObject({
        cached: true,
        cost: 0,
        finishReason: 'content_filter',
        guardrails: { flagged: true, reason: expect.stringContaining('category: cyber') },
      });
      expect(http).not.toHaveBeenCalled();
    });

    it('recovers refusal details from an earlier stream delta', async () => {
      const provider = createProvider('claude-sonnet-4-6', { config: { stream: true } });
      // The final usage delta has no details. Retain the category from the preceding delta.
      reply(
        streamed(
          {
            ...textResponse('', 10, 0),
            stop_reason: 'refusal',
            stop_details: { type: 'refusal', category: 'bio', explanation: null },
          },
          true,
        ),
      );

      const result = await provider.callApi('Dangerous request');

      expect(result.cost).toBeCloseTo(0.00003, 10);
      expect(result.guardrails).toEqual({
        flagged: true,
        reason: expect.stringContaining('category: bio'),
      });
    });
  });

  it.each([
    {},
    { thinking: { type: 'adaptive' }, temperature: 0.5, top_p: 0.7, top_k: 40 },
  ] satisfies AnthropicMessageOptions[])(
    'recognizes Mythos Preview and omits sampling for %j',
    async (config) => {
      const warn = vi.spyOn(logger, 'warn');
      const params = await requestParams('claude-mythos-preview', config);
      expect(params.thinking).toEqual(config.thinking);
      expect(params).not.toHaveProperty('temperature');
      expect(params).not.toHaveProperty('top_p');
      expect(params).not.toHaveProperty('top_k');
      expect(warn).not.toHaveBeenCalledWith(
        expect.stringContaining('Using unknown Anthropic model'),
      );
    },
  );

  describe.each([
    ['claude-fable-5', 'Claude Fable'],
    ['claude-mythos-5', 'Claude Fable'],
    ['claude-fable-5-1', 'Claude Fable'],
    ['claude-mythos-5-1', 'Claude Fable'],
    ['claude-fable-5-2', 'Claude Fable 5.2 and Claude Mythos 5.2'],
    ['claude-mythos-5-2', 'Claude Fable 5.2 and Claude Mythos 5.2'],
    ['claude-opus-5-5', 'Claude Opus 5.5'],
  ])('always-on thinking for %s', (model, name) => {
    it('converts a manual budget, preserving display, and warns about unsupported sampling', async () => {
      const warn = vi.spyOn(logger, 'warn');
      const params = await requestParams(model, {
        temperature: 0.5,
        top_p: 0.9,
        top_k: 40,
        thinking: { type: 'enabled', budget_tokens: 2048, display: 'summarized' },
      });
      expect(params.model).toBe(model);
      expect(params.thinking).toEqual({ type: 'adaptive', display: 'summarized' });
      expect(params).not.toHaveProperty('temperature');
      expect(params).not.toHaveProperty('top_p');
      expect(params).not.toHaveProperty('top_k');
      expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('Using unknown'));
      expect(warn).not.toHaveBeenCalledWith(
        expect.stringContaining('incompatible with extended thinking'),
      );
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining(`temperature, top_p, and top_k are not supported on ${name}`),
      );
    });

    it('drops disabled thinking and reserves the thinking budget', async () => {
      const params = await requestParams(model, { thinking: { type: 'disabled' } });
      expect(params).not.toHaveProperty('thinking');
      expect(params).not.toHaveProperty('temperature');
      expect(params.max_tokens).toBe(2048);
    });
  });

  it.each([
    ['claude-fable-5-1', { type: 'any' }],
    ['claude-fable-5-2', { type: 'any' }],
    ['claude-fable-5-2', { type: 'tool', name: 'get_weather' }],
    ['claude-mythos-5-2', { type: 'any' }],
    ['claude-mythos-5-2', { type: 'tool', name: 'get_weather' }],
    ['claude-mythos-5-1', { type: 'tool', name: 'get_weather' }],
    ['claude-opus-5-5', { type: 'any' }],
    ['claude-sonnet-5-5', { type: 'tool', name: 'get_weather' }],
  ] as const)('omits unsupported forced tool_choice on %s', async (model, tool_choice) => {
    const warn = vi.spyOn(logger, 'warn');
    const params = await requestParams(model, {
      tools: weatherTools,
      tool_choice,
      thinking: { type: 'adaptive' },
    });
    expect(params.tools).toEqual(weatherTools);
    expect(params).not.toHaveProperty('tool_choice');
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('(forced tool use) is not supported on Claude'),
    );
  });

  it.each([
    ['claude-fable-5-1', 'auto'],
    ['claude-fable-5-1', 'none'],
    ['claude-fable-5-2', 'auto'],
    ['claude-fable-5-2', 'none'],
    ['claude-mythos-5-2', 'auto'],
    ['claude-mythos-5-2', 'none'],
  ] as const)('keeps %s non-forced tool choice %s', async (model, type) => {
    const params = await requestParams(model, {
      tools: weatherTools,
      tool_choice: { type },
      thinking: { type: 'adaptive' },
    });
    expect(params).toMatchObject({ tools: weatherTools, tool_choice: { type } });
  });

  describe('claude-sonnet-5-5 thinking', () => {
    it('sends disabled thinking as between_tools, the lowest setting the API accepts', async () => {
      const warnSpy = vi.spyOn(logger, 'warn');

      const params = await requestParams('claude-sonnet-5-5', { thinking: { type: 'disabled' } });

      expect(params.thinking).toEqual({ type: 'between_tools' });
      // No up-front thinking, so no thinking headroom in the default max_tokens.
      expect(params.max_tokens).toBe(1024);
      expect(warnSpy).toHaveBeenCalledWith(
        'Claude Sonnet 5.5 does not accept thinking.type "disabled", so it has been sent as "between_tools", the model\'s lowest setting, which turns off up-front thinking. Set thinking.type "between_tools" to silence this warning.',
      );
    });

    it.each(['disabled', 'between_tools'] as const)('omits %s above high effort', async (type) => {
      const warnSpy = vi.spyOn(logger, 'warn');
      const params = await requestParams('claude-sonnet-5-5', {
        thinking: { type },
        effort: 'max',
      });
      expect(params).not.toHaveProperty('thinking');
      expect(params.output_config).toEqual({ effort: 'max' });
      expect(params.max_tokens).toBe(2048);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining(
          'Claude Sonnet 5.5 only accepts thinking.type "between_tools" at effort "high" or below (got "max")',
        ),
      );
      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Lower effort to "high"'));
    });

    it('passes explicit between_tools through without a warning', async () => {
      const warnSpy = vi.spyOn(logger, 'warn');

      const params = await requestParams('claude-sonnet-5-5', {
        thinking: { type: 'between_tools' },
        effort: 'high',
      });

      expect(params.thinking).toEqual({ type: 'between_tools' });
      expect(params.max_tokens).toBe(1024);
      expect(warnSpy).not.toHaveBeenCalled();
    });
  });

  it.each([
    [undefined, 'provider-value'],
    ['X-Scoped-Header: explicit-value', 'explicit-value'],
    ['', undefined],
  ])('loads provider-only custom headers with explicit override %j', async (headers, expected) => {
    mockProcessEnv({ ANTHROPIC_CUSTOM_HEADERS: 'X-Ambient-Secret: inherited-secret' });
    const previous = getEnvOverridesProvider();
    setEnvOverridesProvider(
      (layer) => ({ ANTHROPIC_CUSTOM_HEADERS: 'X-Scoped-Header: ' + layer + '-value' }),
      { providerLayer: true },
    );
    try {
      const provider = await loadApiProvider('anthropic:messages:claude-sonnet-4-6', {
        env: { ANTHROPIC_CUSTOM_HEADERS: 'X-Scoped-Header: suite-value' },
        options: {
          config: { apiKey: 'test-key', apiBaseUrl: 'https://third-party.example' },
          env: headers === undefined ? undefined : { ANTHROPIC_CUSTOM_HEADERS: headers },
        },
      });
      expect((await provider.callApi('Question')).output).toBe('ok');
      expect(http.mock.calls[0][0].url).toBe('https://third-party.example/v1/messages');
      const sent = sentHeaders();
      expect(sent['x-scoped-header']).toBe(expected);
      expect(sent['x-ambient-secret']).toBeUndefined();
      expect(sent['x-api-key']).toBe('test-key');
    } finally {
      setEnvOverridesProvider(previous);
    }
  });

  it.each([
    ['', undefined],
    ['X-Target-Header: configured-value', 'configured-value'],
  ])(
    'clears inherited headers on a direct gateway request with override %j',
    async (override, expected) => {
      mockProcessEnv({
        ANTHROPIC_CUSTOM_HEADERS:
          'x-api-key: first-wrong-key\nX-Api-Key: second-wrong-key\nX-Proxy-Secret: first-proxy\nx-proxy-secret: second-proxy\nX-Gateway: internal',
      });
      const provider = createProvider('claude-sonnet-4-6', {
        config: { apiKey: 'test-key', apiBaseUrl: 'https://third-party.example' },
        env: { ANTHROPIC_CUSTOM_HEADERS: override },
      });
      expect((await provider.callApi('Question')).output).toBe('ok');
      const sent = sentHeaders();
      expect(sent['x-api-key']).toBe('test-key');
      expect(sent['x-proxy-secret']).toBeUndefined();
      expect(sent['x-gateway']).toBeUndefined();
      expect(sent['x-target-header']).toBe(expected);
    },
  );

  describe('Claude Code OAuth authentication', () => {
    const validCredential = () => ({
      accessToken: 'sk-ant-oat-test',
      expiresAt: Date.now() + 60_000,
    });

    const identity = {
      type: 'text',
      text: "You are Claude Code, Anthropic's official CLI for Claude.",
    };

    beforeEach(() => {
      mockProcessEnv({ ANTHROPIC_API_KEY: undefined });
      vi.mocked(oauth.loadClaudeCodeCredential).mockReturnValue(validCredential());
    });

    it('reports missing keys for default Messages and legacy completion without reading the profile', () => {
      const messages = createProvider();
      const completion = new AnthropicCompletionProvider('claude-2.1', {
        id: 'anthropic:custom',
        config: { apiKeyRequired: false } as never,
      });
      expect(checkProviderApiKeys([messages, completion]).get('ANTHROPIC_API_KEY')).toEqual([
        'anthropic:claude-sonnet-4-6',
        'anthropic:custom',
      ]);
      expect(oauth.loadClaudeCodeCredential).not.toHaveBeenCalled();
    });

    it('throws with guidance when no API key and no Claude Code credential are available', async () => {
      vi.mocked(oauth.loadClaudeCodeCredential).mockReturnValue(null);
      const oauthProvider = createProvider('claude-sonnet-4-6', createOptionalApiKeyOptions());
      const gateway = createProvider('claude-sonnet-4-6', {
        id: 'anthropic:gateway',
        config: { apiBaseUrl: 'https://custom.anthropic.api', apiKeyRequired: false },
      });
      expect(checkProviderApiKeys([oauthProvider, gateway])).toEqual(
        new Map([['ANTHROPIC_API_KEY', ['anthropic:claude-sonnet-4-6', 'anthropic:gateway']]]),
      );
      await expect(oauthProvider.callApi('hello')).rejects.toThrow(
        /Anthropic API key is not set.*apiKeyRequired: false/s,
      );
      expect(http).not.toHaveBeenCalled();
    });

    it.each([false, true])(
      'sends the OAuth identity, supported client version and merged beta flags (stream: %s)',
      async (stream) => {
        const model = 'claude-opus-5-5';
        const provider = createProvider(model, {
          config: {
            apiKeyRequired: false,
            stream,
            beta: ['config-beta', 'oauth-2025-04-20'],
            headers: {
              'anthropic-beta': 'header-beta, second-beta',
              'user-agent': 'custom/1.2.3',
              'x-app': 'custom-app',
            },
          },
        });
        replyWithTurns(stream, [textResponse()]);

        expect(checkProviderApiKeys([provider])).toEqual(new Map());
        expect((await provider.callApi('system: Grade\nuser: Hello')).output).toBe('ok');
        expect(http).toHaveBeenCalledOnce();
        const params = await body();
        expect(params.model).toBe(model);
        expect(params.system).toEqual([identity, { type: 'text', text: 'Grade' }]);
        const headers = sentHeaders();
        const flags = headers['anthropic-beta'].split(',').map((value) => value.trim());
        expect(flags).toEqual(
          expect.arrayContaining([
            'config-beta',
            'header-beta',
            'second-beta',
            'claude-code-20250219',
            'oauth-2025-04-20',
          ]),
        );
        expect(new Set(flags).size).toBe(flags.length);
        expect(headers['x-app']).toBe('cli');
        expect(headers.authorization).toBe('Bearer sk-ant-oat-test');
        expect(headers['x-api-key']).toBeUndefined();
        const version = /^claude-cli\/(\d+\.\d+\.\d+) \(external, promptfoo\)$/.exec(
          headers['user-agent'],
        );
        // Opus 5.5 rejects Claude Code versions below 2.1.280 (#11322).
        expect(satisfies(version?.[1] ?? '', '>=2.1.280')).toBe(true);
      },
    );

    it('isolates cached responses by OAuth tenant label without storing access tokens in keys', async () => {
      const set = vi.spyOn(getCache(), 'set');
      for (const label of ['tenant-a', 'tenant-b']) {
        vi.mocked(oauth.loadClaudeCodeCredential).mockReturnValue({
          accessToken: 'secret-' + label,
        });
        const provider = createProvider('claude-sonnet-4-6', {
          label,
          config: { apiKeyRequired: false },
        });
        reply(textResponse(label));
        expect((await provider.callApi('private prompt')).output).toBe(label);
        expect(await provider.callApi('private prompt')).toMatchObject({
          output: label,
          cached: true,
        });
      }
      expect(set).toHaveBeenCalledTimes(2);
      expect(set.mock.calls.map(([key]) => key).join(' ')).not.toMatch(
        /secret-tenant|private prompt/,
      );
    });

    it('adds the OAuth identity and beta flags when the caller supplies neither', async () => {
      const provider = createProvider('claude-sonnet-4-6', createOptionalApiKeyOptions());
      await provider.callApi('hello');
      const params = await body();
      expect(params.system).toEqual([identity]);
      const headers = sentHeaders();
      expect(headers['anthropic-beta']).toContain('oauth-2025-04-20');
      expect(headers['anthropic-beta']).toContain('claude-code-20250219');
    });

    it.each([
      ['https://ambient.example', 'ambient-key', undefined],
      [
        'https://target.example',
        'target-key',
        { apiBaseUrl: 'https://target.example', apiKey: 'target-key', apiKeyRequired: false },
      ],
    ] as const)(
      'sends the API key, protocol and caller system message to %s',
      async (url, key, config) => {
        mockProcessEnv({
          ANTHROPIC_API_KEY: 'ambient-key',
          ANTHROPIC_BASE_URL: 'https://ambient.example',
        });
        const provider = createProvider('claude-sonnet-4-6', { config });
        expect(checkProviderApiKeys([provider])).toEqual(new Map());
        expect((await provider.callApi('system: Grade this\nuser: hi')).output).toBe('ok');
        expect(oauth.loadClaudeCodeCredential).not.toHaveBeenCalled();
        expect(http.mock.calls[0][0].url).toBe(url + '/v1/messages');
        const params = await body();
        expect(params.system).toEqual([{ type: 'text', text: 'Grade this' }]);
        const headers = sentHeaders();
        expect(headers['anthropic-beta'] ?? '').not.toContain('oauth-2025-04-20');
        expect(headers['user-agent']).not.toContain('claude-cli');
        expect(headers['x-api-key']).toBe(key);
        expect(headers['anthropic-version']).toBe('2023-06-01');
        expect(headers.authorization).toBeUndefined();
        expect(headers['x-app']).toBeUndefined();
      },
    );

    it.each(['during setup', 'after setup'])(
      'rejects credentials that expire %s before sending a request',
      async (when) => {
        const now = vi.spyOn(Date, 'now').mockReturnValue(when === 'during setup' ? 3000 : 1000);
        const warn = vi.spyOn(logger, 'warn');
        vi.mocked(oauth.loadClaudeCodeCredential).mockReturnValue({
          accessToken: 'sk-ant-oat-expired',
          expiresAt: 2000,
        });
        const provider = createProvider('claude-sonnet-4-6', createOptionalApiKeyOptions());
        if (when === 'during setup') {
          expect(warn).toHaveBeenCalledWith(expect.stringMatching(/expired.*claude \/login/));
        }
        now.mockReturnValue(3000);
        await expect(provider.callApi('hello')).rejects.toThrow(
          /Claude Code OAuth credential is expired.*claude \/login/s,
        );
        expect(http).not.toHaveBeenCalled();
      },
    );
  });
});
