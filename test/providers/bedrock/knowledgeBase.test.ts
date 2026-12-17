import { devNull } from 'node:os';

import { NodeHttp2Handler, NodeHttpHandler } from '@smithy/node-http-handler';
import { afterEach, aroundEach, beforeEach, expect, it, vi } from 'vitest';
import { getCache, withCacheEnabled } from '../../../src/cache';
import logger from '../../../src/logger';
import { AwsBedrockKnowledgeBaseProvider } from '../../../src/providers/bedrock/knowledgeBase';
import { mockProcessEnv } from '../../util/utils';
import { withCompletedCache } from '../openai/shared';

const model = 'us.amazon.nova-lite-v1:0';
const knowledgeBaseId = 'KB12345678';
const config = { knowledgeBaseId, region: 'us-west-2' };
const question = 'Question';
const output = 'PRIVATE answer';
const citations = [
  {
    retrievedReferences: [
      {
        content: { text: 'PRIVATE source' },
        location: { type: 'S3', s3Location: { uri: 's3://bucket/doc' } },
      },
    ],
  },
];
const send = vi.fn<NodeHttpHandler['handle']>();
const request = () => send.mock.calls[0][0];
const body = () => JSON.parse(String(request().body));
const settings = () => body().retrieveAndGenerateConfiguration.knowledgeBaseConfiguration;
type Options = Partial<AwsBedrockKnowledgeBaseProvider['kbConfig']>;
const provider = (options: Options = {}, route = model) =>
  new AwsBedrockKnowledgeBaseProvider(route, { config: { ...config, ...options } });

aroundEach(withCompletedCache);
beforeEach(() => {
  vi.spyOn(NodeHttpHandler.prototype, 'handle').mockImplementation(send);
  vi.spyOn(NodeHttp2Handler.prototype, 'handle').mockImplementation(send);
  send.mockReset().mockResolvedValue({
    response: {
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify({ output: { text: output }, citations })),
    },
  });
  return mockProcessEnv(
    {
      AWS_ACCESS_KEY_ID: 'ambient-key',
      AWS_SECRET_ACCESS_KEY: 'ambient-secret',
      AWS_EC2_METADATA_DISABLED: 'true',
      AWS_CONFIG_FILE: devNull,
      AWS_SHARED_CREDENTIALS_FILE: devNull,
      HTTP_PROXY: undefined,
      HTTPS_PROXY: undefined,
    },
    { clearPrefixes: ['AWS_'] },
  );
});
afterEach(() => {
  vi.restoreAllMocks();
});

it('requires a knowledge base ID', () => {
  expect(() => new AwsBedrockKnowledgeBaseProvider(model)).toThrow('Knowledge Base ID is required');
});

it.each(['default', ''])(
  'requires a generation model before acquiring a client (%j)',
  async (route) => {
    const kb = provider({}, route);
    const acquire = vi.spyOn(kb, 'getKnowledgeBaseClient');
    expect((await kb.callApi(question)).error).toContain(
      'Set bedrock:kb:<model-id> or provide config.modelArn',
    );
    expect(acquire).not.toHaveBeenCalled();
  },
);

const retired = 'eu.anthropic.claude-3-5-haiku-20241022-v1:0';
it.each([
  'arn:aws:bedrock:us-east-1::foundation-model/anthropic.claude-3-opus-20240229-v1:0',
  'arn:aws:bedrock:us-east-1:123456789012:inference-profile/' + retired,
])('rejects a retired override %s even on a supported route', (modelArn) => {
  expect(() => provider({ modelArn })).toThrow(`Unknown Amazon Bedrock model: ${modelArn}`);
});

it('uses the application profile override on a retired route', async () => {
  const modelArn = 'arn:aws:bedrock:us-west-2:123456789012:application-inference-profile/abc';
  await provider({ modelArn }, retired).callApi(question);
  expect(settings().modelArn).toBe(modelArn);
});

it('queries the regional knowledge base with AWS retrieval and generation defaults', async () => {
  const kb = provider();
  await kb.callApi(question);
  expect(request()).toMatchObject({
    hostname: 'bedrock-agent-runtime.us-west-2.amazonaws.com',
    path: '/retrieveAndGenerate',
    headers: {
      authorization: expect.stringContaining('Credential=ambient-key/'),
      'amz-sdk-request': expect.stringContaining('max=10'),
    },
  });
  expect(await (await kb.getKnowledgeBaseClient()).config.retryStrategy()).toMatchObject({
    mode: 'adaptive',
  });
  expect(body()).toEqual({
    input: { text: question },
    retrieveAndGenerateConfiguration: {
      type: 'KNOWLEDGE_BASE',
      knowledgeBaseConfiguration: { knowledgeBaseId, modelArn: model },
    },
  });
});

