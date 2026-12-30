import { randomUUID } from 'node:crypto';
import path from 'node:path';

import { afterEach, aroundEach, describe, expect, it, vi } from 'vitest';
import { withCacheEnabled, withCacheNamespace } from '../../../src/cache';
import cliState from '../../../src/cliState';
import logger from '../../../src/logger';
import { loadApiProvider } from '../../../src/providers';
import { HttpProvider } from '../../../src/providers/http';
import { createOAuthToken } from '../../factories/literalFixtures';
import { createDeferred } from '../../util/utils';
import { mockHttp } from '../mockHttp';
import { configDirectory, receiveHttp } from './receiver';

import type { CallApiContextParams } from '../../../src/types/providers';

function context(vars: CallApiContextParams['vars'] = {}): CallApiContextParams {
  return { prompt: { raw: 'test', label: 'test' }, vars, bustCache: true };
}

const grant = {
  type: 'oauth',
  grantType: 'client_credentials',
  clientId: 'client-id',
  clientSecret: '{{user}}',
};
const post = { method: 'POST', body: { prompt: '{{prompt}}' } };
const bearer = { authorization: 'Bearer {{token}}' };

function fileAuth(filename: string) {
  return { type: 'file', path: filename };
}

function hook(source: string) {
  return fileAuth(path.join(configDirectory({ 'auth.mjs': source }), 'auth.mjs'));
}

function raw(host: string, body = '{"prompt":"{{prompt}}"}', headers = '') {
  return {
    request: `POST /api HTTP/1.1\nHost: ${host}\n${headers}Content-Type: application/json\n\n${body}`,
  };
}

function load(origin: string, config: Record<string, unknown>) {
  return loadApiProvider('http', {
    options: { config: { url: origin + '/api', ...post, ...config } },
  });
}

afterEach(() => vi.restoreAllMocks());

