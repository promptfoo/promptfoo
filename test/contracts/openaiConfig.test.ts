import Ajv from 'ajv';
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import {
  OpenAiChatConfigInputJsonSchema,
  OpenAiChatConfigInputSchema,
  OpenAiCompletionConfigInputJsonSchema,
  OpenAiCompletionConfigInputSchema,
  OpenAiEmbeddingConfigInputJsonSchema,
  OpenAiEmbeddingConfigInputSchema,
  OpenAiProviderOptionsInputJsonSchema,
  OpenAiProviderOptionsInputSchema,
  OpenAiResponsesConfigInputJsonSchema,
  OpenAiResponsesConfigInputSchema,
  OpenAiSharedConfigInputJsonSchema,
  OpenAiSharedConfigInputSchema,
} from '../../src/contracts';
import {
  InputDefinitionObjectSchema,
  InputsInputSchema,
  InputsSchema,
} from '../../src/contracts/shared';
import { ProviderOptionsSchema } from '../../src/validators/providers';
import type { z } from 'zod';

import type {
  OpenAiChatConfigInput,
  OpenAiProviderOptionsInput,
  OpenAiSharedConfigInput,
} from '../../src/contracts';
import type { OpenAiSharedOptions } from '../../src/providers/openai/types';
import type { ProviderOptions } from '../../src/types/providers';

const schemaDocument = {
  type: 'object',
  properties: { result: { type: 'string' } },
  $defs: { item: { type: 'string' } },
  additionalProperties: false,
};
const functionDefinition = { name: 'lookup', parameters: schemaDocument, strict: false };
const format = { name: 'result', schema: schemaDocument };
const flat = { type: 'json_schema', ...format };
const nested = (strict: unknown) => ({ type: 'json_schema', json_schema: { ...format, strict } });
const lookup = { type: 'function', name: 'lookup' };
const tool = { type: 'function', function: functionDefinition };
const hosted = { type: 'mcp', server_label: 'remote' };
const hostedMcp = { ...hosted, server_url: 'https://mcp.example.test' };
const localMcp = { mcp: { enabled: true, server: { command: 'fixture' }, tools: ['lookup'] } };
const shared = {
  apiKey: '{{ env.OPENAI_API_KEY }}',
  apiKeyEnvar: 'CUSTOM_KEY',
  apiKeyRequired: false,
  useDefaultApiKey: false,
  apiHost: '{{ env.HOST }}',
  apiBaseUrl: '{{ env.URL }}',
  organization: 'org',
  headers: { 'X-Custom': '{{ env.VALUE }}' },
  maxRetries: -1,
  cost: 0,
  inputCost: 1,
  outputCost: 2,
  audioCost: 3,
  audioInputCost: 4,
  audioOutputCost: 5,
};
const conversation = {
  model: 'custom-model',
  temperature: 0,
  top_p: 0,
  omitDefaults: true,
  passthrough: { future_field: { nested: [1, true, null] } },
  verbosity: 'high',
  reasoning_effort: '{{ effort }}',
  prompt_cache_key: 'cache',
  prompt_cache_retention: '24h',
  prompt_cache_options: { mode: 'explicit', ttl: '30m' },
  safety_identifier: 'user',
  user: 'user',
  metadata: { key: 'value' },
  store: false,
};
const invalidHeaders = { headers: { Authorization: 123 } };
const invalidTemperature = { temperature: 'warm' };
const invalidConversation = [
  invalidHeaders,
  invalidTemperature,
  { response_format: nested('false') },
  { response_format: { type: 'json_schema', json_schema: { name: 'result' } } },
  { response_format: { type: 'json_schema', json_schema: { name: 'result', schema: true } } },
  { tools: [{ type: 'function', function: { name: 1 } }] },
  { tools: [{ type: 'function', function: { name: 'lookup' } }, 'file://tools.yaml'] },
  { tools: [{ type: 'custom' }] },
  { tools: [{ type: 'function' }] },
  { tool_choice: { type: 'function' } },
  { tools: [{ type: 'unknown', name: 'lookup' }] },
  { tools: ['tools.json'] },
];

