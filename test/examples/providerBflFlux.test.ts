import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createTempDir, mockProcessEnv, removeTempDir } from '../util/utils';

import type { ApiProvider } from '../../src/types/providers';

vi.mock('node:timers/promises', () => ({ setTimeout: async () => {} }));

const example = new URL('../../examples/provider-bfl-flux/flux.mjs', import.meta.url);
const { default: Flux }: { default: new (options: { config: object }) => ApiProvider } =
  await import(example.href);

const polling = 'https://api.us2.bfl.ai/v1/get_result?id=task';
const sample = 'https://delivery.us2.bfl.ai/sample?signature=private';
const job = { id: 'task', polling_url: polling };
const ready = { status: 'Ready', result: { sample } };
const fetchMock = vi.fn<typeof fetch>();
let outputDir: string;

function provider(config = {}) {
  return new Flux({ config: { model: 'flux-3.1-image', outputDir, ...config } });
}

function queue(...replies: unknown[]) {
  for (const reply of replies) {
    if (reply instanceof Error) {
      fetchMock.mockRejectedValueOnce(reply);
    } else {
      fetchMock.mockResolvedValueOnce(reply instanceof Response ? reply : Response.json(reply));
    }
  }
}

beforeEach(() => {
  outputDir = createTempDir();
  vi.stubGlobal('fetch', fetchMock.mockReset());
  return mockProcessEnv({ BFL_API_KEY: 'test-key' });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  removeTempDir(outputDir);
});

it.each([
  ['flux-3.1-image', { output_format: 'png' }, 'image/png', '89504e470d0a1a0a0000000d'],
  ['flux-3.1-video', { resolution: 'hd', duration: 5 }, 'video/mp4', '000000186674797069736f6d'],
] as const)(
  'saves %s and keeps credentials on BFL API hosts',
  async (model, format, mimeType, hex) => {
    const bytes = Buffer.from(hex, 'hex');
    queue(job, { status: 'Pending' }, { status: 'Generating' }, ready, new Response(bytes));
    const instance = provider({ model, mode: 'quality' });
    expect(instance.handlesOwnRetries).toBe(true);
    const result = await instance.callApi('a sailboat');
    expect(path.dirname(result.output)).toBe(outputDir);
    expect(path.extname(result.output)).toBe('.' + mimeType.split('/')[1]);
    expect(await readFile(result.output)).toEqual(bytes);
    expect(result.metadata).toEqual({ mimeType, sizeBytes: bytes.length });
    expect(JSON.stringify(result)).not.toContain('private');

    const calls = fetchMock.mock.calls;
    expect(calls.map(([url]) => String(url))).toEqual([
      'https://api.bfl.ai/v1/' + model,
      polling,
      polling,
      polling,
      sample,
    ]);
    const request = calls[0][1]!;
    expect(request.method).toBe('POST');
    expect(JSON.parse(String(request.body))).toEqual({
      prompt: 'a sailboat',
      mode: 'quality',
      aspect_ratio: '16:9',
      ...format,
    });
    const options = { signal: request.signal, redirect: 'error' };
    for (const [, init] of calls.slice(0, -1)) {
      expect(init).toMatchObject({ ...options, headers: { 'x-key': 'test-key' } });
    }
    expect(calls.at(-1)?.[1]).toEqual(options);
  },
);

it('validates config, credentials and cancellation before submitting a paid job', async () => {
  for (const config of [{ model: 'other' }, { mode: 'other' }, { outputDir: '' }]) {
    expect((await provider(config).callApi('test')).error).toBeTruthy();
  }
  const result = await provider().callApi('test', undefined, { abortSignal: AbortSignal.abort() });
  expect(result.error).toContain('cancelled');
  mockProcessEnv({ BFL_API_KEY: undefined });
  expect((await provider().callApi('test')).error).toContain('BFL_API_KEY');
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
  queue({ ...job, polling_url });
  expect((await provider().callApi('test')).error).toContain('polling URL');
  expect(fetchMock).toHaveBeenCalledOnce();
});

it.each([
  ['HTTP 429', new Response('private', { status: 429 })],
  ['Content Moderated', job, { status: 'Content Moderated' }],
  ['Error', job, Response.json({ status: 'Error' }, { status: 503 })],
  ['Unexpected FLUX task status', job, { status: sample }],
  ['media URL', job, { status: 'Ready' }],
  ['media URL', job, { status: 'Ready', result: { sample: 'https://localhost/sample' } }],
  ['media format', job, ready, new Response('<html>error</html>')],
  ['download failed', job, ready, new Error(sample)],
] as const)('reports %s without retrying or leaking private data', async (message, ...replies) => {
  queue(...replies);
  const result = await provider().callApi('test');
  expect(result.error).toContain(message);
  expect(result.error).not.toContain('private');
  expect(fetchMock).toHaveBeenCalledTimes(replies.length);
});

it.each(['timeout', 'cancellation'])('interrupts polling on %s', async (reason) => {
  const stop = new AbortController();
  const timeout = vi.spyOn(AbortSignal, 'timeout');
  if (reason === 'timeout') {
    timeout.mockReturnValue(stop.signal);
  }
  queue(job);
  fetchMock.mockImplementationOnce(async (_, init) => {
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