describe('token cache', () => {
  aroundEach((run) => withCacheNamespace(randomUUID(), () => withCacheEnabled(true, run)));
  const http = mockHttp('HTTP_AUTH_');
  const tokenUrl = 'https://issuer.invalid/token';
  const fileIssuer = `
    export default async ({ vars }) => {
      const response = await fetch('${tokenUrl}', { method: 'POST', body: vars.user });
      if (!response.ok) throw new Error(await response.text());
      return response.json();
    }
  `;

  function setup(kind: string, issue: (user: string) => Promise<string | null>, lifetime?: number) {
    const auth = kind === 'oauth' ? { ...grant, tokenUrl } : hook(fileIssuer);
    const failure = kind === 'oauth' ? 'invalid_client' : 'file auth failed';
    const target = new HttpProvider('https://resource.invalid/api', {
      config: {
        method: 'GET',
        auth,
        headers: kind === 'file' ? bearer : {},
      },
    });
    http.mockImplementation(async (request) => {
      if (request.url === tokenUrl) {
        const user =
          kind === 'oauth' ? (await request.formData()).get('client_secret') : await request.text();
        const token = await issue(String(user));
        if (token === null) {
          return Response.json({ access_token: 'untrusted', error: failure }, { status: 401 });
        }
        return Response.json(
          kind === 'oauth'
            ? { access_token: token, expires_in: lifetime }
            : {
                token,
                expiration: lifetime === undefined ? undefined : Date.now() + 1000 * lifetime,
              },
        );
      }
      return new Response(request.headers.get('authorization'));
    });
    const send = async (user: string) => (await target.callApi('input', context({ user }))).output;
    return { send, failure, cache: target['authTokenCache'] };
  }

  describe.each(['oauth', 'file'])('%s', (kind) => {
    it('shares the pending token per principal and refreshes at the one-minute boundary', async () => {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(0);
      let generation = 0;
      const issue = vi.fn(async () => String(++generation));
      const { send, cache } = setup(kind, issue, 61);
      await expect(Promise.all([send('secret-a'), send('secret-a')])).resolves.toEqual([
        'Bearer 1',
        'Bearer 1',
      ]);
      await expect(send('secret-b')).resolves.toBe('Bearer 2');
      expect([...cache.keys()].join()).not.toMatch(/secret-a|secret-b|client-id/);
      clock.mockReturnValue(999);
      await expect(send('secret-a')).resolves.toBe('Bearer 1');
      clock.mockReturnValue(1000);
      await expect(send('secret-a')).resolves.toBe('Bearer 3');
      expect(issue.mock.calls).toEqual([['secret-a'], ['secret-b'], ['secret-a']]);
      // The expired secret-b entry is pruned while storing the new token.
      expect(cache.size).toBe(1);
    });

    it('fails the originating call and shares a single retry among its waiters', async () => {
      const first = createDeferred<string | null>();
      const issue = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue('retry-token');
      const { send, failure } = setup(kind, issue);
      const origin = send('alice');
      await vi.waitFor(() => expect(issue).toHaveBeenCalledOnce());
      const waiters = [send('alice'), send('alice')];
      first.resolve(null);
      await expect(origin).rejects.toThrow(failure);
      await expect(Promise.all(waiters)).resolves.toEqual([
        'Bearer retry-token',
        'Bearer retry-token',
      ]);
      expect(issue).toHaveBeenCalledTimes(2);
      expect(http).toHaveBeenCalledTimes(4);
    });

    it('returns each refreshed token to its caller even when the 256-entry cache evicts it', async () => {
      const release = createDeferred<void>();
      const issue = vi.fn(async (user: string) => {
        await release.promise;
        return user + '-key';
      });
      const { send, cache } = setup(kind, issue);
      const users = Array.from({ length: 257 }, (_, i) => 'user-' + i);
      const pending = users.map(send);
      await vi.waitFor(() => expect(issue).toHaveBeenCalledTimes(257), { timeout: 5000 });
      release.resolve();
      await expect(Promise.all(pending)).resolves.toEqual(
        users.map((user) => 'Bearer ' + user + '-key'),
      );
      expect(cache.size).toBe(256);
    });
  });

  it('reissues the least recently used credential after overflow', async () => {
    let generation = 0;
    const { send } = setup('file', async () => String(++generation));
    for (let i = 0; i < 256; i++) {
      await send('user-' + i);
    }
    await send('user-0');
    await send('user-256');
    await expect(send('user-0')).resolves.toBe('Bearer 1');
    await expect(send('user-256')).resolves.toBe('Bearer 257');
    await expect(send('user-1')).resolves.toBe('Bearer 258');
  });
});

function issuer() {
  let n = 0;
  return receiveHttp(({ url }, res) =>
    res.end(url === '/api' ? 'ok' : JSON.stringify(createOAuthToken('token-' + ++n))),
  );
}

function json(body: Buffer) {
  return JSON.parse(body.toString());
}

function form(body: Buffer) {
  return Object.fromEntries(new URLSearchParams(body.toString()));
}

it('shares a password grant for identical credentials and reissues when any rendered field changes', async () => {
  const { origin, requests } = await issuer();
  const auth = {
    type: 'oauth',
    grantType: 'password',
    tokenUrl: origin + '/{{issuer}}',
    username: '{{user}}',
    password: '{{password}}',
    scopes: ['read', '{{scope}}'],
  };
  const client = new HttpProvider(origin + '/api', {
    config: {
      ...post,
      auth,
      headers: { 'X-Auth-Token': '{{token}}' },
      body: { token: '{{token}}' },
    },
  });
  const base = { issuer: 'one', user: 'alice', password: 'p+&word', scope: 'write', token: 'old' };
  const others = [
    { ...base, issuer: 'two' },
    { ...base, user: 'bob' },
    { ...base, password: 'other' },
    { ...base, scope: 'admin' },
  ];
  const send = (prompt: string, vars = base) => client.callApi(prompt, context(vars));
  await Promise.all([send('first'), send('second')]);
  for (const vars of others) {
    await send('next', vars);
  }

  const forms = requests.filter((req) => req.url !== '/api');
  expect(forms.map((req) => [req.url, form(req.body)])).toEqual(
    [base, ...others].map(({ issuer, user, password, scope }) => [
      '/' + issuer,
      { grant_type: 'password', username: user, password, scope: 'read ' + scope },
    ]),
  );
  expect(forms[0]).toMatchObject({
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
  });
  const resource = requests.filter((req) => req.url === '/api');
  expect(
    resource.map(({ headers, body }) => [
      headers.authorization,
      headers['x-auth-token'],
      json(body),
    ]),
  ).toEqual(
    ['token-1', 'token-1', 'token-2', 'token-3', 'token-4', 'token-5'].map((token) => [
      'Bearer ' + token,
      token,
      { token },
    ]),
  );
  expect(base.token).toBe('old');
  await expect(client.getHeaders({}, {})).resolves.not.toHaveProperty('authorization');
});

