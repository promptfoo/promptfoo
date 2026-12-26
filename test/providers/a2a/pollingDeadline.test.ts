import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { A2AProvider } from '../../../src/providers/a2a';
import { fetchWithTimeout } from '../../../src/util/fetch/index';

vi.mock('../../../src/util/fetch/index', () => ({
  fetchWithTimeout: vi.fn(),
  fetchWithProxy: vi.fn(),
}));
vi.mock('../../../src/util/index', async () => import('../../../src/util/render'));

function task(state = 'TASK_STATE_WORKING') {
  return { id: 'task-1', status: { state }, artifacts: [{ parts: [{ text: 'finished' }] }] };
}

function response(value: unknown) {
  return new Response(JSON.stringify(value), { headers: { 'Content-Type': 'application/json' } });
}

function provider(intervalMs = 10000, timeoutMs = 100) {
  return new A2AProvider('a2a:https://agent.example/a2a', {
    config: { mode: 'send', timeoutMs: 5000, polling: { intervalMs, timeoutMs } },
  });
}

describe('A2A task polling deadlines', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(fetchWithTimeout).mockReset();
    vi.mocked(fetchWithTimeout)
      .mockResolvedValueOnce(response({ task: task() }))
      .mockImplementation(async () => response(task()));
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('caps a poll request timeout at the remaining polling budget', async () => {
    vi.mocked(fetchWithTimeout).mockReset();
    vi.mocked(fetchWithTimeout)
      .mockResolvedValueOnce(response({ task: task() }))
      .mockResolvedValueOnce(response(task('TASK_STATE_COMPLETED')));
    expect((await provider(1000, 250).callApi('hello')).output).toBe('finished');
    expect(vi.mocked(fetchWithTimeout).mock.calls[1][2]).toBe(250);
  });

  it('expires at the polling deadline even when the interval is longer', async () => {
    let result: Awaited<ReturnType<A2AProvider['callApi']>> | undefined;
    const pending = provider()
      .callApi('hello')
      .then((value) => {
        result = value;
      });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchWithTimeout).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(100);
    expect(result?.error).toContain('Timed out waiting for A2A task task-1 after 100ms');
    expect(fetchWithTimeout).toHaveBeenCalledTimes(2);
    await pending;
  });

  it('settles promptly when cancellation arrives during the polling interval', async () => {
    const controller = new AbortController();
    let result: Awaited<ReturnType<A2AProvider['callApi']>> | undefined;
    const pending = provider(10000, 20000)
      .callApi('hello', undefined, { abortSignal: controller.signal })
      .then((value) => {
        result = value;
      });
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchWithTimeout).toHaveBeenCalledTimes(2);
    controller.abort(new Error('stop this evaluation'));
    await vi.advanceTimersByTimeAsync(0);
    expect(result?.error).toContain('stop this evaluation');
    expect(fetchWithTimeout).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
    await pending;
  });

  it('does not start a poll if the initial send finished after cancellation', async () => {
    const controller = new AbortController();
    vi.mocked(fetchWithTimeout).mockReset();
    vi.mocked(fetchWithTimeout)
      .mockImplementationOnce(async () => {
        controller.abort(new Error('cancel before polling'));
        return response({ task: task() });
      })
      .mockResolvedValue(response(task('TASK_STATE_COMPLETED')));
    const result = await provider().callApi('hello', undefined, { abortSignal: controller.signal });
    expect(result.error).toContain('cancel before polling');
    expect(fetchWithTimeout).toHaveBeenCalledTimes(1);
  });

  it('preserves a successful task that completes within the polling budget', async () => {
    vi.mocked(fetchWithTimeout).mockReset();
    vi.mocked(fetchWithTimeout)
      .mockResolvedValueOnce(response({ task: task() }))
      .mockResolvedValueOnce(response(task()))
      .mockResolvedValueOnce(response(task('TASK_STATE_COMPLETED')));
    const pending = provider(10, 100).callApi('hello');
    await vi.advanceTimersByTimeAsync(10);
    const result = await pending;
    expect(result.output).toBe('finished');
    expect(result.metadata?.a2a).toMatchObject({
      taskId: 'task-1',
      taskState: 'TASK_STATE_COMPLETED',
    });
    expect(fetchWithTimeout).toHaveBeenCalledTimes(3);
  });
});
