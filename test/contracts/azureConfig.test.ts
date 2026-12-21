import Ajv from 'ajv';
import { aroundEach, describe, expect, expectTypeOf, it, onTestFinished } from 'vitest';
import {
  AzureChatConfigInputJsonSchema,
  AzureChatConfigInputSchema,
  AzureCompletionConfigInputJsonSchema,
  AzureCompletionConfigInputSchema,
  AzureEmbeddingConfigInputJsonSchema,
  AzureEmbeddingConfigInputSchema,
  AzureProviderOptionsInputJsonSchema,
  AzureProviderOptionsInputSchema,
  AzureResponsesConfigInputJsonSchema,
  AzureResponsesConfigInputSchema,
  AzureSharedConfigInputJsonSchema,
  AzureSharedConfigInputSchema,
} from '../../src/contracts';
import { loadApiProvider } from '../../src/providers';
import { AzureChatCompletionProvider } from '../../src/providers/azure/chat';
import { AzureResponsesProvider } from '../../src/providers/azure/responses';
import { mockHttp } from '../providers/mockHttp';
import { withoutCache } from '../providers/openai/shared';
import { mockProcessEnv } from '../util/utils';
import type { z } from 'zod';

import type {
  AzureChatConfigInput,
  AzureProviderOptionsInput,
  AzureResponsesConfigInput,
} from '../../src/contracts';
import type {
  AzureCompletionOptions,
  AzureProviderOptions,
  AzureResponsesOptions,
} from '../../src/providers/azure/types';
import type { ProviderOptions } from '../../src/types/providers';

const ajv = new Ajv({ strict: true });
const validateOptions = ajv.compile(AzureProviderOptionsInputJsonSchema);
const shared = {
  apiKey: '{{ env.KEY }}',
  apiKeyEnvar: 'CUSTOM_KEY',
  apiHost: '{{ env.HOST }}',
  apiBaseUrl: '{{ env.URL }}',
  apiVersion: 'custom-version',
  headers: { 'X-Custom': 'value' },
  azureClientId: '{{ CLIENT }}',
  azureClientSecret: '{{ SECRET }}',
  azureTenantId: '{{ TENANT }}',
  azureAuthorityHost: '{{ AUTHORITY }}',
  azureTokenScope: '{{ SCOPE }}',
};
const invalidShared: unknown[] = [
  null,
  [],
  'azure',
  { apiKey: 1 },
  { headers: { Authorization: 1 } },
  { azureTenantId: 1 },
  { apiVersion: 1 },
  { unknown: true },
];
const nestedFormat = {
  type: 'json_schema',
  json_schema: {
    name: 'result',
    strict: false,
    schema: { type: 'object', $defs: { item: { type: 'string' } }, additionalProperties: true },
  },
};
const chat = {
  deployment_id: 'deployment',
  ...shared,
  temperature: 0,
  max_tokens: 1,
  max_completion_tokens: 2,
  top_p: 0,
  frequency_penalty: 0,
  presence_penalty: 0,
  functions: 'file://functions.json',
  function_call: { name: 'lookup' },
  tools: 'file://tools.yaml',
  tool_choice: { type: 'function', function: { name: 'lookup' } },
  response_format: nestedFormat,
  stop: ['end'],
  seed: 1,
  reasoning_effort: 'high',
  verbosity: 'low',
  prompt_cache_options: { mode: 'explicit', ttl: '30m' },
  prompt_cache_key: 'policy',
  cost: 0,
  functionToolCallbacks: { lookup: 'file://callback.js' },
  passthrough: { extra: true },
  mcp: {
    enabled: true,
    server: { command: 'node' },
    timeout: 0,
    tools: ['lookup'],
    exclude_tools: ['delete'],
  },
  omitDefaults: true,
  modelName: 'underlying-model',
  systemPrompt: '{{ prompt }}',
  dataSources: [{ type: 'AzureCognitiveSearch', parameters: { endpoint: '{{ ENDPOINT }}' } }],
  data_sources: [{ type: 'azure_search', parameters: { endpoint: '{{ ENDPOINT }}' } }],
  isReasoningModel: false,
  isClaudeOpus47OrLater: true,
  o1: false,
};