it('keeps a raw request bound to its client ID while another token is issued', async () => {
  const { origin, host, requests } = await issuer();
  const started = createDeferred<void>();
  const release = createDeferred<void>();
  const client = await load(origin, {
    auth: { ...grant, tokenUrl: origin + '/token', clientId: '{{user}}', clientSecret: 'shared' },
    ...raw(host),
    transformRequest: async (prompt: string) => {
      if (prompt === 'first') {
        started.resolve();
        await release.promise;
      }
      return prompt;
    },
  });
  const pending = client.callApi('first', context({ user: 'alice' }));
  await started.promise;
  await client.callApi('second', context({ user: 'bob' }));
  release.resolve();
  await pending;
  expect(requests.map((req) => req.url)).toEqual(['/token', '/token', '/api', '/api']);
  expect(requests.slice(0, 2).map((req) => form(req.body))).toEqual([
    { grant_type: 'client_credentials', client_id: 'alice', client_secret: 'shared' },
    { grant_type: 'client_credentials', client_id: 'bob', client_secret: 'shared' },
  ]);
  expect(
    requests.slice(2).map(({ headers, body }) => [headers.authorization, json(body).prompt]),
  ).toEqual([
    ['Bearer token-2', 'second'],
    ['Bearer token-1', 'first'],
  ]);
});

it('uses the file hook’s token and expiry in the session, query, headers, template and transform', async () => {
  const { origin, requests } = await receiveHttp((request, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(request.url === '/session' ? { sessionId: 'fixture-session' } : {}));
  });
  const warn = vi.spyOn(logger, 'warn');
  const info = vi.spyOn(logger, 'info');
  vi.spyOn(Date, 'now').mockReturnValue(123456789 - 42000);
  const auth = hook(
    "export default ({ vars }) => ({ token: vars.prompt + '-key', expiration: 123456789 });",
  );
  const client = await load(origin, {
    auth,
    session: {
      url: origin + '/session',
      headers: { ...bearer, 'X-Expiry': '{{expiration}}' },
      body: { token: '{{token}}', expiration: '{{expiration}}' },
      responseParser: 'data.body.sessionId',
    },
    headers: { ...bearer, 'X-Expiry': '{{expiration}}' },
    queryParams: { access_token: '{{token}}' },
    transformRequest: (_p: string, vars: Record<string, unknown>) =>
      JSON.stringify([vars.token, vars.expiration]),
    body: { token: '{{token}}', transformed: '{{prompt}}' },
  });
  const ctx = context({ token: 'old', expiration: 1 });
  await client.callApi('input', ctx);
  expect(requests[0]).toMatchObject({
    url: '/session',
    headers: { authorization: 'Bearer input-key', 'x-expiry': '123456789' },
  });
  expect(json(requests[0].body)).toEqual({ token: 'input-key', expiration: '123456789' });
  expect(requests[1]).toMatchObject({
    url: '/api?access_token=input-key',
    headers: { authorization: 'Bearer input-key', 'x-expiry': '123456789' },
  });
  expect(json(requests[1].body)).toEqual({
    token: 'input-key',
    transformed: ['input-key', 123456789],
  });
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('`token` is already defined'));
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('`expiration` is already defined'));
  expect(info).toHaveBeenCalledWith(expect.stringContaining('expires in 42 seconds'));
  expect(ctx.vars).toEqual({ token: 'old', expiration: 1 });
});

