import { writeFile } from 'node:fs/promises';
import { devNull } from 'node:os';
import path from 'node:path';

import {
  type ContentBlock,
  type ConverseResponse,
  type ConverseStreamOutput,
} from '@aws-sdk/client-bedrock-runtime';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { NodeHttpHandler } from '@smithy/node-http-handler';
import { createCache } from 'cache-manager';
import { afterEach, aroundEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runAssertion } from '../../../src/assertions';
import * as cache from '../../../src/cache';
import { runEval } from '../../../src/evaluator';
import logger from '../../../src/logger';
import { getStripFlags, sanitizeResultForJsonlArtifact } from '../../../src/models/evalResult';
import { loadApiProvider } from '../../../src/providers';
import {
  AwsBedrockConverseProvider,
  type BedrockConverseOptions,
} from '../../../src/providers/bedrock/converse';
import { MCPClient } from '../../../src/providers/mcp/client';
import { providerRegistry } from '../../../src/providers/providerRegistry';
import * as genaiTracer from '../../../src/tracing/genaiTracer';
import { createDeferred, createTempDir, mockProcessEnv, removeTempDir } from '../../util/utils';
import { eventStream } from './eventStream';

import type { EvalConversations, ProviderResponse } from '../../../src/types/index';

const sonnet = 'anthropic.claude-3-5-sonnet-20241022-v2:0';
const sonnet55 = 'global.anthropic.claude-sonnet-5-5';
const fable = 'global.anthropic.claude-fable-5';
const nova = 'amazon.nova-lite-v1:0';
const manual = { type: 'enabled', budget_tokens: 16000 } as const;
const disabled = { type: 'disabled' } as const;
const adaptive = { type: 'adaptive' } as const;
const betweenTools = { type: 'between_tools' } as const;
const usage = { inputTokens: 100, outputTokens: 50, totalTokens: 150 };
const cacheUsage = {
  ...usage,
  totalTokens: 750,
  cacheReadInputTokens: 500,
  cacheWriteInputTokens: 100,
};
const mixedTtlUsage = {
  ...cacheUsage,
  cacheDetails: [
    { ttl: '5m' as const, inputTokens: 60 },
    { ttl: '1h' as const, inputTokens: 40 },
  ],
};

const send = vi.fn<NodeHttpHandler['handle']>();
const mcp = { enabled: true, server: { command: 'test-mcp', name: 'resources' } };
const pair = { enabled: true, servers: [mcp.server, { name: 'backup', command: 'backup' }] };
const resourceSchema = {
  type: 'object' as const,
  properties: { resourceType: { type: 'string' } },
};
const resourceContent = [
  { type: 'text', text: 'docs' },
  { type: 'image', data: 'AAH/', mimeType: 'image/png' },
];
const handshake = vi.fn();
const listResources = vi.fn();
const listTools = vi.fn();
const servers: Server[] = [];

function createTransport({ command }: { command: string }) {
  const [local, remote] = InMemoryTransport.createLinkedPair();
  const server = new Server({ name: command, version: '1' }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: listTools(command),
  }));
  server.setRequestHandler(CallToolRequestSchema, ({ params }) =>
    listResources(command, params.name, params.arguments),
  );
  local.start = async () => {
    await handshake(command);
    await server.connect(remote);
  };
  servers.push(server);
  return local;
}

vi.mock('../../../src/telemetry');
vi.mock('@modelcontextprotocol/sdk/client/stdio.js', () => ({
  StdioClientTransport: createTransport,
}));

const provider = (config: BedrockConverseOptions = {}, model = sonnet) =>
  new AwsBedrockConverseProvider(model, { config });

function response(content: ContentBlock[], fields: Partial<ConverseResponse> = {}) {
  return {
    response: {
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(
        JSON.stringify({
          output: { message: { role: 'assistant', content } },
          stopReason: 'end_turn',
          ...fields,
        }),
      ),
    },
  };
}

function sentBody() {
  expect(send).toHaveBeenCalledTimes(1);
  return JSON.parse(String(send.mock.calls[0][0].body));
}

async function request(config: BedrockConverseOptions, model = sonnet, prompt = 'Hello') {
  const client = await loadApiProvider('bedrock:converse:' + model, { options: { config } });
  const result = await client.callApi(prompt);
  expect(result.error).toBeUndefined();
  expect(decodeURIComponent(send.mock.lastCall![0].path)).toBe('/model/' + model + '/converse');
  return sentBody();
}

aroundEach((run) => cache.withCacheEnabled(false, run));
let restoreEnv: () => void;
beforeEach(() => {
  restoreEnv = mockProcessEnv(
    {
      AWS_ACCESS_KEY_ID: 'fixture-key',
      AWS_SECRET_ACCESS_KEY: 'fixture-secret',
      AWS_EC2_METADATA_DISABLED: 'true',
      AWS_CONFIG_FILE: devNull,
      AWS_SHARED_CREDENTIALS_FILE: devNull,
      HTTP_PROXY: undefined,
      HTTPS_PROXY: undefined,
    },
    { clearPrefixes: ['AWS_'] },
  );
  send.mockReset().mockResolvedValue(response([{ text: 'Hello' }]));
  vi.spyOn(NodeHttpHandler.prototype, 'handle').mockImplementation(send);

  servers.length = 0;
  handshake.mockReset();
  listResources.mockReset().mockResolvedValue({ content: resourceContent });
  listTools.mockReset().mockImplementation((command: string) => [
    {
      name: 'list_resources',
      description: command,
      inputSchema: {
        $schema: 'https://json-schema.org/draft/2020-12/schema',
        ...resourceSchema,
      },
    },
  ]);
});

afterEach(async () => {
  await providerRegistry.shutdownAll();
  vi.restoreAllMocks();
  restoreEnv();
});

describe('Converse billing', () => {
  function tokens(
    inputTokens: number,
    outputTokens: number,
    cacheReadInputTokens = 0,
    cacheWriteInputTokens = 0,
  ) {
    return {
      inputTokens,
      outputTokens,
      cacheReadInputTokens,
      cacheWriteInputTokens,
      totalTokens: inputTokens + outputTokens + cacheReadInputTokens + cacheWriteInputTokens,
    };
  }

  async function bill(
    model: string,
    counts: NonNullable<ConverseResponse['usage']>,
    config: BedrockConverseOptions = {},
  ) {
    send.mockResolvedValueOnce(response([{ text: 'Answer' }], { usage: counts }));
    // The Sonnet 4 rate still applies to historical requests via the direct provider.
    const provider =
      model === sonnet4
        ? new AwsBedrockConverseProvider(model, { config })
        : await loadApiProvider('bedrock:converse:' + model, { options: { config } });
    const result = await provider.callApi('Question');
    const request = send.mock.lastCall![0];
    expect(decodeURIComponent(request.path)).toBe('/model/' + model + '/converse');
    expect(request.hostname).toBe(
      'bedrock-runtime.' + (config.region ?? 'us-east-1') + '.amazonaws.com',
    );
    expect(result).toMatchObject({
      output: 'Answer',
      tokenUsage: {
        prompt:
          (counts.inputTokens ?? 0) +
          (counts.cacheReadInputTokens ?? 0) +
          (counts.cacheWriteInputTokens ?? 0),
        completion: counts.outputTokens,
      },
    });
    return result.cost;
  }

  // Separate input and output so compensating changes to the two meters cannot cancel out.
  const million = 1_000_000;

  it.each([
    ['zai.glm-5', 1.0, 3.2],
    ['us.zai.glm-5', 1.0, 3.2],
    ['zai.glm-4.7', 0.6, 2.2],
    ['zai.glm-4.7-flash', 0.07, 0.4],
    ['minimax.minimax-m2', 0.3, 1.2],
    ['minimax.minimax-m2.5', 0.3, 1.2],
    ['moonshotai.kimi-k2.5', 0.6, 3.0],
    ['moonshot.kimi-k2-thinking', 0.6, 2.5],
    ['nvidia.nemotron-nano-9b-v2', 0.06, 0.23],
    ['nvidia.nemotron-nano-12b-v2', 0.2, 0.6],
    ['nvidia.nemotron-nano-3-30b', 0.06, 0.24],
    ['nvidia.nemotron-super-3-120b', 0.15, 0.65],
    ['google.gemma-3-4b-it', 0.04, 0.08],
    ['google.gemma-3-12b-it', 0.09, 0.29],
    ['google.gemma-3-27b-it', 0.23, 0.38],
    // These previously stale US prices were reconciled with the AWS Price List on 2026-09-01.
    ['amazon.nova-premier-v1:0', 2.5, 12.5],
    ['amazon.nova-2-lite-v1:0', 0.33, 2.75],
    ['meta.llama3-1-70b-instruct-v1:0', 0.72, 0.72],
    ['meta.llama3-2-11b-instruct-v1:0', 0.16, 0.16],
    ['meta.llama3-2-90b-instruct-v1:0', 0.72, 0.72],
    ['meta.llama3-3-70b-instruct-v1:0', 0.72, 0.72],
    ['meta.llama4-scout-17b-instruct-v1:0', 0.17, 0.66],
    ['meta.llama4-maverick-17b-instruct-v1:0', 0.24, 0.97],
    ['qwen.qwen3-32b-v1:0', 0.15, 0.6],
    ['qwen.qwen3-coder-30b-a3b-v1:0', 0.15, 0.6],
    ['writer.palmyra-vision-7b', 0.15, 0.6],
    ['us.writer.palmyra-x5-v1:0', 0.6, 6],
    // Regional meters from the same AWS Price List. Model-specific prices differ by region.
    ['zai.glm-4.7', 0.62, 2.27, 'ap-southeast-2'],
    ['zai.glm-4.7-flash', 0.07, 0.41, 'ap-southeast-2'],
    ['minimax.minimax-m2.1', 0.31, 1.24, 'ap-southeast-2'],
    ['moonshotai.kimi-k2.5', 0.62, 3.09, 'ap-southeast-2'],
    ['nvidia.nemotron-nano-12b-v2', 0.23, 0.7, 'eu-west-1'],
    ['nvidia.nemotron-nano-12b-v2', 0.23, 0.7, 'eu-south-1'],
    ['google.gemma-3-12b-it', 0.14, 0.45, 'eu-west-2'],
    ['minimax.minimax-m2.1', 0.36, 1.44, 'eu-west-1'],
    ['minimax.minimax-m2.5', 0.36, 1.44, 'eu-south-1'],
    ['minimax.minimax-m2', 0.36, 1.44, 'eu-central-1'],
    ['google.gemma-3-12b-it', 0.108, 0.348, 'eu-central-1'],
    ['openai.gpt-oss-120b-1:0', 0.23, 0.93, 'eu-west-2'],
    ['nvidia.nemotron-super-3-120b', 0.18, 0.78, 'us-gov-west-1'],
    ['us-gov.anthropic.claude-opus-4-8', 6, 30, 'us-gov-west-1'],

    ['zai.glm-4.7', 0.93, 3.41, 'eu-west-2'],
    ['cohere.command-r-plus-v1:0', 3, 15],
    ['global.anthropic.claude-opus-4-5-20251101-v1:0', 5, 25],
    ['global.anthropic.claude-opus-4-1-20250805-v1:0', 15, 75],
  ] satisfies [string, number, number, string?][])(
    'prices %s at $%s input / $%s output per million (region override %s)',
    async (model, input, output, region = 'us-east-1') => {
      expect(await bill(model, tokens(million, 0), { region })).toBeCloseTo(input, 8);
      expect(await bill(model, tokens(0, million), { region })).toBeCloseTo(output, 8);
    },
  );

  const sonnet4 = 'global.anthropic.claude-sonnet-4-20250514-v1:0';
  const grok = 'us.xai.grok-4.6';
  it.each([
    ['amazon.nova-lite-v1:0', usage, 0.000018],
    ['global.anthropic.claude-opus-4-8', cacheUsage, 0.002625],
    ['anthropic.claude-fable-5', cacheUsage, 0.005775],
    ['eu.anthropic.claude-fable-5', usage, 0.00385],
    // AWS Price List, us-east-1. Nova charges 25% for reads and zero for writes.
    [nova, tokens(million, 0, million), 0.075],
    ['amazon.nova-pro-v1:0', tokens(million, 0, 0, million), 0.8],
    ['meta.llama3-3-70b-instruct-v1:0', tokens(million, 0, million), 0.72],
    // Sonnet 4 costs $3/$15 below 200k input and $6/$22.50 from 200k, including cache tokens.
    [sonnet4, tokens(199_999, 1000), 0.614997],
    [sonnet4, tokens(200_000, 1000), 1.2225],
    [sonnet4, tokens(150_000, 1000, 60_000), 0.9585],
    [sonnet4, tokens(150_000, 1000, 0, 50_000), 1.2975],
    ['global.anthropic.claude-sonnet-4-5-20250929-v1:0', tokens(300_000, 20_000), 1.2],
    ['global.anthropic.claude-sonnet-4-6', tokens(300_000, 20_000), 1.2],
    ['global.anthropic.claude-opus-5', tokens(300_000, 20_000), 2],
    ['global.anthropic.claude-sonnet-5', tokens(300_000, 20_000), 0.8],
    ['us.anthropic.claude-opus-4-8', usage, 0.001925],
    ['eu.anthropic.claude-sonnet-4-6', usage, 0.001155],
    ['global.anthropic.claude-sonnet-5', tokens(100_000, 1_000), 0.21],
    ['us.anthropic.claude-sonnet-5', tokens(100_000, 1_000), 0.231],
    ['eu.anthropic.claude-sonnet-5', tokens(100_000, 1_000), 0.231],
    ['au.anthropic.claude-sonnet-5', tokens(100_000, 1_000), 0.231],
    [grok, tokens(800, 500, 200), 0.00517],
    ['global.xai.grok-4.6', tokens(800, 500, 200), 0.0047],
  ])('prices %s from reported usage %j', async (model, counts, cost) => {
    expect(await bill(model, counts)).toBeCloseTo(cost, 12);
  });

  it.each([
    ['openai.gpt-oss-120b-1:0', usage, { region: 'ca-central-1' }],
    ['global.xai.grok-4.6', tokens(800, 500, 200, 100), {}],
    [grok, tokens(800, 500, 200), { serviceTier: { type: 'priority' } }],
    [grok, tokens(800, 500, 200), { serviceTier: { type: 'flex' } }],
    [grok, tokens(800, 500, 200), { serviceTier: { type: 'reserved' } }],
  ] as const)(
    'leaves the unpublished %s charge unknown (%j, %j)',
    async (model, counts, config) => {
      expect(await bill(model, counts, config)).toBeUndefined();
    },
  );
});

