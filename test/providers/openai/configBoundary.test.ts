import { writeFileSync } from 'node:fs';
import path from 'node:path';

import { afterEach, aroundEach, beforeEach, expect, it, vi } from 'vitest';
import {
  InvalidToolCallError,
  OpenAiChatConfigInputSchema,
  OpenAiProviderOptionsInputSchema,
  OpenAiResponsesConfigInputSchema,
} from '../../../src/contracts';
import { loadApiProvider } from '../../../src/providers';
import { OpenAiChatCompletionProvider } from '../../../src/providers/openai/chat';
import { OpenAiResponsesProvider } from '../../../src/providers/openai/responses';
import { validateFunctionCall } from '../../../src/providers/openai/util';
import { providerRegistry } from '../../../src/providers/providerRegistry';
import { InvalidToolSchemaError } from '../../../src/providers/toolSchemaError';
import { createChatCompletion, createResponseMessage } from '../../factories/literalFixtures';
import { createTempDir, removeTempDir } from '../../util/utils';
import { mockHttp } from '../mockHttp';
import { withoutCache } from './shared';

import type { CallApiContextParams } from '../../../src/types/providers';

const http = mockHttp('OPENAI_');
aroundEach(withoutCache);
let directory: string;
beforeEach(() => {
  directory = createTempDir('openai-config-boundary-');
});
afterEach(async () => {
  await providerRegistry.shutdownAll();
  vi.unstubAllEnvs();
  removeTempDir(directory);
});

function fixture(name: string, value: unknown) {
  const file = path.join(directory, name);
  writeFileSync(file, JSON.stringify(value));
  return `file://${file}`;
}

function context(vars: CallApiContextParams['vars'], config = {}): CallApiContextParams {
  return { vars, prompt: { raw: 'fixture', label: 'fixture', config } };
}

const endpoints = ['chat', 'responses'] as const;
function configuredProvider(endpoint: 'chat' | 'responses', config: object) {
  const input = { apiKey: 'fixture-key', ...config };
  return endpoint === 'chat'
    ? new OpenAiChatCompletionProvider('gpt-4.1', {
        config: OpenAiChatConfigInputSchema.parse(input),
      })
    : new OpenAiResponsesProvider('gpt-4.1', {
        config: OpenAiResponsesConfigInputSchema.parse(input),
      });
}

function reply(endpoint: 'chat' | 'responses', text = 'ok') {
  const data =
    endpoint === 'chat' ? createChatCompletion(text) : { output: [createResponseMessage(text)] };
  http.mockResolvedValueOnce(Response.json(data));
}

it.each([
  'openai:chat:gpt-4.1',
  'groq:llama-3.3-70b-versatile',
  'groq:responses:openai/gpt-oss-120b',
  'xai:grok-4',
  'perplexity:sonar',
  'deepseek:deepseek-chat',
  'openrouter:openai/gpt-4o',
  'huggingface:chat:meta-llama/Llama-3.3-70B',
])('sends the organization only for the OpenAI backend (%s)', async (id) => {
  vi.stubEnv('OPENAI_ORGANIZATION', 'ambient');
  const proxy = id.startsWith('openai:') ? 'https://proxy.example/v1' : undefined;
  for (const organization of [undefined, 'configured']) {
    const provider = await loadApiProvider(id, {
      options: { config: { apiKey: 'fixture-key', apiBaseUrl: proxy, organization } },
    });
    reply(id.includes(':responses:') ? 'responses' : 'chat');
    const result = await provider.callApi('prompt');
    expect(result.output, result.error).toBe('ok');
    const request = http.mock.lastCall![0];
    if (proxy) {
      expect(request.url).toBe(proxy + '/chat/completions');
    }
    expect(request.headers.get('openai-organization')).toBe(
      proxy ? (organization ?? 'ambient') : null,
    );
  }
});

function sent() {
  return http.mock.lastCall![0].json();
}

it('accepts only empty arguments for a parsed Chat function without parameters', () => {
  const config = OpenAiChatConfigInputSchema.parse({ functions: [{ name: 'ping' }] });
  const provider = new OpenAiChatCompletionProvider('gpt-4.1', { config });
  provider.validateFunctionToolCall({ name: 'ping', arguments: '{}' });
  expect(() => provider.validateFunctionToolCall({ name: 'ping', arguments: '{"x":1}' })).toThrow(
    InvalidToolCallError,
  );
});

