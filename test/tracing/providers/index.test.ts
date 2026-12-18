import { STATUS_CODES } from 'node:http';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTraceProvider, isExternalTraceProvider } from '../../../src/tracing/providers';

import type { TraceProviderConfig } from '../../../src/tracing/providers/types';

const endpoint = 'https://telemetry.example';
const trace = 'a'.repeat(32);
const configs: TraceProviderConfig[] = [
  { id: 'tempo', endpoint },
  {
    id: 'braintrust',
    endpoint,
    projectId: '12345678-1234-4123-8123-123456789abc',
    auth: { token: 'reader' },
  },
  { id: 'langfuse', endpoint, auth: { username: 'public', password: 'secret' } },
];
afterEach(() => vi.restoreAllMocks());

it('routes local and endpoint-less configurations to the store and rejects unsupported external readers', () => {
  for (const config of [undefined, { id: 'local', endpoint }, { id: 'tempo' }] as const) {
    expect(isExternalTraceProvider(config)).toBe(false);
  }
  expect(() => createTraceProvider({ id: 'local' })).toThrow('TraceStore');
  expect(isExternalTraceProvider({ id: 'jaeger', endpoint })).toBe(true);
  const expectedError = 'Unknown trace provider id: jaeger';
  expect(() => createTraceProvider({ id: 'jaeger', endpoint })).toThrow(expectedError);
});

describe.each(configs)('$id trace reader', (settings) => {
  // Exercise stream ownership without the transport's debug logger cloning the response.
  const config = { ...settings, headers: { 'x-promptfoo-silent': 'true' } };
  it('rejects unsafe or incomplete endpoints and invalid timeouts', () => {
    for (const url of [
      undefined,
      'not-a-url',
      'file:///tmp/traces',
      'https://u:p@host',
      endpoint + '?secret',
      endpoint + '#secret',
      endpoint + '/token-privateTenantCredential123',
    ]) {
      expect(() => createTraceProvider({ ...config, endpoint: url }), url).toThrow();
    }
    expect(() => createTraceProvider({ ...config, timeout: -1 })).toThrow(/timeout/i);
  });

  it('rejects untrusted trace IDs before sending the request', async () => {
    const network = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({}));
    const reader = createTraceProvider(config);
    for (const id of ['../../admin', '0'.repeat(32), 'abc123']) {
      await expect(reader.fetchTrace(id)).rejects.toThrow(/trace id/i);
    }
    expect(network).not.toHaveBeenCalled();
  });

  it('classifies HTTP errors, releasing each response without retrying at the transport', async () => {
    const network = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected retry'));
    const reader = createTraceProvider(config);
    for (const [status, retryable] of [
      [401, false],
      [408, true],
      [429, true],
      [500, true],
      [503, true],
    ] as const) {
      const cancel = vi.fn();
      network.mockResolvedValueOnce(
        new Response(new ReadableStream({ cancel }), {
          status,
          statusText: STATUS_CODES[status],
          headers: { 'content-length': '10485761' },
        }),
      );
      const pending = reader.fetchTrace(trace);
      await expect(pending).rejects.toMatchObject({ statusCode: status, retryable });
      expect(cancel).toHaveBeenCalledOnce();
    }
    expect(network).toHaveBeenCalledTimes(5);
  });

  it('releases a missing endpoint and distinguishes a BTQL configuration error from an unindexed trace', async () => {
    const cancel = vi.fn();
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    fetchSpy.mockResolvedValue(new Response(new ReadableStream({ cancel }), { status: 404 }));
    const result = createTraceProvider(config).fetchTrace(trace);
    if (config.id === 'braintrust') {
      await expect(result).rejects.toMatchObject({
        statusCode: 404,
        retryable: false,
        message: expect.stringContaining('check the endpoint and project configuration'),
      });
    } else {
      expect(await result).toBeNull();
    }
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('cancels a declared or streamed body exceeding 10 MiB', async () => {
    const size = 10 * 1024 * 1024 + 1;
    const network = vi.spyOn(globalThis, 'fetch');
    for (const declared of [String(size), '1', undefined]) {
      const cancel = vi.fn();
      const body = new ReadableStream({
        start(controller) {
          if (declared !== String(size)) {
            controller.enqueue(new Uint8Array(size));
          }
        },
        cancel,
      });
      const headers = declared ? { 'content-length': declared } : undefined;
      network.mockResolvedValueOnce(new Response(body, { headers }));
      const pending = createTraceProvider(config).fetchTrace(trace);
      await expect(pending).rejects.toThrow('maximum response size');
      expect(cancel).toHaveBeenCalledOnce();
    }
  });

  it('blocks redirects and forwards caller cancellation to the network', async () => {
    const caller = new AbortController();
    const reason = new Error('canceled trace');
    let signal: AbortSignal | null | undefined;
    let redirect: RequestRedirect | undefined;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      signal = init?.signal;
      redirect = init?.redirect;
      caller.abort(reason);
      throw reason;
    });
    const pending = createTraceProvider(config).fetchTrace(trace, { abortSignal: caller.signal });
    await expect(pending).rejects.toThrow();
    expect(redirect).toBe('error');
    expect(signal?.reason).toBe(reason);
  });
});
