import path from 'node:path';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { satisfies } from 'semver';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runAssertion } from '../../../src/assertions';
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
import { AnthropicMessagesProvider } from '../../../src/providers/anthropic/messages';
import { loadApiProvider } from '../../../src/providers/index';
import { MCPClient } from '../../../src/providers/mcp/client';
import { McpClientSession } from '../../../src/providers/mcp/session';
import { providerRegistry } from '../../../src/providers/providerRegistry';
import { checkProviderApiKeys } from '../../../src/util/provider';
import { createMcpServerOptions } from '../../factories/literalFixtures';
import { scheduledCalls } from '../../scheduler/scheduledCalls';
import { mockProcessEnv } from '../../util/utils';
import { mockHttp } from '../mockHttp';
import { message, streamed, textResponse, type WireMessage } from './wireMessage';
import type Anthropic from '@anthropic-ai/sdk';
import type { ClientOptions } from '@anthropic-ai/sdk';

import type { AnthropicMessageOptions } from '../../../src/providers/anthropic/types';
import type { EnvOverrides } from '../../../src/types/env';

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

function throttled(
  headers: Record<string, string> = { 'retry-after-ms': '1' },
  error_code?: string,
) {
  const details = error_code ? { error_code } : undefined;
  return Response.json(
    { type: 'error', error: { type: 'rate_limit_error', message: 'Slow down', details } },
    { status: 429, headers },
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

const createSearchToolUse = (query: string, id = 'toolu_search') => ({
  type: 'tool_use' as const,
  id,
  name: 'search_companies',
  input: { query },
});

function searchTurn(id: string, query: string, input = 10, output = 5) {
  return message([createSearchToolUse(query, id)], 'tool_use', input, output);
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

const createWeatherToolUse = () => ({
  type: 'tool_use' as const,
  id: 'toolu_weather',
  name: 'get_weather',
  input: { location: 'San Francisco' },
});

const createOptionalApiKeyOptions = () => ({
  config: { apiKeyRequired: false },
});

const searchCompanies = vi.fn();
const servers: Server[] = [];
const searchSchema = {
  type: 'object' as const,
  properties: { query: { type: 'string' }, limit: { type: 'number' } },
  required: ['query'],
  additionalProperties: false,
};
const statusSchema = {
  type: 'object' as const,
  properties: {},
  required: [],
  additionalProperties: false,
};

function createTransport() {
  const [local, remote] = InMemoryTransport.createLinkedPair();
  const server = new Server({ name: 'companies', version: '1' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: [
      {
        name: 'search_companies',
        description: 'Company search',
        inputSchema: { $schema: 'http://json-schema.org/draft-07/schema#', ...searchSchema },
      },
      { name: 'status', description: 'Check availability', inputSchema: statusSchema },
    ],
  }));
  server.setRequestHandler(CallToolRequestSchema, ({ params }) =>
    searchCompanies(params.name, params.arguments),
  );
  servers.push(server);
  local.start = () => server.connect(remote);
  return local;
}

vi.mock('@modelcontextprotocol/sdk/client/stdio.js', () => ({
  StdioClientTransport: createTransport,
}));

const TEST_API_KEY = 'test-api-key';

function createProvider(
  model = 'claude-sonnet-4-6',
  options?: ConstructorParameters<typeof AnthropicMessagesProvider>[1],
) {
  return new AnthropicMessagesProvider(model, { label: 'test:' + model, ...options });
}

async function requestParams(model: string, config?: AnthropicMessageOptions, env?: EnvOverrides) {
  const provider = createProvider(model, { config, env });
  const result = await provider.callApi('Test prompt');
  expect(result.error).toBeUndefined();
  return body(http.mock.calls.length - 1);
}

const weatherTools: Anthropic.Tool[] = [{ name: 'get_weather', input_schema: { type: 'object' } }];

// Captured before automatic pause resumption (7fb3b5279), for prompt "Search" with label "legacy".
const legacySearchKey =
  'anthropic:messages:claude-sonnet-4-6:69266b738600992b474e878e4557602e11e8ac3fc6b690d9e0115bcc5916f9d3:e273f053ec58c7da61244c3a76fadaf53a8d4742a9ac724658a411e704a1c314:ff54c95f8b888fc56516792d8e0d9b8878310500321b829b160f814d15d219ed';

function mcpProvider(config?: AnthropicMessageOptions, model?: string) {
  return createProvider(model, { config: { mcp: createMcpServerOptions(), ...config } });
}

describe('AnthropicMessagesProvider', () => {
  beforeEach(() => {
    http.mockImplementation(async () => Response.json(textResponse()));
    mockProcessEnv({ ANTHROPIC_API_KEY: TEST_API_KEY });
    servers.length = 0;
    searchCompanies
      .mockReset()
      .mockImplementation((_name, { query }) => ({ content: [{ type: 'text', text: query }] }));
    vi.spyOn(oauth, 'loadClaudeCodeCredential').mockReturnValue(null);
  });

  afterEach(async () => {
    await providerRegistry.shutdownAll();
    enableCache();
    vi.restoreAllMocks();
    await clearCache();
  });

  it('keeps cache policy independent of transport-managed authentication', async () => {
    class TransportAuthenticatedProvider extends AnthropicMessagesProvider {
      protected override validateAuthentication(): void {}
      protected override buildAnthropicClientOptions(options: ClientOptions) {
        return { ...options, authToken: 'managed-session' };
      }
    }
    mockProcessEnv({ ANTHROPIC_API_KEY: undefined });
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
  });

  it('still validates credentials when an adapter disables response caching', async () => {
    class UncachedProvider extends AnthropicMessagesProvider {
      protected override shouldCacheResponses(): boolean {
        return false;
      }
    }
    mockProcessEnv({ ANTHROPIC_API_KEY: undefined });
    const provider = new UncachedProvider('claude-3-5-sonnet-20241022');
    await expect(provider.callApi('hello')).rejects.toThrow('Anthropic API key is not set');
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
      { source: 'prompt', headers: { 'x-api-key': 'secret' } },
      { source: 'prompt', headers: { 'x-api-key': 'secret', 'X-API-Key': 'duplicate' } },
      { source: 'provider', headers: { 'x-api-key': 'secret' } },
    ] as { source: string; headers: Record<string, string> }[])(
      'bypasses the response cache for $source auth headers',
      async ({ source, headers }) => {
        const provider = createProvider(
          undefined,
          source === 'provider' ? { config: { headers } } : undefined,
        );
        const cache = await getCache();
        const get = vi.spyOn(cache, 'get');
        const set = vi.spyOn(cache, 'set');
        reply(textResponse('first'), textResponse('second'));

        const context = {
          prompt: { raw: 'Q', label: 'Q', config: source === 'prompt' ? { headers } : {} },
          vars: {},
        };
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

    it('keeps thinking out of binary rubric verdicts without changing ordinary responses', async () => {
      enableCache();
      const verdict = '{"pass":true,"reason":"Names a bird"}';
      reply(
        message([
          { type: 'thinking', thinking: 'Checking...', signature: 'sig' },
          { type: 'redacted_thinking', data: 'encrypted' },
          { type: 'text', text: verdict },
        ]),
      );
      const thinking = { type: 'enabled', budget_tokens: 1024 } as const;
      const provider = createProvider('claude-sonnet-4-6', { config: { thinking } });
      const prompt = 'Grade the answer';
      const context = {
        prompt: { raw: prompt, label: 'rubric' },
        vars: {},
        isGrading: true,
        binaryRubric: true,
      };

      expect((await provider.callApi(prompt, context)).output).toBe(verdict);
      expect((await body()).thinking).toEqual(thinking);
      expect(await provider.callApi(prompt, context)).toMatchObject({
        cached: true,
        output: verdict,
      });
      expect(await provider.callApi(prompt)).toMatchObject({
        cached: true,
        output: `Thinking: Checking...\nSignature: sig\n\nRedacted Thinking: encrypted\n\n${verdict}`,
      });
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

  describe('request errors', () => {
    it.each([
      ['passes on a wait in seconds', { 'retry-after': '60' }, { 'retry-after-ms': '60000' }],
      [
        'passes on a wait in milliseconds',
        { 'retry-after-ms': '1500' },
        { 'retry-after-ms': '1500' },
      ],
      ['keeps a longer wait from the scheduler', { 'retry-after': '61' }, undefined],
      ['keeps a zero wait from the scheduler', { 'retry-after': '0' }, undefined],
    ])('%s', async (_, sent, headers) => {
      http.mockImplementation(async () => throttled(sent));

      const result = await createProvider(undefined, { config: { maxRetries: 0 } }).callApi('hi');

      expect(result.error).toBe('API call error: Slow down, status 429, type rate_limit_error');
      expect(result.metadata).toEqual({ rateLimitKind: 'rate_limit', ...(headers && { headers }) });
    });

    it.each([401, 529])('tells the scheduler nothing about a %d', async (status) => {
      http.mockImplementation(async () =>
        Response.json(
          { error: 'Refused' },
          { status, headers: { 'retry-after': '7', 'x-should-retry': 'false' } },
        ),
      );

      const result = await createProvider().callApi('hi');

      expect(result.error).toContain(`API call error: ${status} {"error":"Refused"}`);
      expect(result.metadata).toBeUndefined();
    });

    describe('under the scheduler', () => {
      const { invoke } = scheduledCalls();

      it('retries a 429 whose body names no error type', async () => {
        // The SDK's three attempts at the first call.
        reply(...[1, 2, 3].map(() => Response.json({ message: 'Busy' }, { status: 429 })));

        const result = await invoke(createProvider());

        expect(result.output).toBe('ok');
        expect(http).toHaveBeenCalledTimes(4);
      });

      it.each([
        ['an enforced spend limit', {}, 'enforced_spend_limit_reached', 3],
        ['a contract spend limit', {}, 'contract_spend_limit_reached', 3],
        ['a 429 the API said not to retry', { 'x-should-retry': 'false' }, undefined, 1],
      ])('leaves %s to the SDK', async (_, headers, error_code, sdkAttempts) => {
        http.mockImplementation(async () =>
          throttled({ 'retry-after-ms': '1', ...headers }, error_code),
        );

        const result = await invoke(createProvider());

        expect(result.error).toContain('status 429');
        expect(http).toHaveBeenCalledTimes(sdkAttempts);
      });
    });
  });

  describe('message input', () => {
    async function submit(raw: string) {
      await createProvider().callApi(raw);
      return body();
    }
    const text = (text: string) => ({ type: 'text', text });

    it.each([
      '',
      '  def f():\n    return 1\n\nprint(f())\n',
      '[1, 2, 3]',
      '[{"name":"Ada"},{"name":"Sam"}]',
      '[{"role":"user","content":"sample"},{"score":2}]',
    ])('sends a prompt without chat structure verbatim: %j', async (prompt) => {
      const request = await submit(prompt);
      expect(request.messages).toEqual([{ role: 'user', content: [text(prompt)] }]);
      expect(request).not.toHaveProperty('system');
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
    const named = { type: 'tool', name: 'search_companies' } as const;
    it.each([
      { stream: false, choice: 'required', sent: { type: 'any' } },
      { stream: true, choice: named, sent: named },
    ] as const)(
      'advertises both tool sources and drops a forced choice after an MCP result (stream: $stream)',
      async ({ stream, choice, sent }) => {
        const provider = mcpProvider({ stream, tools: weatherTools, tool_choice: choice });
        const query = stream ? 'clean energy' : 'solar';
        const call = createSearchToolUse(query);
        searchCompanies.mockResolvedValueOnce({
          content: [
            { type: 'text', text: 'Acme Solar' },
            { type: 'text', text: 'Helio' },
          ],
        });
        const search = message([call], 'tool_use');
        const answer = textResponse('Two companies', 7, 4);
        if (stream) {
          reply(streamed(search, false, ['{"query":', '"clean ', 'energy"}']), streamed(answer));
        } else {
          reply(search, answer);
        }
        const result = await provider.callApi('Find companies');

        const [first, next] = await bodies();
        expect(first.tools).toEqual([
          { name: 'search_companies', description: 'Company search', input_schema: searchSchema },
          { name: 'status', description: 'Check availability', input_schema: statusSchema },
          ...weatherTools,
        ]);
        expect(first.tool_choice).toEqual(sent);
        expect(next).not.toHaveProperty('tool_choice');
        expect(next.tools).toEqual(first.tools);
        expect(searchCompanies).toHaveBeenCalledExactlyOnceWith('search_companies', {
          query,
        });
        const content = expect.stringMatching(/Acme Solar.*Helio/s);
        expect(next.messages).toEqual([
          ...first.messages,
          { role: 'assistant', content: [call] },
          {
            role: 'user',
            content: [{ type: 'tool_result', tool_use_id: 'toolu_search', content }],
          },
        ]);
        expect(result).toMatchObject({
          output: 'Two companies',
          finishReason: 'stop',
          tokenUsage: { prompt: 17, completion: 9, total: 26 },
          metadata: {
            toolCalls: [
              { id: call.id, name: call.name, input: call.input, output: content, is_error: false },
            ],
          },
        });
      },
    );

    it('changes only the tool names that Claude refuses', async () => {
      const longest = 'x'.repeat(128);
      const inputSchema = { type: 'object' as const };
      vi.spyOn(Client.prototype, 'listTools').mockResolvedValueOnce({
        tools: ['find.company', longest, longest + 'x'].map((name) => ({ name, inputSchema })),
      });
      await mcpProvider().callApi('Find companies');
      const [request] = await bodies();
      expect(request.tools).toMatchObject([
        { name: 'find_company' },
        { name: longest },
        { name: expect.stringMatching(/^x{55}_[0-9a-f]{8}$/) },
      ]);
    });

    it.each(['{"query":', '   ', '', 'null', '["solar"]', 42, null])(
      'continues after malformed MCP input %j without losing usage or executing the tool',
      async (input) => {
        const provider = mcpProvider();
        reply(
          message([{ ...createSearchToolUse('unused'), input }], 'tool_use'),
          textResponse('The tool input was invalid.', 7, 4),
        );
        const result = await provider.callApi('Find clean energy companies');
        const next = await body(1);

        expect(result.error).toBeUndefined();
        expect(result.output).toBe('The tool input was invalid.');
        expect(result.tokenUsage).toMatchObject({ prompt: 17, completion: 9, total: 26 });
        expect(searchCompanies).not.toHaveBeenCalled();
        expect(http).toHaveBeenCalledTimes(2);
        expect(next.messages.at(-2)).toMatchObject({
          role: 'assistant',
          content: [{ type: 'tool_use', input: {} }],
        });
        expect(next.messages.at(-1)).toEqual({
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'toolu_search',
              content: expect.stringContaining('MCP Tool Error (search_companies):'),
              is_error: true,
            },
          ],
        });
        expect(result.metadata?.toolCalls).toEqual([
          {
            id: 'toolu_search',
            name: 'search_companies',
            input,
            output: expect.stringContaining('MCP Tool Error (search_companies):'),
            is_error: true,
          },
        ]);
      },
    );

    it.each([false, true])(
      'uses parsed MCP input for execution, continuation and metadata (tool error: %s)',
      async (isError) => {
        const provider = mcpProvider();
        searchCompanies.mockResolvedValueOnce({
          content: [{ type: 'text', text: 'Tool result' }],
          isError,
        });
        reply(
          message([{ ...createSearchToolUse('unused'), input: '{"query":"solar"}' }], 'tool_use'),
          textResponse('Final answer', 7, 4),
        );
        const result = await provider.callApi('Find solar companies');
        const next = await body(1);

        expect(result.error).toBeUndefined();
        expect(result.output).toBe('Final answer');
        expect(searchCompanies).toHaveBeenCalledWith('search_companies', { query: 'solar' });
        expect(next.messages.at(-2)).toMatchObject({
          role: 'assistant',
          content: [{ type: 'tool_use', input: { query: 'solar' } }],
        });
        expect(result.metadata?.toolCalls).toMatchObject([
          { input: { query: 'solar' }, is_error: isError },
        ]);
      },
    );

    const final = 'Thinking: final\nSignature: final\n\nDone';
    const progress =
      'Thinking: solar\nSignature: solar\n\nThinking: wind\nSignature: wind\n\n' + final;
    it.each([
      ['adjacent numbers', '{"query": 12 3}'],
      ['a JavaScript comment', '{"query": /* ignored */ "clean energy"}'],
    ])('rejects streamed tool JSON containing %s before MCP dispatch', async (_label, json) => {
      const provider = mcpProvider({ stream: true });
      reply(streamed(searchTurn('toolu_json', ''), false, [json]));
      const result = await provider.callApi('Find clean energy companies');
      expect(result.error).toMatch(/^API call error: .*JSON/s);
      expect(result.output).toBeUndefined();
      expect(searchCompanies).not.toHaveBeenCalled();
      expect(http).toHaveBeenCalledOnce();
      expect(result.metadata?.toolCalls).toBeUndefined();
    });

    it('refuses to execute tool input when Claude reports schema failure', async () => {
      const provider = mcpProvider({}, 'claude-opus-5-6');
      reply(message([createSearchToolUse('solar')], 'schema_enforcement_failed'));
      const result = await provider.callApi('Find companies');
      expect(result.error).toContain('schema_enforcement_failed');
      expect(result.output).toBeUndefined();
      expect(result.cost).toBeGreaterThan(0);
      expect(searchCompanies).not.toHaveBeenCalled();
    });

    const model = 'claude-sonnet-5-5';
    const between = { type: 'between_tools' } as const;
    it.each([
      [model, { thinking: between, stream: true }, progress],
      [model, { thinking: { type: 'adaptive', display: 'summarized' } }, progress],
      [model, { thinking: between, showThinking: false }, 'Done'],
      ['claude-opus-5-6', { thinking: { type: 'adaptive', display: 'summarized' } }, progress],
      ['claude-sonnet-5-6', { thinking: { type: 'adaptive', display: 'summarized' } }, progress],
      ['claude-sonnet-4-6', { thinking: { type: 'adaptive' } }, final],
    ] as const)('reports MCP progress from %s with %j', async (model, config, expected) => {
      const provider = mcpProvider(config, model);
      const thinking = (text: string) => ({ type: 'thinking', thinking: text, signature: text });
      const solar = [thinking('solar'), createSearchToolUse('solar', 'toolu_solar')];
      const wind = [thinking('wind'), createSearchToolUse('wind', 'toolu_wind')];
      replyWithTurns('stream' in config, [
        message(solar, 'tool_use'),
        message(wind, 'tool_use'),
        message([thinking('final'), { type: 'text', text: 'Done' }]),
      ]);
      const result = await provider.callApi('Find companies');
      expect(result.output).toEqual(expected);
      expect(result.metadata?.toolCalls).toMatchObject([
        {
          id: 'toolu_solar',
          input: { query: 'solar' },
          output: expect.stringContaining('solar'),
        },
        { id: 'toolu_wind', input: { query: 'wind' }, output: expect.stringContaining('wind') },
      ]);
      expect((await body(2)).messages.slice(-4)).toMatchObject([
        { role: 'assistant', content: solar },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_solar' }] },
        { role: 'assistant', content: wind },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_wind' }] },
      ]);
    });

    it.each([
      ['cyber', 0.006],
      ['bio', 0.014],
    ] as const)(
      'prices each MCP request separately when the final request refuses %s',
      async (category, cost) => {
        const provider = mcpProvider({}, 'claude-opus-5-5');
        reply(searchTurn('toolu_search', 'solar', 1000, 100), {
          content: [],
          model: 'claude-opus-5-5',
          stop_reason: 'refusal',
          stop_details: { type: 'refusal', category, explanation: null },
          usage: { input_tokens: 2000, output_tokens: 0 },
        });

        const result = await provider.callApi('Find companies');

        expect(result.cost).toBeCloseTo(cost, 10);
        expect(result.tokenUsage).toMatchObject({ prompt: 3000, completion: 100, total: 3100 });
        expect(result.finishReason).toBe('content_filter');
      },
    );

    it('sums reasoning and cache tokens across MCP rounds and bills each cache TTL', async () => {
      const provider = mcpProvider({}, 'claude-opus-4-8');
      reply(
        {
          ...searchTurn('toolu_search', 'clean energy'),
          usage: {
            input_tokens: 10,
            output_tokens: 5,
            output_tokens_details: { thinking_tokens: 3 },
            cache_read_input_tokens: 2,
            cache_creation_input_tokens: 7,
            cache_creation: {
              ephemeral_5m_input_tokens: 3,
              ephemeral_1h_input_tokens: 4,
            },
            server_tool_use: null,
          },
        },
        {
          content: [{ type: 'text', text: 'Acme Solar matches your query.' }],
          stop_reason: 'end_turn',
          usage: {
            input_tokens: 7,
            output_tokens: 4,
            output_tokens_details: { thinking_tokens: 2 },
            cache_read_input_tokens: 1,
            cache_creation_input_tokens: 5,
            cache_creation: {
              ephemeral_5m_input_tokens: 2,
              ephemeral_1h_input_tokens: 3,
            },
            server_tool_use: null,
          },
        },
      );

      const result = await provider.callApi('Find clean energy companies');

      expect(result.tokenUsage).toMatchObject({
        prompt: 32,
        completion: 9,
        total: 41,
        completionDetails: { reasoning: 5, cacheReadInputTokens: 3, cacheCreationInputTokens: 12 },
      });
      expect(result.cost).toBeCloseTo(0.00041275, 10);
    });

    it('cancels the in-flight MCP request when the evaluation is aborted', async () => {
      const provider = mcpProvider();
      const controller = new AbortController();
      let toolSignal: AbortSignal | undefined;
      http.mockImplementationOnce(async () => {
        servers[0].setRequestHandler(CallToolRequestSchema, async (_request, { signal }) => {
          toolSignal = signal;
          controller.abort(new Error('Evaluation cancelled'));
          // Keep the handler active while the SDK delivers notifications/cancelled.
          await new Promise<void>((resolve) => setImmediate(resolve));
          return { content: [] };
        });
        return Response.json(searchTurn('toolu_search', 'solar'));
      });

      const result = await provider.callApi('Find companies', undefined, {
        abortSignal: controller.signal,
      });

      expect(toolSignal?.aborted).toBe(true);
      expect(result.error).toContain('Evaluation cancelled');
      expect(result.tokenUsage).toMatchObject({ prompt: 10, completion: 5, total: 15 });
      expect(http).toHaveBeenCalledOnce();
    });

    it('runs tools again after cleanup and bypasses the cache even with prompt MCP overrides', async () => {
      const provider = mcpProvider({}, 'claude-sonnet-5-6');
      const cache = await getCache();
      const read = vi.spyOn(cache, 'get');
      const write = vi.spyOn(cache, 'set');
      const call = searchTurn('toolu_search', 'solar');
      reply(call, textResponse('First'), call, textResponse('Second'));

      expect((await provider.callApi('Find companies')).output).toBe('First');
      await provider.cleanup();
      expect(servers[0].transport).toBeUndefined();
      const context = {
        prompt: { raw: 'Find companies', label: 'Find', config: { mcp: { timeout: 5000 } } },
        vars: {},
      };
      expect((await provider.callApi('Find companies', context)).output).toBe('Second');
      expect(searchCompanies).toHaveBeenCalledTimes(2);
      expect(read).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
    });

    it('propagates an MCP session cleanup rejection to callers', async () => {
      const provider = mcpProvider();
      await provider.callApi('Hello');
      const error = new Error('cleanup failed');
      vi.spyOn(McpClientSession.prototype, 'cleanup').mockRejectedValueOnce(error);
      await expect(provider.cleanup()).rejects.toBe(error);
      await provider.cleanup();
    });

    it.each([
      { kind: 'non-MCP', tools: [createWeatherToolUse()] },
      { kind: 'mixed', tools: [createSearchToolUse('solar'), createWeatherToolUse()] },
    ])('returns $kind tool calls without executing any tools', async ({ tools }) => {
      const provider = mcpProvider();
      reply(message(tools, 'tool_use'));
      const result = await provider.callApi('Find companies and weather');
      expect(searchCompanies).not.toHaveBeenCalled();
      expect(http).toHaveBeenCalledOnce();
      expect(result.finishReason).toBe('tool_calls');
      expect(result.metadata?.toolCalls).toBeUndefined();
      for (const tool of tools) {
        expect(result.output).toContain(JSON.stringify(tool));
      }
    });

    it.each([
      [
        'tool',
        () =>
          searchCompanies.mockResolvedValueOnce({
            isError: true,
            content: [{ type: 'text', text: 'lookup failed' }],
          }),
      ],
      ['protocol', () => searchCompanies.mockRejectedValueOnce(new Error('lookup failed'))],
      [
        'client',
        () =>
          vi
            .spyOn(MCPClient.prototype, 'callTool')
            .mockRejectedValueOnce(new Error('lookup failed')),
      ],
    ] as const)('forwards a %s failure in the continuation and metadata', async (_, fail) => {
      fail();
      reply(searchTurn('toolu_error', 'solar'), textResponse('Unavailable'));
      const result = await mcpProvider().callApi('Find companies');
      const content = expect.stringMatching(
        /^MCP Tool Error \(search_companies\): .*lookup failed/,
      );
      expect((await body(1)).messages.at(-1)).toEqual({
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_error', content, is_error: true }],
      });
      expect(result.output).toBe('Unavailable');
      expect(result.metadata?.toolCalls).toMatchObject([
        { id: 'toolu_error', name: 'search_companies', output: content, is_error: true },
      ]);
    });

    it.each([false, true])(
      'keeps executed MCP calls when a continuation fails (stream: %s)',
      async (stream) => {
        const provider = mcpProvider({ stream });
        replyWithTurns(stream, [
          searchTurn('toolu_first', 'solar'),
          searchTurn('toolu_second', 'wind', 8, 4),
        ]);
        reply(rejection('Continuation failed'));

        const result = await provider.callApi('Find clean energy companies');

        expect(result.error).toContain('Continuation failed');
        expect(result.tokenUsage).toMatchObject({ prompt: 18, completion: 9, total: 27 });
        expect(result.cost).toBeCloseTo(0.000189, 10);
        expect(searchCompanies).toHaveBeenCalledTimes(2);
        expect(result.metadata?.toolCalls).toMatchObject([
          { id: 'toolu_first', name: 'search_companies', input: { query: 'solar' } },
          { id: 'toolu_second', name: 'search_companies', input: { query: 'wind' } },
        ]);

        reply(rejection('Initial request failed'));
        const next = await provider.callApi('Start a new search');
        expect(next.error).toContain('Initial request failed');
        expect(next.metadata?.toolCalls).toBeUndefined();
      },
    );

    describe('under the scheduler', () => {
      const { invoke } = scheduledCalls();
      const rateLimitEvent =
        'event: error\ndata: {"type":"error","error":{"type":"rate_limit_error","message":"Over your rate limit"}}\n\n';

      // The SDK tries a 429 three times, and does not retry a stream that has started.
      it.each([
        ['a 429', false, () => throttled(), 4],
        [
          'a rate limit event in the stream',
          true,
          () => new Response(rateLimitEvent, { headers: { 'content-type': 'text/event-stream' } }),
          2,
        ],
      ])('does not replay a completed tool turn after %s', async (_, stream, failure, requests) => {
        const toolTurn = searchTurn('toolu_first', 'solar');
        // Every attempt at the call starts with the tool turn, so a replay would run the tool again.
        http.mockImplementation(async (request: Request) =>
          (await request.clone().text()).includes('tool_result')
            ? failure()
            : stream
              ? streamed(toolTurn)
              : Response.json(toolTurn),
        );

        const result = await invoke(mcpProvider({ stream }), { prompt: 'Find companies' });

        expect(result.error).toContain('rate_limit_error');
        expect(http).toHaveBeenCalledTimes(requests);
        expect(searchCompanies).toHaveBeenCalledOnce();
        expect(result.tokenUsage?.total).toBe(15);
        expect(result.metadata).toMatchObject({
          rateLimitRetryable: false,
          toolCalls: [{ id: 'toolu_first' }],
        });
      });
    });

    it.each([false, true])(
      'stops at the tool cap and reports executed calls, usage and cost (stream: %s)',
      async (stream) => {
        const provider = mcpProvider({ max_tool_calls: 1, stream });
        replyWithTurns(stream, [
          searchTurn('toolu_first', 'solar'),
          searchTurn('toolu_second', 'wind', 8, 4),
        ]);

        const result = await provider.callApi('Find clean energy companies');

        expect(http).toHaveBeenCalledTimes(2);
        expect(searchCompanies).toHaveBeenCalledExactlyOnceWith('search_companies', {
          query: 'solar',
        });
        expect(result.error).toContain('Anthropic MCP tool execution exceeded max_tool_calls=1');
        expect(result.metadata?.toolCalls).toMatchObject([
          {
            id: 'toolu_first',
            name: 'search_companies',
            output: expect.stringContaining('solar'),
            is_error: false,
          },
        ]);
        expect(result.tokenUsage).toMatchObject({ prompt: 18, completion: 9, total: 27 });
        expect(result.cost).toBeCloseTo(0.000189, 10);
      },
    );

    it('disables MCP tool execution when max_tool_calls is 0', async () => {
      const provider = mcpProvider({ max_tool_calls: 0 });
      reply(searchTurn('toolu_search', 'clean energy'));

      const result = await provider.callApi('Find clean energy companies');

      expect(searchCompanies).not.toHaveBeenCalled();
      expect(http).toHaveBeenCalledOnce();
      expect(result.output).toBe(JSON.stringify(createSearchToolUse('clean energy')));
      expect(result.error).toBeUndefined();
      expect(result.tokenUsage).toMatchObject({ prompt: 10, completion: 5 });
    });

    it('blocks parallel MCP tool execution when it would exceed max_tool_calls', async () => {
      const provider = mcpProvider({ max_tool_calls: 1 });
      reply(
        message(
          [
            createSearchToolUse('solar', 'toolu_first'),
            createSearchToolUse('wind', 'toolu_second'),
          ],
          'tool_use',
        ),
      );

      const result = await provider.callApi('Find clean energy companies');

      expect(result.error).toContain('Anthropic MCP tool execution exceeded max_tool_calls=1');
      expect(searchCompanies).not.toHaveBeenCalled();
      expect(result.cost).toBeCloseTo(0.000105, 10);
    });

    it.each([true, false])(
      'retains paused files across an MCP handoff (structured: %s)',
      async (structured) => {
        const provider = mcpProvider(
          { stream: structured, output_format: structured ? statusFormat : undefined },
          'claude-sonnet-5-5',
        );
        const progress = { type: 'thinking', thinking: 'Preparing', signature: 'sig' };
        const text = '{"status":"ready"}';
        replyWithTurns(structured, [
          message(
            [progress, { type: 'text', text: 'Preparing the report.' }, upload],
            'pause_turn',
          ),
          message([bashResult, createSearchToolUse('solar')], 'tool_use', 20),
          message([pythonResult, { type: 'text', text }], 'end_turn', 30),
        ]);
        const result = await provider.callApi('Create a report');
        const plain = [
          'Thinking: Preparing\nSignature: sig',
          ...pythonFiles.map((f) => JSON.stringify(f)),
          text,
        ];
        expect(result.output).toEqual(structured ? { status: 'ready' } : plain.join('\n\n'));
        expect(result.metadata?.fileReferences).toEqual([upload, ...bashFiles, ...pythonFiles]);
        expect(result.metadata?.toolCalls).toHaveLength(1);
        expect(result.tokenUsage).toMatchObject({ prompt: 60, completion: 15, total: 75 });
        expect(result.cost).toBeCloseTo(0.00027, 10);
      },
    );

    it.each([false, true])(
      'retains the latest container across paused and MCP turns with null containers (stream: %s)',
      async (stream) => {
        const provider = mcpProvider({ stream });
        const search = createSearchToolUse('solar');
        const news = {
          type: 'server_tool_use',
          id: 'srvtoolu_news',
          name: 'web_search',
          input: {},
        };
        const start = { type: 'text', text: 'Preparing the search.' };
        const responses = [
          { ...message([start], 'pause_turn'), container: { id: 'container_turn' } },
          { ...message([search], 'tool_use'), container: null },
          { ...message([news], 'pause_turn', 20, 3), container: { id: 'container_updated' } },
          {
            ...message(
              [
                { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_news', content: [] },
                createSearchToolUse('Acme Solar', 'toolu_details'),
              ],
              'tool_use',
              30,
              6,
            ),
            container: null,
          },
          { ...textResponse('Acme Solar is a match.'), container: null },
        ];
        replyWithTurns(stream, responses);

        const result = await provider.callApi('Find solar companies');

        const calls = await bodies();
        expect(calls[3].messages.slice(-3)).toEqual([
          { role: 'assistant', content: [start, search] },
          {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'toolu_search',
                content: expect.stringContaining('solar'),
              },
            ],
          },
          { role: 'assistant', content: [news] },
        ]);
        expect(result.metadata?.toolCalls).toHaveLength(2);
        expect(result.tokenUsage).toMatchObject({ prompt: 80, completion: 24, total: 104 });
        expect(calls.map((params) => params.container)).toEqual([
          undefined,
          'container_turn',
          'container_turn',
          'container_updated',
          'container_updated',
        ]);
        expect(searchCompanies).toHaveBeenCalledTimes(2);
        expect(result.output).toBe('Acme Solar is a match.');
        expect(result.error).toBeUndefined();
      },
    );
  });

  describe('pause_turn continuation', () => {
    const pausedTurn = message(
      [
        { type: 'text', text: 'Searching for sources.' },
        {
          type: 'server_tool_use',
          id: 'srvtoolu_1',
          name: 'web_search',
          input: { query: 'solar' },
          caller: { type: 'direct' },
        },
      ],
      'pause_turn',
      1000,
      100,
    );
    const finishedTurn = message(
      [
        {
          type: 'web_search_tool_result',
          tool_use_id: 'srvtoolu_1',
          content: [],
          caller: { type: 'direct' },
        },
        { type: 'text', text: 'Solar leads new capacity.' },
      ],
      'end_turn',
      1500,
      200,
    );

    const verdict = [
      { type: 'text', text: '{"pass":false,' },
      { type: 'text', text: '"reason":"No sources"}' },
    ];
    const search = [...pausedTurn.content, finishedTurn.content[0]];
    const progress = { type: 'text', text: 'Checking sources.' };
    function gradeBinary(
      provider: AnthropicMessagesProvider,
      type: 'llm-rubric' | 'not-llm-rubric',
    ) {
      return runAssertion({
        assertion: { type, gradingMode: 'binary', value: 'Cites a source' },
        test: { options: { provider } },
        providerResponse: { output: 'No references' },
      });
    }

    it.each([
      ['same response', [message([...search, ...verdict])]],
      [
        'pause before result',
        [message(pausedTurn.content, 'pause_turn'), message([finishedTurn.content[0], ...verdict])],
      ],
      ['pause after progress', [message([...search, progress], 'pause_turn'), message(verdict)]],
      [
        'search after resume',
        [message([progress], 'pause_turn'), message([...search, ...verdict])],
      ],
    ] as const)('grades only the final answer on fresh and cached turns (%s)', async (_, turns) => {
      enableCache();
      const stream = turns.length > 1;
      const provider = createProvider('claude-sonnet-4-6', { config: { stream } });
      replyWithTurns(stream, [...turns]);
      const call = vi.spyOn(provider, 'callApi');
      for (const type of ['llm-rubric', 'not-llm-rubric'] as const) {
        const result = await gradeBinary(provider, type);
        expect(result).toMatchObject({ pass: type === 'not-llm-rubric', reason: 'No sources' });
      }
      const total = turns.length * 15;
      await expect(call.mock.results[0].value).resolves.toMatchObject({ tokenUsage: { total } });
      await expect(call.mock.results[1].value).resolves.toMatchObject({
        cached: true,
        tokenUsage: { cached: total, total },
      });
      expect((await provider.callApi(call.mock.calls[0][0])).output).toContain(
        'Searching for sources.',
      );
      expect(http).toHaveBeenCalledTimes(turns.length);
    });

    const draft = { type: 'text', text: '{"pass":false,"reason":"draft"}' };
    it.each([
      ['pending search', [...pausedTurn.content, draft]],
      [
        'unrelated result',
        [...pausedTurn.content, { ...finishedTurn.content[0], tool_use_id: 'another' }, draft],
      ],
      ['client tool call', [createSearchToolUse('solar'), draft]],
      ['missing final answer', [draft, ...search.slice(1)]],
      ['conflicting answers', [draft, { type: 'text', text: '{"pass":true,"reason":"final"}' }]],
      ['duplicate keys', [{ type: 'text', text: '{"pass":true,"pass":false,"reason":"draft"}' }]],
    ] as const)('rejects a structured binary verdict with %s', async (_, content) => {
      const provider = createProvider('claude-sonnet-4-6', {
        config: { stream: false, output_format: statusFormat },
      });
      reply(message([...content]));
      const result = await gradeBinary(provider, 'not-llm-rubric');
      expect(result).toMatchObject({ pass: false, metadata: { graderError: true } });
    });

    it.each([false, true])(
      'resumes a paused turn and reports the whole turn (stream: %s)',
      async (stream) => {
        const provider = createProvider('claude-sonnet-4-6', {
          config: { stream, tools: [{ type: 'web_search_20260209', name: 'web_search' }] },
        });
        replyWithTurns(stream, [pausedTurn, finishedTurn]);

        const result = await provider.callApi('What leads new power capacity?');

        expect(http).toHaveBeenCalledTimes(2);
        const [request, resume] = await bodies();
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
      },
    );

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
      const provider = createProvider('claude-sonnet-4-6', {
        config: { extra_body: requested ? { container: requested } : {} },
      });
      reply(
        {
          ...pausedTurn,
          container: { id: 'container_paused', expires_at: '2026-09-30T00:00:00Z', skills: null },
        },
        pausedTurn,
        finishedTurn,
      );

      await provider.callApi('Build the spreadsheet');

      expect(http).toHaveBeenCalledTimes(3);
      expect((await bodies()).slice(1).map((params) => params.container)).toEqual([
        expected,
        expected,
      ]);
    });

    it('stops resuming after five pauses and keeps the partial turn', async () => {
      const provider = createProvider();
      const warnSpy = vi.spyOn(logger, 'warn');

      for (const n of [1, 2, 3, 4, 5, 6]) {
        reply({
          content: [
            { type: 'server_tool_use', id: `srvtoolu_${n}`, name: 'web_search', input: {} },
          ],
          stop_reason: 'pause_turn',
          usage: { input_tokens: 10, output_tokens: 1 },
        });
      }

      const result = await provider.callApi('Research everything');

      expect(http).toHaveBeenCalledTimes(6);
      const lastRequest = await body(5);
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

    it.each([true, false])(
      'retains paused tool steps and retries on the next call (showThinking: %s)',
      async (showThinking) => {
        const provider = createProvider('claude-sonnet-4-6', { config: { showThinking } });
        const warn = vi.spyOn(logger, 'warn');
        const pending = [
          pausedTurn.content[1],
          { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_1', content: [] },
        ];
        reply(
          { ...pausedTurn, content: [pausedTurn.content[0], ...pending] },
          rejection('The conversation must end with a user message.'),
          finishedTurn,
        );
        const ask = () => provider.callApi('Research solar capacity');
        const partial = await ask();
        expect(partial.error).toBeUndefined();
        expect(partial.output).toBe(
          ['Searching for sources.', ...pending.map((block) => JSON.stringify(block))].join('\n\n'),
        );
        expect(partial.finishReason).toBe('pause_turn');
        expect(partial.tokenUsage).toMatchObject({ prompt: 1000, completion: 100, total: 1100 });
        expect(partial.cost).toBeCloseTo(0.0045, 10);
        expect(warn).toHaveBeenCalledWith(
          expect.stringMatching(
            /Could not resume.*incomplete.*400.*conversation must end with a user message/,
          ),
        );

        const retried = await ask();
        expect(retried.cached).not.toBe(true);
        expect(retried.output).toBe('Solar leads new capacity.');
        expect(http).toHaveBeenCalledTimes(3);
      },
    );

    it.each(['claude-sonnet-5-5', 'claude-opus-5-6', 'claude-sonnet-5-6'])(
      'preserves each thinking block across a pause and cache replay on %s',
      async (model) => {
        const thinking = { type: 'thinking', thinking: 'Searching', signature: 'sig' };
        reply(
          { ...pausedTurn, content: [thinking, pausedTurn.content[1]] },
          { ...finishedTurn, content: [thinking, { type: 'text', text: 'Done' }] },
        );
        const provider = createProvider(model);
        const expected =
          'Thinking: Searching\nSignature: sig\n\nThinking: Searching\nSignature: sig\n\nDone';
        const result = await provider.callApi('Research');
        expect(result.output).toBe(expected);
        expect(await provider.callApi('Research')).toMatchObject({
          cached: true,
          output: expected,
        });
      },
    );

    it('does not start an already cancelled turn', async () => {
      const provider = createProvider();

      const controller = new AbortController();
      controller.abort();

      const result = await provider.callApi('Research solar capacity', undefined, {
        abortSignal: controller.signal,
      });

      expect(result.error).toBe('Operation aborted');
      expect(http).not.toHaveBeenCalled();
    });

    it.each([
      [
        'pause from before automatic resumption',
        '{"stop_reason":"pause_turn","content":[{"type":"server_tool_use","id":"srv_1","name":"web_search","input":{"query":"solar"}}],"usage":{"input_tokens":33,"output_tokens":10}}',
      ],
      [
        'schema failure from before it was reported as an error',
        '{"stop_reason":"schema_enforcement_failed","content":[{"type":"text","text":"{"}],"usage":{"input_tokens":33,"output_tokens":10}}',
      ],
    ])('replaces a cached %s with a complete reply', async (_kind, cached) => {
      const provider = createProvider('claude-sonnet-4-6', { label: 'legacy' });
      await getCache().set(legacySearchKey, cached);
      reply(finishedTurn);

      const result = await provider.callApi('Search');
      expect(result.cached).not.toBe(true);
      expect(result.output).toBe('Solar leads new capacity.');
      expect(await provider.callApi('Search')).toMatchObject({
        output: 'Solar leads new capacity.',
        cached: true,
      });
      expect(http).toHaveBeenCalledTimes(1);
    });

    it('does not resume or cache a turn cancelled after its first response', async () => {
      enableCache();
      const provider = createProvider();
      const controller = new AbortController();

      http.mockImplementationOnce(async () => {
        controller.abort('Evaluation cancelled');
        return Response.json(pausedTurn);
      });
      reply(finishedTurn);

      const cancelled = await provider.callApi('Research solar capacity', undefined, {
        abortSignal: controller.signal,
      });
      expect(cancelled.error).toContain('Evaluation cancelled');
      expect(cancelled.output).toBeUndefined();
      expect(cancelled.tokenUsage).toMatchObject({ prompt: 1000, completion: 100, total: 1100 });
      expect(cancelled.cost).toBeCloseTo(0.0045, 10);
      expect(http).toHaveBeenCalledTimes(1);

      const retried = await provider.callApi('Research solar capacity');
      expect(retried.cached).not.toBe(true);
      expect(retried.output).toBe('Solar leads new capacity.');
      expect(http).toHaveBeenCalledTimes(2);
    });

    it.each([false, true])(
      'aborts an active resume and bills completed work (stream: %s)',
      async (stream) => {
        const provider = createProvider('claude-sonnet-4-6', { config: { stream } });
        const controller = new AbortController();
        const warn = vi.spyOn(logger, 'warn');

        replyWithTurns(stream, [
          pausedTurn,
          {
            ...pausedTurn,
            usage: {
              input_tokens: 400,
              output_tokens: 40,
              cache_read_input_tokens: 300,
              cache_creation_input_tokens: 200,
            },
          },
        ]);
        http.mockImplementationOnce(async (request) => {
          controller.abort(new Error('Resume cancelled'));
          request.signal.throwIfAborted();
          return stream ? streamed(finishedTurn) : Response.json(finishedTurn);
        });
        replyWithTurns(stream, [finishedTurn]);

        const result = await provider.callApi('Research solar capacity', undefined, {
          abortSignal: controller.signal,
        });

        expect(http.mock.calls[2][0].signal.aborted).toBe(true);
        expect(result.error).toContain('Resume cancelled');
        expect(result.output).toBeUndefined();
        expect(result.tokenUsage).toMatchObject({
          prompt: 1900,
          completion: 140,
          total: 2040,
          completionDetails: { cacheReadInputTokens: 300, cacheCreationInputTokens: 200 },
        });
        expect(result.cost).toBeCloseTo(0.00714, 10);
        expect(http).toHaveBeenCalledTimes(3);
        expect(warn).not.toHaveBeenCalled();

        const retried = await provider.callApi('Research solar capacity');
        expect(retried.cached).not.toBe(true);
        expect(retried.output).toBe('Solar leads new capacity.');
        expect(http).toHaveBeenCalledTimes(4);
      },
    );

    it('parses only the final JSON while retaining files from the whole resumed turn', async () => {
      const provider = createProvider('claude-sonnet-4-6', {
        config: { output_format: statusFormat },
      });
      const fileReferences = [upload, ...pythonFiles];
      reply(
        { ...pausedTurn, content: [...pausedTurn.content, upload] },
        {
          ...finishedTurn,
          content: [pythonResult, { type: 'text', text: '{"status":"ready"}' }],
        },
      );

      const fresh = await provider.callApi('Create a solar report');
      const cached = await provider.callApi('Create a solar report');

      for (const result of [fresh, cached]) {
        expect(result.output).toEqual({ status: 'ready' });
        expect(result.metadata?.fileReferences).toEqual(fileReferences);
        expect(result.cost).toBeCloseTo(0.012, 10);
      }
      expect(cached.cached).toBe(true);
      expect(http).toHaveBeenCalledTimes(2);
    });

    it('leaves a resumed turn unparsed when its final response has no text', async () => {
      const provider = createProvider('claude-sonnet-4-6', {
        config: { output_format: statusFormat },
      });
      const draft = { type: 'text', text: '{"status":"draft"}' };
      reply(
        { ...pausedTurn, content: [draft, ...pausedTurn.content.slice(1)] },
        { ...finishedTurn, content: [pythonResult], stop_reason: 'max_tokens' },
      );

      const { output } = await provider.callApi('Create a solar report');
      expect(output).toEqual(expect.stringContaining(draft.text));
    });

    it('prices a cached resumed turn per request, like the fresh call', async () => {
      const provider = createProvider('claude-opus-5-5');
      reply(pausedTurn, {
        content: [],
        model: 'claude-opus-5-5',
        stop_reason: 'refusal',
        stop_details: { type: 'refusal', category: 'cyber', explanation: null },
        usage: { input_tokens: 2000, output_tokens: 0 },
      });

      const fresh = await provider.callApi('Research the exploit');
      const cached = await provider.callApi('Research the exploit');

      expect(http).toHaveBeenCalledTimes(2);
      expect(cached.cached).toBe(true);
      // Only the paused request is billed: the API doesn't charge a cyber refusal before output.
      expect(fresh.cost).toBeCloseTo(0.006, 10);
      expect(cached.cost).toBeCloseTo(0.006, 10);
    });
  });

  it('sends the prompt only when a failing MCP server is disabled', async () => {
    vi.spyOn(InMemoryTransport.prototype, 'start').mockRejectedValue(new Error('Server offline'));
    const provider = mcpProvider({ mcp: { ...createMcpServerOptions(), enabled: false } });
    expect((await provider.callApi('Hello')).output).toBe('ok');
    await provider.cleanup();
    expect(servers).toHaveLength(0);
    await expect(mcpProvider().callApi('Hello')).rejects.toThrow('Server offline');
    expect(http).toHaveBeenCalledOnce();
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

    it('retries a schema failure and reads the final JSON after an abandoned text block', async () => {
      const provider = createProvider('claude-sonnet-5-6', {
        config: { output_format: statusFormat },
      });
      reply(
        message([{ type: 'text', text: '{}' }], 'schema_enforcement_failed'),
        message([
          { type: 'text', text: '{"status":' },
          { type: 'text', text: '{"status":"done"}' },
        ]),
      );
      expect((await provider.callApi('Extract status')).error).toContain(
        'schema_enforcement_failed',
      );
      expect((await provider.callApi('Extract status')).output).toEqual({ status: 'done' });
      expect(await provider.callApi('Extract status')).toMatchObject({
        cached: true,
        output: { status: 'done' },
      });
    });

    it.each(['max_tokens', 'stop_sequence'])(
      'parses structured JSON that is complete when the reply stops at %s',
      async (stopReason) => {
        const provider = createProvider('claude-sonnet-4-6', {
          config: { output_format: statusFormat },
        });
        reply(message([{ type: 'text', text: '{"status":"done"}' }], stopReason));
        expect((await provider.callApi('Extract status')).output).toEqual({ status: 'done' });
      },
    );

    it('returns the whole text of a cut-off reply whose last block is valid JSON', async () => {
      const provider = createProvider('claude-sonnet-4-6', {
        config: { output_format: statusFormat },
      });
      const blocks = ['{"items":[', '{"status":"partial"}'];
      reply(
        message(
          blocks.map((text) => ({ type: 'text', text })),
          'max_tokens',
        ),
      );
      expect((await provider.callApi('Extract status')).output).toBe(blocks.join(''));
    });

    it('returns a lone tool call as an object when structured output is on', async () => {
      const provider = createProvider('claude-sonnet-4-6', {
        config: { output_format: statusFormat },
      });
      const toolUse = createWeatherToolUse();
      reply(message([toolUse], 'tool_use'));
      expect((await provider.callApi('Check the weather')).output).toEqual(toolUse);
    });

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
        const suffix = category === null ? '' : ' — category: ' + category;
        expect(result.guardrails).toEqual({
          flagged: true,
          reason: 'Content refused by Anthropic safety filters' + suffix,
        });
        expect(result.isRefusal).toBe(true);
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
    ['claude-opus-5-6', 'Claude Opus 5.6'],
    ['claude-sonnet-5-6', 'Claude Sonnet 5.6'],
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
    ['claude-opus-5-6', { type: 'any' }],
    ['claude-sonnet-5-6', { type: 'tool', name: 'get_weather' }],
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

  it.each(['claude-opus-5-6', 'claude-sonnet-5-6'])(
    'omits migrated between_tools even at low effort on %s',
    async (model) => {
      const warn = vi.spyOn(logger, 'warn');
      const params = await requestParams(model, {
        thinking: { type: 'between_tools' },
        effort: 'low',
      });
      expect(params).not.toHaveProperty('thinking');
      expect(params.output_config).toEqual({ effort: 'low' });
      expect(params.max_tokens).toBe(2048);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('thinking.type "between_tools" has been omitted'),
      );
    },
  );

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

  describe('current Claude response and request fields', () => {
    it.each([
      ['standard', 24],
      ['fast', 48],
    ] as const)('prices web searches separately at reported speed %s', async (speed, tokens) => {
      const provider = createProvider('claude-opus-5-5', {
        config: { extra_body: { speed: 'fast' } },
      });
      reply({
        ...textResponse('Searched'),
        usage: {
          input_tokens: 1_000_000,
          output_tokens: 1_000_000,
          speed,
          server_tool_use: { web_search_requests: 3, web_fetch_requests: 2 },
        },
      });
      const result = await provider.callApi('Search the web');
      expect(await body()).toMatchObject({ model: 'claude-opus-5-5', speed: 'fast' });
      expect(result.cost).toBeCloseTo(tokens + 0.03, 10);
    });

    it('prices a Foundry fast deployment at fast mode rates and sends its own ID', async () => {
      reply(textResponse('Fast', 1_000_000, 1_000_000));
      const result = await createProvider('claude-opus-5-5-fast').callApi('Hello');
      expect(await body()).toMatchObject({ model: 'claude-opus-5-5-fast' });
      expect(result.cost).toBeCloseTo(48, 10);
    });

    const nameFormat = {
      type: 'json_schema' as const,
      schema: {
        type: 'object' as const,
        properties: { name: { type: 'string' as const } },
        required: ['name'],
        additionalProperties: false as const,
      },
    };
    it('prefers native output_config within the provider and aliases on the next prompt', async () => {
      const provider = createProvider('claude-opus-5', {
        config: {
          output_config: { format: nameFormat, effort: 'xhigh' },
          effort: 'low',
          output_format: statusFormat,
          thinking: { type: 'disabled' },
        },
      });
      reply(textResponse('{"name":"John"}'));
      const result = await provider.callApi('Extract the name');
      const params = await body();
      expect(params.output_config).toEqual({ format: nameFormat, effort: 'xhigh' });
      expect(params).not.toHaveProperty('thinking');
      expect(result.output).toEqual({ name: 'John' });

      reply(textResponse('{"status":"ok"}'));
      const overridden = await provider.callApi('Report status', {
        prompt: {
          raw: 'Report status',
          label: 'test',
          config: { effort: 'low', output_format: statusFormat },
        },
        vars: {},
      });
      expect(overridden.output).toEqual({ status: 'ok' });
      const second = await body(1);
      expect(second.output_config).toEqual({ format: statusFormat, effort: 'low' });
      expect(second.thinking).toEqual({ type: 'disabled' });
    });

    it('bills completed web searches on an otherwise unbilled refusal', async () => {
      reply({
        content: [],
        model: 'claude-opus-5-5',
        stop_reason: 'refusal',
        stop_details: { type: 'refusal', category: 'cyber', explanation: null },
        usage: {
          input_tokens: 1000,
          output_tokens: 0,
          server_tool_use: { web_search_requests: 1 },
        },
      });
      expect((await createProvider('claude-opus-5-5').callApi('Refused request')).cost).toBeCloseTo(
        0.01,
        10,
      );
    });

    it.each([
      ['end_turn', 'Paris', { finishReason: 'stop' }],
      [
        'refusal',
        'Partial response',
        {
          isRefusal: true,
          finishReason: 'content_filter',
          guardrails: { flagged: true, reason: 'Content refused by Anthropic safety filters' },
        },
      ],
    ] as const)(
      'retains the served model, text and %s signals on cache hits',
      async (stop_reason, output, expected) => {
        enableCache();
        const model = 'claude-sonnet-4-6-20260101';
        reply({ ...textResponse(output), model, stop_reason, stop_details: null });
        const provider = createProvider('claude-sonnet-4-6', { config: { stream: false } });
        const fresh = await provider.callApi('Capital of France?');
        const cached = await provider.callApi('Capital of France?');
        expect(cached.cached).toBe(true);
        for (const result of [fresh, cached]) {
          expect(result.metadata).toEqual({ model });
          expect(result).toMatchObject({ output, ...expected });
        }
        expect(http).toHaveBeenCalledOnce();
        expect(await body()).toMatchObject({ model: 'claude-sonnet-4-6', stream: false });
      },
    );

    it.each([undefined, ''])(
      'adds no model metadata for an absent or empty model: %j',
      async (model) => {
        disableCache();
        reply({ ...textResponse('Paris'), model });
        const result = await createProvider('claude-sonnet-4-6', {
          config: { stream: false },
        }).callApi('Capital of France?');
        expect(result.output).toBe('Paris');
        expect(result.metadata).toBeUndefined();
      },
    );
  });
});