it('sends the retrieval limit and model override on the default route', async () => {
  const modelArn = 'arn:aws:bedrock:us-west-2::foundation-model/amazon.nova-lite-v1:0';
  const kb = new AwsBedrockKnowledgeBaseProvider('default', {
    id: 'custom-kb',
    config: { ...config, modelArn, numberOfResults: 10, top_p: 0, temperature: 0 },
  });
  expect(kb.id()).toBe('custom-kb');
  await kb.callApi(question);
  expect(settings()).toEqual({
    knowledgeBaseId,
    modelArn,
    retrievalConfiguration: { vectorSearchConfiguration: { numberOfResults: 10 } },
    generationConfiguration: {
      inferenceConfig: { textInferenceConfig: { topP: 0, temperature: 0 } },
    },
  });
});

const foundation = 'arn:aws:bedrock:us-west-2::foundation-model/';
const profile = 'arn:aws:bedrock:us-west-2:123456789012:inference-profile/';
const opus = 'anthropic.claude-opus-4-7';
const sonnet = 'anthropic.claude-sonnet-4-5-20250929-v1:0';
const nova = 'amazon.nova-lite-v1:0';
const cohere = 'cohere.command-r-v1:0';
const sampling = { temperature: 0.5, top_p: 0, top_k: 20, max_tokens: 128 };
const inferenceConfig = { textInferenceConfig: { temperature: 0.5, topP: 0, maxTokens: 128 } };
const generic = { inferenceConfig, additionalModelRequestFields: { top_k: 20 } };
const novaConfig = {
  inferenceConfig,
  additionalModelRequestFields: { inferenceConfig: { topK: 20 } },
};
const cohereConfig = { inferenceConfig, additionalModelRequestFields: { k: 20 } };
const opusConfig = { inferenceConfig: { textInferenceConfig: { maxTokens: 128 } } };
const sonnetConfig = {
  inferenceConfig: { textInferenceConfig: { topP: 0, maxTokens: 128 } },
  additionalModelRequestFields: { top_k: 20 },
};

it.each([
  ['us.' + opus, opusConfig],
  ['eu.' + opus, opusConfig],
  ['global.' + opus, opusConfig],
  ['jp.' + opus, opusConfig],
  ['au.' + opus, opusConfig],
  ['jp.anthropic.claude-sonnet-4-6', sonnetConfig],
  ['us-gov.anthropic.claude-3-5-sonnet-20240620-v1:0', generic],
  ['ca.' + nova, novaConfig],
  ['in.openai.gpt-5.6-terra', generic],
  [foundation + opus, opusConfig],
  [foundation + 'anthropic.claude-haiku-4-5-20251001-v1:0', sonnetConfig],
  [
    'arn:aws-us-gov:bedrock:us-gov-west-1:123456789012:application-inference-profile/claude-prod-5',
    generic,
  ],
  ['arn:aws-cn:bedrock:cn-north-1:123456789012:inference-profile/localfixture', generic],
] as const)('sends %s verbatim with its generation settings', async (route, expected) => {
  await provider(sampling, route).callApi(question);
  expect(settings().modelArn).toBe(route);
  expect(settings().generationConfiguration).toEqual(expected);
});

it.each([
  [sonnet, sonnetConfig],
  [nova, novaConfig],
  [cohere, cohereConfig],
  ['custom-amazon.nova-model', generic],
  ['custom-cohere.command-r-v1:0', generic],
  ['cohere.command-r-custom', generic],
  ['anthropic.claude-sonnet-4-50', generic],
  ['anthropic.claude-sonnet-4-60', generic],
  ['global-custom-model', generic],
  ['custom-arn:aws:bedrock:us-east-1::foundation-model/local-model', generic],
  ['arn:aws:bedrock-invalid:us-east-1::foundation-model/local-model', generic],
] as const)(
  'builds a regional foundation ARN and generation settings for %s',
  async (route, expected) => {
    await provider(sampling, route).callApi(question);
    expect(settings().modelArn).toBe(foundation + route);
    expect(settings().generationConfiguration).toEqual(expected);
  },
);

it.each([
  [nova, profile + 'us.' + opus, opusConfig],
  [opus, foundation + 'amazon.nova-pro-v1:0', novaConfig],
  [
    nova,
    foundation + 'cohere.command-r-plus-v1:0',
    { inferenceConfig, additionalModelRequestFields: { k: 0 } },
    0,
  ],
  [cohere, profile + 'us.anthropic.claude-sonnet-4-6', sonnetConfig],
  [nova, foundation + 'anthropic.claude-3-5-sonnet-20241022-v2:0', generic],
  [sonnet, 'custom-model', generic],
  [cohere, 'custom-model', generic],
] as const)(
  'uses the model override on %s with %s',
  async (route, modelArn, expected, topK: number = sampling.top_k) => {
    const result = await provider({ ...sampling, top_k: topK, modelArn }, route).callApi(question);
    expect(settings().modelArn).toBe(modelArn);
    expect(settings().generationConfiguration).toEqual(expected);
    expect(result).toMatchObject({
      output,
      metadata: { citations },
      tokenUsage: { numRequests: 1 },
    });
  },
);

