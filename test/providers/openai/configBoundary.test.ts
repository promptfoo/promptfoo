import { writeFileSync } from 'node:fs';
import path from 'node:path';

import { dump } from 'js-yaml';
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
  writeFileSync(file, name.endsWith('.yaml') ? dump(value) : JSON.stringify(value));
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

// Runtime configuration can resolve references from test vars after provider selection.
function loadOpenAiProvider(endpoint: 'chat' | 'responses', config: object) {
  return loadApiProvider('openai:' + endpoint + ':gpt-4.1', {
    options: { config: { apiKey: 'fixture-key', ...config } },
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
    expect(request.headers.get('openai-organization')).toBe(proxy ? (organization ?? null) : null);
  }
});

it('sends ambient OPENAI_ORGANIZATION only to the first-party OpenAI endpoint', async () => {
  vi.stubEnv('OPENAI_ORGANIZATION', 'ambient');
  const provider = await loadApiProvider('openai:chat:gpt-4.1', {
    options: { config: { apiKey: 'fixture-key' } },
  });
  reply('chat');
  const result = await provider.callApi('prompt');
  expect(result.output, result.error).toBe('ok');
  const request = http.mock.lastCall![0];
  expect(request.url).toBe('https://api.openai.com/v1/chat/completions');
  expect(request.headers.get('openai-organization')).toBe('ambient');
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
    const reference = `file://${file}:getTools`;
    for (const provider of [
      configuredProvider(endpoint, { tools: reference }),
      await loadOpenAiProvider(endpoint, { tools: '{{ reference }}' }),
    ]) {
      reply(endpoint);
      await provider.callApi('fixture', context({ toolName: 'loaded', reference }));
      expect((await sent()).tools).toEqual(
        endpoint === 'chat'
          ? [{ type: 'function', function: { name: 'loaded' } }]
          : [{ type: 'function', name: 'loaded' }],
      );
    }
  },
);

it.each(endpoints)(
  'uses %s references selected by each prompt before provider defaults',
  async (endpoint) => {
    const missing = 'file://missing-provider-file.json';
    const provider = await loadOpenAiProvider(endpoint, {
      tools: missing,
      response_format: missing,
      ...(endpoint === 'chat' && { functions: missing }),
    });
    for (const name of ['first', 'second']) {
      const description = 'from ' + name;
      const definition = { name: '{{ name }}', description };
      const vars = {
        name,
        toolsRef: fixture(name + '-tools.json', [{ type: 'function', function: definition }]),
        functionsRef: fixture(name + '-functions.json', [definition]),
        formatRef: fixture(name + '-format.json', {
          type: 'json_schema',
          json_schema: { ...definition, schema: { type: 'object', description } },
        }),
      };
      const override = {
        tools: '{{ toolsRef }}',
        response_format: '{{ formatRef }}',
        ...(endpoint === 'chat' && { functions: '{{ functionsRef }}' }),
      };
      reply(endpoint, '{"value":"ok"}');
      const result = await provider.callApi('fixture', context(vars, override));
      expect(result.output, result.error).toEqual({ value: 'ok' });
      const body = await sent();
      const expected = { name, description };
      if (endpoint === 'chat') {
        expect(body.tools).toEqual([{ type: 'function', function: expected }]);
        expect(body.functions).toEqual([expected]);
        expect(body.response_format.json_schema).toMatchObject(expected);
        validateFunctionCall({ name, arguments: '{}' }, override.functions, vars);
      } else {
        expect(body.tools).toEqual([{ type: 'function', ...expected }]);
        expect(body.text.format).toMatchObject({ name, schema: { description } });
      }
    }
  },
);

