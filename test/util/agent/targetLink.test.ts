import { EventEmitter, once } from 'node:events';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { attachTargetLink } from '../../../src/util/agent/targetLink';
import * as transport from '../../../src/util/fetch/index';

import type { ApiProvider } from '../../../src/types/providers';
import type { AgentClient } from '../../../src/util/agent/agentClient';

function probeOnReady(callApi: ApiProvider['callApi']) {
  const client = new EventEmitter();
  const reply = vi.fn();
  client.on('link:ready', () => {
    client.emit('link:probe', { requestId: 'req-1', prompt: 'Hello' });
  });
  client.on('link:probe_result', reply);

  attachTargetLink(client as unknown as AgentClient, { id: () => 'test', callApi });
  return reply;
}

describe('attachTargetLink', () => {
  it('answers a probe sent immediately on ready with the provider output and usage', async () => {
    const callApi = vi.fn().mockResolvedValue({
      output: 'Hello world',
      tokenUsage: { prompt: 4, completion: 7, total: 12 },
    });
    const reply = probeOnReady(callApi);

    await vi.waitFor(() => {
      expect(reply).toHaveBeenCalledExactlyOnceWith({
        requestId: 'req-1',
        output: 'Hello world',
        tokenUsage: { input: 4, output: 7, total: 12 },
      });
    });
    expect(callApi).toHaveBeenCalledWith('Hello', {
      vars: {},
      prompt: { raw: 'Hello', label: 'target-link-probe' },
    });
  });

  it('serializes structured output without adding token counts', async () => {
    const reply = probeOnReady(async () => ({ output: { key: 'value' } }));
    await vi.waitFor(() => {
      expect(reply).toHaveBeenCalledExactlyOnceWith({
        requestId: 'req-1',
        output: '{"key":"value"}',
      });
    });
  });

  it('returns the provider rejection to the requesting probe', async () => {
    const reply = probeOnReady(vi.fn().mockRejectedValue(new Error('Provider failed')));
    await vi.waitFor(() => {
      expect(reply).toHaveBeenCalledExactlyOnceWith({
        requestId: 'req-1',
        error: 'Provider failed',
      });
    });
  });
});

describe('HTTP probe redirects', () => {
  const source = 'http://localhost:8000/start';
  const request = {
    requestId: 'http-redirect',
    url: source,
    method: 'POST',
    headers: { Authorization: 'Bearer dummy', 'X-Custom-Token': 'dummy' },
    body: 'dummy-body',
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function probe() {
    const client = new EventEmitter();
    const result = once(client, 'link:probe_http_result');
    client.once('link:ready', (ready) => {
      expect(ready.capabilities).toContain('http-probe-same-origin-redirects');
      client.emit('link:probe_http', request);
    });
    attachTargetLink(client as unknown as AgentClient, {
      id: () => 'test',
      callApi: async () => ({}),
    });
    return (await result)[0];
  }

  it.each([301, 302, 303, 307, 308])(
    'rejects a cross-origin %i before forwarding credentials',
    async (status) => {
      const fetchWithProxy = vi
        .spyOn(transport, 'fetchWithProxy')
        .mockResolvedValueOnce(
          new Response(null, { status, headers: { location: 'http://localhost:8001/collect' } }),
        )
        .mockResolvedValueOnce(new Response('OK'));
      const result = await probe();
      expect(fetchWithProxy).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({
        success: false,
        error: expect.stringContaining('Cross-origin'),
      });
    },
  );

  it.each(['http://localhost:8001/collect', 'https://localhost:8000/next'])(
    'rechecks the origin at each hop to %s',
    async (location) => {
      const fetch = vi
        .spyOn(transport, 'fetchWithProxy')
        .mockResolvedValueOnce(new Response(null, { status: 307, headers: { location: '/next' } }))
        .mockResolvedValueOnce(new Response(null, { status: 308, headers: { location } }));
      expect(await probe()).toMatchObject({
        success: false,
        error: expect.stringContaining('Cross-origin'),
      });
      expect(fetch).toHaveBeenCalledTimes(2);
    },
  );

  it.each([301, 302, 303, 307, 308])(
    'follows a same-origin %i with the expected body',
    async (status) => {
      const fetchWithProxy = vi
        .spyOn(transport, 'fetchWithProxy')
        .mockResolvedValueOnce(new Response(null, { status, headers: { location: '/next' } }))
        .mockResolvedValueOnce(new Response('OK'));
      const result = await probe();
      expect(result).toMatchObject({ success: true, finalUrl: 'http://localhost:8000/next' });
      expect(fetchWithProxy.mock.calls[0][1]).toMatchObject({
        redirect: 'manual',
        method: 'POST',
        headers: request.headers,
        body: request.body,
      });
      expect(fetchWithProxy).toHaveBeenLastCalledWith(
        'http://localhost:8000/next',
        expect.objectContaining({
          redirect: 'manual',
          method: status >= 307 ? 'POST' : 'GET',
          headers: request.headers,
          body: status >= 307 ? request.body : undefined,
        }),
      );
    },
  );
});
