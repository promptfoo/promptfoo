import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { A2AProvider } from '../../../src/providers/a2a';
import { fetchWithTimeout } from '../../../src/util/fetch/index';
import { createDeferred } from '../../util/utils';

vi.mock('../../../src/util/fetch/index', () => ({
  fetchWithTimeout: vi.fn(),
  fetchWithProxy: vi.fn(),
}));
vi.mock('../../../src/util/index', async () => import('../../../src/util/render'));

function completedTask() {
  return {
    task: {
      id: 'task-1',
      status: { state: 'TASK_STATE_COMPLETED' },
      artifacts: [{ parts: [{ text: 'finished' }] }],
    },
  };
}

function streamResponse(data: string, cancel = vi.fn<() => void | Promise<void>>(), close = false) {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(`data: ${data}\n\n`));
      if (close) {
        controller.close();
      }
    },
    cancel,
  });
  vi.mocked(fetchWithTimeout).mockResolvedValueOnce(
    new Response(stream, { headers: { 'Content-Type': 'text/event-stream' } }),
  );
  return { stream, cancel };
}

function provider() {
  return new A2AProvider('a2a:https://agent.example/a2a', { config: { mode: 'stream' } });
}

describe('A2A streaming response cleanup', () => {
  beforeEach(() => {
    vi.mocked(fetchWithTimeout).mockReset();
  });
  afterEach(() => {
    vi.clearAllMocks();
  });

  it('cancels an open response after a completed task without discarding the result', async () => {
    const { stream, cancel } = streamResponse(JSON.stringify(completedTask()));
    const result = await provider().callApi('hello');
    expect(result.output).toBe('finished');
    expect(result.error).toBeUndefined();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(stream.locked).toBe(false);
  });

  it.each([
    ['invalid JSON', '{not-json'],
    ['invalid schema', JSON.stringify({ task: { status: { state: 42 } } })],
    ['stream error', JSON.stringify({ error: { message: 'stream failed' } })],
    [
      'failed task',
      JSON.stringify({ task: { id: 'task-1', status: { state: 'TASK_STATE_FAILED' } } }),
    ],
  ])('cancels an open response after %s', async (_label, data) => {
    const { stream, cancel } = streamResponse(data);
    const result = await provider().callApi('hello');
    expect(result.error).toBeTruthy();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(stream.locked).toBe(false);
  });

  it('releases a naturally exhausted response without cancelling it', async () => {
    const { stream, cancel } = streamResponse(
      JSON.stringify({ message: { role: 'ROLE_AGENT', parts: [{ text: 'normal response' }] } }),
      vi.fn(),
      true,
    );
    const result = await provider().callApi('hello');
    expect(result.output).toBe('normal response');
    expect(result.error).toBeUndefined();
    expect(cancel).not.toHaveBeenCalled();
    expect(stream.locked).toBe(false);
  });

  it.each(['success', 'failure'])(
    'does not replace the %s result when cancellation rejects',
    async (outcome) => {
      const cancel = vi
        .fn<() => void | Promise<void>>()
        .mockRejectedValue(new Error('cleanup failed'));
      const payload =
        outcome === 'success' ? completedTask() : { error: 'original stream failure' };
      const { stream } = streamResponse(JSON.stringify(payload), cancel);
      const result = await provider().callApi('hello');
      if (outcome === 'success') {
        expect(result.output).toBe('finished');
        expect(result.error).toBeUndefined();
      } else {
        expect(result.error).toContain('original stream failure');
        expect(result.error).not.toContain('cleanup failed');
      }
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(stream.locked).toBe(false);
    },
  );

  it('does not wait for a stalled cancellation before returning a completed task', async () => {
    const { promise: cleanup, resolve: finishCleanup } = createDeferred<void>();
    const cancel = vi.fn<() => void | Promise<void>>().mockReturnValue(cleanup);
    const { stream } = streamResponse(JSON.stringify(completedTask()), cancel);
    try {
      const result = await provider().callApi('hello');
      expect(result.output).toBe('finished');
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(stream.locked).toBe(false);
    } finally {
      finishCleanup();
    }
  });
});
