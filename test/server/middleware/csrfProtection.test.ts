import { expect, it, onTestFinished } from 'vitest';
import { createApp } from '../../../src/server/server';
import { setupTestServer } from '../../util/testServer';
import { mockProcessEnv } from '../../util/utils';

const api = setupTestServer(createApp);
const crossSite = { 'Sec-Fetch-Site': 'cross-site' };
const foreign = { Origin: 'https://foreign.example' };
const host = 'viewer.example:15500';

it.each(['get', 'head', 'options'] as const)(
  'allows cross-site %s health checks',
  async (method) => {
    const response = await api[method]('/health').set(crossSite).set(foreign);
    expect(response.status).toBe(method === 'options' ? 204 : 200);
  },
);

it.each(['post', 'put', 'patch', 'delete'] as const)(
  'rejects cross-site %s before parsing the body',
  async (method) => {
    const response = await api[method]('/api/dataset/generate')
      .set(crossSite)
      .set(foreign)
      .type('json')
      .send('{')
      .expect(403);
    expect(response.body.error).toMatch(/cross-site/i);
  },
);

it.each([
  ['no Origin on a cross-site request', crossSite],
  ['legacy external origin', foreign],
  ['forged forwarded host', { ...foreign, 'X-Forwarded-Host': 'foreign.example' }],
  ['local alias to a remote host', { ...crossSite, Origin: 'http://localhost' }],
  ['malformed origin', { Origin: 'null' }],
  ['suffix of an allowed host', { ...crossSite, Origin: 'https://trusted.example.invalid' }],
  ['different port of an allowed host', { Origin: 'https://trusted.example:9876' }],
] as const)('blocks %s', async (_name, headers) => {
  onTestFinished(mockProcessEnv({ PROMPTFOO_CSRF_ALLOWED_ORIGINS: 'https://trusted.example' }));
  await api.post('/api/dataset/generate').set('Host', host).set(headers).send({}).expect(403);
});

it.each([
  ['SDK', host, {}],
  ['user-initiated', host, { 'Sec-Fetch-Site': 'none' }],
  ['same-origin metadata', host, { 'Sec-Fetch-Site': 'same-origin', Origin: `https://${host}` }],
  [
    'same-site metadata',
    host,
    { 'Sec-Fetch-Site': 'same-site', Origin: 'https://docs.viewer.example' },
  ],
  ['legacy same hostname', host, { Origin: 'https://viewer.example' }],
  ['hosted local UI', 'localhost:15500', { ...crossSite, Origin: 'https://local.promptfoo.app' }],
  ['IPv6 loopback', '[::1]:15500', { ...crossSite, Origin: 'http://127.0.0.1' }],
  ['legacy localhost alias', '127.0.0.1', { Origin: 'http://localhost:15500' }],
  ['allowlisted UI', host, { ...crossSite, Origin: 'https://trusted.example' }],
  ['legacy allowlisted UI', host, { Origin: 'https://trusted.example' }],
] as const)('routes %s requests to dataset validation', async (_name, targetHost, headers) => {
  onTestFinished(
    mockProcessEnv({
      PROMPTFOO_CSRF_ALLOWED_ORIGINS: 'https://first.example, https://trusted.example',
    }),
  );
  const { body } = await api
    .post('/api/dataset/generate')
    .set('Host', targetHost)
    .set(headers)
    .send({})
    .expect(400);
  expect(body.details.issues).toContainEqual(expect.objectContaining({ path: ['prompts'] }));
});
