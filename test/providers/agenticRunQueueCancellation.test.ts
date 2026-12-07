import { describe, expect, it, vi } from 'vitest';
import { AgenticRunQueue } from '../../src/providers/agenticRunQueue';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

describe('agent turn cancellation at queue handoff', () => {
  it('does not start a turn cancelled after its predecessor settles', async () => {
    const queue = new AgenticRunQueue('Turn wait aborted');
    const release = deferred();
    const first = queue.run('session', undefined, () => release.promise);
    const predecessor = queue.get('session')!;
    const controller = new AbortController();
    const execute = vi.fn().mockResolvedValue('unexpected turn');
    const second = queue.run('session', controller.signal, execute);

    // Cancel after the predecessor has resolved the wait race but before its
    // continuation can start another model turn or allocate a remote session.
    void predecessor.then(() => queueMicrotask(() => controller.abort()));
    release.resolve();

    await first;
    await expect(second).rejects.toMatchObject({
      name: 'AbortError',
      message: 'Turn wait aborted',
    });
    expect(execute).not.toHaveBeenCalled();
    await queue.get('session');
    expect(queue.size).toBe(0);
  });

  it.each([undefined, 'session'])('rejects a pre-cancelled turn with queue key %s', async (key) => {
    const queue = new AgenticRunQueue('Turn wait aborted');
    const controller = new AbortController();
    controller.abort();
    const execute = vi.fn().mockResolvedValue('unexpected turn');

    await expect(queue.run(key, controller.signal, execute)).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(execute).not.toHaveBeenCalled();
    expect(queue.size).toBe(0);
  });

  it('allows a later turn after a cancelled handoff', async () => {
    const queue = new AgenticRunQueue('Turn wait aborted');
    const release = deferred();
    const first = queue.run('session', undefined, () => release.promise);
    const predecessor = queue.get('session')!;
    const controller = new AbortController();
    const cancelled = queue.run('session', controller.signal, async () => 'unexpected turn');
    const next = queue.run('session', undefined, async () => 'next turn');
    void predecessor.then(() => queueMicrotask(() => controller.abort()));
    release.resolve();

    await first;
    await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
    await expect(next).resolves.toBe('next turn');
    await queue.get('session');
    expect(queue.size).toBe(0);
  });

  it('keeps a completed result if cancellation arrives after execution has started', async () => {
    const queue = new AgenticRunQueue('Turn wait aborted');
    const controller = new AbortController();

    const result = await queue.run('session', controller.signal, async () => {
      controller.abort();
      return 'completed answer';
    });

    expect(result).toBe('completed answer');
    await queue.get('session');
    expect(queue.size).toBe(0);
  });
});