const ajv = new Ajv({ strict: true });
function checkContract(
  name: string,
  schema: z.ZodType,
  jsonSchema: object,
  valid: unknown[],
  invalid: unknown[],
) {
  const validateJson = ajv.compile(jsonSchema);
  describe(name, () => {
    it.each(valid)('preserves %j in Zod and accepts it in JSON Schema', (input) => {
      expect(schema.parse(input)).toEqual(input);
      expect(validateJson(input), JSON.stringify(validateJson.errors)).toBe(true);
    });
    it.each(invalid)('rejects %j in Zod and JSON Schema', (input) => {
      expect(schema.safeParse(input).success).toBe(false);
      expect(validateJson(input)).toBe(false);
    });
  });
}

checkContract(
  'shared',
  OpenAiSharedConfigInputSchema,
  OpenAiSharedConfigInputJsonSchema,
  [{}, shared],
  [
    null,
    { apiKey: 1 },
    { apiKeyRequired: 'false' },
    { maxRetries: '4' },
    { inputCost: '1' },
    invalidHeaders,
    { unknown: true },
  ],
);

checkContract(
  'chat',
  OpenAiChatConfigInputSchema,
  OpenAiChatConfigInputJsonSchema,
  [
    {},
    shared,
    conversation,
    localMcp,
    {
      max_tokens: 0,
      max_completion_tokens: 10,
      frequency_penalty: 0,
      presence_penalty: 0,
      stop: ['end'],
      seed: 0,
      service_tier: null,
      reasoning: { effort: 'max', context: 'all_turns', summary: 'detailed', mode: 'pro' },
      showThinking: true,
      modalities: ['audio'],
      audio: { format: 'wav', voice: 'alloy', speed: 1, bitrate: '64k' },
    },
    { audio: { format: 'wav', voice: { id: 'voice_123' } } },
    { mcp: { enabled: false } },
    {
      tools: [{ type: 'custom', custom: { name: 'grammar', format: { type: 'text' } } }],
      tool_choice: { type: 'custom', custom: { name: 'grammar' } },
    },
    {
      functions: [functionDefinition],
      function_call: { name: 'lookup' },
      tools: [tool],
      tool_choice: { type: 'function', function: { name: 'lookup' } },
      tool_resources: { file_search: { vector_store_ids: ['id'] } },
    },
    {
      functions: 'file://functions.json',
      tools: ['file://tools.yaml', 'file://other-tools.json'],
      response_format: 'file://formats/{{ name }}.json',
      functionToolCallbacks: { lookup: 'file://callback.js', other: 'return args;' },
    },
    { tools: 'file://tools.py:get_tools', response_format: nested(false) },
    {
      response_format: {
        type: 'json_schema',
        json_schema: { name: 'result', schema: 'file://schema.json' },
      },
    },
    { response_format: nested(null) },
    { response_format: { type: 'text' } },
    { response_format: { type: 'json_object' } },
    {
      reasoning: { effort: null, context: null, summary: null, mode: null },
      reasoning_effort: null,
    },
    {
      mcp: {
        enabled: true,
        servers: [
          { command: 'node', args: ['./server.js'] },
          { url: '{{ env.MCP_URL }}', auth: { type: 'bearer', token: '{{ env.TOKEN }}' } },
        ],
      },
    },
  ],
  [
    ...invalidConversation,
    { model: 123 },
    { passthrough: { callback: () => {} } },
    { passthrough: [] },
    { reasoning_effort: 'unknown' },
    { reasoning: { experimental: { persistent: { deadline: '24h' } } } },
    { reasoning: { effort: 'unknown' } },
    { audio: { voice: { name: 'voice_123' } } },
    { prompt_cache_options: { ttl: '12h' } },
    { prompt_cache_options: { ttl: '1h' } },
    { metadata: { key: 1 } },
    { store: 0 },
    { tools: [hostedMcp] },
    { mcp: { enabled: true, server: { url: 123 } } },
    { mcp: { ...localMcp.mcp, defaultArgs: { session: 'ignored' } } },
    { mcp: { ...localMcp.mcp, transformResponse: 'ignored' } },
    { mcp: { ...localMcp.mcp, responseParser: 'ignored' } },
    { mcp: { ...localMcp.mcp, serverName: 'ignored' } },
    { max_tokens: '100' },
    { stop: [1] },
    { functionToolCallbacks: { lookup: () => 'result' } },
    { mcp: { server: { command: 'node' } } },
    { best_of: 1 },
    { tools: [lookup] },
    { tool_choice: lookup },
    { response_format: flat },
    { background_options: { completion_window: '2h' } },
    { max_output_tokens: 20 },
  ],
);