it.each(endpoints)(
  'loads only the selected %s definitions and renders their names for each prompt',
  async (endpoint) => {
    const functions = [{ name: '{{ name }}' }];
    const tools = fixture('tools.json', [{ type: 'function', function: functions[0] }]);
    const schema = { type: 'object', properties: { value: { type: 'string' } } };
    const response_format = fixture('format.json', {
      type: 'json_schema',
      json_schema: { name: '{{ name }}', schema: fixture('schema.json', schema) },
    });
    const missing = {
      tools: 'file://missing-provider-tools.json',
      response_format: 'file://missing-format.json',
      ...(endpoint === 'chat' && { functions: 'file://missing-functions.json' }),
    };
    const limit = endpoint === 'chat' ? { max_tokens: 32 } : { max_output_tokens: 16 };
    const options = OpenAiProviderOptionsInputSchema.parse({
      id: 'openai:' + endpoint,
      config: { apiKey: 'key', model: 'gpt-4.1', ...limit, ...missing },
    });
    const provider = await loadApiProvider(options.id, { options });
    const override = {
      tools,
      response_format,
      ...(endpoint === 'chat' && { functions: fixture('functions.json', functions) }),
    };
    for (const name of ['first', 'second']) {
      reply(endpoint, '{"value":"ok"}');
      expect((await provider.callApi('fixture', context({ name }, override))).output).toEqual({
        value: 'ok',
      });
      const body = await sent();
      expect(body).toMatchObject({ model: 'gpt-4.1', ...limit });
      expect(new URL(http.mock.lastCall![0].url).pathname).toBe(
        endpoint === 'chat' ? '/v1/chat/completions' : '/v1/responses',
      );
      expect(JSON.stringify(body)).not.toContain('file://');
      if (endpoint === 'chat') {
        expect(body.functions).toEqual([{ name }]);
        expect(body.tools).toEqual([{ type: 'function', function: { name } }]);
        expect(body.response_format.json_schema).toMatchObject({ name, schema });
        validateFunctionCall({ name, arguments: '{}' }, override.functions, { name });
      } else {
        expect(body.tools).toEqual([{ type: 'function', name }]);
        expect(body.text.format).toMatchObject({ name, schema });
      }
    }
    const { tools: _selected, ...remaining } = override;
    await expect(
      provider.callApi('fixture', context({ name: 'again' }, remaining)),
    ).rejects.toThrow('missing-provider-tools.json');
  },
);

it.each(endpoints)(
  'awaits %s executable tool loaders and renders their results',
  async (endpoint) => {
    const file = path.join(directory, 'tools.cjs');
    writeFileSync(
      file,
      'exports.getTools = async () => [{ type: "function", function: { name: "{{ toolName }}" } }];',
    );
    const provider = configuredProvider(endpoint, { tools: `file://${file}:getTools` });
    reply(endpoint);
    await provider.callApi('fixture', context({ toolName: 'loaded' }));
    expect((await sent()).tools).toEqual(
      endpoint === 'chat'
        ? [{ type: 'function', function: { name: 'loaded' } }]
        : [{ type: 'function', name: 'loaded' }],
    );
  },
);

it.each(endpoints)('omits %s tools when their file contains null', async (endpoint) => {
  const provider = configuredProvider(endpoint, { tools: fixture('empty-tools.json', null) });
  reply(endpoint);
  await provider.callApi('fixture');
  expect(await sent()).not.toHaveProperty('tools');
});

it('uses the effective wire format when passthrough overrides a loaded Chat format', async () => {
  const provider = configuredProvider('chat', {
    response_format: fixture('format.json', {
      type: 'json_schema',
      json_schema: { name: 'fixture', schema: { type: 'object' } },
    }),
    passthrough: { response_format: { type: 'text' } },
  });
  reply('chat', '{"value":"unparsed"}');
  expect((await provider.callApi('fixture')).output).toBe('{"value":"unparsed"}');
  expect((await sent()).response_format).toEqual({ type: 'text' });
});

for (const endpoint of endpoints) {
  it.each(['inline', 'file', 'file-array'])(
    `renders ${endpoint} definitions once with untrusted template text (%s)`,
    async (source) => {
      const payload = '{{ env.CONSTRUCTOR_TEMPLATE_SECRET }}';
      vi.stubEnv('CONSTRUCTOR_TEMPLATE_SECRET', 'fixture-sensitive-value');
      const definition = { name: 'ping', description: '{{ payload }}' };
      const tools = [{ type: 'function', function: definition }];
      const schema = {
        type: 'object',
        properties: { value: { type: 'string' } },
        description: '{{ payload }}',
      };
      const format = {
        type: 'json_schema',
        json_schema: {
          name: 'result',
          schema: source === 'file-array' ? fixture('schema.json', schema) : schema,
          ...(endpoint === 'chat' && { description: '{{ payload }}', strict: null }),
        },
      };
      const ref = fixture('tools.json', tools);
      const provider = configuredProvider(endpoint, {
        tools: source === 'inline' ? tools : source === 'file' ? ref : [ref],
        response_format: source === 'inline' ? format : fixture('format.json', format),
        ...(endpoint === 'chat' && {
          functions: source === 'inline' ? [definition] : fixture('functions.json', [definition]),
        }),
      });
      reply(endpoint, '{"value":"ok"}');
      expect((await provider.callApi('fixture', context({ payload }))).output).toEqual({
        value: 'ok',
      });
      const body = await sent();
      const description = { description: payload };
      if (endpoint === 'chat') {
        expect(body).toMatchObject({
          tools: [{ function: description }],
          functions: [description],
          response_format: {
            json_schema: {
              name: 'result',
              description: payload,
              schema: { ...schema, ...description },
              strict: null,
            },
          },
        });
      } else {
        expect(body).toMatchObject({
          tools: [description],
          text: { format: { schema: description } },
        });
      }
      expect(JSON.stringify(body)).not.toContain('fixture-sensitive-value');
    },
  );
}

