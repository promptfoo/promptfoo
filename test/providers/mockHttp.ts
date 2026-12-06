import { beforeEach, vi } from 'vitest';
import { mockProcessEnv } from '../util/utils';

export function mockHttp(envPrefix: string) {
  const send = vi.fn<(request: Request) => Promise<Response>>();
  beforeEach(() => {
    const restoreEnv = mockProcessEnv({}, { clearPrefixes: [envPrefix] });
    send
      .mockReset()
      .mockImplementation(async () =>
        Response.json({ error: 'Unexpected request' }, { status: 400 }),
      );
    const fetch = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation((url, init) => send(new Request(url, init)));
    return () => {
      fetch.mockRestore();
      restoreEnv();
    };
  });
  return send;
}