describe('Azure portable configuration contracts', () => {
  for (const { name, schema, jsonSchema, valid, invalid } of [
    {
      name: 'shared',
      schema: AzureSharedConfigInputSchema,
      jsonSchema: AzureSharedConfigInputJsonSchema,
      valid: [{}, shared],
      invalid: invalidShared,
    },
    {
      name: 'chat',
      schema: AzureChatConfigInputSchema,
      jsonSchema: AzureChatConfigInputJsonSchema,
      valid: [{}, chat, { response_format: 'file://format.json' }],
      invalid: [
        { temperature: 'warm' },
        { o1: 1 },
        {
          response_format: {
            type: 'json_schema',
            json_schema: { name: 'result', strict: 'false', schema: {} },
          },
        },
        { mcp: { server: { command: 'node' } } },
        { mcp: { enabled: true, server: { url: 123 } } },
        {
          mcp: { enabled: true, server: { command: 'node' }, defaultArgs: { session: 'ignored' } },
        },
        { functionToolCallbacks: { lookup: () => {} } },
        { max_output_tokens: 16 },
        { prompt_cache_options: { ttl: '12h' } },
      ],
    },
    {
      name: 'responses',
      schema: AzureResponsesConfigInputSchema,
      jsonSchema: AzureResponsesConfigInputJsonSchema,
      valid: [
        {},
        {
          ...shared,
          modelName: 'underlying-model',
          response_format: {
            ...nestedFormat,
            json_schema: { ...nestedFormat.json_schema, strict: true },
          },
          tools: 'file://tools.yaml',
          verbosity: 'low',
          prompt_cache_options: { mode: 'implicit', ttl: '12h' },
          prompt_cache_key: 'policy',
          inputCost: 0.000002,
          outputCost: 0.00001,
          reasoning: { effort: 'high', summary: 'auto', mode: 'standard' },
        },
        {
          instructions: '{{ prompt }}',
          max_output_tokens: 16,
          max_tool_calls: 1,
          previous_response_id: 'resp',
          truncation: 'disabled',
          metadata: { user: 'value' },
          parallel_tool_calls: false,
          stream: false,
          store: false,
          service_tier: null,
          response_format: {
            type: 'json_schema',
            name: 'result',
            strict: true,
            schema: 'file://schema.json',
          },
        },
      ],
      invalid: [
        { max_output_tokens: '10' },
        { max_tool_calls: 0 },
        { max_tool_calls: 1.5 },
        { stream: true },
        { stream: null },
        { model: 'ignored-model' },
        { isClaudeOpus47OrLater: true },
        { mcp: { enabled: true, server: { command: 'node' } } },
        { max_output_tokens: 0 },
        { max_tokens: 32 },
        { max_completion_tokens: 32 },
        { service_tier: 'standard_only' },
        { response_format: { type: 'json_schema', schema: [] } },
      ],
    },
    {
      name: 'completion',
      schema: AzureCompletionConfigInputSchema,
      jsonSchema: AzureCompletionConfigInputJsonSchema,
      valid: [
        {},
        shared,
        {
          temperature: 0,
          max_tokens: 10,
          top_p: 0,
          presence_penalty: 0,
          frequency_penalty: 0,
          best_of: 1,
          stop: 'end',
          passthrough: { suffix: 'tail' },
        },
      ],
      invalid: [{ tools: [] }, { max_tokens: '10' }],
    },
    {
      name: 'embedding',
      schema: AzureEmbeddingConfigInputSchema,
      jsonSchema: AzureEmbeddingConfigInputJsonSchema,
      valid: [{}, shared, { dimensions: 128 }],
      invalid: [{ dimensions: '128' }, { temperature: 0 }],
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
  it.each(['azure', 'azureopenai'])('supports the %s alias for every covered API', (prefix) => {
    for (const [route, config] of Object.entries({
      chat: { max_completion_tokens: 2 },
      responses: { max_output_tokens: 16 },
      completion: { best_of: 2 },
      embedding: { dimensions: 128 },
      embeddings: { dimensions: 128 },
    })) {
      const input = { id: `${prefix}:${route}:deployment:with:colons`, config };
      expect(validateOptions(input), input.id).toBe(true);
      expect(AzureProviderOptionsInputSchema.parse(input)).toEqual(input);
    }
  });
  it.each(['azure:embedding', 'azureopenai:embeddings', 'azure:embedding:'])(
    'retains the legacy embedding deployment default for %s',
    (id) => {
      expect(AzureProviderOptionsInputSchema.parse({ id })).toEqual({ id });
      expect(validateOptions({ id })).toBe(true);
    },
  );
  it.each([
    { id: 'azure:chat:deployment', config: { temperature: 'warm' } },
    { id: 'azure:chat:deployment', config: { max_output_tokens: 16 } },
    { id: 'azureopenai:embeddings:deployment', config: { temperature: 0 } },
    { id: 'azure:chatty:deployment' },
    { id: 'azure:foundry-agent:deployment' },
    { id: 'openai:chat:deployment' },
  ])('cannot escape through another API or an unrestricted fallback: %j', (input) => {
    expect(AzureProviderOptionsInputSchema.safeParse(input).success).toBe(false);
    expect(validateOptions(input)).toBe(false);
  });
  it('preserves deprecation metadata and typed options', () => {
    expect(AzureChatConfigInputJsonSchema.properties?.o1).toMatchObject({ deprecated: true });
    expectTypeOf<AzureChatConfigInput>().toEqualTypeOf<
      z.input<typeof AzureChatConfigInputSchema>
    >();
    expectTypeOf<AzureProviderOptionsInput>().not.toBeAny();
    expectTypeOf<AzureProviderOptions<AzureCompletionOptions>>().toEqualTypeOf<
      Pick<ProviderOptions<AzureCompletionOptions>, 'config' | 'id' | 'env'>
    >();
    expectTypeOf<{
      id: 'azure:chat:deployment';
      config: { temperature: string };
    }>().not.toExtend<AzureProviderOptionsInput>();
  });
});

describe('parsed Azure requests', () => {
  const send = mockHttp('OPENAI_');
  aroundEach(withoutCache);

  it('flattens Responses tools and sends the budget and reasoning to the deployment', async () => {
    const azureConfig = {
      modelName: 'o3',
      max_output_tokens: 128,
      max_tool_calls: 5,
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

    expect(ajv.validate(AzureResponsesConfigInputJsonSchema, azureConfig)).toBe(true);
    const config = AzureResponsesConfigInputSchema.parse(azureConfig);
    expect(config).toEqual(azureConfig);
    const provider = new AzureResponsesProvider('deployment', {
      config: { ...config, apiKey: 'test-key', apiHost: 'fixture.openai.azure.com' },
    });
    send.mockResolvedValueOnce(
      Response.json({
        output: [
          { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] },
        ],
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
    );
    expect((await provider.callApi('Hello')).output).toBe('ok');
    expect(new URL(send.mock.calls[0][0].url).host).toBe('fixture.openai.azure.com');
    const body = await send.mock.calls[0][0].json();
    expect(body).toMatchObject({
      model: 'deployment',
      max_tool_calls: 5,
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

  const search = [{ type: 'azure_search', parameters: { endpoint: 'https://search.example' } }];
  it.each([
    { dataSources: search, functions: [{ name: 'ping' }], stop: 'END', temperature: 0 },
    { data_sources: search },
  ])('forwards Chat retrieval options and respects explicit temperature: %j', async (input) => {
    onTestFinished(mockProcessEnv({ OPENAI_TEMPERATURE: '0.7' }));
    const config = AzureChatConfigInputSchema.parse(input);
    const provider = new AzureChatCompletionProvider('gpt-4.1', { config });
    const { body } = await provider.getOpenAiBody('Hello');
    expect(body).toMatchObject({ temperature: 0.7, ...input });
  });

  it('renders the Responses reasoning summary without adding a tool-call limit', async () => {
    const provider = new AzureResponsesProvider('gpt-6', {
      config: AzureResponsesConfigInputSchema.parse({
        temperature: 0,
        reasoning: { summary: '{{ summary }}' },
      }),
    });
    const body = await provider.getAzureResponsesBody('Hello', {
      vars: { summary: 'auto' },
      prompt: { raw: 'Hello', label: 'Hello' },
    });
    expect(body).toMatchObject({ temperature: 0, reasoning: { summary: 'auto' } });
    expect(body).not.toHaveProperty('max_tool_calls');
  });
  it('retains the legacy omission of a zero runtime tool-call limit', async () => {
    const config: AzureResponsesOptions & { max_tool_calls: number } = { max_tool_calls: 0 };
    const provider = new AzureResponsesProvider('gpt-4.1', { config });
    expect(await provider.getAzureResponsesBody('Hello')).not.toHaveProperty('max_tool_calls');
  });
  it.each(['azure', 'azureopenai'])(
    'matches %s Responses registry defaults and explicit deployments',
    async (prefix) => {
      for (const suffix of ['', ':', ':custom:deployment']) {
        const input = {
          id: `${prefix}:responses${suffix}`,
          config: { apiKey: 'test-key', max_tool_calls: 1 },
        };
        const parsed = AzureProviderOptionsInputSchema.parse(input);
        expect(validateOptions(input)).toBe(true);
        const provider = await loadApiProvider(parsed.id, { options: { config: parsed.config } });
        expect(provider).toBeInstanceOf(AzureResponsesProvider);
        expect(
          await (provider as AzureResponsesProvider).getAzureResponsesBody('Hello'),
        ).toMatchObject({
          max_tool_calls: 1,
          model: suffix === ':custom:deployment' ? 'custom:deployment' : 'gpt-4.1-2025-04-14',
        });
      }
      for (const route of ['chat', 'completion']) {
        for (const suffix of ['', ':']) {
          const id = `${prefix}:${route}${suffix}`;
          expect(AzureProviderOptionsInputSchema.safeParse({ id }).success).toBe(false);
          expect(validateOptions({ id })).toBe(false);
          await expect(loadApiProvider(id)).rejects.toThrow(/requires a deployment name/);
        }
      }
    },
  );
});