it('selects a relative named TypeScript hook and renders its token in a raw request', async () => {
  const { origin, host, requests } = await receiveHttp();
  const dir = configDirectory({
    'auth/token.ts':
      "export function buildAuth({ vars }: { vars: { prompt: string } }) { return { token: 'named-' + vars.prompt }; }",
  });
  const info = vi.spyOn(logger, 'info');
  const client = await load(origin, {
    auth: fileAuth('file://./auth/token.ts:buildAuth'),
    ...raw(host, '{"token":"{{token}}"}', 'Authorization: Bearer {{token}}\n'),
  });
  await cliState.withBasePath(dir, () => client.callApi('input'));
  expect(requests[0].headers.authorization).toBe('Bearer named-input');
  expect(json(requests[0].body)).toEqual({ token: 'named-input' });
  expect(info).toHaveBeenCalledWith(expect.stringContaining('never expires'));
});

it('calls the relative Python get_auth default and reports a missing selected function', async () => {
  const { origin, requests } = await receiveHttp();
  const dir = configDirectory({
    'auth/token.py': "def get_auth(ctx):\n    return {'token': 'py-' + ctx['vars']['prompt']}\n",
  });
  async function send(filename: string) {
    const client = await load(origin, { auth: fileAuth(filename), headers: bearer });
    return cliState.withBasePath(dir, () => client.callApi('input'));
  }
  await send('./auth/token.py');
  await expect(send('file://./auth/token.py:missing_auth')).rejects.toThrow('missing_auth');
  expect(requests.map((r) => r.headers.authorization)).toEqual(['Bearer py-input']);
});

it('isolates each call context field that the auth function uses', async () => {
  const { origin, requests } = await receiveHttp();
  const auth = hook(
    `export default ({ testCaseId, repeatIndex, test }) => ({
      token: [testCaseId, repeatIndex, test.metadata.tenant].join('-'),
    });`,
  );
  const client = new HttpProvider(origin + '/api', {
    config: { method: 'GET', auth, headers: bearer },
  });
  const base = {
    ...context(),
    testCaseId: 'case-a',
    repeatIndex: 0,
    test: { metadata: { tenant: 'tenant-a' } },
  };
  for (const override of [
    {},
    { testCaseId: 'case-b' },
    { repeatIndex: 1 },
    { test: { metadata: { tenant: 'tenant-b' } } },
  ]) {
    await client.callApi('test', { ...base, ...override });
  }
  expect(requests.map((r) => r.headers.authorization)).toEqual([
    'Bearer case-a-0-tenant-a',
    'Bearer case-b-0-tenant-a',
    'Bearer case-a-1-tenant-a',
    'Bearer case-a-0-tenant-b',
  ]);
  expect([...client['authTokenCache'].keys()].join()).not.toMatch(/case-a|tenant-a/);
});

it('rejects malformed file credentials before dispatch and accepts a token with null expiry', async () => {
  const { origin, requests } = await receiveHttp();
  const auth = hook('export default ({ vars }) => JSON.parse(vars.prompt);');
  const client = await load(origin, { auth, headers: bearer });
  for (const result of [
    null,
    'token',
    { expiration: 123 },
    { token: '' },
    { token: 'abc', expiration: 'soon' },
  ]) {
    await expect(client.callApi(JSON.stringify(result))).rejects.toThrow(
      'Failed to refresh file auth token',
    );
  }
  await client.callApi('{"token":"valid","expiration":null}');
  expect(requests.map((r) => r.headers.authorization)).toEqual(['Bearer valid']);
});

