import { devNull } from 'node:os';

import { NodeHttpHandler } from '@smithy/node-http-handler';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import logger from '../../../src/logger';
import { AwsBedrockEmbeddingProvider } from '../../../src/providers/bedrock';
import { mockProcessEnv } from '../../util/utils';

const v3 = 'cohere.embed-english-v3';
const v4 = 'cohere.embed-v4:0';
const titan = 'amazon.titan-embed-text-v2:0';
const nova = 'amazon.nova-2-multimodal-embeddings-v1:0';
const marengo = 'twelvelabs.marengo-embed-3-0-v1:0';
const profile = 'arn:aws:bedrock:us-east-1:123456789012:inference-profile/us.' + marengo;
const text = 'A quiet garden';
const document = { texts: [text], input_type: 'search_document' };
const vector = [0.1, 0.2];

const marengoBody = { inputType: 'text', text: { inputText: text } };
const novaReply = { embeddings: [{ embeddingType: 'TEXT', embedding: vector }] };
const selection = {
  embeddingPurpose: 'TEXT_RETRIEVAL',
  embeddingDimension: 256,
  truncationMode: 'END',
} as const;

function provider(model: string, config: AwsBedrockEmbeddingProvider['config'] = {}) {
  return new AwsBedrockEmbeddingProvider(model, {
    id: 'custom-embedding',
    config: { region: 'us-east-1', accessKeyId: 'local', secretAccessKey: 'local', ...config },
  });
}

function reply(data: unknown) {
  return vi.spyOn(NodeHttpHandler.prototype, 'handle').mockResolvedValue({
    response: {
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(typeof data === 'string' ? data : JSON.stringify(data)),
    },
  });
}

beforeEach(() =>
  mockProcessEnv({
    AWS_CONFIG_FILE: devNull,
    AWS_SHARED_CREDENTIALS_FILE: devNull,
    AWS_ENDPOINT_URL: undefined,
    AWS_ENDPOINT_URL_BEDROCK_RUNTIME: undefined,
  }),
);

afterEach(() => {
  vi.restoreAllMocks();
});

it.each([
  [v3, { embeddings: [vector] }, document, {}],
  [v4, { embeddings: [vector] }, document, {}],
  [v4, { embeddings: { float: [vector] } }, document, {}],
  [titan, { embedding: vector }, { inputText: text }, {}],
  [
    nova,
    novaReply,
    {
      taskType: 'SINGLE_EMBEDDING',
      singleEmbeddingParams: {
        embeddingPurpose: 'GENERIC_INDEX',
        embeddingDimension: 3072,
        text: { value: text, truncationMode: 'NONE' },
      },
    },
    {},
  ],
  [
    nova,
    novaReply,
    {
      taskType: 'SINGLE_EMBEDDING',
      singleEmbeddingParams: {
        embeddingPurpose: 'TEXT_RETRIEVAL',
        embeddingDimension: 256,
        text: { value: text, truncationMode: 'END' },
      },
    },
    selection,
  ],
  ['us.' + marengo, { data: [{ embedding: vector }] }, marengoBody, selection],
  [marengo, { data: { embedding: vector } }, marengoBody, {}],
  [profile, { data: { embedding: vector } }, marengoBody, {}],
  [marengo + '1', { embedding: vector }, { inputText: text }, {}],
] as const)(
  'posts the native request for $0 with $3',
  async (model, response, expected, config) => {
    const sent = reply(response);
    expect(await provider(model, config).callEmbeddingApi(text)).toEqual({ embedding: vector });
    expect(sent).toHaveBeenCalledOnce();
    const [req] = sent.mock.calls[0];
    expect(decodeURIComponent(req.path)).toBe(`/model/${model}/invoke`);
    expect(req.headers).toMatchObject({
      accept: 'application/json',
      'content-type': 'application/json',
    });
    expect(JSON.parse(String(req.body))).toEqual(expected);
  },
);

it('honors an explicit Cohere retrieval query', async () => {
  const sent = reply({ embeddings: [vector] });
  const target = provider(v3, { input_type: 'search_query' });
  expect(target.id()).toBe('custom-embedding');
  await target.callEmbeddingApi(text);
  expect(JSON.parse(String(sent.mock.calls[0][0].body))).toEqual({
    texts: [text],
    input_type: 'search_query',
  });
});

it.each([
  {},
  { embeddings: [] },
  { embeddings: [[]] },
  { embeddings: [['invalid']] },
  { embedding: [null] },
  { embeddings: [[0.1], [0.2]] },
  { embeddings: { float: [[0.1], [0.2]] } },
  { embeddings: { int8: [[1, 2]] } },
])('rejects malformed or multi-vector responses %j', async (data) => {
  reply(data);
  expect(await provider(v3).callEmbeddingApi(text)).toEqual({
    error: expect.stringContaining('No valid embedding found'),
  });
});

it('preserves the transport failure in a provider error', async () => {
  vi.spyOn(NodeHttpHandler.prototype, 'handle').mockRejectedValue(new Error('service failure'));
  expect(await provider(v3).callEmbeddingApi(text)).toEqual({
    error: 'API call error: Error: service failure',
  });
});

it.each([
  [nova, { embeddings: [{ embedding: [0.1] }, { embedding: [0.2] }] }],
  [nova, { embeddings: [{ embedding: ['invalid'] }] }],
  [marengo, { data: [{ embedding: [0.1] }, { embedding: [0.2] }] }],
  [marengo, { data: [{ embedding: [null] }] }],
])('rejects ambiguous or malformed model-specific vectors for %s: %j', async (model, data) => {
  reply(data);
  expect(await provider(model).callEmbeddingApi(text)).toEqual({
    error: expect.stringContaining('No valid embedding found'),
  });
});

it('forwards cancellation for Nova embeddings', async () => {
  const controller = new AbortController();
  const reason = new Error('cancelled');
  const handle = vi.spyOn(NodeHttpHandler.prototype, 'handle').mockImplementation(async () => {
    controller.abort(reason);
    throw reason;
  });
  await expect(
    provider(nova).callEmbeddingApi(text, undefined, {
      abortSignal: controller.signal,
    }),
  ).rejects.toThrow('cancelled');
  expect(handle.mock.calls[0][1]?.abortSignal).toBe(controller.signal);
});

it('keeps input text and raw response data out of diagnostics', async () => {
  const secret = 'synthetic-private-text';
  const debug = vi.spyOn(logger, 'debug').mockImplementation(() => {});
  reply({ embeddings: [{ embedding: vector }], echoed: secret });
  expect(await provider(nova).callEmbeddingApi(secret)).toEqual({ embedding: vector });
  expect(JSON.stringify(debug.mock.calls)).not.toContain(secret);
  reply({ echoed: secret });
  expect(await provider(marengo).callEmbeddingApi(secret)).toEqual({
    error: 'API response error: No valid embedding found in AWS Bedrock API response',
  });
});

it('reports unreadable responses without copying their contents into errors', async () => {
  reply('not JSON: sensitive');
  expect(await provider('test-model').callEmbeddingApi(text)).toEqual({
    error: 'API response error: Could not decode AWS Bedrock embedding response as JSON',
  });
});