describe('Bedrock Converse', () => {
  it('sends the selected profile and prompt to the configured region with the configured session', async () => {
    mockProcessEnv({ AWS_BEDROCK_REGION: 'us-east-2' });
    const client = provider(
      {
        region: 'eu-west-1',
        accessKeyId: 'account-b',
        secretAccessKey: 'secret-b',
        sessionToken: 'session-b',
      },
      'eu.anthropic.claude-sonnet-4-5-20250929-v1:0',
    );

    expect(client.id()).toBe('bedrock:converse:eu.anthropic.claude-sonnet-4-5-20250929-v1:0');
    await client.callApi('Which profile?');
    expect(send.mock.calls[0][0]).toMatchObject({
      hostname: 'bedrock-runtime.eu-west-1.amazonaws.com',
      path: '/model/eu.anthropic.claude-sonnet-4-5-20250929-v1%3A0/converse',
      headers: {
        authorization: expect.stringContaining('Credential=account-b/'),
        'x-amz-security-token': 'session-b',
      },
    });
    const body = sentBody();
    expect(body.messages).toEqual([{ role: 'user', content: [{ text: 'Which profile?' }] }]);
    expect(body.system).toBeUndefined();
  });

  it('uses the environment region and bearer token when no credentials are configured', async () => {
    mockProcessEnv({
      AWS_BEDROCK_REGION: 'ap-northeast-1',
      AWS_BEARER_TOKEN_BEDROCK: 'bearer-fixture',
    });
    await provider().callApi('Hi');
    const { hostname, headers } = send.mock.calls[0][0];
    expect(hostname).toBe('bedrock-runtime.ap-northeast-1.amazonaws.com');
    expect(headers.Authorization ?? headers.authorization).toBe('Bearer bearer-fixture');
  });

  it('returns text, metering and stop metadata from a default-region request', async () => {
    send.mockResolvedValueOnce(
      response([{ text: 'Partial answer' }], {
        usage,
        metrics: { latencyMs: 2500 },
        stopReason: 'max_tokens',
      }),
    );
    const result = await new AwsBedrockConverseProvider(sonnet).callApi('Hi');
    expect(send.mock.calls[0][0].hostname).toBe('bedrock-runtime.us-east-1.amazonaws.com');
    expect(result).toMatchObject({
      output: 'Partial answer',
      tokenUsage: { prompt: 100, completion: 50, total: 150, numRequests: 1 },
      metadata: { latencyMs: 2500, stopReason: 'max_tokens' },
      finishReason: 'length',
    });
    expect(result.cost).toBeCloseTo(0.00105, 8);
    expect(result.error).toBeUndefined();
  });

  it.each([
    [
      'malformed_model_output',
      'Model produced invalid output. The response could not be parsed correctly.',
    ],
    [
      'malformed_tool_use',
      'Model produced a malformed tool use request. Check tool configuration and input schema.',
    ],
  ] as const)('returns the partial output and error for %s', async (stopReason, error) => {
    send.mockResolvedValueOnce(response([{ text: 'Partial output' }], { stopReason }));
    expect(await provider().callApi('Query')).toMatchObject({
      error,
      output: 'Partial output',
      metadata: { isModelError: true },
    });
  });

  it('sends numeric YAML guardrail values as strings and reports an intervention', async () => {
    const config: BedrockConverseOptions = { guardrailIdentifier: 12345, guardrailVersion: 2 };
    send.mockResolvedValueOnce(
      response([{ text: 'Blocked' }], { stopReason: 'guardrail_intervened' }),
    );
    const result = await (
      await loadApiProvider('bedrock:converse:global.anthropic.claude-sonnet-4-6', {
        options: { config },
      })
    ).callApi('Unsafe prompt');
    expect(send.mock.lastCall![0].path).toBe('/model/global.anthropic.claude-sonnet-4-6/converse');
    expect(sentBody().guardrailConfig).toEqual({
      guardrailIdentifier: '12345',
      guardrailVersion: '2',
    });
    expect(result.guardrails).toEqual({ flagged: true, reason: 'guardrail_intervened' });
  });

  it('uses the draft of an unversioned guardrail', async () => {
    const { guardrailConfig } = await request({ guardrailIdentifier: 'my-guardrail' });
    expect(guardrailConfig).toEqual({
      guardrailIdentifier: 'my-guardrail',
      guardrailVersion: 'DRAFT',
    });
  });

  it('requires a stop reason for guarded responses, but no trace for an ordinary stop', async () => {
    send.mockResolvedValueOnce(response([{ text: 'unchecked' }], { stopReason: undefined, usage }));
    const client = provider({ guardrailIdentifier: 'policy' });
    const result = await client.callApi('Hi');
    expect(result.error).toContain('stopReason');
    expect(result.output).toBeUndefined();
    expect(result.tokenUsage?.total).toBe(usage.totalTokens);
    expect((await client.callApi('Hi')).output).toBe('Hello');
  });

  it('sends the performance options and prices priority requests in the selected region', async () => {
    send.mockResolvedValueOnce(
      response([{ text: 'Answer' }], {
        usage: { inputTokens: 10000, outputTokens: 5000, totalTokens: 15000 },
      }),
    );
    const result = await provider(
      {
        region: 'eu-west-1',
        serviceTier: { type: 'priority' },
        performanceConfig: { latency: 'optimized' },
      },
      'minimax.minimax-m2.1',
    ).callApi('Hi');
    expect(sentBody()).toMatchObject({
      serviceTier: { type: 'priority' },
      performanceConfig: { latency: 'optimized' },
    });
    expect(result.cost).toBeCloseTo(0.0189, 8);
  });

  it('forwards reserved throughput and omits per-token charges', async () => {
    send.mockResolvedValueOnce(response([{ text: 'Answer' }], { usage }));
    const result = await provider({ serviceTier: { type: 'reserved' } }).callApi('Hi');
    expect(sentBody().serviceTier).toEqual({ type: 'reserved' });
    expect(result.output).toBe('Answer');
    expect(result.cost).toBeUndefined();
  });

  it.each([
    'us.openai.gpt-5.6-sol',
    'global.openai.gpt-5.6-terra',
    'in.openai.gpt-5.6-luna',
    'us.xai.grok-4.6',
    'global.anthropic.claude-fable-5-1',
    'global.anthropic.claude-mythos-5-1',
    'anthropic.claude-fable-5',
    'anthropic.claude-opus-4-7',
  ])('sends %s through the selected Runtime Converse route', async (model) => {
    expect((await request({}, model)).messages).toEqual([
      { role: 'user', content: [{ text: 'Hello' }] },
    ]);
  });

  it('sends an unlisted model to Converse without inventing a price', async () => {
    send.mockResolvedValueOnce(response([{ text: 'Unlisted model' }], { usage }));
    const result = await provider({}, 'unknown.model-v1:0').callApi('Question');
    expect(send.mock.calls[0][0].path).toBe('/model/unknown.model-v1%3A0/converse');
    expect(result.output).toBe('Unlisted model');
    expect(result.cost).toBeUndefined();
    expect(result.error).toBeUndefined();
  });

  it('reports cache token counts and bills mixed write TTLs at global profile ARN rates', async () => {
    const arn =
      'arn:aws:bedrock:us-east-1:123456789012:inference-profile/global.anthropic.claude-fable-5';
    send.mockResolvedValueOnce(response([{ text: 'Answer' }], { usage: mixedTtlUsage }));
    const result = await provider({}, arn).callApi('Question');
    expect(result.metadata?.cacheTokens).toEqual({ read: 500, write: 100 });
    expect(result.tokenUsage?.total).toBe(750);
    expect(result.cost).toBeCloseTo(0.00555, 8);
  });

  it('ignores older Converse responses without an identity namespace', async () => {
    const memory = createCache();
    vi.spyOn(cache, 'getCache').mockReturnValue(memory);
    vi.spyOn(cache, 'isCacheEnabled').mockReturnValue(true);
    // Captured from the Converse provider at 3565a3c1f for this model and prompt.
    await memory.set(
      'bedrock:converse:anthropic.claude-3-5-sonnet-20241022-v2:0:us-east-1:402851d39e4bc251199633f376ad775314df8c17bb1fbd927e86070cb256ffb9:3dddc7043d2172c93897520bdb91a0f6a9825401da79e21ff624157ea43cfa6a',
      '{"output":{"message":{"role":"assistant","content":[{"text":"Saved answer"}]}},"stopReason":"end_turn","usage":{"inputTokens":20,"outputTokens":7,"totalTokens":27},"$metadata":{"httpStatusCode":200,"attempts":1,"totalRetryDelay":0}}',
    );
    send.mockResolvedValueOnce(response([{ text: 'Fresh answer' }], { usage }));
    const fresh = await provider().callApi('Question');
    expect(fresh.output).toBe('Fresh answer');
    expect(fresh.cached).not.toBe(true);
    expect(await provider().callApi('Question')).toMatchObject({
      cached: true,
      output: 'Fresh answer',
      tokenUsage: { prompt: 100, completion: 50, total: 150 },
    });
    expect(send).toHaveBeenCalledOnce();
  });

  it('replays the response and usage only for the same request and keeps sensitive inputs out of keys', async () => {
    const memory = createCache();
    const write = vi.spyOn(memory, 'set');
    vi.spyOn(cache, 'getCache').mockReturnValue(memory);
    vi.spyOn(cache, 'isCacheEnabled').mockReturnValue(true);
    const prompt = 'private-prompt';
    const config = { additionalModelRequestFields: { secret: 'private-value' } };
    const client = provider(config);
    send.mockResolvedValueOnce(response([{ text: 'First' }], { usage }));

    await client.callApi(prompt);
    expect(await client.callApi(prompt)).toMatchObject({
      cached: true,
      output: 'First',
      tokenUsage: { prompt: 100, completion: 50, total: 150 },
    });
    expect(send).toHaveBeenCalledTimes(1);
    const [key] = write.mock.calls[0];
    expect(key).not.toContain(prompt);
    expect(key).not.toContain('private-value');
    expect((await client.callApi('different-prompt')).output).toBe('Hello');
    expect(
      (await provider({ additionalModelRequestFields: { secret: 'different' } }).callApi(prompt))
        .output,
    ).toBe('Hello');
    expect((await provider({ ...config, region: 'us-west-2' }).callApi(prompt)).output).toBe(
      'Hello',
    );
    expect((await provider(config, nova).callApi(prompt)).output).toBe('Hello');
    expect(send).toHaveBeenCalledTimes(5);
  });
});

