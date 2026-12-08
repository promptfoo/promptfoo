import { describe, expect, it } from 'vitest';
import {
  discoverTokenEndpoint,
  getOAuthTokenWithExpiry,
  normalizeMcpToolContent,
} from '../../../src/providers/mcp/util';
import { mockHttp } from '../mockHttp';

import type { MCPOAuthClientCredentialsAuth } from '../../../src/providers/mcp/types';

it('renders mixed tool blocks in order and reports the unknown object before serializing it', () => {
  const events: unknown[] = [];
  const unknown = {
    toJSON() {
      events.push('serialize');
      return { resource: { uri: 'file:///literal.txt' } };
    },
  };
  const blocks = [
    '{{secret}}',
    { text: 0, json: 'ignored', data: 'ignored' },
    { text: false },
    { text: '', data: 'ignored' },
    { text: null, json: { count: 2 }, data: 'ignored' },
    { data: ['value'] },
    unknown,
    null,
    3,
  ];
  const output = normalizeMcpToolContent(blocks, (part) => events.push(part));
  expect(output).toBe(
    '{{secret}}\n0\nfalse\n\n{"count":2}\n["value"]\n{"resource":{"uri":"file:///literal.txt"}}\nnull\n3',
  );
  expect(events).toEqual([unknown, 'serialize']);
});

describe('OAuth discovery and token reuse', () => {
  const http = mockHttp('MCP_');
  const auth: MCPOAuthClientCredentialsAuth = {
    type: 'oauth',
    grantType: 'client_credentials',
    clientId: 'reader',
    clientSecret: 'fixture',
  };
  const metadata = (endpoint: string) => Response.json({ token_endpoint: endpoint });
  const token = (name: string, lifetime = 3600) =>
    Response.json({ access_token: name, expires_in: lifetime });
  const urls = () => http.mock.calls.map(([r]) => r.url);

  it('discovers a token at the origin root for a server without a path', async () => {
    http.mockResolvedValueOnce(metadata('https://mcp.example.com/token'));
    await expect(discoverTokenEndpoint('https://mcp.example.com')).resolves.toBe(
      'https://mcp.example.com/token',
    );
    expect(urls()).toEqual(['https://mcp.example.com/.well-known/oauth-authorization-server']);
  });

  it.each(['/realms/test', '/realms/test///'])(
    'falls back from path-appended to RFC 8414 to root discovery for %s',
    async (path) => {
      http
        .mockRejectedValueOnce(new Error('network error'))
        .mockResolvedValueOnce(
          Response.json({ authorization_endpoint: 'https://example.com/authorize' }),
        )
        .mockResolvedValueOnce(metadata('https://example.com/token'));
      await expect(discoverTokenEndpoint('https://example.com' + path)).resolves.toBe(
        'https://example.com/token',
      );
      expect(urls()).toEqual([
        'https://example.com/realms/test/.well-known/oauth-authorization-server',
        'https://example.com/.well-known/oauth-authorization-server/realms/test',
        'https://example.com/.well-known/oauth-authorization-server',
      ]);
    },
  );

  it('rejects a token endpoint advertised in a failed response', async () => {
    http.mockResolvedValueOnce(
      Response.json({ token_endpoint: 'https://example.com/token' }, { status: 404 }),
    );
    await expect(discoverTokenEndpoint('https://example.com')).rejects.toThrow(
      /Failed to discover OAuth token endpoint/,
    );
  });

  it.each([
    ['empty', ''],
    ['malformed', 'not a url'],
    ['non-HTTP', 'ftp://skip.example.com/token'],
    ['cross-origin', 'https://unrelated.example.net/token'],
    ['scheme-mismatched', 'http://skip.example.com/token'],
    ['port-mismatched', 'https://skip.example.com:8443/token'],
    ['credentialed', 'https://user:password@skip.example.com/token'],
    ['username-only', 'https://user@skip.example.com/token'],
    ['password-only', 'https://:password@skip.example.com/token'],
  ])('skips a %s token endpoint and keeps discovering', async (kind, endpoint) => {
    const valid = 'https://skip.example.com/token';
    http.mockResolvedValueOnce(metadata(endpoint)).mockResolvedValueOnce(metadata(valid));
    await expect(discoverTokenEndpoint('https://skip.example.com/' + kind)).resolves.toBe(valid);
  });

  it('cancels metadata discovery without attempting the next URL', async () => {
    const controller = new AbortController();
    const reason = new Error('discovery cancelled');
    http.mockImplementationOnce(async (request) => {
      controller.abort(reason);
      request.signal.throwIfAborted();
      return metadata('https://cancel.example.com/token');
    });
    await expect(
      discoverTokenEndpoint('https://cancel.example.com/mcp', controller.signal),
    ).rejects.toBe(reason);
    expect(http).toHaveBeenCalledOnce();
  });

  it('scopes cached tokens by the discovered token endpoint', async () => {
    http
      .mockResolvedValueOnce(metadata('https://agent-a.example.com/oauth/token'))
      .mockResolvedValueOnce(token('token-a'))
      .mockResolvedValueOnce(metadata('https://agent-b.example.com/oauth/token'))
      .mockResolvedValueOnce(token('token-b'));
    expect(await getOAuthTokenWithExpiry(auth, 'https://agent-a.example.com/a2a')).toMatchObject({
      accessToken: 'token-a',
    });
    expect(await getOAuthTokenWithExpiry(auth, 'https://agent-b.example.com/a2a')).toMatchObject({
      accessToken: 'token-b',
    });
    expect(urls()).toEqual([
      'https://agent-a.example.com/a2a/.well-known/oauth-authorization-server',
      'https://agent-a.example.com/oauth/token',
      'https://agent-b.example.com/a2a/.well-known/oauth-authorization-server',
      'https://agent-b.example.com/oauth/token',
    ]);
  });

  it('shares equivalent scopes and exchanges credentials for a different scope', async () => {
    const request = (scopes: string | string[]) =>
      getOAuthTokenWithExpiry({
        ...auth,
        tokenUrl: 'https://scoped.example.com/token',
        scopes,
      });
    http.mockImplementation(async (req) => token(String((await req.formData()).get('scope'))));
    await expect(request(' read  write ')).resolves.toMatchObject({ accessToken: 'read write' });
    await expect(request(['read', 'write'])).resolves.toMatchObject({ accessToken: 'read write' });
    await expect(request('read')).resolves.toMatchObject({ accessToken: 'read' });
    expect(http).toHaveBeenCalledTimes(2);
  });

  it('shares a replacement for a rejected token and recovers from a failed exchange', async () => {
    const credentials = { ...auth, tokenUrl: 'https://rejected-token.example.com/token' };
    const request = async (rejected?: string) =>
      (await getOAuthTokenWithExpiry(credentials, undefined, rejected)).accessToken;
    http
      .mockResolvedValueOnce(token('revoked'))
      .mockResolvedValueOnce(token('fresh'))
      .mockRejectedValueOnce(new Error('token endpoint down'))
      .mockResolvedValueOnce(token('retried'));
    expect(await Promise.all([request(), request()])).toEqual(['revoked', 'revoked']);
    expect(await Promise.all([request('revoked'), request('revoked')])).toEqual(['fresh', 'fresh']);
    expect(await request('revoked')).toBe('fresh');
    await expect(request('fresh')).rejects.toThrow('token endpoint down');
    expect(await request('fresh')).toBe('retried');
  });
});
