import { createRequire } from 'node:module';
import path from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createProviderRateLimitOptions } from '../../src/scheduler/providerWrapper';
import { RateLimitRegistry } from '../../src/scheduler/rateLimitRegistry';
import { mockProcessEnv } from '../util/utils';

const timers = createRequire(import.meta.url)('node:timers/promises');
const Provider = createRequire(import.meta.url)(
  path.resolve('examples/provider-flowspeech/provider.cjs'),
);
const success = () => ({
  id: 'job-1',
  status: 'success',
  result: {
    url: 'https://audio.example.test/result.wav',
    mimeType: 'audio/wav',
    sampleRate: 24000,
  },
  usage: { chargedCredits: 12 },
});
let restoreEnv: () => void;
const fetchMock = vi.fn<typeof fetch>();
beforeEach(() => {
  restoreEnv = mockProcessEnv({
    FLOWSPEECH_API_KEY: 'fixture-token',
    PROMPTFOO_DISABLE_ADAPTIVE_SCHEDULER: 'false',
  });
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  restoreEnv();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('submits the chosen voice and downloads audio without API credentials', async () => {
  fetchMock
    .mockResolvedValueOnce(Response.json(success()))
    .mockResolvedValueOnce(new Response('WAV fixture'));
  const result = await new Provider({
    config: { voiceName: 'Puck', requestId: 'fixed-request' },
  }).callApi('hello');
  expect(result.error).toBeUndefined();
  expect(result.audio.data).toBe(Buffer.from('WAV fixture').toString('base64'));
  expect(result.metadata).toMatchObject({
    requestId: 'fixed-request',
    jobId: 'job-1',
    sampleRate: 24000,
    usage: { chargedCredits: 12 },
  });
  const init = fetchMock.mock.calls[0][1]!;
  expect(init.redirect).toBe('error');
  expect(JSON.parse(String(init.body))).toEqual({
    input: { mode: 'single', text: 'hello', voiceName: 'Puck' },
  });
  expect(new Headers(init.headers).get('Authorization')).toBe('Bearer fixture-token');
  expect(new Headers(init.headers).get('Idempotency-Key')).toBe('fixed-request');
  expect(fetchMock.mock.calls[1][1]?.redirect).toBe('error');
  expect(new Headers(fetchMock.mock.calls[1][1]?.headers).has('Authorization')).toBe(false);
});

it.each([
  ['8', 8000],
  ['999999999', 120000],
] as const)('bounds the %s-second polling delay', async (retryAfter, delay) => {
  const sleep = vi.spyOn(timers, 'setTimeout').mockResolvedValue(undefined);
  fetchMock
    .mockResolvedValueOnce(
      Response.json({ id: 'job-1', status: 'queued' }, { headers: { 'Retry-After': retryAfter } }),
    )
    .mockResolvedValueOnce(Response.json(success()))
    .mockResolvedValueOnce(new Response('audio'));
  const result = await new Provider().callApi('hello');
  expect(result.error).toBeUndefined();
  expect(sleep).toHaveBeenCalledWith(delay, undefined, { signal: expect.any(AbortSignal) });
  expect(fetchMock.mock.calls[1][0]).toBe('https://flowspeech.io/api/v1/tts/jobs/job-1');
  expect(fetchMock.mock.calls[1][1]?.redirect).toBe('error');
});

it.each(['poll', 'download'])('stops during %s and keeps the recovery IDs', async (stage) => {
  const caller = new AbortController();
  const deadline = new AbortController();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
  if (stage === 'poll') {
    fetchMock.mockResolvedValueOnce(Response.json({ id: 'job-1', status: 'queued' }));
    const sleep = timers.setTimeout;
    vi.spyOn(timers, 'setTimeout').mockImplementation((...args: unknown[]) => {
      const pending = sleep(...args);
      caller.abort();
      return pending;
    });
  } else {
    fetchMock.mockResolvedValueOnce(Response.json(success()));
    fetchMock.mockImplementationOnce(async (_, init) => {
      deadline.abort();
      init?.signal?.throwIfAborted();
      return new Response('audio');
    });
  }
  const provider = new Provider({ config: { requestId: 'fixed', timeoutMs: 100 } });
  const result = await provider.callApi('hello', undefined, { abortSignal: caller.signal });
  expect(timeout).toHaveBeenCalledWith(100);
  expect(result).toMatchObject({
    error: expect.any(String),
    metadata: { requestId: 'fixed', jobId: 'job-1', rateLimitRetryable: false },
  });
  expect(fetchMock).toHaveBeenCalledTimes(stage === 'poll' ? 1 : 2);
});

it.each(['failed', 'cancelled'])('rejects terminal %s jobs', async (status) => {
  fetchMock.mockResolvedValueOnce(
    Response.json({ id: 'job-1', status, error: { code: 'fixture_error' } }),
  );
  expect((await new Provider().callApi('hello')).error).toContain(status);
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it.each([401, 402, 429, 503])('surfaces HTTP %i without resubmitting', async (status) => {
  fetchMock.mockResolvedValueOnce(new Response('', { status }));
  const result = await new Provider().callApi('hello');
  expect(result.error).toContain(`HTTP ${status}`);
  expect(result.metadata.requestId).toBeTruthy();
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it('rejects deleted audio results', async () => {
  fetchMock.mockResolvedValueOnce(
    Response.json({ id: 'job-1', status: 'success', result: null, resultDeleted: true }),
  );
  expect((await new Provider().callApi('hello')).error).toContain('no downloadable');
});

it('rejects empty audio downloads', async () => {
  fetchMock.mockResolvedValueOnce(Response.json(success())).mockResolvedValueOnce(new Response(''));
  expect((await new Provider().callApi('hello')).error).toContain('empty audio');
});

it('requires a key before submitting a job', async () => {
  mockProcessEnv({ FLOWSPEECH_API_KEY: undefined });
  expect((await new Provider().callApi('hello')).error).toContain('FLOWSPEECH_API_KEY');
  expect(fetchMock).not.toHaveBeenCalled();
});

it.each(['poll', 'download'])('does not replay a paid job after a %s HTTP 429', async (stage) => {
  vi.useFakeTimers();
  vi.spyOn(timers, 'setTimeout').mockResolvedValue(undefined);
  fetchMock
    .mockResolvedValueOnce(
      Response.json(stage === 'poll' ? { id: 'job-1', status: 'queued' } : success()),
    )
    .mockResolvedValueOnce(new Response('', { status: 429 }))
    .mockResolvedValueOnce(Response.json(success()))
    .mockResolvedValueOnce(new Response('second paid recording'));
  const registry = new RateLimitRegistry({ maxConcurrency: 1 });
  const provider = new Provider({ config: { maxRetries: 1 } });
  try {
    const pending = registry.execute(
      provider,
      () => provider.callApi('hello'),
      createProviderRateLimitOptions(),
    );
    await vi.advanceTimersByTimeAsync(65000);
    const result = await pending;
    expect(result).toMatchObject({
      error: expect.stringContaining('429'),
      metadata: { jobId: 'job-1' },
    });
    expect(fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  } finally {
    registry.dispose();
  }
});