it.each([
  [opus, { temperature: 0, top_p: 0.75, top_k: 20 }, undefined],
  [sonnet, { temperature: 0 }, { inferenceConfig: { textInferenceConfig: { temperature: 0 } } }],
  [
    'anthropic.claude-sonnet-4-6',
    { top_p: 0.75 },
    { inferenceConfig: { textInferenceConfig: { topP: 0.75 } } },
  ],
  [
    'us.amazon.nova-premier-v1:0',
    { top_k: 0 },
    { additionalModelRequestFields: { inferenceConfig: { topK: 0 } } },
  ],
] as const)('sends only supported settings for %s with %j', async (route, config, expected) => {
  await provider(config, route).callApi(question);
  expect(settings().generationConfiguration).toEqual(expected);
});

it('signs with configured session credentials and applies the retry limit', async () => {
  mockProcessEnv({ AWS_BEDROCK_MAX_RETRIES: '4' });
  await provider({
    accessKeyId: 'configured-key',
    secretAccessKey: 'secret',
    sessionToken: 'session',
  }).callApi(question);
  expect(request().headers).toMatchObject({
    authorization: expect.stringContaining('Credential=configured-key/'),
    'x-amz-security-token': 'session',
    'amz-sdk-request': expect.stringContaining('max=4'),
  });
});

it('returns the service error', async () => {
  send.mockRejectedValueOnce(new Error('retrieval failed'));
  expect(await provider().callApi(question)).toEqual({
    error: 'Bedrock Knowledge Base API error: Error: retrieval failed',
  });
});

it('ignores pre-v3 results which skipped generation settings', async () => {
  // Entries written by the original and v2 caches for this request.
  for (const legacyKey of [
    'bedrock-kb:KB12345678:us.amazon.nova-lite-v1:0:us-west-2:7dbd4f197bc8e9e227ca902d8e7c455df66463cdb5627c7f1e483b970a17d30f',
    'bedrock-kb:v2:KB12345678:us.amazon.nova-lite-v1:0:us-west-2:7dbd4f197bc8e9e227ca902d8e7c455df66463cdb5627c7f1e483b970a17d30f',
  ]) {
    await getCache().set(legacyKey, '{"output":"legacy","citations":[]}');
  }
  expect((await provider({ temperature: 0 }).callApi(question)).output).toBe(output);
});

it('replays citations without another request, keeping private values out of keys and debug logs', async () => {
  const debug = vi.spyOn(logger, 'debug');
  const save = vi.spyOn(getCache(), 'set');
  const kb = provider();
  const prompt = 'PRIVATE query';
  const result = { output, metadata: { citations } };
  expect(await kb.callApi(prompt)).toMatchObject({ ...result, tokenUsage: { numRequests: 1 } });
  const replay = await kb.callApi(prompt);
  expect(replay).toMatchObject({ ...result, cached: true });
  expect(replay.tokenUsage).toMatchObject({ numRequests: 0, total: 0 });
  expect(send).toHaveBeenCalledTimes(1);
  const fresh = await withCacheEnabled(false, () => kb.callApi(prompt));
  expect(fresh).toMatchObject({ ...result, tokenUsage: { numRequests: 1 } });
  expect(send).toHaveBeenCalledTimes(2);
  expect(save).toHaveBeenCalledTimes(1);
  expect(save.mock.calls[0][0]).not.toContain('PRIVATE');
  expect(JSON.stringify(debug.mock.calls)).not.toContain('PRIVATE');
});

it('keeps queries and effective retrieval settings in separate cache entries', async () => {
  await provider().callApi(question);
  await provider().callApi('Another question');
  for (const change of [
    { modelArn: 'custom-model' },
    { numberOfResults: 10 },
    { temperature: 0 },
    { knowledgeBaseId: 'KB87654321' },
    { region: 'us-east-1' },
  ]) {
    const result = await provider(change).callApi(question);
    expect(result.cached, JSON.stringify(change)).not.toBe(true);
  }
  expect(send).toHaveBeenCalledTimes(7);
});

it('keeps explicitly credentialed knowledge-base results out of the shared cache', async () => {
  const load = vi.spyOn(getCache(), 'get');
  const save = vi.spyOn(getCache(), 'set');
  for (const owner of ['first', 'second']) {
    const p = provider({ accessKeyId: owner, secretAccessKey: owner + '-secret' });
    expect((await p.callApi(question)).output).toBe(output);
    expect(send.mock.lastCall![0].headers.authorization).toContain('Credential=' + owner + '/');
  }
  expect(load).not.toHaveBeenCalled();
  expect(save).not.toHaveBeenCalled();
});

it('does not cache a prewarmed client after its configured key is cleared', async () => {
  const debug = vi.spyOn(logger, 'debug');
  const load = vi.spyOn(getCache(), 'get');
  const save = vi.spyOn(getCache(), 'set');
  const kb = provider({ apiKey: 'PRIVATE-bearer' });
  await kb.getKnowledgeBaseClient();
  delete kb.config.apiKey;
  expect((await kb.callApi(question)).output).toBe(output);
  expect(request().headers.authorization).toContain('Credential=ambient-key/');
  expect(load).not.toHaveBeenCalled();
  expect(save).not.toHaveBeenCalled();
  expect(JSON.stringify(debug.mock.calls)).not.toContain('PRIVATE');
});