it('identifies missing JavaScript files and exports before dispatch', async () => {
  const { origin, requests } = await receiveHttp();
  const dir = configDirectory({ 'empty.mjs': 'export default {};' });
  const send = async (file: string) =>
    (await load(origin, { auth: fileAuth(path.join(dir, file)) })).callApi('input');
  await expect(send('absent.mjs')).rejects.toThrow('absent.mjs');
  await expect(send('empty.mjs')).rejects.toThrow('JavaScript file must export a function');
  expect(requests).toHaveLength(0);
});

it.each(['structured', 'raw'])(
  'sends configured bearer, Basic and API-key credentials in %s mode',
  async (mode) => {
    const { origin, host, requests } = await receiveHttp();
    const config = mode === 'raw' ? raw(host) : {};
    const authorize = (auth: Record<string, string>) => load(origin, { ...config, auth });
    const client = await authorize({ type: 'bearer', token: '{{secret}}' });
    await client.callApi('input', context({ secret: 'caller-token' }));
    const basic = await authorize({ type: 'basic', username: '{{name}}', password: '{{secret}}' });
    await basic.callApi('input', context({ name: 'üser', secret: 'p:word' }));
    const key = await authorize({
      type: 'api_key',
      keyName: '{{headerName}}',
      value: '{{secret}}',
      placement: 'header',
    });
    await key.callApi('input', context({ headerName: 'X-Acme-Key', secret: 'first-key' }));
    await key.callApi('input', context({ headerName: 'Authorization', secret: 'second-key' }));
    expect(requests.map(({ headers }) => [headers.authorization, headers['x-acme-key']])).toEqual([
      ['Bearer caller-token', undefined],
      ['Basic w7xzZXI6cDp3b3Jk', undefined],
      [undefined, 'first-key'],
      ['second-key', undefined],
    ]);
    const queryConfig =
      mode === 'raw'
        ? { request: raw(host).request.replace(' /api ', ' /api?page=1 ') }
        : { url: origin + '/api?page=1' };
    const queryKey = await load(origin, {
      ...queryConfig,
      auth: { type: 'api_key', keyName: 'api_key', value: '{{secret}}', placement: 'query' },
    });
    await queryKey.callApi('input', context({ secret: 'fixture&key' }));
    const receivedQuery = new URL(requests[4].url, origin).searchParams;
    expect([...receivedQuery.entries()]).toEqual([
      ['page', '1'],
      ['api_key', 'fixture&key'],
    ]);
  },
);

