import { expect, it, vi } from 'vitest';
import { checkRemoteHealth, withRemoteHealthCheckCache } from '../../src/util/apiHealth';
import { mockHttp } from '../providers/mockHttp';
import { mockProcessEnv } from './utils';

vi.mock('../../src/globalConfig/globalConfig');
const http = mockHttp('PROMPTFOO_API_KEY');
const url = 'https://custom.example.test/health';

it('shares checks per URL only within a synthesis', async () => {
  const other = 'https://other.example.test/health';
  http.mockImplementation(async () => Response.json({ status: 'OK' }));
  await withRemoteHealthCheckCache(async () => {
    await Promise.all([checkRemoteHealth(url), checkRemoteHealth(url), checkRemoteHealth(other)]);
    await checkRemoteHealth(url);
  });
  await Promise.all([checkRemoteHealth(url), checkRemoteHealth(url)]);
  expect(http.mock.calls.map(([request]) => request.url)).toEqual([url, other, url, url]);
});

it('retries failed and disabled endpoints in the same synthesis', async () => {
  http.mockResolvedValueOnce(new Response(null, { status: 503 }));
  http.mockResolvedValueOnce(Response.json({ status: 'DISABLED' }));
  http.mockResolvedValueOnce(Response.json({ status: 'OK' }));
  await withRemoteHealthCheckCache(async () => {
    for (const status of ['ERROR', 'DISABLED', 'OK']) {
      await expect(checkRemoteHealth(url)).resolves.toMatchObject({ status });
    }
  });
});

it.each([
  [{ status: 'OK' }, 'OK', 'Cloud API is healthy'],
  [{ status: 'DISABLED' }, 'DISABLED', 'remote generation and grading are disabled'],
  [{ status: 'UNKNOWN' }, 'ERROR', 'Unknown error'],
  [{ status: 'MAINTENANCE', message: 'Down for maintenance' }, 'ERROR', 'Down for maintenance'],
])('reports the API health from %j', async (response, status, message) => {
  http.mockResolvedValueOnce(Response.json(response));
  await expect(checkRemoteHealth(url)).resolves.toEqual({ status, message });
});

it('queries the supplied URL and identifies a configured cloud endpoint', async () => {
  mockProcessEnv({
    PROMPTFOO_API_KEY: 'fixture',
    PROMPTFOO_CLOUD_API_URL: 'https://custom.example.test',
  });
  http.mockResolvedValueOnce(Response.json({ status: 'OK' }));
  await expect(checkRemoteHealth(url)).resolves.toMatchObject({
    status: 'OK',
    message: expect.stringContaining('custom endpoint'),
  });
  expect(http.mock.calls[0][0].url).toBe(url);
});

it('rejects an unhealthy HTTP status even when the body claims success', async () => {
  http.mockResolvedValueOnce(
    Response.json({ status: 'OK' }, { status: 404, statusText: 'Not Found' }),
  );
  await expect(checkRemoteHealth(url)).resolves.toMatchObject({
    status: 'ERROR',
    message: expect.stringContaining('404 Not Found'),
  });
});

it('reports malformed JSON as a failed health check', async () => {
  http.mockResolvedValueOnce(new Response('<html>'));
  await expect(checkRemoteHealth(url)).resolves.toMatchObject({
    status: 'ERROR',
    message: expect.stringMatching(/JSON/i),
  });
});

it('allows generation to proceed if the health request times out', async () => {
  vi.useFakeTimers();
  try {
    http.mockImplementationOnce(() => new Promise(() => {}));
    const check = checkRemoteHealth(url);
    await vi.advanceTimersByTimeAsync(5000);
    await expect(check).resolves.toMatchObject({
      status: 'OK',
      message: expect.stringContaining('timed out'),
    });
  } finally {
    vi.useRealTimers();
  }
});

it('reports a refused connection from the nested transport error', async () => {
  http.mockRejectedValueOnce(new Error('fetch failed', { cause: { code: 'ECONNREFUSED' } }));
  await expect(checkRemoteHealth(url)).resolves.toEqual({
    status: 'ERROR',
    message: 'API is not reachable',
  });
});

it.each(['unable to verify the first certificate', 'self signed certificate in certificate chain'])(
  'identifies the certificate problem %s',
  async (message) => {
    http.mockRejectedValueOnce(new Error(message));
    const result = await checkRemoteHealth(url);
    expect(result.status).toBe('ERROR');
    expect(result.message).toContain('SSL/Certificate issue');
    expect(result.message).toContain(message);
  },
);

it('includes the endpoint, code and underlying reason for other network failures', async () => {
  const cause = Object.assign(new Error('socket closed'), { code: 'ECONNRESET' });
  http.mockRejectedValueOnce(
    Object.assign(new Error('fetch failed', { cause }), { code: 'ERR_NETWORK' }),
  );
  const { status, message } = await checkRemoteHealth(url);
  expect(status).toBe('ERROR');
  expect(message).toContain(url);
  expect(message).toContain('ERR_NETWORK');
  expect(message).toContain('fetch failed');
  expect(message).toContain('socket closed');
});

it('handles a rejection without an Error or cause', async () => {
  http.mockRejectedValueOnce('connection lost');
  const { status, message } = await checkRemoteHealth(url);
  expect(status).toBe('ERROR');
  expect(message).toContain('connection lost');
  expect(message).not.toContain('Cause:');
});