const filters = {
  defer_loading: false,
  allowed_tools: null,
  headers: null,
  require_approval: null,
};
const connector = { ...hosted, connector_id: 'connector_googledrive' };
const tunnel = { ...hosted, tunnel_id: 'tunnel' };
const allowed = { type: 'allowed_tools', mode: 'auto', tools: [lookup] };
checkContract(
  'responses',
  OpenAiResponsesConfigInputSchema,
  OpenAiResponsesConfigInputJsonSchema,
  [
    {},
    shared,
    conversation,
    ...['soonest', '2h', '8h', '{{ window }}'].map((completion_window) => ({
      background: true,
      background_options: { completion_window },
    })),
    { background: true, background_options: { continuation_id: '{{ workflow_id }}' } },
    { background_options: { completion_window: '8h' } },
    { prompt_cache_options: { mode: 'explicit', ttl: '12h' } },
    {
      service_tier: 'scale',
      reasoning: {
        effort: '{{ effort }}',
        summary: '{{ summary }}',
        context: '{{ context }}',
        mode: '{{ mode }}',
      },
      max_output_tokens: 16,
      max_tool_calls: 4,
      instructions: '{{ instructions }}',
      previous_response_id: 'resp_1',
      include: ['future.response.field'],
      parallel_tool_calls: false,
      stream: false,
      truncation: 'disabled',
      background: false,
      webhook_url: '{{ env.WEBHOOK }}',
      access_programs: { cyber: 'standard' },
    },
    { tools: [hostedMcp, connector, tunnel] },
    { tools: [hostedMcp, connector, tunnel].map((selector) => ({ ...selector, ...filters })) },
    { passthrough: { tools: [{ ...hostedMcp, future_field: { nested: true } }] } },
    {
      tools: [
        {
          ...tunnel,
          defer_loading: true,
          allowed_callers: ['programmatic'],
          require_approval: { never: { read_only: true } },
        },
        { ...hostedMcp, allowed_tools: ['lookup'], require_approval: 'never' },
        {
          ...hosted,
          server_url: '{{ env.URL }}',
          authorization: '{{ env.TOKEN }}',
          server_description: 'tools',
          headers: { 'X-Custom': 'value' },
          allowed_tools: { read_only: true, tool_names: ['lookup'] },
          require_approval: {
            always: { tool_names: ['delete'] },
            never: { tool_names: ['lookup'] },
          },
        },
      ],
      tool_choice: { type: 'mcp', server_label: 'remote', name: 'lookup' },
    },
    {
      tools: [{ type: 'clock' }],
      reasoning: { experimental: { persistent: { deadline: '24h' } } },
    },
    {
      tools: [
        { type: 'web_search_2025_08_26' },
        { type: 'web_search_preview_2025_03_11' },
        { type: 'web_search', external_web_access: false, future: { keep: true } },
        { type: 'programmatic_tool_calling' },
        { type: 'video_read', execution: 'server' },
        { type: 'code_interpreter', container: { type: 'auto', file_ids: ['id'] } },
        { type: 'file_search', vector_store_ids: ['id'], max_num_results: 5 },
        {
          type: 'namespace',
          name: 'crm',
          description: 'CRM tools',
          tools: [{ type: 'function', name: 'lookup', parameters: { type: 'object' } }],
        },
        { type: 'tool_search', execution: 'client', parameters: { type: 'object' } },
        { type: 'custom', name: 'command', format: { type: 'text' } },
      ],
      tool_choice: { type: 'custom', name: 'command', future: { keep: true } },
    },
    {
      tools: [
        {
          type: 'function',
          name: 'no_args',
          parameters: null,
          strict: null,
          description: null,
          output_schema: { type: 'object' },
        },
        {
          type: 'function',
          ...functionDefinition,
          defer_loading: true,
          async: false,
          allowed_callers: ['direct'],
        },
      ],
      tool_choice: allowed,
    },
    { tools: [tool], tool_choice: lookup },
    { response_format: nested(true), tools: 'file://tools.yaml' },
    { response_format: { ...flat, strict: true }, include: null },
  ],
  [
    ...invalidConversation,
    { stop: ['end'] },
    { tools: [{ ...hostedMcp, defer_loading: 'true' }] },
    { tools: [{ ...hostedMcp, allowed_tools: 1 }] },
    { tools: [{ ...hostedMcp, headers: { Authorization: 123 } }] },
    { tools: [{ ...hostedMcp, require_approval: 'sometimes' }] },
    { tools: [{ ...hostedMcp, future_field: true }] },
    { tool_choice: { type: 'mcp', server_label: 123 } },
    { tool_choice: { type: 'allowed_tools', mode: 7, tools: [] } },
    { tool_choice: { ...allowed, tools: [{ type: 'function', name: 123 }] } },
    { tools: [{ type: 'namespace', name: 'crm', tools: [] }] },
    { tools: [{ type: 'tool_search', execution: 'invalid' }] },
    { tools: [{ type: 'web_search', external_web_access: 'false' }] },
    { tools: [{ type: 'file_search', vector_store_ids: [123] }] },
    { tools: [{ type: 'code_interpreter', container: 123 }] },
    { tools: [hosted] },
    { tools: [{ ...hosted, server_url: 123 }] },
    { tools: [{ ...hosted, tunnel_id: 123 }] },
    { include: [123] },
    { access_programs: { cyber: 'unknown' } },
    { reasoning: { experimental: { persistent: { deadline: '1h' } } } },
    { max_tokens: 32 },
    { max_completion_tokens: 32 },
    localMcp,
    { functionToolCallbacks: { lookup: 'file://callback.js' } },
    { seed: 1 },
    { showThinking: true },
    { response_format: { ...flat, description: 'ignored' } },
    { tools: [{ type: 'code_interpreter' }] },
    { tools: [{ type: 'code_interpreter', container: {} }] },
    { background_options: { completion_window: '4h' } },
    { background_options: { continuation_id: 123 } },
    { max_output_tokens: '20' },
    ...[0, 15, 16.5].map((max_output_tokens) => ({ max_output_tokens })),
    { response_format: { ...flat, schema: true } },
    { response_format: { ...flat, strict: false } },
    { response_format: nested(false) },
    { response_format: nested(null) },
  ],
);

