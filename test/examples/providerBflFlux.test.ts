import { readFile } from 'node:fs/promises';
import path from 'node:path';
import * as timers from 'node:timers/promises';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createTempDir, mockProcessEnv, removeTempDir } from '../util/utils';

import type { ApiProvider } from '../../src/types/providers';

vi.mock('node:timers/promises', async (load) => ({ ...(await load<typeof timers>()) }));

const example = new URL('../../examples/provider-bfl-flux/flux.mjs', import.meta.url);
const { default: Flux }: { default: new (options: { config: object }) => ApiProvider } =
  await import(example.href);

const pollingUrl = 'https://api.us2.bfl.ai/v1/get_result?id=task';
const sample = 'https://delivery.us2.bfl.ai/sample?signature=private';
const job = { id: 'task', polling_url: pollingUrl };
const ready = { status: 'Ready', result: { sample } };
const fetchMock = vi.fn<typeof fetch>();
let outputDir: string;
let restoreEnv: () => void;

function provider(config: object = {}) {
  return new Flux({ config: { model: 'flux-3.1-image', outputDir, ...config } });
}

beforeEach(() => {
  restoreEnv = mockProcessEnv({ BFL_API_KEY: 'test-key' });
  outputDir = createTempDir();
  vi.spyOn(timers, 'setTimeout').mockResolvedValue(undefined);
  vi.stubGlobal('fetch', fetchMock.mockReset());
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  restoreEnv();
  removeTempDir(outputDir);
});

it.each([
  {
    model: 'flux-3.1-image',
    options: { output_format: 'png' },
    mimeType: 'image/png',
    extension: '.png',
    data: '89504e470d0a1a0a0000000d',
  },
  {
    model: 'flux-3.1-video',
    options: { resolution: 'hd', duration: 5 },
    mimeType: 'video/mp4',
    extension: '.mp4',
    data: '000000186674797069736f6d',
  },
])(
  'downloads $model without forwarding credentials or exporting the signed URL',
  async ({ model, options, mimeType, extension, data }) => {
    const bytes = Buffer.from(data, 'hex');
    fetchMock
      .mockResolvedValueOnce(Response.json(job))
      .mockResolvedValueOnce(Response.json({ status: 'Pending' }))
      .mockResolvedValueOnce(Response.json({ status: 'Generating' }))
      .mockResolvedValueOnce(Response.json(ready))
      .mockResolvedValueOnce(new Response(bytes));
    const instance = provider({ model, mode: 'quality' });
    expect(instance.id()).toBe(model);
    expect(instance.handlesOwnRetries).toBe(true);
    const result = await instance.callApi('a sailboat');
    expect(result).toEqual({
      output: expect.any(String),
      metadata: { mimeType, sizeBytes: bytes.length },
    });
    expect(path.extname(result.output)).toBe(extension);
    expect(path.dirname(result.output)).toBe(outputDir);
    expect(await readFile(result.output)).toEqual(bytes);

    const [[endpoint, request], ...rest] = fetchMock.mock.calls;
    expect(endpoint).toBe('https://api.bfl.ai/v1/' + model);
    expect(request).toMatchObject({
      method: 'POST',
      headers: { 'x-key': 'test-key' },
      redirect: 'error',
    });
    expect(JSON.parse(String(request?.body))).toEqual({
      prompt: 'a sailboat',
      mode: 'quality',
      aspect_ratio: '16:9',
      ...options,
    });
    const download = rest.pop();
    expect(rest).toHaveLength(3);
    for (const [url, init] of rest) {
      expect(String(url)).toBe(pollingUrl);
      expect(init).toMatchObject({ headers: { 'x-key': 'test-key' }, redirect: 'error' });
      expect(init?.signal).toBe(request?.signal);
    }
    expect(String(download?.[0])).toBe(sample);
    expect(download?.[1]).toEqual({ signal: request?.signal, redirect: 'error' });
  },
);

it('checks configuration and credentials before submitting a paid job', async () => {
  for (const invalid of [{ model: 'other' }, { mode: 'other' }, { outputDir: '' }]) {
    expect((await provider(invalid).callApi('test')).error).toBeTruthy();
  }
  const restore = mockProcessEnv({ BFL_API_KEY: undefined });
  try {
    expect((await provider().callApi('test')).error).toContain('BFL_API_KEY');
  } finally {
    restore();
  }
  expect(fetchMock).not.toHaveBeenCalled();
});

