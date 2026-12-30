import { describe, expect, it, vi } from 'vitest';
import { AnthropicMessagesProvider } from '../../src/providers/anthropic/messages';
import { GoogleImageProvider } from '../../src/providers/google/image';
import { HttpProvider } from '../../src/providers/http';
import { N8nProvider } from '../../src/providers/n8n';
import { OpenAiAgentsApiProvider } from '../../src/providers/openai/agents-api';
import { OpenAiChatCompletionProvider } from '../../src/providers/openai/chat';
import { wrapProviderWithRateLimiting } from '../../src/scheduler/providerWrapper';
import { fetchWithRetries } from '../../src/util/fetch';
import { textResponse } from '../providers/anthropic/wireMessage';
import { mockGoogleMedia, serviceAccount } from '../providers/google/mediaFixtures';
import { mockHttp } from '../providers/mockHttp';
import { scheduledCalls } from './scheduledCalls';

import type { ProviderResponse } from '../../src/types/providers';

const throttled = () =>
  new Response(
    JSON.stringify({ error: { message: 'Rate limit exceeded', type: 'rate_limit_error' } }),
    {
      status: 429,
      statusText: 'Too Many Requests',
      headers: { 'content-type': 'application/json', 'retry-after-ms': '0' },
    },
  );

describe('provider operation retry ownership', () => {
  const { invoke, getRegistry } = scheduledCalls();
  const fetch = mockHttp('OPENAI_');

  function http(config: Record<string, unknown>) {
    return invoke(new HttpProvider('https://retry.fixture.test/target', { config }));
  }

  it('delays later n8n calls after a 429 without replaying the webhook', async () => {
    fetch
      .mockResolvedValueOnce(
        new Response('busy', {
          status: 429,
          statusText: 'Too Many Requests',
          headers: { 'retry-after': '30' },
        }),
      )
      .mockResolvedValueOnce(Response.json({ output: 'ready' }));
    const provider = new N8nProvider('https://retry.fixture.test/n8n');
    const wrapped = wrapProviderWithRateLimiting(provider, getRegistry());
    let initialStatus: number | undefined;
    const second = wrapped.callApi('first').then((response) => {
      initialStatus = response.metadata?.http?.status;
      return wrapped.callApi('second');
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(initialStatus).toBe(429);
    await vi.advanceTimersByTimeAsync(29_999);
    expect(fetch).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    expect((await second).output).toBe('ready');
    expect(fetch).toHaveBeenCalledTimes(2);
    const posted = await Promise.all(fetch.mock.calls.map(([request]) => request.json()));
    expect(posted).toEqual([
      expect.objectContaining({ prompt: 'first' }),
      expect.objectContaining({ prompt: 'second' }),
    ]);
    expect(Object.values(getRegistry().getMetrics())[0]).toMatchObject({
      failedRequests: 1,
      retriedRequests: 0,
    });
  });

  it.each([
    { maxRetries: 0, expectedPosts: 1 },
    { maxRetries: 1, expectedPosts: 4 },
    { maxRetries: 3, expectedPosts: 16 },
  ])(
    'retains HTTP scheduler recovery with maxRetries=$maxRetries after transport exhaustion',
    async ({ maxRetries, expectedPosts }) => {
      fetch.mockImplementation(async () => throttled());

      await expect(http({ method: 'POST', body: '{{prompt}}', maxRetries })).rejects.toMatchObject({
        name: 'HttpRateLimitError',
        status: 429,
      });
      expect(fetch).toHaveBeenCalledTimes(expectedPosts);
    },
  );

  it('recovers from HTTP status validation on the last permitted attempt', async () => {
    const maxRetries = 3;
    vi.stubEnv('PROMPTFOO_RETRY_5XX', 'false');
    fetch.mockImplementation(async () =>
      fetch.mock.calls.length <= maxRetries
        ? new Response('temporarily unavailable', { status: 503 })
        : Response.json({ output: 'recovered' }),
    );

    const result = await http({
      method: 'GET',
      maxRetries,
      validateStatus: 'status >= 200 && status < 300',
      responseParser: 'json.output',
    });
    expect(result.error).toBeUndefined();
    expect(result.output).toBe('recovered');
    expect(fetch).toHaveBeenCalledTimes(maxRetries + 1);
  });

  it.each([
    {
      path: '/token',
      config: {
        auth: {
          type: 'oauth',
          grantType: 'client_credentials',
          tokenUrl: 'https://retry.fixture.test/token',
          clientId: 'fixture',
          clientSecret: 'fixture',
        },
      },
      success: { access_token: 'fixture', expires_in: 3600 },
    },
    {
      path: '/session',
      config: {
        session: { url: 'https://retry.fixture.test/session', responseParser: 'data.body.id' },
      },
      success: { id: 'session-fixture' },
    },
  ] as const)(
    'recovers a $path status failure before sending the target request',
    async ({ path, config, success }) => {
      vi.stubEnv('PROMPTFOO_RETRY_5XX', 'false');
      fetch
        .mockResolvedValueOnce(new Response('unavailable', { status: 503 }))
        .mockResolvedValueOnce(Response.json(success))
        .mockResolvedValueOnce(Response.json({ output: 'recovered' }));
      const result = await http({
        method: 'POST',
        body: { session: '{{sessionId}}' },
        maxRetries: 1,
        ...config,
      });
      expect(result.error).toBeUndefined();
      expect(result.output).toEqual({ output: 'recovered' });
      expect(fetch.mock.calls.map(([request]) => new URL(request.url).pathname)).toEqual([
        path,
        path,
        '/target',
      ]);
      const target = fetch.mock.calls[2][0];
      if (path === '/token') {
        expect(target.headers.get('authorization')).toBe('Bearer fixture');
      } else {
        expect(await target.json()).toEqual({ session: 'session-fixture' });
      }
    },
  );

  it('keeps zero scheduler retries for excluded HTTP validation', async () => {
    vi.stubEnv('PROMPTFOO_RETRY_5XX', 'false');
    fetch.mockImplementation(async () => new Response('unavailable', { status: 503 }));

    const pending = http({ method: 'GET', maxRetries: 0, validateStatus: 'status === 200' });
    await expect(pending).rejects.toThrow('503');
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('preserves custom HTTP response-transform recovery outside the transport loop', async () => {
    fetch.mockImplementation(async () =>
      Response.json(fetch.mock.calls.length === 1 ? { retry: true } : { output: 'recovered' }),
    );

    const result = await http({
      method: 'GET',
      maxRetries: 1,
      responseParser:
        "json.retry ? (() => { throw new Error('503 from upstream'); })() : json.output",
    });
    expect(result.error).toBeUndefined();
    expect(result.output).toBe('recovered');
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('retains OpenAI scheduler recovery until all response phases own retries', async () => {
    fetch.mockImplementation(async () => throttled());

    const provider = new OpenAiChatCompletionProvider('gpt-4o-mini', {
      config: { apiKey: 'fixture', apiBaseUrl: 'https://api.openai.com/v1', maxRetries: 1 },
    });
    const result = await invoke(provider);
    expect(result.error).toContain('429');
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  const embedded = () =>
    Response.json({ error: { message: 'Rate limit exceeded', code: 'rate_limit_exceeded' } });
  const broken = () =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.error(new Error('ECONNRESET during body read'));
        },
      }),
    );
  it.each([
    ['GET', '429', throttled],
    ['HEAD', '429', throttled],
    ['PUT', '429', throttled],
    ['PATCH', '429', throttled],
    ['get', 'Rate limit exceeded', embedded],
    ['patch', 'Rate limit exceeded', embedded],
    ['PUT', 'ECONNRESET during body read', broken],
    ['POST', 'ECONNRESET during body read', broken],
  ] as const)('does not replay a committed %s webhook after %s', async (method, message, reply) => {
    fetch
      .mockResolvedValueOnce(reply())
      .mockResolvedValueOnce(Response.json({ output: 'replayed' }));
    const provider = new N8nProvider('https://retry.fixture.test/n8n', {
      config: { method, maxRetries: message === '429' ? undefined : 3 },
    });
    expect((await invoke(provider)).error).toContain(message);
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[0][0].method).toBe(method.toUpperCase());
  });

  it.each([
    { maxRetries: 0, expectedPosts: 1 },
    { maxRetries: 1, expectedPosts: 2 },
    { maxRetries: 3, expectedPosts: 4 },
    { maxRetries: undefined, expectedPosts: 4 },
  ])(
    'lets only the scheduler retry an initial Anthropic 429 (maxRetries=$maxRetries)',
    async ({ maxRetries, expectedPosts }) => {
      fetch.mockImplementation(async () => throttled());

      const config = { apiKey: 'fixture', apiBaseUrl: 'https://retry.fixture.test', maxRetries };
      const provider = new AnthropicMessagesProvider('claude-sonnet-4-6', { config });
      const result = await invoke(provider);
      expect(result.error).toContain('429');
      expect(fetch).toHaveBeenCalledTimes(expectedPosts);
      expect(Object.values(getRegistry().getMetrics())[0]).toMatchObject({
        retriedRequests: expectedPosts - 1,
      });
    },
  );

  it.each([false, true])(
    'retains Anthropic SDK 429 recovery outside the scheduler (caller observer=%s)',
    async (observe) => {
      fetch.mockResolvedValueOnce(throttled()).mockResolvedValueOnce(Response.json(textResponse()));
      const provider = new AnthropicMessagesProvider('claude-sonnet-4-6', {
        config: { apiKey: 'fixture', maxRetries: 1 },
      });
      const pending = provider.callApi(
        'direct',
        undefined,
        observe ? { onResponseHeaders: vi.fn() } : undefined,
      );
      await vi.advanceTimersByTimeAsync(10_000);
      expect((await pending).output).toBe('ok');
      expect(fetch).toHaveBeenCalledTimes(2);
    },
  );

  it('retains Agents session replay until terminal job failures have local recovery', async () => {
    let sessions = 0;
    fetch.mockImplementation(async ({ url, method }) => {
      const path = new URL(url).pathname;
      if (method === 'DELETE' || path.endsWith('/events')) {
        return Response.json({ deleted: true });
      }
      if (path.endsWith('/turns')) {
        return throttled();
      }
      return Response.json({
        id: 'sess_' + ++sessions,
        status: 'idle',
        agent: { model: 'gpt-6-astra' },
      });
    });
    const provider = new OpenAiAgentsApiProvider('', {
      config: { apiKey: 'fixture', apiBaseUrl: 'https://retry.fixture.test/v1', maxRetries: 1 },
    });
    const result = await invoke(provider);
    expect(result.error).toContain('429');
    expect(fetch.mock.calls.map(([req]) => req.method + ' ' + new URL(req.url).pathname)).toEqual(
      [1, 2].flatMap((i) => {
        const sessions = '/v1/agents/sessions';
        const session = sessions + '/sess_' + i;
        return [
          'POST ' + sessions,
          'GET ' + session + '/turns',
          'GET ' + session + '/turns',
          'POST ' + session + '/events',
          'DELETE ' + session,
        ];
      }),
    );
  });

  it('preserves transport retries when adaptive scheduling is disabled', async () => {
    vi.stubEnv('PROMPTFOO_DISABLE_ADAPTIVE_SCHEDULER', 'true');

    fetch.mockImplementation(async () => throttled());

    const pending = http({ method: 'POST', body: '{{prompt}}', maxRetries: 1 });
    await expect(pending).rejects.toThrow('429');
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('preserves final partial output, usage and headers without replaying completed work', async () => {
    const response: ProviderResponse = {
      error: 'Rate limit exceeded during tool continuation',
      output: 'partial answer',
      tokenUsage: { total: 20, numRequests: 2 },
      metadata: {
        http: {
          status: 429,
          statusText: 'Too Many Requests',
          headers: { 'retry-after-ms': '100' },
        },
      },
    };
    const expected = structuredClone(response);
    const callApi = vi.fn().mockResolvedValueOnce(response).mockResolvedValueOnce({ output: 'ok' });
    const provider = {
      id: () => 'owned',
      handlesOwnRetries: true,
      config: { maxRetries: 3 },
      callApi,
    };
    const wrapped = wrapProviderWithRateLimiting(provider, getRegistry());
    expect(await wrapped.callApi('first')).toEqual(expected);
    expect(callApi).toHaveBeenCalledOnce();
    expect(Object.values(getRegistry().getMetrics())[0]).toMatchObject({
      activeRequests: 0,
      failedRequests: 1,
      retriedRequests: 0,
    });
    const next = wrapped.callApi('second');
    await vi.advanceTimersByTimeAsync(99);
    expect(callApi).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    await expect(next).resolves.toEqual({ output: 'ok' });
  });

  it('keeps a custom webhook subclass’s opt-in local to its call when the key is shared', async () => {
    class ReadOnlyWorkflow extends N8nProvider {
      override get handlesOwnRetries() {
        return false;
      }
    }
    const url = 'https://retry.fixture.test/n8n';
    const options = { config: Object.freeze({ maxRetries: 1, body: { prompt: '{{prompt}}' } }) };
    const owned = new N8nProvider(url, options);
    const custom = new ReadOnlyWorkflow(url, options);
    expect(custom.id()).toBe(owned.id());
    const posted: string[] = [];
    fetch.mockImplementation(async (request) => {
      const { prompt } = await request.json();
      const retry = posted.includes(prompt);
      posted.push(prompt);
      return retry ? Response.json({ output: 'recovered' }) : embedded();
    });
    const pending = Promise.all([
      wrapProviderWithRateLimiting(owned, getRegistry()).callApi('write'),
      wrapProviderWithRateLimiting(custom, getRegistry()).callApi('read'),
    ]);
    await vi.advanceTimersByTimeAsync(600000);
    const [write, read] = await pending;
    expect(write.error).toContain('Rate limit exceeded');
    expect(read.output).toBe('recovered');
    expect(posted.sort()).toEqual(['read', 'read', 'write']);
  });

  it('restores the outer transport budget after a nested provider uses its own defaults', async () => {
    fetch.mockImplementation(async () => throttled());
    const attempt = async (name: string) => {
      await expect(
        fetchWithRetries('https://retry.fixture.test/' + name, {}, 5000),
      ).rejects.toThrow('429');
    };
    const nested = {
      id: () => 'inner',
      callApi: async () => {
        await attempt('inner');
        return { output: 'inner' };
      },
    };
    const outer = {
      id: () => 'outer',
      handlesOwnRetries: true,
      config: { maxRetries: 3 },
      callApi: async () => {
        await attempt('before');
        await wrapProviderWithRateLimiting(nested, getRegistry()).callApi('nested');
        await attempt('after');
        return { output: 'outer' };
      },
    };
    expect(await invoke(outer)).toEqual({ output: 'outer' });
    const paths = fetch.mock.calls.map(([request]) => new URL(request.url).pathname);
    expect(paths).toEqual([
      ...Array(4).fill('/before'),
      ...Array(5).fill('/inner'),
      ...Array(4).fill('/after'),
    ]);
  });
});

describe('authenticated Vertex Imagen retry budgets', () => {
  const { invoke } = scheduledCalls();
  const { http, reply } = mockGoogleMedia();
  it.each([
    { status: 429, maxRetries: 0, attempts: 1 },
    { status: 429, maxRetries: 3, attempts: 4 },
    { status: 503, maxRetries: 0, attempts: 3 },
  ])(
    'applies scheduler maxRetries=$maxRetries to HTTP $status during prediction',
    async ({ status, maxRetries, attempts }) => {
      // Token signing can finish after the initial scheduler timer advance.
      vi.setTimerTickMode('nextTimerAsync');
      const message = status === 429 ? 'Rate limit exceeded' : 'Unavailable';
      for (let i = 0; i < 3; i++) {
        reply({ error: { message } }, { status });
      }
      reply({ predictions: [{ bytesBase64Encoded: 'aGk=', mimeType: 'image/png' }] });
      const config = {
        credentials: JSON.stringify(serviceAccount('fixture')),
        projectId: 'fixture',
        maxRetries,
      };
      const provider = new GoogleImageProvider('imagen-4.0-generate-001', { config });
      const result = await invoke(provider);
      if (maxRetries === 0) {
        expect(result.error).toContain(message);
      } else {
        expect(result.error).toBeUndefined();
        expect(result.output).toBe('data:image/png;base64,aGk=');
      }
      expect(http).toHaveBeenCalledTimes(attempts);
      for (const [request] of http.mock.calls) {
        expect(request.headers.get('authorization')).toBe('Bearer fixture@fixture.invalid');
      }
    },
  );
});