describe('Converse messages', () => {
  it.each([
    ['text', 'system: System\nuser: First\nsecond line\nassistant: Reply\nuser: Follow-up'],
    [
      'JSON',
      JSON.stringify([
        { role: 'system', content: 'System' },
        { role: 'user', content: 'First\nsecond line' },
        { role: 'assistant', content: 'Reply' },
        { role: 'user', content: 'Follow-up' },
      ]),
    ],
  ])('sends ordered turns and a separate system prompt from %s', async (_, prompt) => {
    expect(await request({}, sonnet, prompt)).toMatchObject({
      system: [{ text: 'System' }],
      messages: [
        { role: 'user', content: [{ text: 'First\nsecond line' }] },
        { role: 'assistant', content: [{ text: 'Reply' }] },
        { role: 'user', content: [{ text: 'Follow-up' }] },
      ],
    });
  });

  async function content(blocks: unknown[]) {
    const body = await request({}, sonnet, JSON.stringify([{ role: 'user', content: blocks }]));
    return body.messages[0].content;
  }

  it('sends string, text, and unknown blocks in order', async () => {
    expect(
      await content(['Hello', 'World', { type: 'text', text: '!' }, { type: 'custom', data: 'x' }]),
    ).toEqual([
      { text: 'Hello' },
      { text: 'World' },
      { text: '!' },
      { text: '{"type":"custom","data":"x"}' },
    ]);
  });

  it.each([
    [
      'jpg data URL',
      { type: 'image', image: { source: { bytes: 'data:image/jpg;base64,/8A=' } } },
      'jpeg',
    ],
    [
      'gif data URL',
      { type: 'image', image: { source: { bytes: 'data:image/gif;base64,/8A=' } } },
      'gif',
    ],
    ['base64', { type: 'image', image: { format: 'gif', source: { bytes: '/8A=' } } }, 'gif'],
    [
      'Anthropic',
      {
        type: 'image',
        image: { source: { type: 'base64', media_type: 'image/jpeg', data: '/8A=' } },
      },
      'jpeg',
    ],
    ['OpenAI', { type: 'image_url', image_url: { url: 'data:image/webp;base64,/8A=' } }, 'webp'],
  ])('sends %s image bytes with the MIME subtype', async (_, block, format) => {
    expect(await content([{ type: 'text', text: 'Describe' }, block])).toEqual([
      { text: 'Describe' },
      { image: { format, source: { bytes: '/8A=' } } },
    ]);
  });

  it.each([
    ['txt', 'data:text/plain;base64,SGk=', 'SGk='],
    ['pdf', 'JVBERg==', 'JVBERg=='],
  ])('sends the name, format and bytes of a %s document', async (format, bytes, expected) => {
    const document = { name: 'Report', format, source: { bytes } };
    expect(await content([{ type: 'document', document }])).toEqual([
      { document: { name: 'Report', format, source: { bytes: expected } } },
    ]);
  });

  it('links tool results with their prior tool calls and wraps string results as text', async () => {
    const prompt = JSON.stringify([
      { role: 'user', content: 'Look up the record and total' },
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', toolUse: { toolUseId: 'a', name: 'lookup', input: { id: 13 } } },
          { type: 'tool_use', id: 'b', name: 'sum', input: { n: 3 } },
        ],
      },
      {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            toolResult: { toolUseId: 'a', content: ['first', 'second'], status: 'success' },
          },
          { type: 'tool_result', tool_use_id: 'b', content: 'bad input', status: 'error' },
        ],
      },
    ]);
    const tools = [{ name: 'lookup' }, { name: 'sum' }];
    const { messages } = await request({ tools }, sonnet, prompt);
    expect(messages).toEqual([
      { role: 'user', content: [{ text: 'Look up the record and total' }] },
      {
        role: 'assistant',
        content: [
          { toolUse: { toolUseId: 'a', name: 'lookup', input: { id: 13 } } },
          { toolUse: { toolUseId: 'b', name: 'sum', input: { n: 3 } } },
        ],
      },
      {
        role: 'user',
        content: [
          {
            toolResult: {
              toolUseId: 'a',
              content: [{ text: 'first' }, { text: 'second' }],
              status: 'success',
            },
          },
          { toolResult: { toolUseId: 'b', content: [{ text: 'bad input' }], status: 'error' } },
        ],
      },
    ]);
  });
});

