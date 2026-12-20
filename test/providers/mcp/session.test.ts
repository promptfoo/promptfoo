import { setImmediate } from 'node:timers/promises';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { MCPClient } from '../../../src/providers/mcp/client';
import { McpClientSession } from '../../../src/providers/mcp/session';
import { providerRegistry } from '../../../src/providers/providerRegistry';
import { createDeferred } from '../../util/utils';

afterEach(async () => {
  await providerRegistry.shutdownAll();
  vi.restoreAllMocks();
});

describe('McpClientSession', () => {
  it('shares a connection until both evaluations finish, then reconnects', async () => {
    const cleanup = vi.spyOn(MCPClient.prototype, 'cleanup');
    const session = new McpClientSession({ enabled: true });
    const entered = createDeferred<MCPClient>();
    const finish = createDeferred<void>();
    const first = providerRegistry.withEvaluation(async () => {
      entered.resolve(await session.initialize());
      await finish.promise;
    });
    const shared = await entered.promise;
    const use = () => providerRegistry.withEvaluation(() => session.initialize());
    try {
      expect(await use()).toBe(shared);
      expect(cleanup).not.toHaveBeenCalled();
    } finally {
      finish.resolve();
      await first;
    }
    expect(cleanup).toHaveBeenCalledOnce();
    expect(session.client).toBeNull();
    expect(await use()).not.toBe(shared);
    expect(cleanup).toHaveBeenCalledTimes(2);
    expect(session.client).toBeNull();
  });

  it('waits for cleanup before reconnecting and rejects waiters for the closed client', async () => {
    const startup = createDeferred<void>();
    const initialize = vi
      .spyOn(MCPClient.prototype, 'initialize')
      .mockReturnValueOnce(startup.promise);
    const session = new McpClientSession({ enabled: true });
    const interrupted = expect(session.initialize()).rejects.toThrow(/cleanup/);
    await setImmediate();

    const closing = createDeferred<void>();
    vi.spyOn(session.client!, 'cleanup').mockReturnValueOnce(closing.promise);
    const cleanup = session.cleanup();
    const next = session.initialize();
    await setImmediate();
    const startsBeforeClose = initialize.mock.calls.length;
    closing.resolve();
    await cleanup;
    const replacement = await next;
    startup.resolve();
    await interrupted;
    expect(startsBeforeClose).toBe(1);
    expect(session.client).toBe(replacement);
  });
});