checkContract(
  'completion',
  OpenAiCompletionConfigInputSchema,
  OpenAiCompletionConfigInputJsonSchema,
  [{}, shared, { max_tokens: 10, stop: 'end', passthrough: { suffix: 'tail' } }],
  [invalidHeaders, invalidTemperature, { tools: [] }],
);
checkContract(
  'embeddings',
  OpenAiEmbeddingConfigInputSchema,
  OpenAiEmbeddingConfigInputJsonSchema,
  [{}, shared, { model: 'custom', passthrough: { dimensions: 256, encoding_format: 'float' } }],
  [invalidHeaders, { dimensions: 256 }, { temperature: 0 }],
);

const inputs = {
  prompt: 'question',
  descriptionOnly: { description: 'question' },
  defaultType: { description: 'question', config: { injectionPlacements: ['custom'] } },
  text: { type: 'text', description: 'question', config: { injectionPlacements: ['anything'] } },
  pdf: {
    type: 'pdf',
    description: 'report',
    config: { injectionPlacements: ['body', 'header'], benign: true, inputPurpose: 'summarize' },
  },
  image: { type: 'image', description: 'screenshot', config: { injectionPlacements: ['body'] } },
  docx: {
    type: 'docx',
    description: 'document',
    config: { injectionPlacements: ['comment', 'footnote'] },
  },
};
const badInputs = [
  { 'invalid-name': 'question' },
  { prompt: '' },
  { prompt: { description: '' } },
  { prompt: { type: 'audio', description: 'question' } },
  { prompt: { description: 'question', config: { inputPurpose: '' } } },
  { prompt: { description: 'question', config: { injectionPlacements: [] } } },
  { prompt: { ...inputs.image, config: { injectionPlacements: ['comment'] } } },
  { prompt: { ...inputs.pdf, config: { injectionPlacements: ['comment'] } } },
  { prompt: { ...inputs.docx, config: { injectionPlacements: ['unknown'] } } },
];
checkContract(
  'provider options',
  OpenAiProviderOptionsInputSchema,
  OpenAiProviderOptionsInputJsonSchema,
  [
    { id: 'openai:chat' },
    {
      id: 'openai:chat:model',
      label: 'target',
      prompts: ['greeting'],
      transform: 'output.trim()',
      delay: 10,
      env: { OPENAI_API_KEY: '{{ TOKEN }}', CUSTOM_KEY: 'value' },
      inputs,
      config: { temperature: 0, max_completion_tokens: 20 },
    },
    { id: 'openai:completion' },
    { id: 'openai:completion:model', config: { best_of: 2 } },
    { id: 'openai:responses', config: { background_options: { completion_window: '8h' } } },
    { id: 'openai:responses' },
    { id: 'openai:responses:model', config: { max_output_tokens: 16 } },
    { id: 'openai:embedding' },
    { id: 'openai:embedding:model', config: { passthrough: { dimensions: 256 } } },
    { id: 'openai:embeddings' },
    { id: 'openai:embeddings:model' },
  ],
  [
    { id: 'openai:chat:model', config: { temperature: 'warm' } },
    { id: 'openai:chat:model', config: { max_output_tokens: 16 } },
    { id: 'openai:completion:model', config: { max_completion_tokens: 16 } },
    { id: 'openai:embedding:model', config: { temperature: 0 } },
    { id: 'openai:responses:model', config: { max_tokens: 32 } },
    { id: 'openai:chatty:model', config: {} },
    { id: 'openai:model', config: {} },
    { id: 'azure:chat:model', config: {} },
    { id: 1 },
    { config: {} },
    ...badInputs.map((inputs) => ({ id: 'openai:chat:model', inputs })),
  ],
);