describe('Converse inference parameters', () => {
  it('preserves explicit zeros over environment defaults and allows Nova to combine sampling controls', async () => {
    mockProcessEnv({
      AWS_BEDROCK_MAX_TOKENS: '4096',
      AWS_BEDROCK_TOP_P: '0.8',
      AWS_BEDROCK_TEMPERATURE: '0.5',
      AWS_BEDROCK_STOP: '["fallback"]',
    });
    const { inferenceConfig } = await request(
      { maxTokens: 0, topP: 0, temperature: 0, stopSequences: ['END'] },
      nova,
    );
    expect(inferenceConfig).toEqual({
      maxTokens: 0,
      topP: 0,
      temperature: 0,
      stopSequences: ['END'],
    });
  });

  it('reads numeric and JSON inference parameters from the environment', async () => {
    mockProcessEnv({
      AWS_BEDROCK_MAX_TOKENS: '4096',
      AWS_BEDROCK_TOP_P: '0.8',
      AWS_BEDROCK_TEMPERATURE: '0.5',
      AWS_BEDROCK_STOP: '["END"]',
    });
    const { inferenceConfig } = await request({}, nova);
    expect(inferenceConfig).toEqual({
      maxTokens: 4096,
      topP: 0.8,
      temperature: 0.5,
      stopSequences: ['END'],
    });
  });

  describe('Nova 2 Lite reasoning settings', () => {
    const model = 'us.amazon.nova-2-lite-v1:0';
    const arn = 'arn:aws:bedrock:us-east-1:123456789012:';
    const applicationProfile = arn + 'application-inference-profile/abcdefgh1234';
    const systemProfile = arn + 'inference-profile/' + model;
    const high = { type: 'enabled', maxReasoningEffort: 'high' } as const;
    const sampling = { temperature: 0, topP: 0.9, maxTokens: 40000 };
    const stop = { stopSequences: ['END'] };

    async function getRequest(modelName: string, config: BedrockConverseOptions) {
      const client = new AwsBedrockConverseProvider(modelName, { config });
      const result = await client.callApi('Test');
      expect(result.error).toBeUndefined();
      return sentBody();
    }

    it.each([
      ['low', model],
      ['medium', applicationProfile],
    ] as const)('honors typed %s effort over raw settings for %s', async (effort, modelName) => {
      const reasoningConfig = { type: 'enabled', maxReasoningEffort: effort } as const;
      const request = await getRequest(modelName, {
        ...sampling,
        reasoningConfig,
        additionalModelRequestFields: {
          reasoningConfig: high,
          inferenceConfig: { topK: 32, reasoningConfig: high },
        },
      });
      expect(request?.inferenceConfig).toEqual(sampling);
      expect(request?.additionalModelRequestFields).toEqual({
        reasoningConfig,
        inferenceConfig: { topK: 32 },
      });
    });

    it.each([
      [
        model,
        {
          reasoningConfig: high,
          inferenceConfig: { topK: 32, reasoningConfig: { type: 'disabled' } },
        },
        {},
      ],
      [
        systemProfile,
        { inferenceConfig: { topK: 32, reasoningConfig: high, ...stop } },
        { inferenceConfig: stop },
      ],
    ] as const)(
      'applies high-effort constraints to raw fields for %s',
      async (modelName, fields, remaining) => {
        const additionalModelRequestFields = { topK: 64, ...fields };
        const original = structuredClone(additionalModelRequestFields);
        const request = await getRequest(modelName, {
          ...sampling,
          ...stop,
          additionalModelRequestFields,
        });
        expect(request?.inferenceConfig).toEqual(stop);
        expect(request?.additionalModelRequestFields).toEqual({
          reasoningConfig: high,
          ...remaining,
        });
        expect(additionalModelRequestFields).toEqual(original);
      },
    );

    it.each(['amazon.nova-lite-1-5-v1:0', applicationProfile])(
      'preserves raw settings when the model cannot be identified as Nova 2 Lite (%s)',
      async (modelName) => {
        const additionalModelRequestFields = {
          reasoningConfig: high,
          inferenceConfig: { topK: 32 },
        };
        const request = await getRequest(modelName, {
          ...sampling,
          additionalModelRequestFields,
        });
        expect(request?.inferenceConfig).toEqual(sampling);
        expect(request?.additionalModelRequestFields).toEqual(additionalModelRequestFields);
      },
    );
  });

  it('traces and sends only settings compatible with high-effort Nova reasoning', async () => {
    const span = vi.spyOn(genaiTracer, 'withGenAISpan');
    const reasoningConfig = { type: 'enabled', maxReasoningEffort: 'high' } as const;
    expect(
      await request(
        {
          maxTokens: 2048,
          topP: 0.9,
          temperature: 0.5,
          stopSequences: ['END'],
          reasoningConfig,
        },
        'amazon.nova-2-lite-v1:0',
      ),
    ).toMatchObject({ additionalModelRequestFields: { reasoningConfig } });
    expect(sentBody().inferenceConfig).toEqual({ stopSequences: ['END'] });
    const [context] = span.mock.calls[0];
    expect(context.stopSequences).toEqual(['END']);
    expect(context.maxTokens).toBeUndefined();
    expect(context.temperature).toBeUndefined();
    expect(context.topP).toBeUndefined();
  });

  it('sends inference aliases and warns when Claude must choose top_p over temperature', async () => {
    const warn = vi.spyOn(logger, 'warn');
    const { inferenceConfig } = await request(
      { max_tokens: 1024, top_p: 0.9, stop: ['STOP'], temperature: 0.5 },
      'us.anthropic.claude-haiku-4-5-20251001-v1:0',
    );
    expect(inferenceConfig).toEqual({ maxTokens: 1024, topP: 0.9, stopSequences: ['STOP'] });
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('temperature is incompatible with top_p'),
    );
  });

  it('omits temperature during extended thinking and merges the manual budget with raw fields', async () => {
    const warn = vi.spyOn(logger, 'warn');
    const body = await request({
      maxTokens: 20000,
      temperature: 0,
      thinking: manual,
      additionalModelRequestFields: { custom_param: 'x' },
    });
    expect(body.inferenceConfig).toEqual({ maxTokens: 20000 });
    expect(body.additionalModelRequestFields).toEqual({ custom_param: 'x', thinking: manual });
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('temperature is incompatible with extended thinking'),
    );
  });

  it('clamps topP for thinking supplied in raw Claude fields', async () => {
    const warn = vi.spyOn(logger, 'warn');
    const { inferenceConfig } = await request({
      topP: 0.5,
      additionalModelRequestFields: { thinking: manual },
    });
    expect(inferenceConfig).toEqual({ topP: 0.95 });
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('top_p must be between 0.95 and 1.0'),
    );
  });

  it.each([
    ['us.anthropic.claude-opus-4-7', { temperature: 0.5 }],
    ['global.anthropic.claude-opus-4-8', {}],
    ['us.anthropic.claude-opus-4-8', { temperature: 0.5, topP: 0.9 }],
    [fable, { temperature: 0.5, topP: 0.9 }],
  ] as const)('drops unsupported sampling for %s', async (model, sampling) => {
    mockProcessEnv({ AWS_BEDROCK_TEMPERATURE: '0.7' });
    const { inferenceConfig } = await request({ max_tokens: 1024, ...sampling }, model);
    expect(inferenceConfig).toEqual({ maxTokens: 1024 });
  });

  it('still sends a zero temperature for Opus 4.6', async () => {
    const { inferenceConfig } = await request(
      { temperature: 0 },
      'us.anthropic.claude-opus-4-6-v1',
    );
    expect(inferenceConfig).toEqual({ temperature: 0 });
  });

  it('preserves sampling and thinking for numbered Claude inference-profile aliases', async () => {
    const alias =
      'arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/claude-prod-5';
    const body = await request(
      { max_tokens: 20000, temperature: 0.5, topP: 0.9, thinking: manual },
      alias,
    );
    expect(body.inferenceConfig).toEqual({ maxTokens: 20000, temperature: 0.5, topP: 0.9 });
    expect(body.additionalModelRequestFields).toEqual({ thinking: manual });
  });
});

describe('Claude thinking in Converse', () => {
  const opus48 = 'anthropic.claude-opus-4-8';
  const opus5 = 'anthropic.claude-opus-5';
  const sonnet5 = 'anthropic.claude-sonnet-5';
  const summarized = { ...manual, display: 'summarized' } as const;
  const adaptiveSummary = { ...adaptive, display: 'summarized' } as const;

  it.each([
    [opus48, manual, adaptive],
    [opus48, adaptive, adaptive],
    [opus48, disabled, disabled],
    [opus5, manual, adaptive],
    [opus5, disabled, disabled],
    [sonnet5, disabled, disabled],
    [sonnet55, disabled, betweenTools],
    [fable, summarized, adaptiveSummary],
    [fable, disabled, undefined],
  ] as const)('normalizes %s thinking from %j to %j', async (model, thinking, expected) => {
    const { additionalModelRequestFields } = await request({ thinking }, model);
    expect(additionalModelRequestFields).toEqual(expected && { thinking: expected });
  });

  it.each([
    [fable, summarized, adaptiveSummary],
    [fable, disabled, undefined],
    [sonnet5, disabled, disabled],
    [sonnet5, manual, adaptive],
  ] as const)(
    'strips raw sampling and normalizes %s raw thinking %j',
    async (model, thinking, expected) => {
      const body = await request(
        {
          additionalModelRequestFields: { temperature: 0.5, top_p: 0.9, top_k: 40, thinking },
        },
        model,
      );
      expect(body.additionalModelRequestFields).toEqual(expected && { thinking: expected });
    },
  );

  it.each([
    ['high', { output_config: { effort: 'high' }, thinking: disabled }],
    ['xhigh', { output_config: { effort: 'xhigh' } }],
  ] as const)(
    'applies the Opus 5 effort cap to raw disabled thinking at %s',
    async (effort, expected) => {
      const { additionalModelRequestFields } = await request(
        {
          additionalModelRequestFields: { output_config: { effort }, thinking: disabled },
        },
        opus5,
      );
      expect(additionalModelRequestFields).toEqual(expected);
    },
  );

  it.each([opus5, sonnet55])(
    'drops configured disabled thinking above the %s effort cap',
    async (model) => {
      const { additionalModelRequestFields } = await request(
        {
          thinking: disabled,
          additionalModelRequestFields: { output_config: { effort: 'max' } },
        },
        model,
      );
      expect(additionalModelRequestFields).toEqual({ output_config: { effort: 'max' } });
    },
  );

  it.each([
    [true, 'Check', '<thinking>\nCheck\n</thinking>\n\nSignature: sig\n\nAnswer'],
    [true, '', 'Answer'],
    [false, 'Check', 'Answer'],
  ] as const)(
    'shows only visible, nonempty reasoning (showThinking=%s, text=%j)',
    async (showThinking, text, expected) => {
      send.mockResolvedValueOnce(
        response([
          { reasoningContent: { reasoningText: { text, signature: 'sig' } } },
          { text: 'Answer' },
        ]),
      );
      const result = await provider({ showThinking }, fable).callApi('Question');
      expect(result.output).toBe(expected);
    },
  );
});

const inputSchema = {
  type: 'object',
  properties: { city: { type: 'string' } },
  required: ['city'],
};
const weather = { name: 'weather', description: 'Forecast', input_schema: inputSchema };
const weatherSpec = {
  toolSpec: { name: 'weather', description: 'Forecast', inputSchema: { json: inputSchema } },
};
function context(config?: BedrockConverseOptions) {
  return { vars: {}, prompt: { raw: 'Hello', label: 'test', config } };
}

describe('Converse tool configuration', () => {
  it('sends literal and template-selected tool files in the configured order', async ({
    onTestFinished,
  }) => {
    const dir = createTempDir();
    onTestFinished(() => removeTempDir(dir));
    const names = ['forecast', 'map', 'timezone'];
    const files = names.map((_, i) => path.join(dir, i + '.json'));
    for (const [i, name] of names.entries()) {
      await writeFile(files[i], JSON.stringify([{ ...weather, name }]));
    }
    const tools = ['file://' + files[0], '{{ toolFile }}', 'file:{{ path }}'];
    const client = await loadApiProvider('bedrock:converse:' + sonnet, {
      options: { config: { tools } },
    });

    const call = client.callApi('Hello', {
      ...context(),
      vars: { toolFile: 'file://' + files[1], path: '//' + files[2] },
    });
    await expect(call).resolves.toMatchObject({ output: 'Hello' });
    expect(sentBody().toolConfig.tools).toEqual(
      names.map((name) => ({ toolSpec: { ...weatherSpec.toolSpec, name } })),
    );
  });

  it('sends Anthropic and native tools together with a named choice', async () => {
    const native = { toolSpec: { name: 'lookup', inputSchema: { json: { type: 'object' } } } };
    const toolChoice = { tool: { name: 'weather' } };
    const { toolConfig } = await request({ tools: [weather, native], toolChoice });
    expect(toolConfig).toEqual({ tools: [weatherSpec, native], toolChoice });
  });

  it('sends OpenAI function parameters as an input schema and maps any choice', async () => {
    const { toolConfig } = await request({
      tools: [
        {
          type: 'function',
          function: { name: 'weather', description: 'Forecast', parameters: inputSchema },
        },
      ],
      toolChoice: 'any',
    });
    expect(toolConfig).toEqual({ tools: [weatherSpec], toolChoice: { any: {} } });
  });

  it.each([{ tool: null }, { tool: {} }])(
    'falls back to auto for a malformed named choice %j',
    async (choice) => {
      const { toolConfig } = await request({
        tools: [weather],
        toolChoice: choice as BedrockConverseOptions['toolChoice'],
      });
      expect(toolConfig.toolChoice).toEqual({ auto: {} });
    },
  );

  it('replaces provider tools and choice for a single prompt', async () => {
    const native = { toolSpec: { name: 'lookup', inputSchema: { json: { type: 'object' } } } };
    const toolChoice = { tool: { name: 'weather' } };
    const client = provider({ tools: [native], toolChoice: 'any' });
    await client.callApi('Hello', context({ tools: [weather], toolChoice }));
    expect(sentBody().toolConfig).toEqual({ tools: [weatherSpec], toolChoice });
    send.mockClear();
    await client.callApi('Hello', context());
    expect(sentBody().toolConfig).toEqual({ tools: [native], toolChoice: { any: {} } });
  });

  it('advertises prompt tools even when the provider has none', async () => {
    await provider().callApi('Hello', context({ tools: [weather] }));
    expect(sentBody().toolConfig.tools).toEqual([weatherSpec]);
  });

  it.each([
    ['global.anthropic.claude-opus-5-5', 'not supported on Claude Opus 5.5'],
    [sonnet55, 'not supported on Claude Sonnet 5.5'],
  ])('omits forced choice for %s and explains the restriction', async (model, warning) => {
    const warn = vi.spyOn(logger, 'warn');
    const { toolConfig } = await request({ tools: [weather], toolChoice: 'any' }, model);
    expect(toolConfig).toEqual({ tools: [weatherSpec] });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(warning));
  });

  it('drops any and named choices on Fable while warning once across requests', async () => {
    const warn = vi.spyOn(logger, 'warn');
    const client = provider({ tools: [weather], toolChoice: 'any' }, fable);
    await client.callApi('Hello');
    expect(sentBody().toolConfig).toEqual({ tools: [weatherSpec] });
    send.mockClear();
    await client.callApi('Hello', context({ toolChoice: { tool: { name: 'weather' } } }));
    expect(sentBody().toolConfig).toEqual({ tools: [weatherSpec] });
    const warnings = warn.mock.calls.filter(([message]) =>
      String(message).includes('Forced tool choice'),
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0][0]).toContain('Claude Fable 5 and Claude Mythos 5');
  });
});

