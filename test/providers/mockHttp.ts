import { aroundEach, beforeEach, expect, vi } from 'vitest';
import { mockProcessEnv } from '../util/utils';

export function mockHttp(envPrefix: string, cacheScope?: Parameters<typeof aroundEach>[0]) {
  const send = vi.fn<(request: Request) => Promise<Response>>();
  aroundEach((run) => {
    const restoreEnv = mockProcessEnv({}, { clearPrefixes: [envPrefix] });
    return run().finally(restoreEnv);
  });
  beforeEach(() => {
    send
      .mockReset()
      .mockImplementation(async () =>
        Response.json({ error: 'Unexpected request' }, { status: 400 }),
      );
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation((url, init) => send(new Request(url, init)));
    return () => fetch.mockRestore();
  });
  if (cacheScope) {
    aroundEach(cacheScope);
  }
  return send;
}

export function queueJson(
  http: ReturnType<typeof mockHttp>,
  ...args: Parameters<typeof Response.json>
) {
  return http.mockResolvedValueOnce(Response.json(...args));
}

export function omitted(body: Record<string, unknown>, ...keys: string[]) {
  for (const key of keys) {
    expect(body).not.toHaveProperty(key);
  }
}

export function expectHeaders(headers: Headers, expected: Record<string, string | null>) {
  for (const [name, value] of Object.entries(expected)) {
    const header = expect(headers.get(name), name);
    if (value === null) {
      header.toBeNull();
    } else {
      header.toBe(value);
    }
  }
}
