import { createRequire } from 'node:module';
import path from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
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
  restoreEnv = mockProcessEnv({ FLOWSPEECH_API_KEY: 'fixture-token' });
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
  expect(JSON.parse(String(init.body))).toEqual({
    input: { mode: 'single', text: 'hello', voiceName: 'Puck' },
  });
  expect(new Headers(init.headers).get('Authorization')).toBe('Bearer fixture-token');
  expect(new Headers(init.headers).get('Idempotency-Key')).toBe('fixed-request');
  expect(new Headers(fetchMock.mock.calls[1][1]?.headers).has('Authorization')).toBe(false);
});

it('honors the polling delay and checks terminal status', async () => {
  const sleep = vi.spyOn(timers, 'setTimeout').mockResolvedValue(undefined);
  fetchMock
    .mockResolvedValueOnce(
      Response.json({ id: 'job-1', status: 'queued' }, { headers: { 'Retry-After': '8' } }),
    )
    .mockResolvedValueOnce(Response.json(success()))
    .mockResolvedValueOnce(new Response('audio'));
  const result = await new Provider().callApi('hello');
  expect(result.error).toBeUndefined();
  expect(sleep).toHaveBeenCalledWith(8000, undefined, { signal: expect.any(AbortSignal) });
  expect(fetchMock.mock.calls[1][0]).toBe('https://flowspeech.io/api/v1/tts/jobs/job-1');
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