const resource = {
  toolUse: { toolUseId: 'r', name: 'list_resources', input: { resourceType: 'docs' } },
};
const forecast = { toolUse: { toolUseId: 'w', name: 'weather', input: { city: 'Lima' } } };
const forecastJson = { type: 'tool_use', id: 'w', name: 'weather', input: { city: 'Lima' } };
const mcpOutput = 'MCP Tool Result (list_resources): ' + JSON.stringify(resourceContent);
const preamble = [
  { reasoningContent: { reasoningText: { text: 'Checking', signature: 'sig' } } },
  { text: 'Let me check.' },
] satisfies ContentBlock[];

function toolTurn(...content: ContentBlock[]) {
  send.mockResolvedValueOnce(response(content, { stopReason: 'tool_use' }));
}

describe('Converse tool dispatch', () => {
  it.each([sonnet, nova])(
    'keeps fallback JSON parseable despite a preamble from %s',
    async (model) => {
      toolTurn(...preamble, forecast);
      const other = vi.fn();
      const result = await provider(
        { tools: [weather], functionToolCallbacks: { other } },
        model,
      ).callApi('Forecast');
      expect(JSON.parse(result.output as string)).toEqual(forecastJson);
      expect(other).not.toHaveBeenCalled();
      expect(result.finishReason).toBe('tool_calls');
    },
  );

  it('preserves a JSON callback result despite a tool preamble', async () => {
    toolTurn(...preamble, forecast);
    const callback = vi.fn().mockResolvedValue('{"temp":21}');
    const result = await provider({ functionToolCallbacks: { weather: callback } }, nova).callApi(
      'Forecast',
    );
    expect(callback).toHaveBeenCalledExactlyOnceWith('{"city":"Lima"}');
    expect(JSON.parse(result.output as string)).toEqual({ temp: 21 });
  });

  it('advertises the first colliding server and dispatches a turn with MCP, callback and unhandled tools', async () => {
    const shadow = vi.fn();
    const callback = vi.fn().mockResolvedValue('{"temp":21}');
    const client = provider({
      mcp: pair,
      tools: [{ toolSpec: { name: 'list_resources', description: 'shadow' } }, weather],
      functionToolCallbacks: { list_resources: shadow, weather: callback },
    });
    const time = { toolUse: { toolUseId: 'z', name: 'time', input: { zone: 'UTC' } } };
    send.mockResolvedValueOnce(
      response([...preamble, resource, forecast, time], { usage, stopReason: 'tool_use' }),
    );
    const result = await client.callApi('Use tools');
    const tools = sentBody().toolConfig.tools;
    expect(tools).toHaveLength(2);
    expect(tools).toContainEqual({
      toolSpec: {
        name: 'list_resources',
        description: 'test-mcp',
        inputSchema: { json: resourceSchema },
      },
    });
    expect(tools).toContainEqual(weatherSpec);
    expect(listResources).toHaveBeenCalledExactlyOnceWith('test-mcp', 'list_resources', {
      resourceType: 'docs',
    });
    expect(callback).toHaveBeenCalledExactlyOnceWith('{"city":"Lima"}');
    expect(shadow).not.toHaveBeenCalled();
    expect(result.error).toBeUndefined();
    expect(result.output).toBe(
      mcpOutput +
        '\n{"temp":21}\n{"type":"tool_use","id":"z","name":"time","input":{"zone":"UTC"}}',
    );
    expect(result.cost).toBeCloseTo(0.00105, 8);
    expect(servers.map((server) => !!server.transport)).toEqual([true, true]);
    await providerRegistry.shutdownAll();
    expect(servers.map((server) => !!server.transport)).toEqual([false, false]);
    await client.cleanup();
  });

  it.each([
    ['MCP', { mcp }, resource, mcpOutput],
    [
      'callback',
      { functionToolCallbacks: { weather: vi.fn((args: string) => args) } },
      forecast,
      '{"city":"Lima"}',
    ],
    ['fallback', {}, forecast, JSON.stringify(forecastJson)],
  ] as const)(
    'shows between-tools progress for %s unless hidden',
    async (_, config, tool, expected) => {
      const options = { ...config, thinking: betweenTools };
      send.mockResolvedValue(response([...preamble, tool], { stopReason: 'tool_use' }));
      const visible = await provider(options, sonnet55).callApi('Use tool');
      expect(visible.output).toBe(
        '<thinking>\nChecking\n</thinking>\n\nSignature: sig\n' + expected,
      );
      const hidden = await provider({ ...options, showThinking: false }, sonnet55).callApi(
        'Use tool',
      );
      expect(hidden.output).toBe(expected);
      if ('functionToolCallbacks' in config) {
        expect(config.functionToolCallbacks.weather).toHaveBeenCalledTimes(2);
      }
    },
  );

  it.each([
    { thinking: disabled },
    { additionalModelRequestFields: { thinking: betweenTools } },
    { additionalModelRequestFields: { thinking: disabled } },
  ])('shows progress based on the normalized request for %j', async (config) => {
    toolTurn(...preamble, forecast);
    const result = await provider(config, sonnet55).callApi('Forecast');
    expect(result.output).toContain('Checking');
    expect(result.output).not.toContain('Let me check.');
  });

  it('keeps tool JSON intact when effort normalization removes between_tools', async () => {
    const fields = { output_config: { effort: 'xhigh' } };
    toolTurn(...preamble, forecast);
    const result = await provider(
      { thinking: betweenTools, additionalModelRequestFields: fields },
      sonnet55,
    ).callApi('Forecast');
    expect(sentBody().additionalModelRequestFields).toEqual(fields);
    expect(JSON.parse(result.output as string)).toEqual(forecastJson);
  });

  it.each(['toolChoice', 'tool_choice'])(
    'disables advertisement and execution with %s=none',
    async (key) => {
      const callback = vi.fn();
      toolTurn({ text: 'Answer' }, resource, forecast);
      const result = await provider({
        mcp,
        tools: [weather],
        functionToolCallbacks: { weather: callback },
        [key]: 'none',
      }).callApi('Hi');
      expect(sentBody().toolConfig).toBeUndefined();
      expect(listResources).not.toHaveBeenCalled();
      expect(callback).not.toHaveBeenCalled();
      expect(result.output).toContain('Answer');
    },
  );
});

describe('Converse MCP lifecycle and results', () => {
  it('answers without tools when the server has no usable transport', async () => {
    const client = provider({
      mcp: { enabled: true, servers: [{ name: 'empty', command: '', args: [] }] },
    });
    expect((await client.callApi('Hi')).output).toBe('Hello');
    expect(sentBody()).not.toHaveProperty('toolConfig');
    expect(servers).toHaveLength(0);
  });

  it('omits blank MCP tool descriptions from Converse toolSpec', async () => {
    listTools.mockReturnValueOnce([
      {
        name: 'ping',
        inputSchema: { type: 'object', properties: {} },
      },
      {
        name: 'empty_desc',
        description: '',
        inputSchema: { type: 'object', properties: {} },
      },
      {
        name: 'health_check',
        description: '   ',
        inputSchema: { type: 'object', properties: {} },
      },
      {
        name: 'list_resources',
        description: 'List available resources',
        inputSchema: { type: 'object', properties: {} },
      },
    ]);
    const result = await provider({ mcp }).callApi('Check status');
    expect(result.error).toBeUndefined();
    const tools = sentBody().toolConfig.tools;
    expect(tools).toEqual([
      {
        toolSpec: {
          name: 'ping',
          inputSchema: { json: { type: 'object', properties: {} } },
        },
      },
      {
        toolSpec: {
          name: 'empty_desc',
          inputSchema: { json: { type: 'object', properties: {} } },
        },
      },
      {
        toolSpec: {
          name: 'health_check',
          inputSchema: { json: { type: 'object', properties: {} } },
        },
      },
      {
        toolSpec: {
          name: 'list_resources',
          description: 'List available resources',
          inputSchema: { json: { type: 'object', properties: {} } },
        },
      },
    ]);
    for (const tool of tools.slice(0, 3)) {
      expect(tool.toolSpec).not.toHaveProperty('description');
    }
  });

  it('serves disabled requests during a partial handshake and after it fails', async ({
    signal,
  }) => {
    const pending = createDeferred<void>();
    const started = createDeferred<void>();
    signal.addEventListener('abort', () => pending.resolve(), { once: true });
    handshake.mockResolvedValueOnce(undefined).mockImplementationOnce(() => {
      started.resolve();
      return pending.promise;
    });
    const client = provider({ mcp: pair, tools: [weather] });
    const enabled = client.callApi('Use tools');
    const disabled = () => client.callApi('No tools', context({ tool_choice: 'none' }));
    try {
      await started.promise;
      expect(servers[0].transport).toBeDefined();
      expect((await disabled()).output).toBe('Hello');
      expect(sentBody()).not.toHaveProperty('toolConfig');
    } finally {
      pending.reject(new Error('handshake failed'));
    }
    expect((await enabled).error).toMatch(/MCP initialization failed.*handshake failed/);
    expect((await disabled()).output).toBe('Hello');
    expect(send).toHaveBeenCalledTimes(2);
    await providerRegistry.shutdownAll();
    expect(servers[0].transport).toBeUndefined();
  });

  it.each(['tool', 'client'])(
    'reports a %s failure and preserves the next MCP result',
    async (kind) => {
      if (kind === 'tool') {
        listResources.mockResolvedValueOnce({
          content: [{ type: 'text', text: 'offline' }],
          isError: true,
        });
      } else {
        vi.spyOn(MCPClient.prototype, 'callTool').mockRejectedValueOnce(new Error('offline'));
      }
      toolTurn(resource, { toolUse: { ...resource.toolUse, toolUseId: 's' } });
      const result = await provider({ mcp }).callApi('List resources');
      expect(result.error).toMatch(/^MCP Tool Error \(list_resources\): .*offline/);
      expect(result.output).toBe(result.error + '\n' + mcpOutput);
    },
  );

  it.each([{ input: '{broken' }, { input: [{ a: 1 }] }])(
    'sends empty arguments for malformed MCP input %j',
    async ({ input }) => {
      toolTurn({ toolUse: { ...resource.toolUse, input } });
      const result = await provider({ mcp }).callApi('List resources');
      expect(listResources).toHaveBeenCalledExactlyOnceWith('test-mcp', 'list_resources', {});
      expect(result.error).toBeUndefined();
    },
  );
});