it.each(endpoints)('loads %s tool reference arrays returned by a callback', async (endpoint) => {
  vi.stubEnv('CONSTRUCTOR_TEMPLATE_SECRET', 'fixture-sensitive-value');
  const reference = fixture('tools-{{ env.CONSTRUCTOR_TEMPLATE_SECRET }}.json', [
    { type: 'function', function: { name: '{{ name }}' } },
  ]);
  const provider = await loadOpenAiProvider(endpoint, { tools: () => [reference] });
  reply(endpoint);
  await provider.callApi('fixture', context({ name: 'ping' }));
  expect((await sent()).tools).toEqual(
    endpoint === 'chat'
      ? [{ type: 'function', function: { name: 'ping' } }]
      : [{ type: 'function', name: 'ping' }],
  );
});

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
  it.each(['inline', 'file', 'file-array', 'template', 'template-array'])(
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
      const templated = source.startsWith('template');
      const suffix = templated ? '-' + payload : '';
      const extension = source === 'template-array' ? '.yaml' : '.json';
      const file = (name: string, value: unknown) => fixture(name + suffix + extension, value);
      const schemaRef = file('schema', schema);
      const format = {
        type: 'json_schema',
        json_schema: {
          name: 'result',
          schema:
            source === 'template-array'
              ? '{{ schemaRef }}'
              : source === 'file-array'
                ? schemaRef
                : schema,
          ...(endpoint === 'chat' && { description: '{{ payload }}', strict: null }),
        },
      };
      const vars = {
        payload,
        schemaRef,
        toolRef: file('tools', tools),
        formatRef: file('format', format),
        functionsRef: file('functions', [definition]),
      };
      const provider = templated
        ? await loadOpenAiProvider(endpoint, {
            tools: source === 'template-array' ? ['{{ toolRef }}'] : '{{ toolRef }}',
            response_format: '{{ formatRef }}',
            ...(endpoint === 'chat' && { functions: '{{ functionsRef }}' }),
          })
        : configuredProvider(endpoint, {
            tools: source === 'inline' ? tools : source === 'file' ? vars.toolRef : [vars.toolRef],
            response_format: source === 'inline' ? format : vars.formatRef,
            ...(endpoint === 'chat' && {
              functions: source === 'inline' ? [definition] : vars.functionsRef,
            }),
          });
      reply(endpoint, '{"value":"ok"}');
      expect((await provider.callApi('fixture', context(vars))).output).toEqual({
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

it.each(['tools', 'functions', 'response_format'] as const)(
  'reports file errors without rendering template text in the resolved %s path',
  async (field) => {
    vi.stubEnv('CONSTRUCTOR_TEMPLATE_SECRET', 'fixture-sensitive-value');
    const provider = await loadOpenAiProvider('chat', {
      [field]: '{{ reference }}',
    });
    const file = path.join(directory, `${field}-{{ env.CONSTRUCTOR_TEMPLATE_SECRET }}.json`);
    const callContext = context({ reference: `file://${file}` });
    await expect(provider.callApi('fixture', callContext)).rejects.toMatchObject({
      message: `File does not exist: ${file}`,
    });
    writeFileSync(file, '{');
    const malformed = provider.callApi('fixture', callContext);
    await expect(malformed).rejects.toThrow(`Failed to parse JSON file ${file}`);
    await expect(malformed).rejects.not.toThrow('fixture-sensitive-value');
    expect(http).not.toHaveBeenCalled();
  },
);
it.each([
  ['chat', { functions: '{{ reference }}' }],
  ['chat', { response_format: '{{ reference }}' }],
  ['responses', { response_format: '{{ reference }}' }],
  [
    'chat',
    { response_format: { type: 'json_schema', json_schema: { schema: '{{ reference }}' } } },
  ],
  ['responses', { response_format: { type: 'json_schema', schema: '{{ reference }}' } }],
] as const)(
  'rejects a script reference without re-rendering it in %s %j',
  async (endpoint, config) => {
    vi.stubEnv('CONSTRUCTOR_TEMPLATE_SECRET', 'fixture-sensitive-value');
    const provider = await loadOpenAiProvider(endpoint, config);
    const call = provider.callApi(
      'fixture',
      context({ reference: 'file://{% include env.CONSTRUCTOR_TEMPLATE_SECRET %}.js:make' }),
    );
    await expect(call).rejects.not.toThrow('fixture-sensitive-value');
    await expect(call).rejects.toThrow(/expected .*array|expected object|expected record/i);
    expect(http).not.toHaveBeenCalled();
  },
);

it('validates function calls using a fully templated provider-level reference', async () => {
  const provider = await loadOpenAiProvider('chat', {
    functions: '{{ reference }}',
  });
  if (!(provider instanceof OpenAiChatCompletionProvider)) {
    throw new Error('Expected an OpenAI Chat provider');
  }
  const vars = {
    reference: fixture('functions.json', [{ name: '{{ functionName }}' }]),
    functionName: 'ping',
  };
  expect(() =>
    provider.validateFunctionToolCall({ name: 'ping', arguments: '{}' }, vars),
  ).not.toThrow();
  expect(() =>
    provider.validateFunctionToolCall({ name: 'ping', arguments: '{"unexpected":true}' }, vars),
  ).toThrow(InvalidToolCallError);
});

it('renders root Responses reasoning callbacks without request vars', async () => {
  const reasoning = vi.fn(() => ({ effort: 'high' as const }));
  const provider = new OpenAiResponsesProvider('o3', { config: { apiKey: 'key', reasoning } });
  reply('responses');
  await provider.callApi('fixture');
  expect(reasoning).toHaveBeenCalledExactlyOnceWith({ vars: {} });
  expect((await sent()).reasoning).toEqual({ effort: 'high' });
});

it('renders nested Responses callbacks with the current request variables', async () => {
  const effort = vi.fn(({ vars }) => (vars.name ? ('high' as const) : ('low' as const)));
  const summary = vi.fn(({ vars }) => (vars.name ? ('detailed' as const) : ('auto' as const)));
  const provider = new OpenAiResponsesProvider('o3', {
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
  ['o3', undefined],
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
  const provider = new OpenAiChatCompletionProvider('o3', {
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
