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

it('forwards caller cancellation while reading the response', async () => {
  const controller = new AbortController();
  vi.mocked(fetchWithProxy).mockImplementation(async (_url, options) => {
    controller.abort(new Error('stop tool'));
    options?.signal?.throwIfAborted();
    return Response.json({ ok: true, result: 'late result' });
  });
  await expect(
    provider().callApi('{}', undefined, { abortSignal: controller.signal }),
  ).rejects.toMatchObject({ name: 'AbortError', message: 'stop tool' });
});