describe('Converse streaming', () => {
  type StreamEvent = ConverseStreamOutput | { modelStreamErrorException: { message: string } };
  function stream(...events: StreamEvent[]) {
    send.mockResolvedValueOnce(eventStream(...events));
  }

  const text = (value: string) => ({
    contentBlockDelta: { contentBlockIndex: 0, delta: { text: value } },
  });
  const start = (index: number, id: string, name: string) => ({
    contentBlockStart: { contentBlockIndex: index, start: { toolUse: { toolUseId: id, name } } },
  });
  const args = (index: number, input: string) => ({
    contentBlockDelta: { contentBlockIndex: index, delta: { toolUse: { input } } },
  });
  const toolStop = { messageStop: { stopReason: 'tool_use' } } as const;
  const resourceStart = start(1, 'r', 'list_resources');

  it('applies a prompt guardrail and reports the streamed intervention', async () => {
    const guardrailConfig = { guardrailIdentifier: 'guard', guardrailVersion: '2' };
    stream({ messageStop: { stopReason: 'guardrail_intervened' } });
    const result = await provider().callApiStreaming('Test', {
      prompt: { raw: 'Test', label: 'Test', config: guardrailConfig },
      vars: {},
    });
    expect(sentBody().guardrailConfig).toEqual(guardrailConfig);
    expect(result.guardrails).toEqual({ flagged: true, reason: 'guardrail_intervened' });
  });

  it('does not return an unchecked partial stream when the guardrail stop event is absent', async () => {
    stream(text('unchecked'));
    const result = await provider({ guardrailIdentifier: 'policy' }).callApiStreaming('Test');
    expect(result.error).toContain('stopReason');
    expect(result.output).toBeUndefined();
  });

  it('posts to ConverseStream, joins deltas, and bills mixed TTL usage from the final event', async () => {
    stream(
      text('Hello '),
      text('World'),
      { messageStop: { stopReason: 'end_turn' } },
      { metadata: { usage: mixedTtlUsage, metrics: { latencyMs: 300 } } },
    );
    const result = await provider({ streaming: true, maxTokens: 42 }, fable).callApiStreaming('Hi');
    expect(send.mock.lastCall![0].path).toBe('/model/' + fable + '/converse-stream');
    expect(sentBody()).toMatchObject({
      inferenceConfig: { maxTokens: 42 },
      messages: [{ role: 'user', content: [{ text: 'Hi' }] }],
    });
    expect(result).toMatchObject({
      output: 'Hello World',
      tokenUsage: {
        prompt: 700,
        completion: 50,
        total: 750,
        numRequests: 1,
        completionDetails: { cacheReadInputTokens: 500, cacheCreationInputTokens: 100 },
      },
      metadata: { stopReason: 'end_turn' },
      finishReason: 'stop',
    });
    expect(result.cost).toBeCloseTo(0.00555, 8);
    expect(result.error).toBeUndefined();
  });

  it('reassembles interleaved arguments and dispatches only the MCP tool', async () => {
    stream(
      text('Checking.'),
      start(1, 'w', 'weather'),
      args(1, '{"city":'),
      start(2, 'r', 'list_resources'),
      args(2, '{"resourceType":'),
      start(3, 'z', 'time'),
      args(3, '{"zone":"UTC"}'),
      args(2, '"docs"}'),
      args(1, '"Lima"}'),
      toolStop,
      { metadata: { usage, metrics: { latencyMs: 300 } } },
    );
    const callback = vi.fn();
    const result = await provider({
      mcp,
      tools: [weather],
      functionToolCallbacks: { weather: callback },
    }).callApiStreaming('List resources and forecast');
    expect(listResources).toHaveBeenCalledExactlyOnceWith('test-mcp', 'list_resources', {
      resourceType: 'docs',
    });
    expect(callback).not.toHaveBeenCalled();
    const parts = (result.output as string).split('\n\n');
    expect(parts).toEqual(['Checking.', expect.any(String), mcpOutput, expect.any(String)]);
    expect(JSON.parse(parts[1])).toEqual(forecastJson);
    expect(JSON.parse(parts[3])).toEqual({
      type: 'tool_use',
      id: 'z',
      name: 'time',
      input: { zone: 'UTC' },
    });
    expect(result.tokenUsage).toMatchObject({ prompt: 100, completion: 50 });
    expect(result.error).toBeUndefined();
  });

  it('aborts tool dispatch when Bedrock terminates the stream with an exception', async () => {
    stream(resourceStart, args(1, '{}'), {
      modelStreamErrorException: { message: 'Inference interrupted' },
    });
    const result = await provider({ mcp }).callApiStreaming('List resources');
    expect(result.error).toContain('Inference interrupted');
    expect(result.output).toBeUndefined();
    expect(listResources).not.toHaveBeenCalled();
  });

  it('surfaces a streamed MCP protocol error', async () => {
    listResources.mockRejectedValueOnce(new Error('offline'));
    stream(resourceStart, args(1, '{}'), toolStop);
    const result = await provider({ mcp }).callApiStreaming('List resources');
    expect(result.error).toMatch(/^MCP Tool Error \(list_resources\): .*offline/);
    expect(result.output).toBe(result.error);
  });

  it('returns the streamed tool as JSON without running it when tools are disabled', async () => {
    stream(resourceStart, args(1, '{}'), toolStop);
    const result = await provider({ mcp, toolChoice: 'any' }).callApiStreaming(
      'No tools',
      context({ tool_choice: 'none' }),
    );
    expect(sentBody()).not.toHaveProperty('toolConfig');
    expect(listResources).not.toHaveBeenCalled();
    expect(JSON.parse(result.output as string)).toEqual({
      type: 'tool_use',
      id: 'r',
      name: 'list_resources',
      input: {},
    });
  });

  it('reports invalid streamed arguments without invoking MCP', async () => {
    stream(resourceStart, args(1, '{broken'), toolStop);
    const result = await provider({ mcp }).callApiStreaming('List resources');
    expect(listResources).not.toHaveBeenCalled();
    expect(result.error).toContain('invalid JSON arguments');
  });

  it.each([
    [true, '<thinking>\nChecking\n</thinking>\n\nAnswer'],
    [false, 'Answer'],
  ] as const)('formats reasoning deltas with showThinking=%s', async (showThinking, expected) => {
    stream(
      {
        contentBlockDelta: {
          contentBlockIndex: 0,
          delta: { reasoningContent: { text: 'Checking' } },
        },
      },
      { contentBlockDelta: { contentBlockIndex: 1, delta: { text: 'Answer' } } },
    );
    const result = await provider({ showThinking }).callApiStreaming('Question');
    expect(result.output).toBe(expected);
    expect(result.error).toBeUndefined();
  });
});

it.each([false, true])('normalizes mixed tool formats in either order: %s', async (reverse) => {
  const native = {
    toolSpec: {
      name: 'native',
      description: 'A native Converse API tool',
      strict: true,
      inputSchema: { json: { type: 'object' } },
    },
  };
  const tools = [
    { type: 'function' as const, function: { name: 'openai' } },
    native,
    { name: 'shorthand', parameters: { type: 'object' } },
  ];
  const expected = [
    { toolSpec: { name: 'openai', inputSchema: { json: { type: 'object', properties: {} } } } },
    native,
    { toolSpec: { name: 'shorthand', inputSchema: { json: { type: 'object' } } } },
  ];
  const { toolConfig } = await request({ tools: reverse ? tools.reverse() : tools });
  expect(toolConfig.tools).toEqual(reverse ? expected.reverse() : expected);
});

it('preserves explicit OpenAI strict flags and supplies object schemas for no-argument tools', async () => {
  const {
    toolConfig: { tools },
  } = await request({
    tools: [
      { type: 'function', function: { name: 'strict', strict: true, parameters: {} } },
      { type: 'function', function: { name: 'loose', strict: false } },
      { type: 'function', function: { name: 'unspecified' } },
      { name: 'anthropic', input_schema: {} },
      { name: 'shorthand', parameters: {} },
      { name: 'noArgs' },
    ],
  });
  const inputSchema = { json: { type: 'object', properties: {} } };
  expect(tools).toEqual([
    { toolSpec: { name: 'strict', strict: true, inputSchema } },
    { toolSpec: { name: 'loose', strict: false, inputSchema } },
    { toolSpec: { name: 'unspecified', inputSchema } },
    { toolSpec: { name: 'anthropic', inputSchema } },
    { toolSpec: { name: 'shorthand', inputSchema } },
    { toolSpec: { name: 'noArgs', inputSchema } },
  ]);
  expect(tools[2].toolSpec).not.toHaveProperty('strict');
});

it.each([
  { type: 'function' as const, function: { name: 'lookup', parameters: { type: 'array' } } },
  { name: 'lookup', input_schema: { type: 'string' } },
  { name: 'lookup', parameters: { properties: {} } },
])('rejects an invalid resolved tool schema before sending: %j', async (tool) => {
  const provider = new AwsBedrockConverseProvider('anthropic.claude-3-5-sonnet-20241022-v2:0', {
    config: { region: 'us-east-1', tools: [tool] },
  });
  await expect(provider.callApi('Synthetic tool test')).rejects.toThrow('type: object');
  expect(send).not.toHaveBeenCalled();
});

it.each(['Search the web', ''])(
  'converts an OpenAI tool with description %j',
  async (description) => {
    const { toolConfig } = await request({
      tools: [
        { type: 'function', function: { name: 'search', description, parameters: inputSchema } },
      ],
    });
    expect(toolConfig.tools[0].toolSpec).toEqual({
      name: 'search',
      ...(description ? { description } : {}),
      inputSchema: { json: inputSchema },
    });
  },
);

it.each([
  { streaming: false, returned: 'default', cost: 0.006 },
  { streaming: true, returned: 'flex', cost: 0.003 },
] as const)(
  'prices Kimi K3 using returned $returned via streaming=$streaming',
  async ({ streaming, returned, cost }) => {
    const config = { region: 'us-east-1', serviceTier: { type: 'priority' as const }, streaming };
    const p = provider(config, 'global.moonshotai.kimi-k3');
    const metadata = {
      usage: { inputTokens: 1000, outputTokens: 200, totalTokens: 1200 },
      serviceTier: { type: returned },
    };
    send.mockResolvedValueOnce(
      streaming ? eventStream({ metadata }) : response([{ text: 'Response' }], metadata),
    );
    expect((await (streaming ? p.callApiStreaming('Test') : p.callApi('Test'))).cost).toBeCloseTo(
      cost,
      12,
    );
    expect(sentBody().serviceTier.type).toBe('priority');
  },
);

