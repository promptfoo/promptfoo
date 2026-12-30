import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import Ajv from 'ajv';
import { aroundEach, describe, expect, expectTypeOf, it, onTestFinished } from 'vitest';
import {
  AnthropicCompletionConfigInputJsonSchema,
  AnthropicCompletionConfigInputSchema,
  AnthropicMessagesConfigInputJsonSchema,
  AnthropicMessagesConfigInputSchema,
  AnthropicProviderOptionsInputJsonSchema,
  AnthropicProviderOptionsInputSchema,
  AnthropicSharedConfigInputJsonSchema,
  AnthropicSharedConfigInputSchema,
} from '../../src/contracts';
import { loadApiProvider } from '../../src/providers';
import { AnthropicCompletionProvider } from '../../src/providers/anthropic/completion';
import { AnthropicMessagesProvider } from '../../src/providers/anthropic/messages';
import { textResponse } from '../providers/anthropic/wireMessage';
import { mockHttp } from '../providers/mockHttp';
import { withoutCache } from '../providers/openai/shared';
import { createTempDir, mockProcessEnv, removeTempDir } from '../util/utils';
import type Anthropic from '@anthropic-ai/sdk';
import type { z } from 'zod';

import type {
  AnthropicMessagesConfigInput,
  AnthropicProviderOptionsInput,
  AnthropicSharedConfigInput,
} from '../../src/contracts';
import type {
  AnthropicBaseOptions,
  AnthropicMessageOptions,
} from '../../src/providers/anthropic/types';

