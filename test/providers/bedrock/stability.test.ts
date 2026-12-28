import { devNull } from 'node:os';

import { NodeHttpHandler } from '@smithy/node-http-handler';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { loadApiProvider } from '../../../src/providers';
import { mockProcessEnv } from '../../util/utils';

const core = 'stability.stable-image-core-v1:1';
const edit = 'us.stability.stable-image-remove-background-v1:0';
const png =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/w8AAwMCAO+/m7sAAAAASUVORK5CYII=';
const data = 'data:image/png;base64,' + png;
const send = vi.fn<NodeHttpHandler['handle']>();

function reply(body: unknown) {
  send.mockResolvedValue({
    response: {
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify(body)),
    },
  });
}

beforeEach(() => {
  send.mockReset();
  reply({ finish_reasons: [null], images: [png] });
  vi.spyOn(NodeHttpHandler.prototype, 'handle').mockImplementation(send);
  return mockProcessEnv(
    {
      AWS_ACCESS_KEY_ID: 'test',
      AWS_SECRET_ACCESS_KEY: 'secret',
      AWS_CONFIG_FILE: devNull,
      AWS_SHARED_CREDENTIALS_FILE: devNull,
    },
    { clearPrefixes: ['AWS_'] },
  );
});
afterEach(() => vi.restoreAllMocks());

it('invokes a regional image generator, forwarding cancellation and returning a priced image', async () => {
  const provider = await loadApiProvider('bedrock:' + core);
  const abortSignal = new AbortController().signal;
  const result = await provider.callApi('A forest', undefined, { abortSignal });
  const [req, opts] = send.mock.lastCall!;
  expect(req.hostname).toBe('bedrock-runtime.us-west-2.amazonaws.com');
  expect(decodeURIComponent(req.path)).toBe(`/model/${core}/invoke`);
  expect(JSON.parse(String(req.body))).toEqual({ prompt: 'A forest' });
  expect(opts?.abortSignal).toBe(abortSignal);
  expect(result).toMatchObject({
    output: data,
    images: [{ data, mimeType: 'image/png' }],
    cost: 0.04,
  });
});

it('invokes a US image service with native fields and no text or credentials in the body', async () => {
  const provider = await loadApiProvider('bedrock:completion:' + edit, {
    options: { config: { region: 'us-east-2', accessKeyId: 'test', secretAccessKey: 'secret' } },
  });
  const result = await provider.callApi(JSON.stringify({ image: data, output_format: 'png' }));
  const [req] = send.mock.lastCall!;
  expect(decodeURIComponent(req.path)).toBe(`/model/${edit}/invoke`);
  expect(req.hostname).toBe('bedrock-runtime.us-east-2.amazonaws.com');
  expect(JSON.parse(String(req.body))).toEqual({ image: png, output_format: 'png' });
  expect(result.cost).toBe(0.07);
});

it('accepts compatible model revisions without guessing a price', async () => {
  const provider = await loadApiProvider('bedrock:stability.stable-image-core-v2:0');
  const result = await provider.callApi('A forest');
  expect(result.output).toBe(data);
  expect(result.cost).toBeUndefined();
});

it.each([
  [{ 'amazon-bedrock-guardrailAction': 'INTERVENED', images: [png] }, true],
  [{ finish_reasons: ['Filter reason: output image'], images: [png] }, true],
  [{ finish_reasons: ['Filter reason: prompt'] }, true],
  [{ finish_reasons: ['Inference error'] }, false],
  [{ finish_reasons: 'Filter reason: output image', images: [png] }, false],
  [{ images: [png] }, false],
  [{ finish_reasons: [], images: [] }, false],
  [{ finish_reasons: [null], images: [png, png] }, false],
  [{ finish_reasons: [null], images: ['data:image/svg+xml;base64,PHN2Zy8+'] }, false],
  [{ finish_reasons: [null], images: [png.slice(0, -3)] }, false],
])('rejects invalid output and flags content filters', async (body, flagged) => {
  reply(body);
  const result = await (await loadApiProvider('bedrock:' + core)).callApi('A forest');
  expect(result.error).toBeTruthy();
  expect(result.output).toBeUndefined();
  expect(Boolean(result.guardrails?.flagged)).toBe(flagged);
});

it('reports invocation failures without exposing submitted image data', async () => {
  send.mockResolvedValue({
    response: {
      statusCode: 400,
      headers: { 'content-type': 'application/json', 'x-amzn-errortype': 'ValidationException' },
      body: Buffer.from(JSON.stringify({ message: `Invalid image: ${png}` })),
    },
  });
  const result = await (await loadApiProvider('bedrock:' + edit)).callApi(
    JSON.stringify({ image: png }),
  );
  expect(result.error).toContain('HTTP 400');
  expect(result.error).not.toContain(png);
});

it('rejects invalid profiles, missing inputs and guardrails before invocation', async () => {
  const prefixed = await loadApiProvider('bedrock:us.' + core);
  expect((await prefixed.callApi('A forest')).error).toContain('bedrock:' + core);
  const bare = await loadApiProvider('bedrock:' + edit.slice(3));
  expect((await bare.callApi('{}')).error).toContain('bedrock:' + edit);
  const provider = await loadApiProvider('bedrock:' + edit);
  expect((await provider.callApi('{"image":}')).error).toContain('Invalid JSON');
  for (const invalid of [
    'A forest',
    '{"image":true}',
    '{"image":"PHN2Zy8+"}',
    '{"image":"not an image!"}',
    JSON.stringify({ init_image: png }),
  ]) {
    expect((await provider.callApi(invalid)).error).toContain('JSON request with image');
  }
  const context = {
    vars: {},
    prompt: { raw: '{}', label: 'edit', config: { guardrailIdentifier: 'test' } },
  };
  expect((await provider.callApi('{}', context)).error).toContain('guardrails');
  expect(send).not.toHaveBeenCalled();
});

it('requires both native style transfer images and strips both data URLs', async () => {
  const provider = await loadApiProvider('bedrock:us.stability.stable-style-transfer-v1:0');
  const partial = await provider.callApi(JSON.stringify({ init_image: data }));
  expect(partial.error).toContain('init_image and style_image');
  expect(send).not.toHaveBeenCalled();
  const result = await provider.callApi(JSON.stringify({ init_image: data, style_image: data }));
  expect(result.cost).toBe(0.08);
  expect(JSON.parse(String(send.mock.lastCall![0].body))).toEqual({
    init_image: png,
    style_image: png,
  });
});