describe('refreshable bearer credentials', () => {
  const auth = (origin: string, token = 'initial') => ({
    type: 'bearer',
    token,
    refresh: { tokenUrl: origin + '/token', clientId: 'client + id', refreshToken: 'r1+&' },
  });

  it.each(['raw', 'structured'])(
    'retries a %s 401 once, rotates in memory and refreshes before expiry',
    async (mode) => {
      const now = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
      let count = 0;
      const { origin, host, requests } = await receiveHttp((req, res) => {
        if (req.url === '/token') {
          count++;
          res.end(
            JSON.stringify({
              access_token: 'a' + count,
              expires_in: 30,
              ...(count === 1 && { refresh_token: 'r2' }),
            }),
          );
        } else {
          res.statusCode = req.headers.authorization === 'Bearer initial' ? 401 : 200;
          res.end('ok');
        }
      });
      const config = auth(origin);
      const target = await load(origin, { ...(mode === 'raw' && raw(host)), auth: config });
      await target.callApi('hello', context());
      await target.callApi('again', context());
      clock.mockReturnValue(now + 29_000);
      await target.callApi('next', context());
      clock.mockReturnValue(now + 60_000);
      await target.callApi('last', context());
      const grants = requests.filter((r) => r.url === '/token');
      expect(grants.map((r) => Object.fromEntries(new URLSearchParams(r.body.toString())))).toEqual(
        ['r1+&', 'r2', 'r2'].map((refresh_token) => ({
          grant_type: 'refresh_token',
          refresh_token,
          client_id: 'client + id',
        })),
      );
      for (const grant of grants) {
        expect(grant.method).toBe('POST');
        expect(grant.headers.authorization).toBeUndefined();
        expect(grant.headers['content-type']).toBe('application/x-www-form-urlencoded');
      }
      const calls = requests.filter((r) => r.url === '/api');
      expect(calls.map((r) => r.headers.authorization)).toEqual([
        'Bearer initial',
        'Bearer a1',
        'Bearer a1',
        'Bearer a2',
        'Bearer a3',
      ]);
      expect(calls[0].body).toEqual(calls[1].body);
      expect(config).toEqual(auth(origin));
    },
  );

  it('shares one refresh across concurrent rejections and does not retry a second 401', async () => {
    const { origin, requests } = await receiveHttp((req, res) => {
      if (req.url === '/token') {
        res.end(JSON.stringify({ access_token: 'replacement', refresh_token: 'rotated' }));
      } else {
        res.writeHead(401).end('unauthorized');
      }
    });
    const target = await load(origin, {
      auth: auth(origin),
      validateStatus: 'status => status === 401',
    });
    await Promise.all(['one', 'two', 'three'].map((p) => target.callApi(p, context())));
    expect(requests.filter((r) => r.url === '/token')).toHaveLength(1);
    expect(requests.filter((r) => r.headers.authorization === 'Bearer replacement')).toHaveLength(
      3,
    );
  });

  it.each([
    [
      400,
      '{"error":"invalid_grant","error_description":"never-print-this"}',
      'Bearer token refresh failed (HTTP 400)',
    ],
    [200, 'never-print-this', 'Invalid bearer token refresh response'],
    [200, '{"refresh_token":"never-print-this"}', 'Invalid bearer token refresh response'],
  ] as const)(
    'does not expose a failed grant or retry the target (HTTP %i)',
    async (status, body, message) => {
      const { origin, requests } = await receiveHttp((req, res) => {
        if (req.url === '/token') {
          res.writeHead(status).end(body);
        } else {
          res.writeHead(401).end();
        }
      });
      const target = await load(origin, { auth: auth(origin) });
      await expect(target.callApi('go', context())).rejects.toEqual(new Error(message));
      expect(requests.map((r) => r.url)).toEqual(['/api', '/token']);
    },
  );

  it('keeps refresh credentials out of redirects, errors and target requests', async () => {
    const { origin, requests } = await receiveHttp((req, res) => {
      if (req.url === '/token') {
        res.writeHead(307, { Location: '/unexpected' }).end('r1+&');
      } else {
        res.writeHead(401).end();
      }
    });
    const target = await load(origin, { auth: auth(origin) });
    await expect(target.callApi('go', context())).rejects.toThrow(
      /^Bearer token refresh (request failed|failed \(HTTP 307\))$/,
    );
    expect(requests.map((r) => r.url)).toEqual(['/api', '/token']);
    expect(requests[0].body.toString()).not.toContain('r1');
  });

  it('refreshes expired JWTs before sending, isolating distinct credentials on the same target', async () => {
    const { origin, requests } = await receiveHttp((req, res) => {
      if (req.url === '/token') {
        const value = new URLSearchParams(req.body.toString()).get('refresh_token');
        res.end(JSON.stringify({ access_token: 'new-' + value }));
      } else {
        res.end('ok');
      }
    });
    const config = auth(
      origin,
      'header.' + Buffer.from('{"exp":1}').toString('base64url') + '.sig',
    );
    config.refresh.refreshToken = '{{credential}}';
    const target = await load(origin, { auth: config });
    for (const credential of ['a', 'b', 'a']) {
      await target.callApi('test', context({ credential }));
    }
    expect(requests.map((r) => r.headers.authorization)).toEqual([
      undefined,
      'Bearer new-a',
      undefined,
      'Bearer new-b',
      'Bearer new-a',
    ]);
  });
});