const ajv = new Ajv({ strict: true });
const shared = {
  apiKey: '{{ env.KEY }}',
  apiBaseUrl: '{{ env.URL }}',
  apiKeyRequired: false,
  headers: { 'X-Custom': 'value' },
  cost: 1,
  inputCost: 2,
  outputCost: 3,
  maxRetries: 0,
  streamIdleTimeout: 60_000,
  openTelemetry: {
    propagation: false,
    traces: { contentMode: 'metadata_only', maxContentBytes: 100 },
  },
};
const invalidShared: unknown[] = [
  null,
  [],
  'anthropic',
  { apiKey: 1 },
  { apiKeyRequired: 'false' },
  { headers: { Authorization: 1 } },
  { inputCost: '1' },
  ...[-1, 1.5, 'two', null].map((maxRetries) => ({ maxRetries })),
  ...[0, -1, 1.5, 2_147_483_648, '1000'].map((streamIdleTimeout) => ({ streamIdleTimeout })),
  { openTelemetry: { traces: { contentMode: 'all' } } },
  { openTelemetry: { tracerProvider: {} } },
  { openTelemetry: 'false' },
  { unknown: true },
  { model: 'ignored-model' },
];
const validMessages = [
  { openTelemetry: false },
  { openTelemetry: { traces: true } },
  { openTelemetry: { traces: null } },
  {
    output_config: { format: { type: 'json_schema', schema: { type: 'object' } }, effort: 'high' },
  },
  { output_config: { format: 'file://format.yaml' } },
  { max_tool_calls: 1 },
  { tools: [{ type: 'web_search_20260209' }, { type: 'web_fetch_20260209' }] },
  { apiKeyEnvar: 'CUSTOM_ANTHROPIC_KEY' },
  { tools: [{ type: 'function', function: { name: 'ping' } }] },
  { tools: ['file://tools.json', 'file://other-tools.yaml'] },
  {},
  shared,
  {
    max_tokens: 0,
    temperature: 0,
    top_p: 0,
    top_k: 1,
    stop_sequences: ['end'],
    cache_control: { type: 'ephemeral', ttl: '1h' },
    effort: 'max',
    extra_body: { future_field: { keep: [1, true, null] } },
    metadata: { user_id: 'id' },
    service_tier: 'standard_only',
    stream: true,
    beta: ['future-beta'],
    showThinking: true,
    max_tool_calls: 0,
    mcp: {
      enabled: true,
      server: { command: 'node' },
      timeout: 0,
      tools: ['lookup'],
      exclude_tools: ['delete'],
    },
    output_format: {
      type: 'json_schema',
      schema: { type: 'object', $defs: { item: { type: 'string' } }, additionalProperties: false },
    },
  },
  { cache_control: null, metadata: { user_id: null }, output_format: 'file://format.json' },
  {
    output_format: { type: 'json_schema', schema: 'file://schema.json' },
    tools: 'file://tools.py:get_tools',
  },
  { thinking: { type: 'enabled', budget_tokens: 1024, display: 'summarized' } },
  { thinking: { type: 'enabled', budget_tokens: 1024, display: null } },
  { thinking: { type: 'adaptive', display: 'omitted' } },
  { thinking: { type: 'adaptive', display: null } },
  { thinking: { type: 'disabled' } },
  { thinking: { type: 'between_tools' } },
  {
    tools: [
      {
        name: 'lookup',
        input_schema: { type: 'object' },
        cache_control: { type: 'ephemeral' },
        strict: false,
        defer_loading: true,
        allowed_callers: ['direct'],
        input_examples: [{ query: 'test' }],
      },
    ],
    tool_choice: { type: 'tool', name: 'lookup', disable_parallel_tool_use: true },
  },
  {
    tools: [
      { type: 'web_fetch_20260318', name: 'web_fetch', future: { keep: true } },
      { type: 'memory_20250818', name: 'memory' },
    ],
    tool_choice: { type: 'any', disable_parallel_tool_use: false },
  },
  {
    tools: [
      {
        type: 'function',
        function: {
          name: 'lookup',
          description: 'lookup',
          parameters: { type: 'object' },
        },
      },
    ],
    tool_choice: { type: 'function', function: { name: 'lookup' } },
  },
  { tools: [{ type: 'function', function: { name: 'ping', strict: true } }] },
  {
    tools: [
      {
        type: 'function',
        name: 'lookup',
        description: 'lookup',
        parameters: { type: 'object' },
        strict: false,
      },
    ],
  },
  {
    tools: [
      { type: 'function', function: { name: 'ping', strict: null } },
      { type: 'function', name: 'lookup', description: null, parameters: null, strict: null },
    ],
  },
  { tool_choice: { type: 'function', name: 'lookup' } },
  {
    tools: [
      { name: 'native', input_schema: {} },
      { type: 'function', function: { name: 'ping' } },
      { type: 'web_search_20250305', name: 'web_search' },
    ],
  },
  { tool_choice: 'auto' },
  { tool_choice: 'required' },
  { tool_choice: { type: 'none' } },
];
const invalidMessages: unknown[] = [
  { model: 'ignored-model' },
  { tools: [{ name: 'lookup', input_schema: { type: 'object' }, eager_input_streaming: 'yes' }] },
  { tools: [{ type: 'custom', input_schema: { type: 'object' } }] },
  { tools: [{ type: 'computer_toolset_invalid' }] },
  { output_config: { effort: 'extreme' } },
  { output_config: { output_format: 'file://format.yaml' } },
  { max_tool_calls: -1 },
  { max_tool_calls: 1.5 },
  { tools: [{ type: 'bash_20250124' }] },
  { tools: [{ type: 'function', name: 'ping', cache_control: { type: 'ephemeral' } }] },
  { tool_choice: { type: 'function', name: 'ping', disable_parallel_tool_use: true } },
  { apiKeyEnvar: 123 },
  { mcp: { server: { command: 'node' } } },
  { tools: [{ name: 'lookup', input_schema: {} }, 'file://tools.json'] },
  { temperature: 'warm' },
  { max_tokens: '10' },
  { stop_sequences: [1] },
  { cache_control: { type: 'ephemeral', ttl: '2h' } },
  { effort: 'unknown' },
  { thinking: { type: 'enabled' } },
  { thinking: { type: 'enabled', budget_tokens: '1024' } },
  { thinking: { type: 'enabled', budget_tokens: 1024, display: 'unknown' } },
  { thinking: { type: 'adaptive', display: false } },
  ...[0, 1023, 1024.5].map((budget_tokens) => ({
    thinking: { type: 'enabled', budget_tokens },
  })),
  { thinking: { type: 'disabled', budget_tokens: 1024 } },
  { thinking: { type: 'unknown' } },
  { tools: [{ name: 'lookup' }] },
  { tools: [{ name: 123, input_schema: {} }] },
  { tools: [{ type: 'unknown', name: 'lookup' }] },
  { tools: ['tools.json'] },
  { tool_choice: { type: 'tool' } },
  { tool_choice: { type: 'auto', disable_parallel_tool_use: 'false' } },
  { output_format: { type: 'json_schema', schema: [] } },
  { output_format: { type: 'json_schema' } },
  { metadata: { user_id: 123 } },
  { extra_body: { callback: () => {} } },
  { mcp: { enabled: true, server: { url: 123 } } },
  { mcp: { enabled: true, server: { command: 'node' }, defaultArgs: { session: 'ignored' } } },
  { max_tokens_to_sample: 10 },
];

