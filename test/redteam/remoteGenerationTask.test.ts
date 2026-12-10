import { aroundEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as cache from '../../src/cache';
import * as accounts from '../../src/globalConfig/accounts';
import { trackGenerationTokenUsage } from '../../src/redteam/generationTokenUsage';
import { postRemoteGenerationTask } from '../../src/redteam/remoteGenerationTask';
import { createMockProvider } from '../factories/provider';
import { mockHttp } from '../providers/mockHttp';
import { withCompletedCache } from '../providers/openai/shared';
import { mockProcessEnv } from '../util/utils';

import type { StrategyRuntimeContext } from '../../src/redteam/strategies/types';
import type { TokenUsage } from '../../src/types/index';

function tracked(usage: TokenUsage): StrategyRuntimeContext {
  return {
    generationProviderSelection: {
      provider: trackGenerationTokenUsage(createMockProvider(), usage),
      source: 'default',
    },
  };
}
const task = { task: 'citation' };
const tokenUsage = { total: 30, prompt: 20, completion: 10, numRequests: 3 };
const endpoint = 'https://example.test/tasks';

describe('postRemoteGenerationTask', () => {
  const send = mockHttp('PROMPTFOO_REMOTE_');
  aroundEach(withCompletedCache);
  beforeEach(() =>
    mockProcessEnv({ PROMPTFOO_REMOTE_GENERATION_URL: endpoint, PROMPTFOO_RETRY_5XX: 'false' }),
  );

  it('accounts for one concurrent request in its owner and one later cache hit in the replay scope', async () => {
    const owner: TokenUsage = {};
    const follower: TokenUsage = {};
    const context = tracked(owner);
    const response = { result: ['generated'], tokenUsage };
    send.mockResolvedValueOnce(Response.json(response));
    const results = await Promise.all([
      postRemoteGenerationTask(task, context),
      postRemoteGenerationTask(task, context),
      postRemoteGenerationTask(task, tracked(follower)),
    ]);
    for (const result of results) {
      expect(result.data).toEqual(response);
    }
    expect(owner).toMatchObject(tokenUsage);
    expect(follower).toEqual({});

    expect((await postRemoteGenerationTask(task, tracked(follower))).data).toEqual(response);
    expect(follower).toMatchObject({
      ...tokenUsage,
      cached: 30,
      incurredTokenUsage: { total: 0, numRequests: 0 },
    });
    expect(send).toHaveBeenCalledOnce();
  });

  it('accounts for inference reported in an unsuccessful response', async () => {
    const usage: TokenUsage = {};
    const data = { error: 'failed after inference', tokenUsage };
    send.mockResolvedValueOnce(
      Response.json(data, { status: 500, statusText: 'Internal Server Error' }),
    );
    expect(await postRemoteGenerationTask(task, tracked(usage))).toMatchObject({
      status: 500,
      statusText: 'Internal Server Error',
      cached: false,
      data,
    });
    expect(usage).toMatchObject(tokenUsage);
  });

  it.each([
    [200, { modifiedPrompts: ['deterministic result'] }],
    [401, { error: 'denied' }],
  ] as const)(
    'counts no model requests for HTTP %i without reported usage',
    async (status, data) => {
      const usage: TokenUsage = {};
      send.mockResolvedValueOnce(Response.json(data, { status }));
      expect(await postRemoteGenerationTask(task, tracked(usage))).toMatchObject({ status, data });
      expect(usage).toEqual({});
    },
  );

  it('sends a fresh GCG task and the caller headers to the configured endpoint on cache bust', async () => {
    using _email = vi.spyOn(accounts, 'getUserEmail').mockReturnValue('test@example.com');
    send
      .mockResolvedValueOnce(Response.json({ responses: ['first'] }))
      .mockResolvedValueOnce(Response.json({ responses: ['second'] }));
    const gcg = { task: 'gcg' };
    using log = vi.spyOn(await import('../../src/logger'), 'logRequestResponse');
    const headers = { 'x-promptfoo-silent': 'true', 'x-task-id': 'task-1' };
    const first = await postRemoteGenerationTask(gcg, undefined, { headers });
    expect(first.data).toEqual({ responses: ['first'] });
    const again = await postRemoteGenerationTask(gcg, undefined, { headers, bustCache: true });
    expect(again.data).toEqual({ responses: ['second'] });
    expect(log).not.toHaveBeenCalled();
    const [[request], [next]] = send.mock.calls;
    for (const outgoing of [request, next]) {
      expect(outgoing.url).toBe(endpoint);
      expect(outgoing.method).toBe('POST');
      expect(outgoing.headers.has('x-promptfoo-silent')).toBe(false);
      expect(outgoing.headers.get('x-task-id')).toBe('task-1');
      expect(outgoing.headers.get('Content-Type')).toBe('application/json');
      expect(await outgoing.json()).toEqual({ task: 'gcg', email: 'test@example.com' });
    }
  });

  it('propagates a shared rejection and charges for it once per accounting scope', async () => {
    const first: TokenUsage = {};
    const second: TokenUsage = {};
    const sameScope = tracked(first);
    const error = Object.assign(new Error('generation failed'), {
      tokenUsage: { total: 14, prompt: 9, completion: 5 },
    });
    using _request = vi.spyOn(cache, 'fetchWithCache').mockRejectedValue(error);

    const results = await Promise.allSettled([
      postRemoteGenerationTask(task, sameScope),
      postRemoteGenerationTask(task, sameScope),
      postRemoteGenerationTask(task, tracked(second)),
    ]);
    const rejected = { status: 'rejected', reason: error };
    expect(results).toEqual([rejected, rejected, rejected]);
    const used = { total: 14, prompt: 9, completion: 5, numRequests: 1 };
    expect(first).toMatchObject(used);
    expect(second).toMatchObject(used);
  });

  it('preserves the failure without charging for malformed usage', async () => {
    const usage: TokenUsage = {};
    using request = vi.spyOn(cache, 'fetchWithCache');
    const context = tracked(usage);
    const unreadable = Object.defineProperty(new Error('original failure'), 'tokenUsage', {
      get() {
        throw new Error('usage getter failed');
      },
    });
    const hidden = new Proxy(
      {},
      {
        has() {
          throw new Error('usage proxy failed');
        },
      },
    );
    for (const error of [
      new Error('generation timed out'),
      { tokenUsage: null },
      { tokenUsage: 'invalid' },
      { tokenUsage: { usage: 10 } },
      { tokenUsage: { total: '32' } },
      unreadable,
      hidden,
    ]) {
      request.mockRejectedValueOnce(error);
      await expect(postRemoteGenerationTask(task, context)).rejects.toBe(error);
    }
    expect(usage).toEqual({});
    const metered = { total: 9, prompt: 5, completion: 4, numRequests: 3 };
    const failure = Object.assign(new Error('metered'), { tokenUsage: { ...metered } });
    request.mockRejectedValueOnce(failure);
    await expect(postRemoteGenerationTask(task, context)).rejects.toBe(failure);
    expect(usage).toMatchObject(metered);
  });
});
