import { devNull } from 'node:os';

import { NodeHttpHandler } from '@smithy/node-http-handler';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadApiProvider } from '../../../src/providers';
import { AwsBedrockAgentsProvider } from '../../../src/providers/bedrock/agents';
import { AwsBedrockEmbeddingProvider } from '../../../src/providers/bedrock/index';
import { AwsBedrockKnowledgeBaseProvider } from '../../../src/providers/bedrock/knowledgeBase';
import { NovaReelVideoProvider } from '../../../src/providers/bedrock/nova-reel';
import telemetry from '../../../src/telemetry';
import { mockProcessEnv } from '../../util/utils';
import { mockHttp } from '../mockHttp';

const http = mockHttp('AWS_');

afterEach(() => vi.restoreAllMocks());
beforeEach(() => {
  vi.spyOn(telemetry, 'record').mockImplementation(() => {});
  http.mockImplementation(async () =>
    Response.json({
      output: [
        {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'responses' }],
        },
      ],
      choices: [{ message: { content: 'chat' } }],
      content: [{ type: 'text', text: 'message' }],
      usage: { input_tokens: 1, output_tokens: 1 },
    }),
  );
  return mockProcessEnv(
    {
      AWS_ACCESS_KEY_ID: 'key',
      AWS_SECRET_ACCESS_KEY: 'secret',
      AWS_EC2_METADATA_DISABLED: 'true',
      AWS_CONFIG_FILE: devNull,
      AWS_SHARED_CREDENTIALS_FILE: devNull,
    },
    { clearPrefixes: ['AWS_'] },
  );
});

function load(route: string, config: Record<string, unknown> = {}) {
  return loadApiProvider('bedrock:' + route, { options: { config } });
}

const grok = 'xai.grok-4.3';
const fable = 'anthropic.claude-fable-5';
const mythos = 'anthropic.claude-mythos-5';
const preview = 'anthropic.claude-mythos-preview';
const profiles = [
  'global.anthropic.claude-fable-5-1',
  'us.anthropic.claude-fable-5-1',
  'global.anthropic.claude-mythos-5-1',
  'global.anthropic.claude-fable-5-2',
  'us.anthropic.claude-fable-5-2',
  'global.anthropic.claude-mythos-5-2',
  'us.anthropic.claude-mythos-5-2',
  'us.anthropic.claude-mythos-5-1',
];
const opus = ['anthropic.claude-opus-4-7', 'anthropic.claude-opus-4-8', 'anthropic.claude-opus-5'];
const retired = 'anthropic.claude-3-5-haiku-20241022-v1:0';

async function post(route: string, region?: string) {
  const provider = await load(route, { region, apiKey: 'key' });
  expect(provider.id()).toBe('bedrock:' + route);
  const result = await provider.callApi('Hello');
  expect(http).toHaveBeenCalledOnce();
  const req = http.mock.calls[0][0];
  expect(req.method).toBe('POST');
  return { url: req.url, model: (await req.json()).model, output: result.output };
}

describe('Bedrock Mantle routes', () => {
  it.each([
    ['zai.glm-4.6', 'us-west-2', 'https://bedrock-mantle.us-west-2.api.aws/v1'],
    [grok, undefined, 'https://bedrock-mantle.us-west-2.api.aws/openai/v1'],
    ['openai.gpt-oss-20b-1:0', 'us-west-2', 'https://bedrock-mantle.us-west-2.api.aws/v1'],
    [
      'openai.gpt-5.6-cyber',
      'us-gov-east-1',
      'https://bedrock-mantle.us-gov-east-1.api.aws/openai/v1',
    ],
    ...['sol', 'terra', 'luna'].map((tier): [string, string, string] => [
      'openai.gpt-5.6-' + tier,
      'us-east-1',
      'https://bedrock-mantle.us-east-1.api.aws/openai/v1',
    ]),
  ])('honors explicit Mantle Chat for %s', async (model, region, endpoint) => {
    expect(await post('mantle:' + model, region)).toEqual({
      url: endpoint + '/chat/completions',
      model,
      output: 'chat',
    });
  });

  it.each([
    'converse:us.xai.grok-4.3',
    'mantle:us.xai.grok-4.3',
    'mantle:us.xai.grok-4.6',
    'mantle:global.xai.grok-4.6',
    'converse:eu.xai.grok-4.6',
  ])('rejects the unsupported Grok profile %s', async (route) => {
    await expect(load(route)).rejects.toThrow(
      /is not a valid Grok mantle id.*Use the bare "bedrock:xai\.grok-4\./,
    );
  });

  it.each([
    'us.openai.gpt-5.5',
    'eu.openai.gpt-5.4',
    'global.openai.gpt-5.4',
    'global.openai.gpt-5.5',
  ])('recommends a bare Responses ID for %s', async (model) => {
    const provider = await load(model);
    await expect(provider.callApi('Question')).rejects.toThrow(
      'bedrock:' + model.slice(model.indexOf('.') + 1),
    );
  });

  it.each(['us.openai.gpt-5.6-sol', 'global.openai.gpt-5.6-terra', 'in.openai.gpt-5.6-luna'])(
    'requires explicit Converse for profile %s',
    async (model) => {
      const invoke = await load(model);
      await expect(invoke.callApi('Question')).rejects.toThrow('bedrock:converse:' + model);
    },
  );
});

