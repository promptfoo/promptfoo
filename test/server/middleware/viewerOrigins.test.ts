import { beforeAll, expect, it } from 'vitest';
import { createViewerOriginPolicy } from '../../../src/server/middleware/csrfProtection';
import { createApp } from '../../../src/server/server';
import { setupTestServer } from '../../util/testServer';
import { mockProcessEnv } from '../../util/utils';

beforeAll(() =>
  mockProcessEnv({
    PROMPTFOO_VIEWER_STRICT_ORIGINS: 'true',
    PROMPTFOO_CSRF_ALLOWED_ORIGINS:
      'https://proxy.example, https://viewer.example:9443, http://viewer.example:15500, *, null, data:text/plain,x',
  }),
);
const api = setupTestServer(createApp);

it.each([
  ['viewer.example:15500', 'http://viewer.example:15500'],
  ['internal:15500', 'https://proxy.example'],
  ['internal:15500', 'https://viewer.example:9443'],
])('allows %s to serve the trusted origin %s', async (host, origin) => {
  const r = await api.get('/health').set('Host', host).set('Origin', origin).expect(200);
  expect(r.headers['access-control-allow-origin']).toBe(origin);
  expect(r.headers['access-control-allow-credentials']).toBeUndefined();
  expect(r.headers.vary).toContain('Origin');
  const preflight = await api
    .options('/health')
    .set('Host', host)
    .set('Origin', origin)
    .expect(204);
  expect(preflight.headers['access-control-allow-origin']).toBe(origin);
  expect(preflight.headers['access-control-allow-credentials']).toBeUndefined();
});

it.each([
  ['viewer.example:80', 'http://viewer.example'],
  ['unlisted.example:15500', 'http://unlisted.example:15500'],
  ['localhost:1', 'http://localhost:1'],
])('does not trust a matching Host and Origin from %s', async (host, origin) => {
  const headers = { Host: host, Origin: origin };
  const r = await api.get('/health').set(headers).expect(403);
  expect(r.headers['access-control-allow-origin']).toBeUndefined();
  await api.options('/api/eval').set(headers).expect(403);
  await api.post('/api/eval').set(headers).type('json').send('{').expect(403);
});

it('only accepts local aliases on the listening port, including the default HTTP port', () => {
  const policy = createViewerOriginPolicy([]);
  const local = { host: '127.0.0.1:15500', origin: 'http://localhost:15500' };
  expect(policy(local, 15500)).toBe(true);
  expect(policy(local, 15501)).toBe(false);
  expect(policy(local, undefined)).toBe(false);
  expect(policy({ ...local, host: 'other.example:15500' }, 15500)).toBe(false);
  for (const host of ['localhost', 'LOCALHOST:80']) {
    expect(policy({ host, origin: 'http://[::1]' }, 80)).toBe(true);
  }
});

it.each([
  'https://proxy.example.invalid',
  'https://proxy.example:9443',
  'http://proxy.example',
  'http://localhost:8000',
  'http://localhost:15500/path',
  'http://user@localhost:15500',
  'http://localhost:15500, https://proxy.example',
  'null',
  '*',
  'data:text/plain,x',
])('blocks untrusted origin %s before CORS or body parsing', async (origin) => {
  const headers = {
    Host: '127.0.0.1:15500',
    Origin: origin,
    'X-Forwarded-Host': 'proxy.example',
    'Sec-Fetch-Site': 'same-site',
  };
  const response = await api.get('/api/results').set(headers).expect(403);
  expect(response.headers['access-control-allow-origin']).toBeUndefined();
  await api.options('/api/results').set(headers).expect(403);
  await api.post('/api/eval').set(headers).type('json').send('{').expect(403);
});

it('keeps headerless SDKs and ordinary same-origin requests working', async () => {
  await api.get('/api/results').set('Host', 'unlisted.example').expect(403);
  await api.get('/health').set('Host', 'proxy.example').expect(200);
  await api.get('/health').set('Host', 'proxy.example:443').expect(200);
  await api.get('/health').set('Host', 'proxy.example:80').expect(403);
  const result = await api.get('/health').expect(200);
  expect(result.headers['access-control-allow-origin']).toBeUndefined();
});

it('preserves the existing CSRF check and allows explicit proxy origins on writes', async () => {
  // Invalid bodies stop at validation, before any eval can be saved.
  await api.post('/api/eval').set('Sec-Fetch-Site', 'cross-site').send({}).expect(403);
  await api
    .post('/api/eval')
    .set('Sec-Fetch-Site', 'cross-site')
    .set('Origin', 'https://proxy.example')
    .type('json')
    .send('{')
    .expect(400);
});
