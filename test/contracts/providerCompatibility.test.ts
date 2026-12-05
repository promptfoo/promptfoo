import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import Ajv from 'ajv';
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import * as cache from '../../src/cache';
import {
  AnthropicCompletionConfigInputSchema,
  AnthropicMessagesConfigInputJsonSchema,
  AnthropicMessagesConfigInputSchema,
  AzureChatConfigInputSchema,
  AzureProviderOptionsInputJsonSchema,
  AzureProviderOptionsInputSchema,
  AzureResponsesConfigInputJsonSchema,
  AzureResponsesConfigInputSchema,
} from '../../src/contracts';
import { loadApiProvider } from '../../src/providers';
import { AnthropicCompletionProvider } from '../../src/providers/anthropic/completion';
import { AnthropicMessagesProvider } from '../../src/providers/anthropic/messages';
import { AzureChatCompletionProvider } from '../../src/providers/azure/chat';
import { AzureResponsesProvider } from '../../src/providers/azure/responses';
import { mockProcessEnv } from '../util/utils';
import type Anthropic from '@anthropic-ai/sdk';

import type { AzureResponsesConfigInput } from '../../src/contracts';
import type { AnthropicMessageOptions } from '../../src/providers/anthropic/types';
import type { AzureResponsesOptions } from '../../src/providers/azure/types';

// Independent corpus for the Anthropic SDK's Messages.ToolUnion.
// These values are checked against the SDK and provider options, not inferred from our schema.
const nativeTools = [
  { type: 'browser_toolset_20260801' },
  { type: 'computer_toolset_20260801', cache_control: { type: 'ephemeral' } },
  { name: 'lookup', input_schema: { type: 'object' }, eager_input_streaming: false },
  { type: null, name: 'lookup', input_schema: { type: 'object' }, eager_input_streaming: null },
  { type: 'custom', name: 'lookup', input_schema: { type: 'object' }, eager_input_streaming: true },
] satisfies Anthropic.Messages.ToolUnion[];

const enabledThinking = {
  type: 'enabled',
  budget_tokens: 1024,
  display: null,
} satisfies Anthropic.Messages.ThinkingConfigParam;

const adaptiveThinking = {
  type: 'adaptive',
  display: null,
} satisfies Anthropic.Messages.ThinkingConfigParam;

// Documented Azure structured-output/reasoning configuration, also used by provider tests.
const azureConfig = {
  modelName: 'o3',
  max_output_tokens: 128,
  reasoning_effort: 'low',
  tools: [
    {
      type: 'function',
      function: { name: 'lookup', parameters: { type: 'object', properties: {} } },
    },
  ],
  tool_choice: { type: 'function', name: 'lookup' },
  metadata: { experiment: 'compatibility' },
  parallel_tool_calls: false,
} satisfies AzureResponsesConfigInput & AzureResponsesOptions;

const ajv = new Ajv({ strict: false });
const validateAnthropic = ajv.compile(AnthropicMessagesConfigInputJsonSchema);
const validateAzure = ajv.compile(AzureResponsesConfigInputJsonSchema);

beforeEach(() => {
  mockProcessEnv({
    OPENAI_TEMPERATURE: undefined,
    OPENAI_MAX_TOKENS: undefined,
    OPENAI_MAX_COMPLETION_TOKENS: undefined,
  });
  vi.spyOn(cache, 'isCacheEnabled').mockReturnValue(false);
});
afterEach(() => vi.restoreAllMocks());