describe('Bedrock Anthropic Messages', () => {
  it('uses the configured region for bare Haiku 4.5', async () => {
    const model = 'anthropic.claude-haiku-4-5';
    expect(await post(model, 'eu-west-1')).toEqual({
      url: 'https://bedrock-mantle.eu-west-1.api.aws/anthropic/v1/messages',
      model,
      output: 'message',
    });
  });

  it.each([
    mythos,
    preview,
    ...[fable, mythos, preview, ...opus].map((model) => 'messages:' + model),
  ])('uses Mantle Messages for %s', async (route) => {
    expect(await post(route, 'us-east-1')).toEqual({
      url: 'https://bedrock-mantle.us-east-1.api.aws/anthropic/v1/messages',
      model: route.replace(/^messages:/, ''),
      output: 'message',
    });
  });

  it.each([
    ...profiles,
    'ca.anthropic.claude-haiku-5-5',
    'eu.anthropic.claude-opus-4-8',
    'in.anthropic.claude-haiku-4-5-20251001-v1:0',
  ])('uses Runtime Messages for %s', async (model) => {
    expect(await post('messages:' + model, 'us-east-1')).toEqual({
      url: 'https://bedrock-runtime.us-east-1.amazonaws.com/anthropic/v1/messages',
      model,
      output: 'message',
    });
  });

  it.each([
    ['messages:' + mythos + '-1', /Check the AWS model card/],
    ['messages:' + mythos + '-2', /Check the AWS model card/],
    ['messages:' + fable + '-2', /Check the AWS model card/],
    ['messages:ca.anthropic.claude-opus-5', /not supported by the Anthropic Messages provider/],
    ['converse:' + mythos, /Anthropic Messages API/],
    ['completion:' + mythos, /Anthropic Messages API/],
    ['us.' + mythos, /does not support geo or global inference IDs/],
    ['global.' + mythos, /does not support geo or global inference IDs/],
    ['converse:global.' + mythos, /does not support geo or global inference IDs/],
    ['completion:us.' + mythos, /does not support geo or global inference IDs/],
    ['messages:anthropic.claude-sonnet-4-6', /not supported by the Anthropic Messages provider/],
  ] as const)('explains the unsupported Messages route %s', async (route, error) => {
    await expect(load(route)).rejects.toThrow(error);
  });
});

describe('Bedrock model validation and qualified subtypes', () => {
  it.each([
    'converse:' + retired,
    'converse:us.' + retired,
    'kb:eu.' + retired,
    'knowledge-base:eu.' + retired,
  ])('rejects retired %s', async (route) => {
    await expect(load(route)).rejects.toThrow(/Unknown Amazon Bedrock model/);
  });

  it.each(['kb', 'knowledge-base'])('validates the effective model ARN for %s', async (route) => {
    const prefix = 'arn:aws:bedrock:us-east-1::foundation-model/';
    const active = prefix + 'amazon.nova-lite-v1:0';
    const withdrawn = prefix + 'anthropic.claude-3-opus-20240229-v1:0';
    const kb = { knowledgeBaseId: 'kb-123' };
    await expect(
      load(route + ':eu.' + retired, { ...kb, modelArn: active }),
    ).resolves.toHaveProperty('kbConfig.modelArn', active);
    await expect(load(route + ':default', { ...kb, modelArn: withdrawn })).rejects.toThrow(
      'Unknown Amazon Bedrock model: ' + withdrawn,
    );
  });

  it.each(['toString', '__proto__'])(
    'rejects the invalid %s route before a Responses request',
    async (subtype) => {
      const provider = await load(subtype + ':openai.gpt-5.5', { apiKey: 'key' });
      await expect(provider.callApi('Question')).rejects.toThrow(
        'InvokeModel adapter does not support',
      );
      expect(http).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['kb:openai.gpt-5.5', AwsBedrockKnowledgeBaseProvider],
    ['knowledge-base:openai.gpt-5.5', AwsBedrockKnowledgeBaseProvider],
    ['embeddings:openai.gpt-5.5', AwsBedrockEmbeddingProvider],
    ['embedding:openai.embed-foo', AwsBedrockEmbeddingProvider],
    ['agents:my-openai.agent', AwsBedrockAgentsProvider],
    ['agents:xai.grok-4.3', AwsBedrockAgentsProvider],
  ] as const)(
    'respects the subtype of %s for a model from another family',
    async (route, adapter) => {
      expect(await load(route, { knowledgeBaseId: 'KB123', region: 'us-east-2' })).toBeInstanceOf(
        adapter,
      );
    },
  );

  it.each([
    ['amazon.nova-reel-v1:0', 'amazon.nova-reel-v1:0'],
    ['amazon.nova-reel-v1:1', 'amazon.nova-reel-v1:1'],
    ['video:amazon.nova-reel-v1:1', 'amazon.nova-reel-v1:1'],
    ['video:amazon.nova-reel-v1:0', 'amazon.nova-reel-v1:0'],
  ])('preserves the selected Reel ID for %s', async (route, model) => {
    const provider = await load(route);
    expect(provider).toBeInstanceOf(NovaReelVideoProvider);
    expect(provider).toHaveProperty('modelName', model);
  });
});