it('renders root Responses reasoning callbacks without request vars', async () => {
  const reasoning = vi.fn(() => ({ effort: 'high' as const }));
  const provider = new OpenAiResponsesProvider('gpt-5.5', { config: { apiKey: 'key', reasoning } });
  reply('responses');
  await provider.callApi('fixture');
  expect(reasoning).toHaveBeenCalledExactlyOnceWith({ vars: {} });
  expect((await sent()).reasoning).toEqual({ effort: 'high' });
});

it('renders nested Responses callbacks with the current request variables', async () => {
  const effort = vi.fn(({ vars }) => (vars.name ? ('high' as const) : ('low' as const)));
  const summary = vi.fn(({ vars }) => (vars.name ? ('detailed' as const) : ('auto' as const)));
  const provider = new OpenAiResponsesProvider('gpt-5.5', {
    config: { apiKey: 'key', reasoning: { effort, summary } },
  });
  reply('responses');
  await provider.callApi('fixture');
  expect((await sent()).reasoning).toEqual({ effort: 'low', summary: 'auto' });
  reply('responses');
  await provider.callApi('fixture', context({ name: 'second' }));
  expect((await sent()).reasoning).toEqual({ effort: 'high', summary: 'detailed' });
  expect(effort).toHaveBeenCalledTimes(2);
  expect(summary).toHaveBeenCalledTimes(2);
});

it.each([
  ['gpt-5.5', undefined],
  ['gpt-6-sol', 'https://openrouter.ai/api/v1'],
] as const)('renders Chat effort on %s without request vars', async (model, apiBaseUrl) => {
  const effort = vi.fn(() => 'high' as const);
  const provider = new OpenAiChatCompletionProvider(model, {
    config: { apiKey: 'key', apiBaseUrl, reasoning_effort: effort },
  });
  expect(effort).not.toHaveBeenCalled();
  reply('chat');
  await provider.callApi('fixture');
  const body = await sent();
  expect(body.reasoning_effort ?? body.reasoning?.effort).toBe('high');
  expect(effort).toHaveBeenCalledWith({ vars: {} });
});

it('executes an in-process callback once for the requested Chat tool', async () => {
  const callback = vi.fn(async (args: string) => 'callback:' + args);
  const tool = { type: 'function', function: { name: 'ping' } } as const;
  const provider = new OpenAiChatCompletionProvider('gpt-5.5', {
    config: { apiKey: 'key', tools: [tool], functionToolCallbacks: { ping: callback } },
  });
  const call = { type: 'function', function: { name: 'ping', arguments: '{}' } };
  http.mockResolvedValueOnce(Response.json({ choices: [{ message: { tool_calls: [call] } }] }));
  expect((await provider.callApi('fixture')).output).toBe('callback:{}');
  expect(callback).toHaveBeenCalledOnce();
});

it.each([
  { name: '' },
  { name: '   ' },
  { name: 'ping', parameters: null },
  { name: 'ping', parameters: { type: 'not-a-json-schema-type' } },
])('classifies a malformed loaded function %j as a schema error', (definition) => {
  const reference = fixture('functions.json', [definition]);
  expect(() => validateFunctionCall({ name: 'ping', arguments: '{}' }, reference)).toThrow(
    InvalidToolSchemaError,
  );
});

it('retains future hosted MCP fields through explicit passthrough', async () => {
  const tools = [
    {
      type: 'mcp',
      server_label: 'fixture',
      tunnel_id: 'tunnel_fixture',
      future_field: { nested: true },
    },
  ];
  const provider = configuredProvider('responses', { passthrough: { tools } });
  reply('responses');
  await provider.callApi('fixture');
  expect((await sent()).tools).toEqual(tools);
});