it.each([
  undefined,
  'https://api.us2.bfl.ai.evil.example/v1/get_result?id=task',
  'https://evil.example@api.us2.bfl.ai/v1/get_result?id=task',
  'http://api.bfl.ai/v1/get_result?id=task',
  'https://api.bfl.ai:444/v1/get_result?id=task',
  'https://delivery.us2.bfl.ai/v1/get_result?id=task',
  'https://api.bfl.ai/v1/get_result?id=other',
  'https://api.bfl.ai/v1/other?id=task',
])('rejects an unsafe or unrelated polling URL %s', async (polling_url) => {
  fetchMock.mockResolvedValueOnce(Response.json({ ...job, polling_url }));
  expect((await provider().callApi('test')).error).toContain('polling URL');
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it.each([undefined, 'http://delivery.eu.bfl.ai/media', 'https://localhost/sample'])(
  'rejects missing and untrusted delivery URLs',
  async (url) => {
    fetchMock
      .mockResolvedValueOnce(Response.json(job))
      .mockResolvedValueOnce(Response.json({ status: 'Ready', result: { sample: url } }));
    expect((await provider().callApi('test')).error).toContain('media URL');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  },
);

it.each([401, 429, 500])('reports HTTP %i without echoing the body or retrying', async (status) => {
  fetchMock.mockResolvedValueOnce(new Response('private', { status }));
  expect(await provider().callApi('test')).toEqual({
    error: 'FLUX submission failed with HTTP ' + status,
  });
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it.each(['Request Moderated', 'Content Moderated', 'Task not found', 'Error'])(
  'stops polling on %s',
  async (status) => {
    fetchMock
      .mockResolvedValueOnce(Response.json(job))
      .mockResolvedValueOnce(Response.json({ status: 'Reasoning' }))
      .mockResolvedValueOnce(Response.json({ status }, { status: status === 'Error' ? 503 : 200 }));
    expect((await provider().callApi('test')).error).toContain(status);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  },
);

it('does not save HTML as an image', async () => {
  fetchMock
    .mockResolvedValueOnce(Response.json(job))
    .mockResolvedValueOnce(Response.json(ready))
    .mockResolvedValueOnce(new Response('<html>error</html>'));
  expect((await provider().callApi('test')).error).toContain('media format');
});

it('never starts a cancelled generation', async () => {
  const cancelled = AbortSignal.abort();
  expect(await provider().callApi('test', undefined, { abortSignal: cancelled })).toEqual({
    error: 'FLUX cancelled',
  });
  expect(fetchMock).not.toHaveBeenCalled();
});

it.each(['timeout', 'cancellation'])('interrupts a pending request on %s', async (reason) => {
  const stop = new AbortController();
  const timeout = vi.spyOn(AbortSignal, 'timeout');
  if (reason === 'timeout') {
    timeout.mockReturnValue(stop.signal);
  }
  fetchMock.mockResolvedValueOnce(Response.json(job)).mockImplementationOnce(async (_, init) => {
    stop.abort();
    init?.signal?.throwIfAborted();
    throw new Error('Request was not cancelled');
  });
  const abortSignal = reason === 'cancellation' ? stop.signal : undefined;
  const result = await provider().callApi('test', undefined, { abortSignal });
  expect(timeout).toHaveBeenCalledWith(600_000);
  expect(fetchMock.mock.calls[1][1]?.signal?.aborted).toBe(true);
  expect(result.error).toContain(reason === 'timeout' ? 'timed out' : 'cancelled');
});

it('keeps the signed link out of network errors', async () => {
  fetchMock
    .mockResolvedValueOnce(Response.json(job))
    .mockResolvedValueOnce(Response.json(ready))
    .mockRejectedValueOnce(new Error('Could not fetch ' + sample));
  expect(await provider().callApi('test')).toEqual({ error: 'FLUX download failed' });
});

it('stops on unexpected task statuses without echoing untrusted fields', async () => {
  fetchMock
    .mockResolvedValueOnce(Response.json(job))
    .mockResolvedValueOnce(Response.json({ status: sample }));
  expect(await provider().callApi('test')).toEqual({
    error: 'FLUX returned an unexpected task status',
  });
  expect(fetchMock).toHaveBeenCalledTimes(2);
});