const invoke = profiles;
it('requires the supported profile when invoking bare Mythos 5.1', async () => {
  const p = await load('anthropic.claude-mythos-5-1', { region: 'us-east-1' });
  await expect(p.callApi('Hello')).rejects.toThrow(/bedrock:us.anthropic.claude-mythos-5-1/);
});

const converse = [
  'us.anthropic.claude-sonnet-4-6',
  ...profiles.filter((model) => model.startsWith('global.')),
];
it.each([
  ...invoke.map((model) => ({ operation: 'invoke', route: model, model })),
  ...converse.map((model) => ({ operation: 'converse', route: 'converse:' + model, model })),
])(
  'routes $route to Runtime $operation with the selected model',
  async ({ operation, route, model }) => {
    const reply =
      operation === 'invoke'
        ? {
            content: [{ type: 'text', text: 'Runtime' }],
            usage: { input_tokens: 1, output_tokens: 1 },
          }
        : { output: { message: { role: 'assistant', content: [{ text: 'Runtime' }] } } };
    const send = vi.spyOn(NodeHttpHandler.prototype, 'handle').mockResolvedValue({
      response: {
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: Buffer.from(JSON.stringify(reply)),
      },
    });
    const p = await load(route, { region: 'us-east-1' });
    expect((await p.callApi('Hello')).output).toBe('Runtime');
    expect(send.mock.lastCall![0]).toMatchObject({
      hostname: 'bedrock-runtime.us-east-1.amazonaws.com',
      path: '/model/' + model + '/' + operation,
    });
  },
);

it.each([
  [
    'anthropic.claude-opus-5',
    'ap-northeast-2',
    'https://bedrock-runtime.ap-northeast-2.amazonaws.com/anthropic',
  ],
  [
    'anthropic.claude-sonnet-5',
    'ap-southeast-1',
    'https://bedrock-runtime.ap-southeast-1.amazonaws.com/anthropic',
  ],
  [
    'anthropic.claude-opus-5-5',
    'eu-west-2',
    'https://bedrock-runtime.eu-west-2.amazonaws.com/anthropic',
  ],
  ['anthropic.claude-haiku-4-5', 'us-east-1', 'https://bedrock-mantle.us-east-1.api.aws/anthropic'],
])('routes the bare Messages model %s in %s', async (model, region, expectedUrl) => {
  expect(await post('messages:' + model, region)).toEqual({
    url: expectedUrl + '/v1/messages',
    model,
    output: 'message',
  });
});

it.each([
  ['openai.gpt-6.3-astra', 'us-east-1'],
  ['openai.gpt-6.2-astra', 'us-east-1'],
  ['responses:openai.gpt-6.2-sol', 'us-east-1'],
  ['openai.gpt-5.6-sol', 'us-east-2'],
  ['openai.gpt-5.6-terra', 'us-west-2'],
  ['openai.gpt-5.6-luna', 'us-east-1'],
  ['openai.gpt-5.6-cyber', 'us-gov-east-1'],
  ['openai.gpt-5.5', 'us-east-2'],
  ['openai.gpt-5.4', 'us-west-2'],
])('routes frontier id %s to the OpenAI Responses provider', async (id, region) => {
  expect(await post(id, region)).toEqual({
    url: 'https://bedrock-mantle.' + region + '.api.aws/openai/v1/responses',
    model: id.replace(/^responses:/, ''),
    output: 'responses',
  });
});

it('requires an explicit video model after retirement of the Nova Reel default', async () => {
  await expect(load('video')).rejects.toThrow(/Amazon Nova Reel, has reached end of life/);
});