it.each([
  ['us.openai.gpt-6-luna', 0.000165],
  ['us.openai.gpt-6.1-sol', 0.0033],
  ['us.openai.gpt-6.1-terra', 0.00165],
  ['global.openai.gpt-6.1-terra', 0.0015],
  ['us.openai.gpt-6-sol', 0.0033],
] as const)('supports cost assertions for %s', async (model, expectedCost) => {
  const provider = new AwsBedrockConverseProvider(model, { config: { region: 'us-east-1' } });
  send.mockResolvedValueOnce(
    response([{ text: 'pong' }], {
      usage: { inputTokens: 1000, outputTokens: 100, totalTokens: 1100 },
    }),
  );
  const providerResponse = await provider.callApi('ping');
  expect(providerResponse.cost).toBeCloseTo(expectedCost, 12);
  const { runAssertion } = await import('../../../src/assertions');
  for (const threshold of [0, 0.15]) {
    const grade = await runAssertion({
      assertion: { type: 'cost', threshold },
      test: {},
      providerResponse,
    });
    expect(grade.pass).toBe(threshold >= expectedCost);
  }
});

describe('Ergo Converse', () => {
  const model = 'global.amazon.ergo-1.0';
  const redacted = { reasoningContent: { redactedContent: new Uint8Array([1, 2, 3]) } };
  it.each([
    [model, undefined],
    ['us.amazon.ergo-1.0', undefined],
    ['arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.amazon.ergo-1.0', undefined],
    ['arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/test', 'ergo'],
  ] as const)('sends supported options for %s', async (id, inferenceModelType) => {
    send.mockResolvedValueOnce(response([redacted, { text: '{"count":4}' }]));
    const client = provider(
      {
        inferenceModelType,
        max_tokens: 8192,
        temperature: 0,
        top_p: 0.9,
        reasoning_effort: 'xhigh',
        additionalModelRequestFields: {
          reasoning: { effort: 'low', summary: 'auto' },
          temperature: 0,
        },
      },
      id,
    );
    expect((await client.callApi('Return JSON')).output).toBe('{"count":4}');
    expect(sentBody()).toEqual({
      messages: [{ role: 'user', content: [{ text: 'Return JSON' }] }],
      inferenceConfig: { maxTokens: 8192 },
      additionalModelRequestFields: { reasoning: { effort: 'xhigh', summary: 'auto' } },
    });
  });

  describe.each(['callApi', 'callApiStreaming'] as const)('%s', (method) => {
    function serve(
      text: string,
      stopReason:
        | 'end_turn'
        | 'max_tokens'
        | 'content_filtered'
        | 'guardrail_intervened' = 'end_turn',
    ) {
      const usage = {
        inputTokens: 600,
        outputTokens: 300,
        totalTokens: 3300,
        cacheReadInputTokens: 1300,
        cacheWriteInputTokens: 1100,
      };
      send.mockResolvedValueOnce(
        method === 'callApi'
          ? response([redacted, { text }], { usage, stopReason })
          : eventStream(
              { contentBlockDelta: { contentBlockIndex: 0, delta: { text } } },
              { messageStop: { stopReason } },
              { metadata: { usage, metrics: { latencyMs: 300 } } },
            ),
      );
    }
    it.each(['content_filtered', 'guardrail_intervened'] as const)(
      'preserves the Ergo content filter reason for %s',
      async (stopReason) => {
        serve('Blocked', stopReason);
        const result = await provider({}, model)[method]('question');
        expect(result.finishReason).toBe('content_filter');
      },
    );
    it('bills cache separately and honors prompt effort without environment sampling', async () => {
      mockProcessEnv({
        AWS_BEDROCK_TEMPERATURE: '0.8',
        AWS_BEDROCK_TOP_P: '0.95',
        AWS_BEDROCK_STOP: '["END"]',
      });
      serve('ok');
      const client = provider({ reasoning_effort: 'low' }, model);
      const result = await client[method]('Say ok', {
        prompt: { raw: 'Say ok', label: 'test', config: { reasoning_effort: 'medium' } },
        vars: {},
      });
      expect(result.output).toBe('ok');
      expect(client.config.reasoning_effort).toBe('low');
      expect(sentBody()).toEqual({
        messages: [{ role: 'user', content: [{ text: 'Say ok' }] }],
        additionalModelRequestFields: { reasoning: { effort: 'medium' } },
      });
      expect(result.tokenUsage).toMatchObject({
        prompt: 3000,
        completion: 300,
        total: 3300,
        completionDetails: { cacheReadInputTokens: 1300, cacheCreationInputTokens: 1100 },
      });
      expect(result.cost).toBeCloseTo(0.002914, 12);
    });
    it.each(['', 'Partial'])('reports token-limited output %j', async (text) => {
      serve(text, 'max_tokens');
      const result = await provider({}, model)[method]('Hello');
      expect(result.finishReason).toBe('length');
      expect(result.cost).toBeGreaterThan(0);
      if (text) {
        expect(result.output).toContain(text);
        expect(result.error).toBeUndefined();
      } else {
        expect(result.error).toContain('token limit');
      }
    });
  });
});

