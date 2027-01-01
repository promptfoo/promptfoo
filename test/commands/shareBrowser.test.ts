import { createCipheriv, createECDH, hkdfSync, randomBytes } from 'node:crypto';
import { request } from 'node:http';

import opener from 'opener';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HOSTED_ORIGIN } from '../../src/globalConfig/hosted';
import logger from '../../src/logger';
import { requestShareLogin } from '../../src/node/shareBrowser';

vi.mock('opener');
vi.mock('../../src/logger');

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

async function begin() {
  const opened = new Promise<URL>((resolve) => {
    vi.mocked(opener).mockImplementation((url) => {
      resolve(new URL(String(url)));
      return { unref: vi.fn() } as unknown as ReturnType<typeof opener>;
    });
  });
  const result = requestShareLogin((message) => logger.info(message));
  const url = await opened;
  expect(url.origin + url.pathname).toBe('https://promptfoo.openai.com/welcome');
  const port = Number(url.searchParams.get('cliPort'));
  const state = url.searchParams.get('cliState')!;
  const key = Buffer.from(url.searchParams.get('cliKey')!, 'base64url');

  function post(
    fields: Record<string, string>,
    headers: Record<string, string> = {},
    path = '/promptfoo/callback',
  ) {
    return new Promise<number | undefined>((resolve, reject) => {
      const req = request(
        {
          hostname: '127.0.0.1',
          port,
          path,
          method: 'POST',
          headers: {
            Origin: HOSTED_ORIGIN,
            'Content-Type': 'application/x-www-form-urlencoded',
            ...headers,
          },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        },
      );
      req.on('error', reject);
      req.end(new URLSearchParams({ state, ...fields }).toString());
    });
  }
  return { result, post, state, key };
}

describe('browser approval for share', () => {
  it('accepts one encrypted response from the hosted page and closes the port', async () => {
    const { post, state, result, key } = await begin();
    const pair = createECDH('prime256v1');
    const pub = pair.generateKeys();
    const iv = randomBytes(12);
    const secret = hkdfSync(
      'sha256',
      pair.computeSecret(key),
      Buffer.from(state, 'base64url'),
      'promptfoo-share-v1',
      32,
    );
    const cipher = createCipheriv('aes-256-gcm', Buffer.from(secret), iv);
    const token = 'sk-promptfoo-cli-synthetic';
    const encrypted = Buffer.concat([cipher.update(token), cipher.final(), cipher.getAuthTag()]);
    const fields = {
      key: pub.toString('base64url'),
      iv: iv.toString('base64url'),
      ciphertext: encrypted.toString('base64url'),
    };

    expect(await post(fields, { Origin: 'null' })).toBe(403);
    expect(await post(fields, { Origin: 'https://untrusted.example' })).toBe(403);
    expect(await post(fields, { Host: 'untrusted.example' })).toBe(403);
    expect(await post(fields, {}, '/other')).toBe(403);
    expect(await post({ ...fields, state: 'unrelated' })).toBe(403);
    expect(await post({ ...fields, ciphertext: 'A'.repeat(90) })).toBe(400);
    expect(await post({ token })).toBe(400);
    expect(await post(fields, { 'Content-Type': 'text/plain' })).toBe(403);
    // Fetch sets this media type for a URLSearchParams body.
    const type = new Response(new URLSearchParams()).headers.get('content-type')!;
    expect(await post(fields, { 'Content-Type': type })).toBe(200);
    await expect(result).resolves.toBe(token);
    await expect(post(fields)).rejects.toThrow();
    expect(JSON.stringify(vi.mocked(logger.info).mock.calls)).not.toContain(token);
  });

  it('allows the user to cancel in the browser', async () => {
    const { post, result } = await begin();
    const rejected = expect(result).rejects.toThrow('cancelled');
    expect(await post({ error: 'access_denied' })).toBe(200);
    await rejected;
    await expect(post({})).rejects.toThrow();
  });

  it('closes an abandoned listener after five minutes', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { post, result } = await begin();
    const rejected = expect(result).rejects.toThrow('timed out');
    vi.advanceTimersByTime(300_000);
    await rejected;
    await expect(post({})).rejects.toThrow();
  });
});
