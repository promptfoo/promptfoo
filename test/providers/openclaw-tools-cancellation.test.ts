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

it.each([
  ['timeout', 200],
  ['timeout', 500],
  ['caller', 200],
  ['caller', 500],
] as const)('stops a pending HTTP body on %s cancellation (%i)', async (cause, status) => {
  vi.useFakeTimers();
  const caller = new AbortController();
  vi.mocked(fetchWithProxy).mockImplementation(async (_url, options) => {
    const body = new ReadableStream({
      start(controller) {
        options?.signal?.addEventListener('abort', () => controller.error(options.signal?.reason));
      },
    });
    return new Response(body, { status });
  });

  const resolved = vi.fn();
  const rejected = vi.fn();
  const pending = provider().callApi('{}', undefined, { abortSignal: caller.signal });
  void pending.then(resolved, rejected);
  await vi.advanceTimersByTimeAsync(0);
  if (cause === 'caller') {
    caller.abort(new Error('stop tool'));
    await vi.advanceTimersByTimeAsync(0);
    expect(rejected).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'AbortError', message: 'stop tool' }),
    );
  } else {
    await vi.advanceTimersByTimeAsync(20);
    expect(resolved).toHaveBeenCalledWith({
      error: expect.stringContaining('OpenClaw tool invoke error'),
    });
  }
  expect(vi.getTimerCount()).toBe(0);
});

it('rejects pre-cancelled tool invocations without dispatch', async () => {
  const controller = new AbortController();
  controller.abort(new Error('stop tool'));
  await expect(
    provider().callApi('{}', undefined, { abortSignal: controller.signal }),
  ).rejects.toMatchObject({ name: 'AbortError', message: 'stop tool' });
  expect(fetchWithProxy).not.toHaveBeenCalled();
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

it.each([200, 500])(
  'preserves completed HTTP %s tool errors during cancellation',
  async (status) => {
    const controller = new AbortController();
    vi.mocked(fetchWithProxy).mockImplementation(async () => {
      controller.abort();
      return Response.json({ ok: false, error: 'Tool unavailable' }, { status });
    });
    await expect(
      provider().callApi('{}', undefined, { abortSignal: controller.signal }),
    ).resolves.toMatchObject({ error: expect.stringContaining('Tool unavailable') });
  },
);