describe('portable inputs reach native request construction', () => {
  it.each([
    ['claude-sonnet-4-6', enabledThinking, enabledThinking],
    ['claude-sonnet-4-6', adaptiveThinking, adaptiveThinking],
    ['claude-opus-5', enabledThinking, adaptiveThinking],
  ] as const)(
    'preserves nullable thinking display on %s for %j',
    async (model, thinking, expectedThinking) => {
      const input = { apiKey: 'test-key', thinking };
      const config = AnthropicMessagesConfigInputSchema.parse(input);
      expectTypeOf(input).toExtend<AnthropicMessageOptions>();
      expect(config).toEqual(input);
      expect(validateAnthropic(input)).toBe(true);
      const provider = new AnthropicMessagesProvider(model, { config });
      const send = vi.spyOn(provider.anthropic.messages, 'create').mockResolvedValue({
        content: [{ type: 'text', text: 'ok' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 1, output_tokens: 1 },
      } as Anthropic.Messages.Message);
      const result = await provider.callApi('Hello');
      expect(result.error).toBeUndefined();
      expect(result.output).toBe('ok');
      expect(send).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ thinking: expectedThinking }),
        expect.any(Object),
      );
    },
  );

  it.each(nativeTools)('preserves a native SDK tool: %j', async (tool) => {
    const config = { apiKey: 'test-key', tools: [tool] };
    expectTypeOf(config).toExtend<AnthropicMessageOptions>();
    expect(AnthropicMessagesConfigInputSchema.parse(config)).toEqual(config);
    expect(validateAnthropic(config)).toBe(true);
    const provider = new AnthropicMessagesProvider('claude-3-5-sonnet-20241022', { config });
    const send = vi.spyOn(provider.anthropic.messages, 'create').mockResolvedValue({
      content: [{ type: 'text', text: 'ok' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 1, output_tokens: 1 },
    } as Anthropic.Messages.Message);
    const result = await provider.callApi('Hello');
    expect(result.error).toBeUndefined();
    expect(result.output).toBe('ok');
    expect(send).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ tools: [tool], messages: expect.any(Array) }),
      expect.any(Object),
    );
  });

  it('preserves documented Azure Responses options through the transport boundary', async () => {
    expectTypeOf(azureConfig).toExtend<AzureResponsesOptions>();
    expect(AzureResponsesConfigInputSchema.parse(azureConfig)).toEqual(azureConfig);
    expect(validateAzure(azureConfig)).toBe(true);
    const provider = new AzureResponsesProvider('deployment', {
      config: { ...azureConfig, apiKey: 'test-key', apiHost: 'fixture.openai.azure.com' },
    });
    const send = vi.spyOn(cache, 'fetchWithCache').mockResolvedValue({
      data: {
        output: [
          { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] },
        ],
        usage: { input_tokens: 1, output_tokens: 1 },
      },
      cached: false,
      status: 200,
      statusText: 'OK',
    });
    const result = await provider.callApi('Hello');
    expect(result.error).toBeUndefined();
    expect(result.output).toBe('ok');
    const body = JSON.parse(send.mock.calls[0][1]?.body as string);
    expect(body).toMatchObject({
      max_output_tokens: 128,
      reasoning: { effort: 'low' },
      tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object', properties: {} } }],
      tool_choice: azureConfig.tool_choice,
      metadata: azureConfig.metadata,
      parallel_tool_calls: false,
    });
    expect(body).not.toHaveProperty('max_tokens');
    expect(body).not.toHaveProperty('max_completion_tokens');
  });

  it.each([
    { tools: [{ name: 'lookup', input_schema: { type: 'object' }, eager_input_streaming: 'yes' }] },
    { tools: [{ type: 'custom', input_schema: { type: 'object' } }] },
    { tools: [{ type: 'computer_toolset_invalid' }] },
  ])('rejects malformed native tools in both validators: %j', (config) => {
    expect(AnthropicMessagesConfigInputSchema.safeParse(config).success).toBe(false);
    expect(validateAnthropic(config)).toBe(false);
  });
});

it('passes complete parsed authoring types into every provider constructor', async () => {
  const anthropic = new AnthropicMessagesProvider('claude-3-5-sonnet-20241022', {
    config: AnthropicMessagesConfigInputSchema.parse({ temperature: 0 }),
  });
  const chat = new AzureChatCompletionProvider('deployment', {
    config: AzureChatConfigInputSchema.parse({ temperature: 0 }),
  });
  const responses = new AzureResponsesProvider('deployment', {
    config: AzureResponsesConfigInputSchema.parse({ temperature: 0 }),
  });
  expect(anthropic.config.temperature).toBe(0);
  expect((await chat.getOpenAiBody('Hello')).body.temperature).toBe(0);
  expect((await responses.getAzureResponsesBody('Hello')).temperature).toBe(0);
});

