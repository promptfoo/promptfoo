import { STATUS_CODES } from 'node:http';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadApiProvider } from '../../../src/providers';
import { ElevenLabsClient } from '../../../src/providers/elevenlabs/client';
import {
  ElevenLabsAPIError,
  ElevenLabsAuthError,
  ElevenLabsRateLimitError,
} from '../../../src/providers/elevenlabs/errors';
import { mockHttp } from '../mockHttp';
import { audioFile, blockNext, context } from './fixtures';

const send = mockHttp('ELEVENLABS_');

it.each(['agents', 'alignment', 'history', 'isolation', 'stt', 'tts'])(
  'requires credentials to load elevenlabs:%s',
  async (capability) => {
    await expect(loadApiProvider('elevenlabs:' + capability)).rejects.toThrow('ELEVENLABS_API_KEY');
    expect(send).not.toHaveBeenCalled();
  },
);

describe('ElevenLabs HTTP client', () => {
  const client = new ElevenLabsClient({
    apiKey: 'client-key',
    baseUrl: 'https://example.org/custom',
    retries: 2,
    timeout: 5000,
  });
  afterEach(() => vi.useRealTimers());

  it.each([
    { method: 'post', status: 200, contentType: 'application/json' },
    { method: 'post', status: 200, contentType: 'audio/mpeg' },
    { method: 'post', status: 400, contentType: 'application/json' },
    { method: 'get', status: 200, contentType: 'application/json' },
    { method: 'get', status: 400, contentType: 'application/json' },
    { method: 'delete', status: 400, contentType: 'application/json' },
    { method: 'upload', status: 200, contentType: 'application/json' },
    { method: 'upload', status: 200, contentType: 'audio/mpeg' },
    { method: 'upload', status: 400, contentType: 'application/json' },
  ])(
    'times out a stalled $method body ($status, $contentType)',
    async ({ method, status, contentType }) => {
      vi.useFakeTimers();
      const options = { signal: new AbortController().signal };
      send.mockImplementation(async ({ signal }) => {
        const response = new Response(null, { status, headers: { 'content-type': contentType } });
        const stalledBody = () =>
          new Promise<never>((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), {
              once: true,
            });
          });
        response.json = stalledBody;
        response.text = stalledBody;
        response.arrayBuffer = stalledBody;
        return response;
      });
      const pending =
        method === 'post'
          ? client.post('/test', {})
          : method === 'get'
            ? client.get('/test', options)
            : method === 'delete'
              ? client.delete('/test', options)
              : client.upload('/test', Buffer.from('audio'), 'test.mp3');
      const outcome = pending.then(
        () => 'resolved',
        (error: Error) => error.name,
      );
      await vi.advanceTimersByTimeAsync(5000);
      expect(await Promise.race([outcome, Promise.resolve('still pending')])).toBe('AbortError');
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each(['alignment', 'isolation'])(
    'aborts a stalled %s upload at its configured deadline',
    async (capability) => {
      const provider = await loadApiProvider('elevenlabs:' + capability, {
        options: { config: { apiKey: 'key', timeout: 250 } },
      });
      vi.useFakeTimers();
      const started = blockNext(send);
      const pending = provider.callApi('hi', context({ audioFile: audioFile() }));
      const { signal } = await started;
      vi.advanceTimersByTime(249);
      expect(signal.aborted).toBe(false);
      vi.advanceTimersByTime(1);
      expect(signal.aborted).toBe(true);
      expect((await pending).error).toContain('aborted');
    },
  );

  it.each(['get', 'delete'] as const)(
    '%s preserves caller headers and authenticates with the client key',
    async (method) => {
      const headers = { 'Xi-Api-Key': 'untrusted', 'X-Request-Id': '123' };
      const result = method === 'get' ? { voice_id: 'alice' } : undefined;
      send.mockResolvedValueOnce(
        result ? Response.json(result) : new Response(null, { status: 204 }),
      );
      expect(
        await client[method]('/voices/alice', {
          headers: method === 'get' ? headers : new Headers(headers),
        }),
      ).toEqual(result);
      const request = send.mock.calls[0][0];
      expect(request.url).toBe('https://example.org/custom/voices/alice');
      expect(request.method).toBe(method.toUpperCase());
      expect(request.headers.get('xi-api-key')).toBe('client-key');
      expect(request.headers.get('x-request-id')).toBe('123');
    },
  );

  it('sends multipart POSTs with the actual form boundary', async () => {
    const form = new FormData();
    form.append('name', 'Alice');
    send.mockResolvedValueOnce(Response.json({ voice_id: 'new' }));
    expect(
      await client.post('/voices/add', form, {
        headers: [
          ['Content-Type', 'application/json'],
          ['X-Request-Id', '123'],
        ],
      }),
    ).toEqual({ voice_id: 'new' });
    const request = send.mock.calls[0][0];
    expect(request.headers.get('x-request-id')).toBe('123');
    expect((await request.formData()).get('name')).toBe('Alice');
  });

  it('does not replay a POST with a blank idempotency key', async () => {
    send.mockRejectedValueOnce(new Error('offline'));
    await expect(
      client.post('/create', {}, { headers: { 'Idempotency-Key': ' ' } }),
    ).rejects.toThrow('offline');
    expect(send).toHaveBeenCalledOnce();
  });

  it('retries a keyed POST with the same idempotency key and JSON payload', async () => {
    vi.useFakeTimers();
    send
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(Response.json({ agent_id: 'agent' }));
    const response = client.post(
      '/create',
      { name: 'test' },
      { headers: new Headers({ 'Idempotency-Key': '123', 'Xi-Api-Key': 'wrong' }) },
    );
    await vi.runAllTimersAsync();
    expect(await response).toEqual({ agent_id: 'agent' });
    expect(send).toHaveBeenCalledTimes(2);
    for (const [request] of send.mock.calls) {
      expect(request.method).toBe('POST');
      expect(request.headers.get('idempotency-key')).toBe('123');
      expect(request.headers.get('xi-api-key')).toBe('client-key');
      expect(request.headers.get('content-type')).toBe('application/json');
      expect(await request.json()).toEqual({ name: 'test' });
    }
  });

  it('honors the retry budget and clears failed attempt deadlines before backoff', async () => {
    vi.useFakeTimers();
    send.mockRejectedValue(new Error('offline'));
    const pending = expect(
      client.post('/create', {}, { allowRetriesForNonIdempotent: true }),
    ).rejects.toThrow('offline');
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(3000);
    await pending;
    expect(send).toHaveBeenCalledTimes(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('releases the request deadline when JSON serialization fails', async () => {
    vi.useFakeTimers();
    await expect(client.post('/create', { value: BigInt(1) })).rejects.toThrow(TypeError);
    expect(send).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    { name: 'an unkeyed POST', retries: 2, allowRetriesForNonIdempotent: false },
    { name: 'an opted-in POST with zero retries', retries: 0, allowRetriesForNonIdempotent: true },
  ])('sends $name once on network failure', async ({ retries, allowRetriesForNonIdempotent }) => {
    send.mockRejectedValueOnce(new Error('offline'));
    const configured = new ElevenLabsClient({ apiKey: 'client-key', retries });
    await expect(configured.post('/create', {}, { allowRetriesForNonIdempotent })).rejects.toThrow(
      'offline',
    );
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each([
    [401, ElevenLabsAuthError],
    [429, ElevenLabsRateLimitError],
    [500, ElevenLabsAPIError],
    [503, ElevenLabsAPIError],
  ] as const)(
    'returns the typed diagnostic for HTTP %s without replaying the request',
    async (status, category) => {
      send.mockResolvedValueOnce(
        new Response('diagnostic', { status, statusText: STATUS_CODES[status] }),
      );
      const response = client.post('/create', {}, { allowRetriesForNonIdempotent: status === 401 });
      await expect(response).rejects.toThrow(category);
      await expect(response).rejects.toThrow('diagnostic');
      expect(send).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    {
      status: 401,
      detail: { code: 'invalid_api_key', message: 'Invalid API key' },
      name: 'ElevenLabsAuthError',
      message: 'Invalid API key',
    },
    {
      status: 404,
      detail: { code: 'voice_not_found', message: 'Voice not found' },
      name: 'ElevenLabsAPIError',
      message: 'Voice not found',
    },
    {
      status: 422,
      detail: [
        { loc: ['body', 'text'], msg: 'Field required', type: 'missing', input: 'private text' },
      ],
      name: 'ElevenLabsAPIError',
      message: '[{"loc":["body","text"],"msg":"Field required","type":"missing"}]',
    },
    {
      status: 429,
      detail: { code: 'concurrent_limit_exceeded', message: 'Too many concurrent requests' },
      name: 'ElevenLabsRateLimitError',
      message: 'Rate limit exceeded: Too many concurrent requests',
    },
    {
      status: 400,
      detail: 'Unsupported model',
      name: 'ElevenLabsAPIError',
      message: 'Unsupported model',
    },
    {
      status: 400,
      detail: null,
      name: 'ElevenLabsAPIError',
      message: 'API request failed',
    },
  ])(
    'reports "$message" from the HTTP $status error detail',
    async ({ status, detail, name, message }) => {
      send.mockResolvedValueOnce(Response.json({ detail }, { status }));
      await expect(client.post('/create', {})).rejects.toMatchObject({ name, message });
    },
  );
});