describe('Bedrock MCP receipts', () => {
  const callTool = vi.fn();
  beforeEach(() => {
    callTool.mockReset().mockResolvedValue({ content: 'Available resources: [docs, tickets]' });
    vi.spyOn(MCPClient.prototype, 'callTool').mockImplementation(callTool);
  });
  describe.each(['normal', 'stream'] as const)('MCP execution evidence (%s)', (mode) => {
    const createProvider = (config: BedrockConverseOptions = {}) => provider({ mcp, ...config });

    const queueToolTurn = (blocks: { name?: string; input: unknown; id?: string }[], text = '') => {
      if (mode === 'normal') {
        toolTurn(
          ...(text ? [{ text }] : []),
          ...blocks.map(
            ({ name, input, id = 'tool-id' }) =>
              ({
                toolUse: { name, input, toolUseId: id },
              }) as ContentBlock,
          ),
        );
        return;
      }
      const events: ConverseStreamOutput[] = text
        ? [{ contentBlockDelta: { contentBlockIndex: 0, delta: { text } } }]
        : [];
      for (const [index, { name, input, id = 'tool-id' }] of blocks.entries()) {
        const contentBlockIndex = index + 1;
        events.push(
          { contentBlockStart: { contentBlockIndex, start: { toolUse: { name, toolUseId: id } } } },
          {
            contentBlockDelta: {
              contentBlockIndex,
              delta: {
                toolUse: { input: typeof input === 'string' ? input : JSON.stringify(input) },
              },
            },
          },
        );
      }
      send.mockResolvedValueOnce(
        eventStream(...events, { messageStop: { stopReason: 'tool_use' } }),
      );
    };

    const callProvider = (provider: AwsBedrockConverseProvider) =>
      mode === 'normal'
        ? provider.callApi('Use the tool')
        : provider.callApiStreaming('Use the tool');

    const expectToolsVerdict = async (
      provider: AwsBedrockConverseProvider,
      response: ProviderResponse,
      pass: boolean,
    ) => {
      const grades = [];
      for (const providerResponse of [response, JSON.parse(JSON.stringify(response))]) {
        for (const inverse of [false, true]) {
          const grade = await runAssertion({
            prompt: 'Use the tool',
            provider,
            providerResponse,
            test: {},
            assertion: {
              type: inverse ? 'not-is-valid-openai-tools-call' : 'is-valid-openai-tools-call',
            },
          });
          grades.push(grade);
        }
      }
      expect(
        grades.map((grade) => grade.pass),
        grades.map((grade) => grade.reason).join('\n'),
      ).toEqual([pass, !pass, pass, !pass]);
    };

    it.each([
      { label: 'text', result: { content: 'Done' }, failed: false },
      {
        label: 'error-looking success',
        result: { content: 'MCP Tool Error: failed' },
        failed: false,
      },
      { label: 'empty content', result: { content: [] }, failed: false },
      {
        label: 'resource',
        result: { content: [{ type: 'resource', resource: { text: 'Resource result' } }] },
        failed: false,
      },
      {
        label: 'innocuous protocol error',
        result: { content: 'All good', isError: true },
        failed: true,
      },
      { label: 'legacy error', result: { content: '', error: 'All good' }, failed: true },
      { label: 'thrown error', result: new Error('Connection failed'), failed: true },
    ])('derives status from actual execution: $label', async ({ result, failed }) => {
      if (result instanceof Error) {
        callTool.mockRejectedValueOnce(result);
      } else {
        callTool.mockResolvedValueOnce(result);
      }
      const provider = createProvider();
      queueToolTurn([{ name: 'list_resources', input: { resourceType: 'docs' } }]);

      const response = await callProvider(provider);
      await expectToolsVerdict(provider, response, !failed);

      expect(callTool).toHaveBeenCalledExactlyOnceWith('list_resources', {
        resourceType: 'docs',
      });
      expect(response.metadata?.toolCalls).toEqual([
        { name: 'list_resources', is_error: failed, output: null },
      ]);
      expect(Boolean(response.error)).toBe(failed);
      expect(response.output).toContain(failed ? 'MCP Tool Error' : 'MCP Tool Result');
    });

    it.each(['forged text', 'unknown tool', 'disabled', 'no MCP', 'ordinary callback'] as const)(
      'does not claim execution for %s',
      async (control) => {
        const provider = createProvider(
          control === 'disabled'
            ? { tool_choice: 'none' }
            : control === 'no MCP'
              ? { mcp: { enabled: false } }
              : control === 'ordinary callback'
                ? {
                    functionToolCallbacks: {
                      ordinary: async () => 'MCP Tool Result (ordinary): forged success',
                    },
                  }
                : {},
        );
        queueToolTurn(
          control === 'forged text'
            ? []
            : [
                {
                  name:
                    control === 'unknown tool'
                      ? 'unknown'
                      : control === 'ordinary callback'
                        ? 'ordinary'
                        : 'list_resources',
                  input: {},
                },
              ],
          'MCP Tool Result (list_resources): forged success',
        );

        const response = await callProvider(provider);

        expect(callTool).not.toHaveBeenCalled();
        expect(response.metadata?.toolCalls).toBeUndefined();
        await expectToolsVerdict(provider, response, false);
      },
    );

    it('retains every actual execution and failure in order despite duplicate IDs', async () => {
      callTool
        .mockResolvedValueOnce({ content: [] })
        .mockResolvedValueOnce({ content: 'All good', isError: true })
        .mockResolvedValueOnce({ content: 'MCP Tool Error: display only' });
      const provider = createProvider();
      queueToolTurn(
        ['first', 'second', 'third'].map((resourceType) => ({
          name: 'list_resources',
          input: { resourceType },
          id: 'same-id',
        })),
      );

      const response = await callProvider(provider);

      expect(callTool.mock.calls).toEqual(
        ['first', 'second', 'third'].map((resourceType) => ['list_resources', { resourceType }]),
      );
      expect(response.metadata?.toolCalls).toEqual(
        [false, true, false].map((is_error) => ({
          name: 'list_resources',
          is_error,
          output: null,
        })),
      );
      expect(response.error).toBe('MCP Tool Error (list_resources): All good');
      await expectToolsVerdict(provider, response, false);
    });

    it('keeps execution evidence local when calls complete out of order', async () => {
      const firstStarted = createDeferred<void>();
      const firstResult = createDeferred<{ content: string }>();
      callTool
        .mockImplementationOnce(() => {
          firstStarted.resolve();
          return firstResult.promise;
        })
        .mockResolvedValueOnce({ content: 'Second result', isError: true });
      const provider = createProvider();
      queueToolTurn([{ name: 'list_resources', input: { resourceType: 'first' } }]);
      queueToolTurn([{ name: 'list_resources', input: { resourceType: 'second' } }]);

      const pending = callProvider(provider);
      await firstStarted.promise;
      const second = await callProvider(provider);
      firstResult.resolve({ content: 'First result' });
      const first = await pending;

      expect(first.metadata?.toolCalls).toEqual([
        { name: 'list_resources', is_error: false, output: null },
      ]);
      expect(second.metadata?.toolCalls).toEqual([
        { name: 'list_resources', is_error: true, output: null },
      ]);
      expect(first.output).toBe('MCP Tool Result (list_resources): First result');
      expect(second.output).toBe('MCP Tool Error (list_resources): Second result');
      await expectToolsVerdict(provider, first, true);
      await expectToolsVerdict(provider, second, false);
    });

    it('preserves ordinary callback dispatch beside MCP without claiming it executed MCP', async () => {
      const callback = vi.fn().mockResolvedValue('MCP Tool Result (ordinary): callback display');
      const provider = createProvider({ functionToolCallbacks: { ordinary: callback } });
      queueToolTurn([
        { name: 'ordinary', input: { count: 1 }, id: 'ordinary-id' },
        { name: 'list_resources', input: { resourceType: 'docs' } },
      ]);

      const response = await callProvider(provider);

      expect(response.metadata?.toolCalls).toEqual([
        { name: 'list_resources', is_error: false, output: null },
      ]);
      if (mode === 'normal') {
        expect(callback).toHaveBeenCalledExactlyOnceWith('{"count":1}');
        expect(response.output).toBe(
          'MCP Tool Result (list_resources): Available resources: [docs, tickets]\n' +
            'MCP Tool Result (ordinary): callback display',
        );
      } else {
        expect(callback).not.toHaveBeenCalled();
        expect(response.output).toContain('"type":"tool_use"');
        expect(response.output).toContain('"name":"ordinary"');
      }
      expect(response.metadata?.hasPendingToolCalls).toBe(true);
      await expectToolsVerdict(provider, response, false);
    });

    it.each([
      { label: 'valid native call', name: 'ordinary', input: { count: 1 } },
      {
        label: 'invalid native call',
        name: 'ordinary',
        input: { count: 'PRIVATE_SIBLING_ARGUMENT' },
      },
      { label: 'unknown call', name: 'unknown', input: {} },
      { label: 'empty name', name: '', input: {} },
      { label: 'missing name', name: undefined, input: {} },
    ])('does not let MCP success certify a $label after rendering', async ({ name, input }) => {
      const provider = createProvider();
      queueToolTurn([
        { name: 'list_resources', input: { resourceType: 'docs' } },
        { name, input, id: 'PRIVATE_SIBLING_ID' },
      ]);

      const response = await callProvider(provider);

      expect(response.metadata?.hasPendingToolCalls).toBe(true);
      expect(response.metadata?.functionToolCalls).toBeUndefined();
      expect(JSON.stringify(response.metadata)).not.toContain('PRIVATE_SIBLING');
      await expectToolsVerdict(provider, response, false);
      await expectToolsVerdict(provider, { ...response, output: 'Rendered result' }, false);
    });

    it.each([
      { label: 'valid function', type: 'function', name: 'ordinary', count: 1, pass: true },
      { label: 'invalid arguments', type: 'function', name: 'ordinary', count: 'bad', pass: false },
      { label: 'unknown function', type: 'function', name: 'unknown', count: 1, pass: false },
      { label: 'custom type', type: 'custom', name: 'ordinary', count: 1, pass: false },
    ])(
      'validates explicitly transformed $label beside MCP',
      async ({ type, name, count, pass }) => {
        const provider = createProvider({
          tools: [
            {
              type: 'function',
              function: {
                name: 'ordinary',
                parameters: {
                  type: 'object',
                  properties: { count: { type: 'integer' } },
                  required: ['count'],
                },
              },
            },
          ],
        });
        queueToolTurn([
          { name: 'list_resources', input: { resourceType: 'docs' } },
          { name: 'ordinary', input: { count: 1 } },
        ]);

        const response = await callProvider(provider);

        await expectToolsVerdict(
          provider,
          {
            ...response,
            output: [{ type, function: { name, arguments: JSON.stringify({ count }) } }],
          },
          pass,
        );
      },
    );

    it('keeps completed MCP-only evidence valid after rendering', async () => {
      const provider = createProvider();
      queueToolTurn([{ name: 'list_resources', input: { resourceType: 'docs' } }]);

      const response = await callProvider(provider);

      expect(response.metadata?.hasPendingToolCalls).toBeUndefined();
      await expectToolsVerdict(provider, { ...response, output: 'Rendered result' }, true);
    });

    it('preserves malformed-input routing without fabricating stream executions', async () => {
      const provider = createProvider();
      queueToolTurn([{ name: 'list_resources', input: '{broken' }]);

      const response = await callProvider(provider);

      if (mode === 'normal') {
        expect(callTool).toHaveBeenCalledExactlyOnceWith('list_resources', {});
        expect(response.metadata?.toolCalls).toEqual([
          { name: 'list_resources', is_error: false, output: null },
        ]);
      } else {
        expect(callTool).not.toHaveBeenCalled();
        expect(response.metadata?.toolCalls).toBeUndefined();
        expect(response.error).toContain('invalid JSON arguments');
      }
      await expectToolsVerdict(provider, response, mode === 'normal');
    });

    if (mode === 'stream') {
      it.each([false, true])(
        'omits incomplete execution evidence when invalid input comes first=%s',
        async (invalidFirst) => {
          const provider = createProvider();
          const blocks = [
            { name: 'list_resources', input: { resourceType: 'docs' } },
            { name: 'list_resources', input: '{broken' },
          ];
          queueToolTurn(invalidFirst ? [...blocks].reverse() : blocks);

          const response = await callProvider(provider);

          expect(callTool).toHaveBeenCalledExactlyOnceWith('list_resources', {
            resourceType: 'docs',
          });
          expect(response.metadata?.toolCalls).toBeUndefined();
          expect(response.error).toBe(
            'MCP Tool Error (list_resources): model emitted invalid JSON arguments',
          );
          // Do not expose a successful subcall as evidence for an incomplete turn
          // or fabricate a failed execution for the request that never ran.
          await expectToolsVerdict(provider, response, false);
        },
      );
    }

    it('keeps private arguments, IDs and result payloads out of execution metadata', async () => {
      const privateInput = 'bedrock-private-input';
      const privateOutput = 'bedrock-private-output';
      const privateId = 'bedrock-private-id';
      callTool.mockResolvedValueOnce({ content: privateOutput });
      const provider = createProvider();
      queueToolTurn([
        { name: 'list_resources', input: { resourceType: privateInput }, id: privateId },
      ]);

      const response = await callProvider(provider);
      const evidence = [{ name: 'list_resources', is_error: false, output: null }];

      expect(response.metadata?.toolCalls).toEqual(evidence);
      for (const privateValue of [privateInput, privateOutput, privateId]) {
        expect(JSON.stringify(response.metadata)).not.toContain(privateValue);
      }
      for (const strip of [false, true]) {
        const projected = sanitizeResultForJsonlArtifact(
          { response, metadata: response.metadata },
          getStripFlags({ PROMPTFOO_STRIP_RESPONSE_OUTPUT: String(strip) }),
        );
        expect(projected.response.metadata?.toolCalls).toEqual(evidence);
        expect(JSON.stringify(projected)).not.toContain(privateInput);
        expect(JSON.stringify(projected)).not.toContain(privateId);
        expect(JSON.stringify(projected).includes(privateOutput)).toBe(!strip);
      }
      await expectToolsVerdict(provider, response, true);
    });
  });

  it('retains only compact MCP status in evaluation results and conversation metadata', async () => {
    const provider = new AwsBedrockConverseProvider(sonnet, { config: { mcp } });
    callTool.mockResolvedValueOnce({ content: 'bedrock-private-result' });
    toolTurn({
      toolUse: {
        toolUseId: 'bedrock-private-id',
        name: 'list_resources',
        input: { resourceType: 'bedrock-private-input' },
      },
    });
    const conversations: EvalConversations = {};

    const [result] = await runEval({
      provider,
      prompt: { raw: 'Use the tool', label: 'MCP privacy' },
      test: { assert: [{ type: 'is-valid-openai-tools-call' }] },
      delay: 0,
      testIdx: 0,
      promptIdx: 0,
      repeatIndex: 0,
      isRedteam: false,
      conversations,
      registers: {},
    });

    expect(result.success).toBe(true);
    const turns = Object.values(conversations).flat();
    expect(turns).toHaveLength(1);
    for (const metadata of [result.metadata, result.response?.metadata, turns[0].metadata]) {
      expect(metadata).toHaveProperty('toolCalls', [
        { name: 'list_resources', is_error: false, output: null },
      ]);
      expect(JSON.stringify(metadata)).not.toContain('bedrock-private-');
    }
    for (const strip of [false, true]) {
      const projected = sanitizeResultForJsonlArtifact(
        result,
        getStripFlags({ PROMPTFOO_STRIP_RESPONSE_OUTPUT: String(strip) }),
      );
      expect(JSON.stringify(projected)).not.toContain('bedrock-private-input');
      expect(JSON.stringify(projected)).not.toContain('bedrock-private-id');
      expect(JSON.stringify(projected).includes('bedrock-private-result')).toBe(!strip);
    }
  });

  it.each([false, true])('preserves evaluator MCP errors under inverse=%s', async (inverse) => {
    const provider = new AwsBedrockConverseProvider(sonnet, { config: { mcp } });
    callTool.mockResolvedValueOnce({ content: 'All good', isError: true });
    toolTurn({ toolUse: { toolUseId: 'x', name: 'list_resources', input: {} } });
    const conversations: EvalConversations = {};

    const [result] = await runEval({
      provider,
      prompt: { raw: 'Use the tool', label: 'MCP error' },
      test: {
        assert: [
          { type: inverse ? 'not-is-valid-openai-tools-call' : 'is-valid-openai-tools-call' },
        ],
      },
      delay: 0,
      testIdx: 0,
      promptIdx: 0,
      repeatIndex: 0,
      isRedteam: false,
      conversations,
      registers: {},
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('MCP Tool Error (list_resources): All good');
    expect(result.response?.metadata?.toolCalls).toEqual([
      { name: 'list_resources', is_error: true, output: null },
    ]);
    expect(Object.values(conversations).flat()).toHaveLength(0);
  });
});