describe('Anthropic portable configuration contracts', () => {
  for (const { name, schema, jsonSchema, valid, invalid } of [
    {
      name: 'shared',
      schema: AnthropicSharedConfigInputSchema,
      jsonSchema: AnthropicSharedConfigInputJsonSchema,
      valid: [{}, shared, { streamIdleTimeout: null }, { streamIdleTimeout: 2_147_483_647 }],
      invalid: invalidShared,
    },
    {
      name: 'messages',
      schema: AnthropicMessagesConfigInputSchema,
      jsonSchema: AnthropicMessagesConfigInputJsonSchema,
      valid: validMessages,
      invalid: invalidMessages,
    },
    {
      name: 'completion',
      schema: AnthropicCompletionConfigInputSchema,
      jsonSchema: AnthropicCompletionConfigInputJsonSchema,
      valid: [
        {},
        {
          apiKey: shared.apiKey,
          apiKeyEnvar: 'CUSTOM_KEY',
          apiBaseUrl: shared.apiBaseUrl,
          headers: shared.headers,
          maxRetries: 1,
        },
        { max_tokens_to_sample: 10, temperature: 0 },
      ],
      invalid: [
        { model: 'ignored-model' },
        { max_tokens_to_sample: '10' },
        { tools: [] },
        { mcp: {} },
        { apiKeyRequired: false },
        { streamIdleTimeout: 1000 },
        { cost: 1 },
        { inputCost: 1 },
        { outputCost: 1 },
        { top_p: 0.9 },
        { top_k: 1 },
      ],
    },
  ]) {
    describe(name, () => {
      const validate = ajv.compile(jsonSchema);
      it.for<unknown>(valid)('preserves %j', (input) => {
        expect(schema.parse(input)).toEqual(input);
        expect(validate(input), JSON.stringify(validate.errors)).toBe(true);
      });
      it.for(invalid)('rejects %j', (input) => {
        expect(schema.safeParse(input).success).toBe(false);
        expect(validate(input)).toBe(false);
      });
    });
  }
  const validateOptions = ajv.compile(AnthropicProviderOptionsInputJsonSchema);
  it.each([
    { id: 'anthropic:messages:model' },
    { id: 'anthropic:completion:model' },
    { id: 'anthropic:messages:model', config: { max_tokens: 0 } },
    { id: 'anthropic:completion:model', config: { max_tokens_to_sample: 10 } },
  ])('pairs the API with its own config without requiring credentials: %j', (input) => {
    expect(AnthropicProviderOptionsInputSchema.parse(input)).toEqual(input);
    expect(validateOptions(input)).toBe(true);
  });
  it.each([
    { id: 'anthropic:messages:model', config: { max_tokens: '10' } },
    { id: 'anthropic:completion:model', config: { max_tokens: 10 } },
    { id: 'anthropic:messages:' },
    { id: 'anthropic:messages' },
    { id: 'anthropic:claude-agent-sdk' },
    { id: 'anthropic:claude-model' },
    { id: 'openai:chat:model' },
  ])('cannot fall back to an unrelated provider contract: %j', (input) => {
    expect(AnthropicProviderOptionsInputSchema.safeParse(input).success).toBe(false);
    expect(validateOptions(input)).toBe(false);
  });
  it('retains useful exported TypeScript config types', () => {
    expectTypeOf<AnthropicSharedConfigInput>().toEqualTypeOf<AnthropicBaseOptions>();
    expectTypeOf<AnthropicMessagesConfigInput>().toEqualTypeOf<
      z.input<typeof AnthropicMessagesConfigInputSchema>
    >();
    expectTypeOf<'model'>().not.toExtend<keyof AnthropicMessagesConfigInput>();
    expectTypeOf<AnthropicProviderOptionsInput>().not.toBeAny();
    expectTypeOf<{
      id: 'anthropic:messages:model';
      config: { max_tokens: string };
    }>().not.toExtend<AnthropicProviderOptionsInput>();
  });
});