it('loads parsed Anthropic tool and output-format references before the SDK boundary', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'anthropic-contract-'));
  try {
    fs.writeFileSync(
      path.join(directory, 'tools.json'),
      JSON.stringify([{ type: 'function', function: { name: 'ping' } }]),
    );
    const format = {
      type: 'json_schema',
      schema: { type: 'object', properties: { value: { type: 'string' } } },
    };
    fs.writeFileSync(path.join(directory, 'format.json'), JSON.stringify(format));
    const config = AnthropicMessagesConfigInputSchema.parse({
      apiKey: 'test-key',
      tools: `file://${directory}/tools.json`,
      output_format: `file://${directory}/format.json`,
    });
    const provider = new AnthropicMessagesProvider('claude-3-5-sonnet-20241022', { config });
    const send = vi.spyOn(provider.anthropic.messages, 'create').mockResolvedValue({
      content: [{ type: 'text', text: '{"value":"ok"}' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 1, output_tokens: 1 },
    } as Anthropic.Messages.Message);
    const result = await provider.callApi('Hello');
    expect(result.error).toBeUndefined();
    expect(send.mock.calls[0][0]).toMatchObject({
      tools: [{ name: 'ping', input_schema: { type: 'object', properties: {} } }],
      output_config: { format },
    });
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

it('renders parsed Azure authoring fields without narrowing to SDK wire types', async () => {
  const chat = new AzureChatCompletionProvider('gpt-4.1', {
    config: AzureChatConfigInputSchema.parse({ functions: [{ name: 'ping' }], stop: 'END' }),
  });
  expect((await chat.getOpenAiBody('Hello')).body).toMatchObject({
    functions: [{ name: 'ping' }],
    stop: 'END',
  });
  const responses = new AzureResponsesProvider('gpt-6', {
    config: AzureResponsesConfigInputSchema.parse({ reasoning: { summary: '{{ summary }}' } }),
  });
  expect(
    await responses.getAzureResponsesBody('Hello', {
      vars: { summary: 'auto' },
      prompt: { raw: 'Hello', label: 'Hello' },
    }),
  ).toMatchObject({ reasoning: { summary: 'auto' } });
});

// Characterization only: these inherited request semantics need a separate behavior change.
it('documents that Anthropic model selection still comes from the provider ID', async () => {
  const config: AnthropicMessageOptions = { apiKey: 'test-key', model: 'different-model' };
  const provider = new AnthropicMessagesProvider('claude-3-5-sonnet-20241022', { config });
  const send = vi.spyOn(provider.anthropic.messages, 'create').mockResolvedValue({
    content: [{ type: 'text', text: 'ok' }],
    stop_reason: 'end_turn',
    usage: { input_tokens: 1, output_tokens: 1 },
  } as Anthropic.Messages.Message);
  await provider.callApi('Hello');
  expect(send.mock.calls[0][0].model).toBe('claude-3-5-sonnet-20241022');
});

it('documents that Azure Responses still omits a zero tool-call limit', async () => {
  const config: AzureResponsesOptions & { max_tool_calls: number } = { max_tool_calls: 0 };
  const provider = new AzureResponsesProvider('gpt-4.1', { config });
  expect(await provider.getAzureResponsesBody('Hello')).not.toHaveProperty('max_tool_calls');
});

it.each(['dataSources', 'data_sources'] as const)(
  'forwards the parsed Azure Chat %s retrieval payload',
  async (field) => {
    const payload = [{ type: 'azure_search', parameters: { endpoint: 'https://search.example' } }];
    const config = AzureChatConfigInputSchema.parse({ [field]: payload });
    const provider = new AzureChatCompletionProvider('gpt-4.1', { config });
    expect((await provider.getOpenAiBody('Hello')).body).toHaveProperty(field, payload);
  },
);

it('forwards parsed Anthropic Completion headers to the SDK request', async () => {
  const headers = { 'X-Gateway-Route': 'synthetic-test' };
  const config = AnthropicCompletionConfigInputSchema.parse({ apiKey: 'test-key', headers });
  const provider = new AnthropicCompletionProvider('claude-2.1', { config });
  const send = vi.spyOn(provider.anthropic, 'post').mockResolvedValue({
    id: 'test-completion',
    model: 'claude-2.1',
    type: 'completion',
    completion: 'ok',
    stop_reason: 'stop_sequence',
  });
  expect(await provider.callApi('Hello')).toMatchObject({ output: 'ok' });
  expect(send).toHaveBeenCalledExactlyOnceWith('/v1/complete', {
    body: expect.objectContaining({ model: 'claude-2.1' }),
    headers,
  });
});

it.each(['azure', 'azureopenai'])(
  'matches %s Responses registry defaults and explicit deployments',
  async (prefix) => {
    const validate = ajv.compile(AzureProviderOptionsInputJsonSchema);
    for (const suffix of ['', ':', ':custom:deployment']) {
      const input = { id: `${prefix}:responses${suffix}`, config: { apiKey: 'test-key' } };
      const parsed = AzureProviderOptionsInputSchema.parse(input);
      expect(validate(input)).toBe(true);
      const provider = await loadApiProvider(parsed.id, { options: { config: parsed.config } });
      expect(provider).toBeInstanceOf(AzureResponsesProvider);
      expect(
        await (provider as AzureResponsesProvider).getAzureResponsesBody('Hello'),
      ).toMatchObject({
        model: suffix === ':custom:deployment' ? 'custom:deployment' : 'gpt-4.1-2025-04-14',
      });
    }
    for (const route of ['chat', 'completion']) {
      for (const suffix of ['', ':']) {
        const id = `${prefix}:${route}${suffix}`;
        expect(AzureProviderOptionsInputSchema.safeParse({ id }).success).toBe(false);
        expect(validate({ id })).toBe(false);
        await expect(loadApiProvider(id)).rejects.toThrow(/requires a deployment name/);
      }
    }
  },
);

it.each([undefined, 1, 5])(
  'preserves an Azure tool-call limit of %s at the request boundary',
  async (limit) => {
    const input = limit === undefined ? {} : { max_tool_calls: limit };
    const config = AzureResponsesConfigInputSchema.parse(input);
    expect(validateAzure(input)).toBe(true);
    const provider = new AzureResponsesProvider('gpt-4.1', { config });
    const body = await provider.getAzureResponsesBody('Hello');
    if (limit === undefined) {
      expect(body).not.toHaveProperty('max_tool_calls');
    } else {
      expect(body).toHaveProperty('max_tool_calls', limit);
    }
  },
);

it('uses the explicit provider-ID model for a valid portable Anthropic config', async () => {
  const config = AnthropicMessagesConfigInputSchema.parse({ apiKey: 'test-key', max_tokens: 16 });
  const loaded = await loadApiProvider('anthropic:messages:claude-3-5-sonnet-20241022', {
    options: { config },
  });
  expect(loaded).toBeInstanceOf(AnthropicMessagesProvider);
  const provider = loaded as AnthropicMessagesProvider;
  const send = vi.spyOn(provider.anthropic.messages, 'create').mockResolvedValue({
    content: [{ type: 'text', text: 'ok' }],
    stop_reason: 'end_turn',
    usage: { input_tokens: 1, output_tokens: 1 },
  } as Anthropic.Messages.Message);
  expect(await provider.callApi('Hello')).toMatchObject({ output: 'ok' });
  expect(send.mock.calls[0][0].model).toBe('claude-3-5-sonnet-20241022');
});
