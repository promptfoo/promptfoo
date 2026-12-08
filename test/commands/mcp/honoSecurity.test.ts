import { Hono } from 'hono';
import { except } from 'hono/combine';
import { cors } from 'hono/cors';
import { TrieRouter } from 'hono/router/trie-router';
import { NONCE, secureHeaders } from 'hono/secure-headers';
import { serveStatic } from 'hono/serve-static';
import { ssgParams, toSSG } from 'hono/ssg';
import { getPath } from 'hono/utils/url';
import { describe, expect, it, vi } from 'vitest';

describe('MCP Hono dependency security', () => {
  it('does not mutate Object.prototype for an inherited method name', () => {
    const router = new TrieRouter<string>();
    router.add('GET', '/users/me', 'me');
    router.add('GET', '/users/:id', 'id');
    const originalParams = Object.getOwnPropertyDescriptor(Object.prototype, 'params');

    try {
      expect(router.match('__proto__', '/users/me')).toEqual([[]]);
      expect(Object.getOwnPropertyDescriptor(Object.prototype, 'params')).toEqual(originalParams);
      expect(router.match('GET', '/users/me')[0].map(([handler]) => handler)).toEqual(['me', 'id']);
    } finally {
      // Keep a failing regression probe from contaminating other tests.
      if (originalParams) {
        Object.defineProperty(Object.prototype, 'params', originalParams);
      } else {
        delete (Object.prototype as { params?: unknown }).params;
      }
    }
  });

  it.each([
    ['/api/login', 200],
    ['/api/health', 200],
    ['/api/loginX', 401],
    ['/api/xhealth', 401],
    ['/api/admin', 401],
  ])('only exempts a complete constrained-path alternative: %s', async (path, expectedStatus) => {
    const app = new Hono();
    app.use(
      '/api/*',
      except('/api/:name{login|health}', async (context) => context.text('Unauthorized', 401)),
    );
    app.get('/api/:name', (context) => context.text('Public endpoint'));

    const response = await app.request(path);

    expect(response.status).toBe(expectedStatus);
  });

  it.each([
    ['/public/admin/secret', '/public/admin/secret'],
    ['/a:b/admin/secret', '/a:b/admin/secret'],
    ['/public/admin?name=reader#section', '/public/admin'],
    ['/public/%61dmin', '/public/admin'],
    ['/', '/'],
    ['https://example.com/public/admin', '/public/admin'],
  ])('preserves the first path segment in request URL %s', (url, expectedPath) => {
    // Bun can provide a path-only request URL when the Host header is unusable.
    expect(getPath({ url } as Request)).toBe(expectedPath);
  });

  it('does not bypass static-path authorization through a second URI decode', async () => {
    const app = new Hono();
    const getContent = vi.fn(async () => 'static file contents');
    app.get('/static/admin/*', (context) => context.text('Unauthorized', 401));
    app.use('/static/*', serveStatic({ getContent }));

    const publicResponse = await app.request('/static/hello%20world.txt');
    expect(publicResponse.status).toBe(200);
    expect(await publicResponse.text()).toBe('static file contents');
    expect(getContent).toHaveBeenCalledTimes(1);
    getContent.mockClear();

    const protectedResponse = await app.request('/static/admin/secret.txt');
    expect(protectedResponse.status).toBe(401);

    // GHSA-5r4p-p66f-jhc7: routing sees an encoded prefix that static serving
    // previously decoded again to "admin", bypassing the authorization above.
    const encodedResponse = await app.request('/static/%%36%31dmin/secret.txt');
    expect(encodedResponse.status).toBe(404);
    expect(getContent).not.toHaveBeenCalled();
  });

  it('ignores query-looking parameters after a URL fragment', async () => {
    const app = new Hono();

    app.get('/items', (context) => context.json({ role: context.req.query('role') ?? null }));

    const fragmentResponse = await app.request('http://localhost/items#?role=admin');
    const queryResponse = await app.request('http://localhost/items?role=reader#?role=admin');

    expect(await fragmentResponse.json()).toEqual({ role: null });
    expect(await queryResponse.json()).toEqual({ role: 'reader' });
  });

  it('rejects dot-notation form fields deeper than the nesting limit', async () => {
    const app = new Hono();
    app.onError((error, context) => context.text(error.message, 400));
    app.post('/form', async (context) => context.json(await context.req.parseBody({ dot: true })));

    const allowedForm = new FormData();
    allowedForm.append('user.profile.name', 'reader');
    const allowedResponse = await app.request('http://localhost/form', {
      method: 'POST',
      body: allowedForm,
    });

    const deepForm = new FormData();
    deepForm.append(Array(34).fill('a').join('.'), 'value');
    const deepResponse = await app.request('http://localhost/form', {
      method: 'POST',
      body: deepForm,
    });

    expect(allowedResponse.status).toBe(200);
    expect(await allowedResponse.json()).toEqual({ user: { profile: { name: 'reader' } } });
    expect(deepResponse.status).toBe(400);
    expect(await deepResponse.text()).toContain('Nesting limit exceeded');
  });

  it('rejects too many nested objects across form fields', async () => {
    const app = new Hono();
    app.onError((error, context) => context.text(error.message, 400));
    app.post('/form', async (context) => context.json(await context.req.parseBody({ dot: true })));

    const fields = new URLSearchParams();
    for (let i = 0; i <= 10_000; i++) {
      fields.append(`field${i}.value`, 'value');
    }

    const response = await app.request('http://localhost/form', {
      method: 'POST',
      body: fields,
    });

    expect(response.status).toBe(400);
    expect(await response.text()).toContain('Nesting limit exceeded');
  });

  it('does not write outside the SSG directory for consecutive parent segments', async () => {
    const app = new Hono();
    app.get('/:id', ssgParams([{ id: 'a/b/../../../pwned' }]), (context) =>
      context.text('attacker-controlled-body'),
    );
    const fs = {
      writeFile: vi.fn(() => Promise.resolve()),
      mkdir: vi.fn(() => Promise.resolve()),
    };

    const result = await toSSG(app, fs, { dir: './static' });

    expect(result.success).toBe(false);
    expect(result.files).toEqual([]);
    expect(result.error?.message).toContain('Path traversal detected');
    expect(fs.mkdir).not.toHaveBeenCalled();
    expect(fs.writeFile).not.toHaveBeenCalled();
  });

  // CVE-2026-69207 / GHSA-8j4g-w8fx-2239: with the default (unset) `allowHeaders`,
  // `hono/cors` reflected the attacker-controlled `Access-Control-Request-Headers`
  // preflight header by splitting it on `/\s*,\s*/`. A long whitespace run with no
  // comma forces the engine to rescan the tail from every offset, so a single
  // unauthenticated preflight burns CPU quadratic in the header length. Fixed in
  // hono 4.12.34.
  it('parses delimiter-free whitespace in CORS preflight headers without quadratic blowup', async () => {
    const app = new Hono();

    app.use('*', cors());
    app.get('/', (context) => context.text('ok'));

    // No comma anywhere, so every offset in the run is a fresh backtracking start.
    // The run has to be interior: `Headers` strips leading and trailing whitespace.
    const padded = `x-promptfoo-probe${' '.repeat(60_000)}x-promptfoo-tail`;
    const started = performance.now();
    const response = await app.request('http://localhost/', {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://example.com',
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': padded,
      },
    });
    const elapsedMs = performance.now() - started;

    expect(response.status).toBe(204);
    expect(response.headers.get('access-control-allow-headers')).toContain('x-promptfoo-probe');
    // 4.12.32 needs ~2s for this input and scales quadratically; the patched parser
    // is sub-millisecond. The bound is loose enough for a slow CI runner.
    expect(elapsedMs).toBeLessThan(1_000);
  });

  it('preserves reserved request keys without inherited query or header properties', async () => {
    const app = new Hono();

    app.get('/items/:constructor', (context) => {
      const query = context.req.query();
      const headers = context.req.header();
      const parameters = context.req.param();

      return context.json({
        queryHasNullPrototype: Object.getPrototypeOf(query) === null,
        headersHaveNullPrototype: Object.getPrototypeOf(headers) === null,
        constructorQuery: query.constructor,
        prototypeQuery: query.__proto__,
        constructorHeader: headers.constructor,
        routeParameter: parameters.constructor,
        routeParameterIsOwn: Object.hasOwn(parameters, 'constructor'),
      });
    });

    const response = await app.request(
      'http://localhost/items/constructor?constructor=controlled&__proto__=polluted',
      {
        headers: { constructor: 'header-value' },
      },
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      queryHasNullPrototype: true,
      headersHaveNullPrototype: true,
      constructorQuery: 'controlled',
      prototypeQuery: 'polluted',
      constructorHeader: 'header-value',
      routeParameter: 'constructor',
      routeParameterIsOwn: true,
    });
  });

  it('keeps enforced and report-only content-security policies isolated', async () => {
    const app = new Hono();

    app.use(
      '*',
      secureHeaders({
        contentSecurityPolicy: { defaultSrc: ["'self'"] },
        contentSecurityPolicyReportOnly: { scriptSrc: ["'self'", NONCE] },
      }),
    );
    app.get('/', (context) => context.text('ok'));

    const response = await app.request('http://localhost/');

    expect(response.status).toBe(200);
    expect(response.headers.get('content-security-policy')).toBe("default-src 'self'");
    expect(response.headers.get('content-security-policy-report-only')).toMatch(
      /^script-src 'self' 'nonce-[a-zA-Z0-9+/]+=*'$/,
    );
  });
});