it('documents the runtime retry policy in the shared authoring schema', () => {
  const retries = OpenAiSharedConfigInputJsonSchema.properties?.maxRetries;
  expect(retries).toMatchObject({ description: expect.stringContaining('Defaults to 4') });
  expect(retries).not.toHaveProperty('default');
});
it('keeps legacy runtime options compatible with functions and extensions', () => {
  const callback = vi.fn();
  const config = { functionToolCallbacks: { lookup: callback }, basePath: '/tmp', custom: true };
  expect(ProviderOptionsSchema.parse({ id: 'openai:chat:model', config }).config).toEqual(config);
  expect(callback).not.toHaveBeenCalled();
});
it('keeps config inference and the generic provider options typed', () => {
  expectTypeOf<OpenAiSharedConfigInput>().toEqualTypeOf<OpenAiSharedOptions>();
  expectTypeOf<OpenAiProviderOptionsInput>().not.toBeAny();
  expectTypeOf<{ reasoning: { effort: 'unknown' } }>().not.toExtend<OpenAiChatConfigInput>();
  expectTypeOf<
    NonNullable<ProviderOptions<OpenAiChatConfigInput>['config']>
  >().toEqualTypeOf<OpenAiChatConfigInput>();
  expectTypeOf<{
    id: 'openai:chat:model';
    config: { temperature: string };
  }>().not.toExtend<OpenAiProviderOptionsInput>();
});

describe('shared input definitions', () => {
  it('preserves input-type and placement relationships in inferred authoring types', () => {
    type PortableInputs = z.input<typeof InputsInputSchema>;
    expectTypeOf<{
      prompt: { description: string; type: 'docx'; config: { injectionPlacements: ['comment'] } };
    }>().toExtend<PortableInputs>();
    expectTypeOf<{
      prompt: { description: string; type: 'pdf'; config: { injectionPlacements: ['comment'] } };
    }>().not.toExtend<PortableInputs>();
  });
  it('preserves the same valid inputs at runtime', () => {
    expect(InputsSchema.parse(inputs)).toEqual(inputs);
  });
  it.each(badInputs)('rejects malformed runtime input %j', (input) => {
    expect(InputsSchema.safeParse(input).success).toBe(false);
  });
  it('preserves runtime unknown-key stripping and placement diagnostics', () => {
    const input = { description: 'question', extra: true, config: { benign: true, extra: true } };
    expect(InputDefinitionObjectSchema.parse(input)).toEqual({
      description: 'question',
      config: { benign: true },
    });
    expect(InputsInputSchema.safeParse({ prompt: input }).success).toBe(false);
    const result = InputDefinitionObjectSchema.safeParse({
      ...inputs.pdf,
      config: { injectionPlacements: ['comment'] },
    });
    expect(result.error?.issues).toMatchObject([
      {
        path: ['config', 'injectionPlacements'],
        message: expect.stringMatching(/PDF.*comment.*body.*header.*footer/i),
      },
    ]);
  });
});

it('accepts the reasoning override in the chat and responses contracts', () => {
  for (const schema of [OpenAiChatConfigInputSchema, OpenAiResponsesConfigInputSchema]) {
    expect(schema.safeParse({ isReasoningModel: true }).success).toBe(true);
    expect(schema.safeParse({ isReasoningModel: false }).success).toBe(true);
    expect(schema.safeParse({ isReasoningModel: 'false' }).success).toBe(false);
  }
});
