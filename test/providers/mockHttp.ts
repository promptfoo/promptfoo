import { aroundEach, beforeEach, vi } from 'vitest';
import { mockProcessEnv } from '../util/utils';

export function mockHttp(envPrefix: string) {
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
  return send;
}
