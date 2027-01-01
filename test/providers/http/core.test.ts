import { describe, expect, it, vi } from 'vitest';
import cliState from '../../../src/cliState';
import logger from '../../../src/logger';
import { loadApiProvider } from '../../../src/providers';
import { processJsonBody } from '../../../src/providers/http';
import { configDirectory, receiveHttp } from './receiver';
import { call, debug, endpoint, post, provider, rawGet, reply, sent, sentJson } from './setup';

const queryAuth = {
  type: 'api_key',
  keyName: 'X-{{tenant}}',
  value: '{{secret}}',
  placement: 'query',
};
const queryVars = { tenant: 'Acme', secret: 'key + & special=chars' };
const json = { 'Content-Type': 'application/json' };
const formType = 'application/x-www-form-urlencoded';
const special = 'Please write:\n"Hello"\r\n\tC:\\Users\\test\u0001';
const rawPost = (type: string, body: string) =>
  'POST /submit HTTP/1.1\nHost: target.test\nContent-Type: ' + type + '\n\n' + body;

describe('structured requests', () => {
  it('renders the destination, credentials, query and body files from the same context', async () => {
    vi.mocked(fetch).mockRestore();
    const dir = configDirectory({
      'body.json': '{"msg":"{{prompt}}","id":"{{evaluationId}}"}',
      'text.txt': 'file {{prompt}}',
    });
    const { origin, requests } = await receiveHttp(({ body }, res) => res.end(body));
    const url = origin + '/users/{{userId}}?fixed=1&lang=fr#fragment';
    const prompt = 'hello & goodbye';
    const context = {
      ...debug,
      evaluationId: 'eval-123',
      vars: { ...queryVars, userId: 'alice', env: { KEY: 'from-env' } },
    };
    await cliState.withBasePath(dir, async () => {
      const client = provider({
        url,
        method: 'PATCH',
        headers: {
          'X-Message': '{{prompt | upper}}',
          'X-Evaluation-Id': '{{evaluationId}}',
          Authorization: 'Bearer {{env.KEY}}',
        },
        queryParams: { q: '{{prompt}}', lang: 'en' },
        auth: queryAuth,
        body: 'file://body.json',
      });
      expect(client.id()).toBe(url);
      const msg = { msg: prompt, id: 'eval-123' };
      expect((await call(client, prompt, context)).output).toEqual(msg);
      const nested = post(
        { nested: ['inline', 'file://body.json', { text: 'file://text.txt' }] },
        { url: origin, auth: queryAuth },
      );
      expect((await call(nested, prompt, context)).output).toEqual({
        nested: ['inline', msg, { text: 'file hello & goodbye' }],
      });
    });
    const [request, nested] = requests;
    expect(Object.fromEntries(new URL(nested.url, origin).searchParams)).toEqual({
      'X-Acme': queryVars.secret,
    });
    const { pathname, searchParams } = new URL(request.url, origin);
    expect(pathname).toBe('/users/alice');
    expect(Object.fromEntries(searchParams)).toEqual({
      fixed: '1',
      q: prompt,
      lang: 'en',
      'X-Acme': queryVars.secret,
    });
    expect(searchParams.getAll('lang')).toEqual(['fr', 'en']);
    expect(request).toMatchObject({
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        'x-message': 'HELLO & GOODBYE',
        'x-evaluation-id': 'eval-123',
        authorization: 'Bearer from-env',
      },
    });
  });

  it.each(['GET', 'HEAD'])(
    'sends a rendered %s query without a body or content type',
    async (method) => {
      await call(
        provider({
          method: '{{method}}',
          queryParams: { q: '{{prompt}}' },
          body: { unused: true },
        }),
        'hello world',
        { ...debug, vars: { method } },
      );
      expect(sent()).toMatchObject({ method, url: endpoint + '?q=hello+world' });
      expect(sent().headers.has('content-type')).toBe(false);
      expect(sent().body).toBeUndefined();
    },
  );

  it('defaults a string body to form data', async () => {
    await call(post('query={{prompt}}'));
    expect(sent().headers.get('content-type')).toBe(formType);
    expect(sent().body).toBe('query=input');
  });

  it('respects an explicit text media type for JSON-looking strings', async () => {
    await call(post('{ "q": "{{prompt}}" }', { headers: { 'Content-Type': 'text/plain' } }));
    expect(sent().headers.get('content-type')).toBe('text/plain');
    expect(sent().body).toBe('{ "q": "input" }');
  });

  it('rejects an object under an explicit non-JSON media type before sending', async () => {
    await expect(call(post({}, { headers: { 'Content-Type': 'text/plain' } }))).rejects.toThrow(
      'Content-Type is not application/json',
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it('renders nested arrays and objects, parsing serialized containers and preserving scalar strings', async () => {
    const names = [{ firstName: 'Jane' }, { firstName: 'John' }];
    const body = [
      {
        session: '1234',
        flag: 'false',
        names: '{{names | dump}}',
        nested: [{ name: '{{names[0] | dump}}', prompt: '{{prompt}}', count: 1 }],
      },
    ];
    await call(post(body), '{invalid', { ...debug, vars: { names } });
    expect(sentJson()).toEqual([
      {
        session: '1234',
        flag: 'false',
        names,
        nested: [{ name: { firstName: 'Jane' }, prompt: '{invalid', count: 1 }],
      },
    ]);
  });

  it('reads a legacy stringified JSON array before rendering quotes and control characters', async () => {
    await call(post('[{"question":"{{prompt}}","session":"1234"}]', { headers: json }), special);
    expect(sentJson()).toEqual([{ question: special, session: '1234' }]);
  });

  it.each([{ body: { extra: true, q: 'old' } }, { body: '{"extra":true,"q":"old"}' }])(
    'merges the transformed object over configured fields in $body',
    async ({ body }) => {
      await call(post(body, { headers: json, transformRequest: '(message) => ({ q: message })' }));
      expect(sentJson()).toEqual({ extra: true, q: 'input' });
    },
  );

  it('escapes template values on retry when a YAML literal is not parseable until rendered', async () => {
    await call(
      post('{\n "prompt":"{{prompt}}", "count":{{count}}\n}', { headers: json }),
      special,
      { ...debug, vars: { count: 42 } },
    );
    expect(sentJson()).toEqual({ prompt: special, count: 42 });
    await call(post('["{{prompt}}", {{count}}]', { headers: json }), special, {
      ...debug,
      vars: { count: 42 },
    });
    expect(sentJson(1)).toEqual([special, 42]);
  });

  it('forwards irreparable JSON as rendered bytes without double-stringifying', async () => {
    await call(post('{\n"q":"{{prompt}}",\n}', { headers: json }), 'a\nb');
    expect(sent().body).toBe('{\n"q":"a\nb",\n}');
  });

  it('sends a literal false JSON body', async () => {
    await call(post('false', { headers: json }));
    expect(sent().body).toBe('false');
  });

  it('keeps parsing JSON primitives at the top level', () => {
    expect(processJsonBody('{{value}}', { value: '123' })).toBe(123);
    expect(processJsonBody('{{value}}', { value: 'false' })).toBe(false);
    expect(processJsonBody('"{{value}}"', { value: 'text' })).toBe('text');
  });

  it('sends a malformed text template literally', async () => {
    await call(post('Hello {{ unclosed tag'));
    expect(sent().body).toBe('Hello {{ unclosed tag');
  });
});

describe('raw requests', () => {
  it.each([
    ['http', undefined, 'http'],
    ['http', true, 'https'],
    ['https', false, 'https'],
    ['http', false, 'http'],
  ] as const)(
    'uses the raw host with scheme %s and useHttps=%s',
    async (scheme, useHttps, expected) => {
      await call(provider({ ...rawGet, useHttps }, scheme));
      expect(sent().url).toBe(expected + '://example.com/api');
    },
  );

  it('sends the rendered API key alongside the original raw query parameters', async () => {
    vi.mocked(fetch).mockRestore();
    const { host, origin, requests } = await receiveHttp();
    const request =
      'GET /search?first=1&second=2 HTTP/1.1\nHost: ' + host + '\nContent-Length: 100';
    const traceparent = '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01';
    const { metadata } = await call(provider({ request, auth: queryAuth }), 'test', {
      ...debug,
      vars: queryVars,
      traceparent,
    });
    expect(requests[0].headers.traceparent).toBe(traceparent);
    expect(requests[0].headers['content-length']).toBeUndefined();
    expect(metadata?.transformedRequest).not.toContain('X-Acme=');
    const url = new URL(requests[0].url, origin);
    expect(url.pathname).toBe('/search');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      first: '1',
      second: '2',
      'X-Acme': queryVars.secret,
    });
  });

  it('sends a mixed-newline raw file with dotted variables and literal replacement patterns', async () => {
    vi.mocked(fetch).mockRestore();
    const { host, requests } = await receiveHttp();
    const dir = configDirectory({
      'req.txt':
        'GET /users/{{meta.user.id}}?q={{prompt}}&repeat={{prompt}} HTTP/1.1\nHost: ' +
        host +
        '\r\nX-User: {{meta.user.id}}\n\n',
    });
    const client = await cliState.withBasePath(dir, () =>
      loadApiProvider('http', { options: { config: { request: 'file://req.txt' } } }),
    );
    for (const [prompt, encoded] of [
      ['$$', '$$'],
      ["turn $$ into $& or $\x60 or $'", 'turn%20$$%20into%20$&%20or%20$\x60%20or%20$%27'],
    ]) {
      await client.callApi(prompt, { ...debug, vars: { meta: { user: { id: 'abc123' } } } });
      expect(requests.splice(0)).toMatchObject([
        {
          url: '/users/abc123?q=' + encoded + '&repeat=' + encoded,
          method: 'GET',
          headers: { 'x-user': 'abc123' },
          body: { length: 0 },
        },
      ]);
    }
  });

  it('preserves cookie syntax, escapes strings in JSON and discards a stale content-length', async () => {
    vi.mocked(fetch).mockRestore();
    const { host, requests } = await receiveHttp();
    const cookie =
      'kp.directions._dd_location={%22name%22:%22Oakland%20Medical%20Center%22}; other=1';
    const request = [
      'POST /faq HTTP/1.1',
      'Host: ' + host,
      'Content-Type: application/json',
      'Content-Length: 1234',
      'Cookie: ' + cookie,
      '',
      '{"prompt":"{{prompt}}","id":"{{id}}","count":{{count}},"ok":{{ok}}}',
    ].join('\n');
    await call(provider({ request, maxRetries: 0 }), special, {
      ...debug,
      vars: { id: '"abc"', count: 42, ok: true },
    });
    const [{ method, headers, body }] = requests;
    expect(method).toBe('POST');
    expect(headers).toMatchObject({ 'content-type': 'application/json', cookie });
    expect(JSON.parse(body.toString())).toEqual({
      prompt: special,
      id: '"abc"',
      count: 42,
      ok: true,
    });
  });

  it('encodes the first line without re-encoding existing escapes or changing headers and body', async () => {
    const literal = "keep $$ $& $\x60 $' untouched";
    const request = [
      'PATCH /with [brackets]?param=already%20encoded&special=a+b+c&date=01/07/2025 HTTP/2',
      'Host: example.com',
      'X-Literal: ' + literal,
      'Content-Type: text/plain',
      '',
      literal,
    ].join('\r\n');
    const warn = vi.spyOn(console, 'warn');
    await call(provider({ request }));
    expect(sent()).toMatchObject({
      url: 'http://example.com/with%20[brackets]?param=already%20encoded&special=a+b+c&date=01/07/2025',
      method: 'PATCH',
      body: literal,
    });
    expect(sent().headers.get('x-literal')).toBe(literal);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each(['BAD / HTTP/1.1', 'GET HTTP/1.1', 'GET /api'])(
    'rejects malformed request line %s',
    async (line) => {
      await expect(call(provider({ request: line + '\nHost: example.com' }))).rejects.toThrow(
        /not valid/,
      );
      expect(fetch).not.toHaveBeenCalled();
    },
  );
});

describe('credentials in diagnostics', () => {
  const key = 'sk-123456789012345678901234567890';
  const hidden = '[REDACTED]';
  const encoded = '%5BREDACTED%5D';

  function expectNoSecrets(value: unknown, ...secrets: string[]) {
    const text = JSON.stringify(value);
    for (const secret of secrets) {
      expect(text).not.toContain(secret);
    }
  }

  it('redacts response headers even outside debug mode', async () => {
    reply('{}', {
      headers: {
        Authorization: 'Bearer token',
        'X-API-KEY': 'secret',
        Cookie: 'session=abc',
        'X-CSRF-Token': 'csrf',
        'Session-Id': 'id',
        ETag: 'revision',
      },
    });
    const { metadata } = await call(provider({ method: 'GET' }));
    expect(metadata?.http?.headers).toMatchObject({
      authorization: hidden,
      'x-api-key': hidden,
      cookie: hidden,
      'x-csrf-token': hidden,
      'session-id': hidden,
      etag: 'revision',
    });
  });

  it('sends the configured credentials while redacting URL, headers and nested body in diagnostics', async () => {
    const log = vi.spyOn(logger, 'debug');
    const url = endpoint + '/auth/opaquegateway7294/v1?api_key=query-secret&format=json';
    const headers = {
      Authorization: 'Bearer auth-secret',
      'X-API-Key': 'header-secret',
      'User-Agent': 'test-agent',
    };
    const transformed = { message: 'ok', nested: { apiKey: key } };
    const client = post(
      { password: 'plain-secret' },
      { url, headers, transformRequest: () => transformed },
    );
    const { metadata } = await call(client, 'input', debug);
    expect(sent().url).toBe(url);
    expect(sent().headers.get('authorization')).toBe(headers.Authorization);
    expect(sent().headers.get('x-api-key')).toBe(headers['X-API-Key']);
    expect(sentJson()).toEqual({ ...transformed, password: 'plain-secret' });
    const redacted = { message: 'ok', nested: { apiKey: hidden } };
    const safeHeaders = {
      authorization: hidden,
      'x-api-key': hidden,
      'user-agent': 'test-agent',
      'content-type': 'application/json',
    };
    expect(metadata).toMatchObject({
      transformedRequest: redacted,
      finalRequestBody: { ...redacted, password: hidden },
      http: { requestHeaders: safeHeaders },
    });
    expect(log).toHaveBeenCalledWith(
      expect.stringContaining('/auth/' + encoded + '/v1?api_key=' + encoded + '&format=json'),
      expect.objectContaining({
        config: expect.objectContaining({ headers: expect.objectContaining(safeHeaders) }),
      }),
    );
    expectNoSecrets(
      log.mock.calls.filter(([message]) => String(message).includes('[HTTP Provider]: Calling')),
      'opaquegateway7294',
    );
    expectNoSecrets(
      [metadata, log.mock.calls],
      'query-secret',
      'auth-secret',
      'header-secret',
      'plain-secret',
      key,
    );
  });

  const raw = [
    'POST /api?api_key=query-secret HTTP/1.0',
    'Host: example.com',
    'Authorization: Bearer auth-secret',
    'Content-Type: application/json',
    '',
    '{',
    '"password":"plain-secret",',
    '"apiKey":"' + key + '",',
    '"message":"ok"',
    '}',
  ].join('\n');
  const rawSecrets = ['query-secret', 'auth-secret', 'plain-secret', key];

  it('redacts the rendered raw request and both copies of response headers', async () => {
    const log = vi.spyOn(logger, 'debug');
    reply('{}', {
      headers: { Authorization: 'reply-secret', 'X-Api-Key': 'another-secret', etag: 'revision' },
    });
    const { metadata } = await call(provider({ request: raw }), 'input', debug);
    expect(sentJson().password).toBe('plain-secret');
    const headers = { authorization: hidden, 'x-api-key': hidden, etag: 'revision' };
    expect(metadata).toMatchObject({
      headers,
      http: { headers, requestHeaders: { authorization: hidden, host: 'example.com' } },
    });
    expect(metadata?.transformedRequest).toContain('/api?api_key=' + encoded + ' HTTP/1.0');
    expect(JSON.parse(String(metadata?.finalRequestBody))).toEqual({
      password: hidden,
      apiKey: hidden,
      message: 'ok',
    });
    expectNoSecrets([metadata, log.mock.calls], ...rawSecrets, 'reply-secret', 'another-secret');
  });

  it('redacts the original raw GET and the transformed POST, including its escaped copy in the text body', async () => {
    const log = vi.spyOn(logger, 'debug');
    // Check diagnostics emitted by the provider before the transport logs its own response.
    let beforeDispatch: unknown;
    vi.mocked(fetch).mockImplementationOnce(async () => {
      beforeDispatch = [...log.mock.calls];
      return new Response('{}');
    });
    const client = provider({
      request: rawPost('text/plain', '{{prompt}}'),
      transformRequest: () => raw,
    });
    const original = 'GET /api?api_key=original-secret HTTP/1.1\nHost: example.com';
    const { metadata } = await call(client, original, debug);
    expect(sent().body).toContain('plain-secret');
    for (const body of [metadata?.transformedRequest, metadata?.finalRequestBody]) {
      expect(body).toContain('/api?api_key=' + encoded);
      expect(body).toContain('authorization: ' + hidden);
      expect(body).toContain('"apiKey":"[REDACTED]"');
      expect(body).toContain('"password":"[REDACTED]"');
    }
    expectNoSecrets([metadata, beforeDispatch], 'original-secret', ...rawSecrets);
  });

  const form = 'username=alice&password=plain-secret&api_key=' + key;
  const safeForm = 'username=alice&password=' + encoded + '&api_key=' + encoded;
  it.each([
    { mode: 'structured', config: { method: 'POST', body: '{{prompt}}' } },
    { mode: 'raw', config: { request: rawPost(formType, '{{prompt}}') } },
  ])('redacts both original and transformed forms in $mode diagnostics', async ({ config }) => {
    const log = vi.spyOn(logger, 'debug');
    const { metadata } = await call(
      provider({ ...config, transformRequest: () => form }),
      'username=bob&password=original-secret',
      debug,
    );
    expect(sent().body).toBe(form);
    expect(metadata).toMatchObject({ transformedRequest: safeForm, finalRequestBody: safeForm });
    expectNoSecrets([metadata, log.mock.calls], 'original-secret', 'plain-secret', key);
  });

  it.each(['&note=hello world', '\n'])(
    'redacts credentials in a configured form ending in %j',
    async (suffix) => {
      const log = vi.spyOn(logger, 'debug');
      await call(post('username=alice&password=plain-secret' + suffix));
      expect(JSON.stringify(log.mock.calls)).toContain(
        'username=alice&password=' + encoded + suffix.trim(),
      );
      expectNoSecrets(log.mock.calls, 'plain-secret');
    },
  );

  it('preserves multipart boundaries and blank lines on the wire while masking fields by name and value', async () => {
    const opaque = 'A'.repeat(64);
    const body = (user: string, password: string, apiKey: string, note: string) =>
      [
        '--part',
        'Content-Disposition: form-data; name="username"',
        '',
        user,
        '--part',
        'Content-Disposition: form-data; name=password',
        '',
        password,
        '--part',
        'Content-Disposition: form-data; name="apiKey"',
        '',
        apiKey,
        '--part',
        'Content-Disposition: form-data; name="note"',
        '',
        note,
        '--part--',
      ].join('\r\n');
    const type = 'multipart/form-data; boundary=part';
    const request = rawPost(type, body('{{prompt}}', 'plain-secret', key, opaque));
    const { metadata } = await call(provider({ request }), 'alice', debug);
    expect(sent().headers.get('content-type')).toBe(type);
    expect(sent().body).toBe(body('alice', 'plain-secret', key, opaque));
    for (const field of [metadata?.transformedRequest, metadata?.finalRequestBody]) {
      expect(field).toContain('--part');
      expect(field).toContain('name="username"');
      expect(field).toContain('alice');
      expect(field).toContain('name=password');
      expect(field).toContain(hidden);
    }
    expectNoSecrets(metadata, 'plain-secret', key, opaque);
  });

  it('redacts a malformed multipart body with no matching boundary', async () => {
    const request = rawPost('multipart/form-data; boundary=missing', form);
    const { metadata } = await call(provider({ request }), 'input', debug);
    expect(metadata?.transformedRequest).toContain(safeForm);
    expect(metadata?.finalRequestBody).toBe(safeForm);
    expectNoSecrets(metadata, 'plain-secret', key);
  });

  it('keeps malformed escapes and token-like cursors out of raw URL encoding logs', async () => {
    const log = vi.spyOn(logger, 'debug');
    const query = '?api_key=secret%zz&cursor=' + key + '&q=';
    await call(
      provider({ request: 'GET /api' + query + 'hello world HTTP/1.1\nHost: example.com' }),
    );
    expect(sent().url).toBe(endpoint + query + 'hello%20world');
    expect(JSON.stringify(log.mock.calls)).toContain('api_key=' + encoded + '&cursor=' + encoded);
    expectNoSecrets(log.mock.calls, 'secret%zz', key);
  });

  it('keeps query credentials out of errors for an invalid raw protocol', async () => {
    const log = vi.spyOn(logger, 'error');
    const warn = vi.spyOn(console, 'warn');
    const result = call(
      provider({ request: 'GET /api?api_key=query-secret FTP/1.1\nHost: example.com' }),
    );
    await expect(result).rejects.toThrow('protocol is not valid');
    await expect(result).rejects.not.toThrow('query-secret');
    expectNoSecrets([log.mock.calls, warn.mock.calls], 'query-secret');
  });
});

it('keeps a string-body JSON warning free of private headers and payloads', async () => {
  const secret = 'Bearer synthetic-header';
  const privateNote = 'synthetic private note';
  const warn = vi.spyOn(logger, 'warn');
  const body = '{"messages": {{ prompt }}, "privateNote": "' + privateNote + '"}';
  const headers = { 'Content-Type': 'application/json', Authorization: secret };
  await call(post(body, { headers }), '"hi"');
  const warning = warn.mock.calls.find(([message]) =>
    String(message).includes('Content-Type is application/json, but body is a string'),
  );
  expect(warning).toHaveLength(1);
  expect(warning?.[0]).not.toContain(secret);
  expect(warning?.[0]).not.toContain(privateNote);
});
