import { afterEach, expect, it, vi } from 'vitest';
import { OpenClawToolInvokeProvider } from '../../src/providers/openclaw/tools';
import { fetchWithProxy } from '../../src/util/fetch/index';

vi.mock('../../src/util/fetch/index', () => ({ fetchWithProxy: vi.fn() }));
afterEach(() => {
  vi.resetAllMocks();
  vi.useRealTimers();
});
const provider = () =>
  new OpenClawToolInvokeProvider('sessions_list', {
    config: { gateway_url: 'http://fixture.test', timeoutMs: 20 },
  });

it.each([200, 500])('keeps its deadline while reading an HTTP %s body', async (status) => {
  vi.useFakeTimers();
  let stream!: ReadableStreamDefaultController;
  vi.mocked(fetchWithProxy).mockImplementation(
    async (_url, options) =>
      new Response(
        new ReadableStream({
          start(controller) {
            stream = controller;
            options?.signal?.addEventListener('abort', () =>
              controller.error(options.signal?.reason),
            );
          },
        }),
        { status },
      ),
  );
  let settled = false;
  const pending = provider()
    .callApi('{}')
    .then((result) => {
      settled = true;
      return result;
    });
  try {
    await vi.advanceTimersByTimeAsync(25);
    expect(settled).toBe(true);
    expect((await pending).error).toContain('OpenClaw tool invoke error');
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    stream.error(new Error('fixture cleanup'));
    await pending;
  }
});

it('rejects pre-cancelled tool invocations without dispatch', async () => {
  const controller = new AbortController();
  controller.abort(new Error('stop tool'));
  await expect(
    provider().callApi('{}', undefined, { abortSignal: controller.signal }),
  ).rejects.toMatchObject({ name: 'AbortError', message: 'stop tool' });
  expect(fetchWithProxy).not.toHaveBeenCalled();
});

it('aborts a pending body read immediately when the caller cancels', async () => {
  vi.useFakeTimers();
  const controller = new AbortController();
  let stream!: ReadableStreamDefaultController;
  vi.mocked(fetchWithProxy).mockImplementation(
    async (_url, options) =>
      new Response(
        new ReadableStream({
          start(body) {
            stream = body;
            options?.signal?.addEventListener('abort', () => body.error(options.signal?.reason));
          },
        }),
      ),
  );
  let failure: unknown;
  const pending = provider()
    .callApi('{}', undefined, { abortSignal: controller.signal })
    .catch((error) => {
      failure = error;
    });
  try {
    await vi.advanceTimersByTimeAsync(0);
    controller.abort(new Error('stop tool'));
    await vi.advanceTimersByTimeAsync(0);
    expect(failure).toMatchObject({ name: 'AbortError', message: 'stop tool' });
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    stream.error(new Error('fixture cleanup'));
    await pending;
  }
});

it('preserves an independent transport failure during cancellation', async () => {
  const controller = new AbortController();
  vi.mocked(fetchWithProxy).mockImplementation(async () => {
    controller.abort(new Error('pause'));
    throw new SyntaxError('independent JSON parse failure');
  });
  await expect(
    provider().callApi('{}', undefined, { abortSignal: controller.signal }),
  ).resolves.toMatchObject({ error: expect.stringContaining('independent JSON parse failure') });
});