describe('parsed Anthropic requests', () => {
  const send = mockHttp('ANTHROPIC_');
  aroundEach(withoutCache);
  const model = 'claude-3-5-sonnet-20241022';

  it('sends native SDK tools in order and honors explicit zero temperature over the environment', async () => {
    onTestFinished(mockProcessEnv({ ANTHROPIC_TEMPERATURE: '0.7' }));
    const nativeTools = [
      { type: 'browser_toolset_20260801' },
      { type: 'computer_toolset_20260801', cache_control: { type: 'ephemeral' } },
      { name: 'lookup', input_schema: { type: 'object' }, eager_input_streaming: false },
      { type: null, name: 'search', input_schema: { type: 'object' }, eager_input_streaming: null },
      {
        type: 'custom',
        name: 'read',
        input_schema: { type: 'object' },
        eager_input_streaming: true,
      },
    ] satisfies Anthropic.Messages.ToolUnion[];

    const input = {
      apiKey: 'key',
      tools: nativeTools,
      temperature: 0,
      max_tokens: 16,
      maxRetries: 1,
    } satisfies AnthropicMessageOptions;
    const config = AnthropicMessagesConfigInputSchema.parse(input);
    expect(config).toEqual(input);
    expect(ajv.validate(AnthropicMessagesConfigInputJsonSchema, input)).toBe(true);
    const provider = await loadApiProvider('anthropic:messages:' + model, { options: { config } });
    send.mockResolvedValueOnce(Response.json(textResponse()));
    expect((await provider.callApi('Hello')).output).toBe('ok');
    expect(send).toHaveBeenCalledOnce();
    const body = await send.mock.calls[0][0].json();
    expect(body.tools).toEqual(nativeTools);
    expect(body).not.toHaveProperty('maxRetries');
    expect(body).toMatchObject({
      model,
      temperature: 0,
      max_tokens: 16,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }],
    });
  });

  it('expands tool and output format files before sending the message', async () => {
    const directory = createTempDir();
    onTestFinished(() => removeTempDir(directory));
    const format = {
      type: 'json_schema',
      schema: { type: 'object', properties: { value: { type: 'string' } } },
    };
    writeFileSync(
      join(directory, 'tools.json'),
      '[{"type":"function","function":{"name":"ping"}}]',
    );
    writeFileSync(join(directory, 'format.json'), JSON.stringify(format));
    const config = AnthropicMessagesConfigInputSchema.parse({
      apiKey: 'key',
      tools: `file://${directory}/tools.json`,
      output_format: `file://${directory}/format.json`,
    });
    const provider = new AnthropicMessagesProvider(model, { config });
    send.mockResolvedValueOnce(Response.json(textResponse('{"value":"ok"}')));
    expect((await provider.callApi('Hello')).error).toBeUndefined();
    expect(await send.mock.calls[0][0].json()).toMatchObject({
      model,
      tools: [{ name: 'ping', input_schema: { type: 'object', properties: {} } }],
      output_config: { format },
    });
  });

  it('keeps the ID model even with a legacy runtime override', async () => {
    const config = { apiKey: 'key', model: 'other-model' } satisfies AnthropicMessageOptions;
    const provider = new AnthropicMessagesProvider(model, { config });
    send.mockResolvedValueOnce(Response.json(textResponse()));
    expect((await provider.callApi('Hello')).output).toBe('ok');
    const body = await send.mock.calls[0][0].json();
    expect(body.model).toBe(model);
    expect(body).not.toHaveProperty('tools');
  });

  it('forwards Completion headers to the legacy endpoint', async () => {
    const config = AnthropicCompletionConfigInputSchema.parse({
      apiKey: 'key',
      headers: { 'X-Gateway-Route': 'custom' },
    });
    const provider = new AnthropicCompletionProvider('claude-2.1', { config });
    send.mockResolvedValueOnce(Response.json({ completion: 'ok' }));
    expect((await provider.callApi('Hello')).output).toBe('ok');
    expect(send).toHaveBeenCalledOnce();
    const request = send.mock.calls[0][0];
    expect(new URL(request.url).pathname).toBe('/v1/complete');
    expect(request.headers.get('X-Gateway-Route')).toBe('custom');
    expect((await request.json()).model).toBe('claude-2.1');
  });
});
