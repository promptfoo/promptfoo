import { afterEach, expect, it, vi } from 'vitest';
import { fetchWithCache } from '../../src/cache';
import { loadApiProvider } from '../../src/providers';
import { WebhookProvider } from '../../src/providers/webhook';
import { createMockFetchResponse } from './mockProviderResponses';

vi.mock('../../src/cache');
const fetch = vi.mocked(fetchWithCache);
const url = 'https://workflow.example/hook';
const route = 'webhook:' + url;
afterEach(() => vi.resetAllMocks());

it('posts the selected config and prompt and returns the cached response with latency', async () => {
  fetch.mockResolvedValue({
    ...createMockFetchResponse({ output: 'reply' }),
    status: 201,
    cached: true,
    latencyMs: 12,
  });
  const config = { workflow: 'order' };
  const target = await loadApiProvider(route, { options: { id: 'custom', config } });
  expect(target.id()).toBe('custom');
  expect(await target.callApi('hello')).toEqual({ output: 'reply', cached: true, latencyMs: 12 });
  const [endpoint, options, timeout, format] = fetch.mock.calls[0];
  const sent = new Request(endpoint, options);
  expect(sent.url).toBe(url);
  expect(sent.method).toBe('POST');
  expect(sent.headers.get('content-type')).toBe('application/json');
  expect(await sent.json()).toMatchObject({ prompt: 'hello', config });
  expect(timeout).toBe(300000);
  expect(format).toBe('json');
});

it('omits a missing config and accepts an empty string reply', async () => {
  fetch.mockResolvedValue(createMockFetchResponse({ output: '' }));
  const target = new WebhookProvider(url);
  expect(target.id()).toBe(route);
  expect((await target.callApi('hello')).output).toBe('');
  expect(JSON.parse(fetch.mock.calls[0][1]!.body as string)).toEqual({ prompt: 'hello' });
});

it('distinguishes transport failure from a non-string webhook output', async () => {
  fetch
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(createMockFetchResponse({ output: 42 }));
  const target = new WebhookProvider(url);
  expect(await target.callApi('hello')).toEqual({ error: 'Webhook call error: Error: offline' });
  expect(await target.callApi('hello')).toEqual({
    error: 'Webhook response error: Unexpected response format: {"output":42}',
  });
});

it.each([400, 500])('rejects HTTP %i even with an output', async (status) => {
  fetch.mockResolvedValue({
    ...createMockFetchResponse({ output: 'misleading success' }),
    status,
    statusText: 'Request failed',
    latencyMs: 42,
  });
  const target = await loadApiProvider(route);
  expect(await target.callApi('hello')).toEqual({
    error: `Webhook response error: HTTP ${status} Request failed`,
    cached: false,
    latencyMs: 42,
  });
});

it.each(['before', 'during', 'late'])('rejects cancellation %s transport', async (stage) => {
  const controller = new AbortController();
  const reason = new Error('stop webhook');
  fetch.mockImplementation(async (_url, options) => {
    expect(options?.signal).toBe(controller.signal);
    controller.abort(reason);
    if (stage === 'during') {
      throw reason;
    }
    return createMockFetchResponse({ output: 'late response' });
  });
  if (stage === 'before') {
    controller.abort(reason);
  }
  const provider = new WebhookProvider(url);
  await expect(
    provider.callApi('prompt', undefined, { abortSignal: controller.signal }),
  ).rejects.toMatchObject({ name: 'AbortError', message: reason.message });
  expect(fetchWithCache).toHaveBeenCalledTimes(stage === 'before' ? 0 : 1);
});

it('retains an unrelated transport failure when cancellation happens concurrently', async () => {
  const controller = new AbortController();
  fetch.mockImplementation(async () => {
    controller.abort(new Error('pause'));
    throw new SyntaxError('independent JSON parse failure');
  });
  const provider = new WebhookProvider(url);
  await expect(
    provider.callApi('prompt', undefined, { abortSignal: controller.signal }),
  ).resolves.toMatchObject({
    error: expect.stringContaining('independent JSON parse failure'),
  });
});

it('keeps a completed HTTP failure when the caller cancels concurrently', async () => {
  const controller = new AbortController();
  fetch.mockImplementation(async () => {
    controller.abort();
    return {
      ...createMockFetchResponse({ output: 'ignore' }, { status: 503, statusText: 'Unavailable' }),
      latencyMs: 42,
    };
  });
  await expect(
    new WebhookProvider(url).callApi('prompt', undefined, { abortSignal: controller.signal }),
  ).resolves.toEqual({
    error: 'Webhook response error: HTTP 503 Unavailable',
    cached: false,
    latencyMs: 42,
  });
});
