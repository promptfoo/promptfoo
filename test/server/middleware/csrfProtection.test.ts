import { readFileSync } from 'node:fs';

import { expect, it, onTestFinished } from 'vitest';
import { parse } from 'yaml';
import cliState from '../../../src/cliState';
import { VERSION } from '../../../src/constants';
import { createApp } from '../../../src/server/server';
import { setupTestServer } from '../../util/testServer';
import { mockProcessEnv } from '../../util/utils';

const api = setupTestServer(createApp);
const crossSite = { 'Sec-Fetch-Site': 'cross-site' };
const foreign = { Origin: 'https://foreign.example' };
const host = 'viewer.example:15500';
const hostError = { error: 'Requests must use a local or allowlisted host' };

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
  onTestFinished(
    mockProcessEnv({
      PROMPTFOO_CSRF_ALLOWED_HOSTS: 'viewer.example',
      PROMPTFOO_CSRF_ALLOWED_ORIGINS: 'https://trusted.example',
    }),
  );
  const response = await api
    .post('/api/dataset/generate')
    .set('Host', host)
    .set(headers)
    .send({})
    .expect(403);
  expect(response.body.error).toMatch(/^Cross-(site|origin)/);
});

const remoteClients = [
  ['SDK', host, {}],
  ['user-initiated', host, { 'Sec-Fetch-Site': 'none' }],
  ['same-origin metadata', host, { 'Sec-Fetch-Site': 'same-origin', Origin: `https://${host}` }],
  [
    'same-site metadata',
    host,
    { 'Sec-Fetch-Site': 'same-site', Origin: 'https://docs.viewer.example' },
  ],
  ['legacy same hostname', host, { Origin: 'https://viewer.example' }],
] as const;

it.each(remoteClients)(
  'requires a configured host for remote %s writes',
  async (_name, targetHost, headers) => {
    onTestFinished(
      mockProcessEnv({
        PROMPTFOO_CSRF_ALLOWED_HOSTS: '',
        PROMPTFOO_CSRF_ALLOWED_ORIGINS: '',
      }),
    );
    await api
      .post('/api/dataset/generate')
      .set('Host', targetHost)
      .set(headers)
      .send({})
      .expect(403, hostError);
  },
);

it.each([
  ...remoteClients,
  ['hosted local UI', 'localhost:15500', { ...crossSite, Origin: 'https://local.promptfoo.app' }],
  ['IPv6 loopback', '[::1]:15500', { ...crossSite, Origin: 'http://127.0.0.1' }],
  ['legacy localhost alias', '127.0.0.1', { Origin: 'http://localhost:15500' }],
  ['allowlisted UI', host, { ...crossSite, Origin: 'https://trusted.example' }],
  ['legacy allowlisted UI', host, { Origin: 'https://trusted.example' }],
] as const)('routes %s requests to dataset validation', async (_name, targetHost, headers) => {
  onTestFinished(
    mockProcessEnv({
      PROMPTFOO_CSRF_ALLOWED_HOSTS: remoteClients.some(([name]) => name === _name)
        ? 'other.example, VIEWER.example'
        : '',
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

it.each(['startupProbe', 'livenessProbe', 'readinessProbe'])(
  'serves the default Helm %s on the pod IP',
  async (probe) => {
    const file = new URL('../../../helm/chart/promptfoo/values.yaml', import.meta.url);
    const values = parse(readFileSync(file, 'utf8'));
    onTestFinished(mockProcessEnv({ PROMPTFOO_CSRF_ALLOWED_HOSTS: values.domainName }));
    await api
      .get(values[probe].httpGet.path)
      .set('Host', `10.1.2.3:${values.service.port}`)
      .expect(200, { status: 'OK', version: VERSION });
  },
);

it('allows remote health probes but requires an allowed host on browser reads', async () => {
  onTestFinished(
    mockProcessEnv({ PROMPTFOO_CSRF_ALLOWED_HOSTS: '', PROMPTFOO_CSRF_ALLOWED_ORIGINS: '' }),
  );
  await api.get('/health').set('Host', host).expect(200);
  await api.head('/health').set('Host', host).expect(200);
  await api.get('/').set('Host', host).expect(403, hostError);
  await api.get('/api/openapi.json').set('Host', host).expect(403, hostError);
  await api
    .get('/health')
    .set('Host', host)
    .set('Referer', 'http://' + host)
    .expect(403, hostError);
  await api
    .get('/health')
    .set('Host', host)
    .set('Sec-Fetch-Site', 'same-origin')
    .expect(403, hostError);
});

it('recognizes the host of an explicitly configured origin', async () => {
  onTestFinished(mockProcessEnv({ PROMPTFOO_CSRF_ALLOWED_ORIGINS: 'https://viewer.example' }));
  await api.post('/api/dataset/generate').set('Host', host).send({}).expect(400);
});

it('uses the actual Host for SDK reads and honors an explicitly trusted cross-host UI', async () => {
  onTestFinished(
    mockProcessEnv({
      PROMPTFOO_CSRF_ALLOWED_HOSTS: 'viewer.example',
      PROMPTFOO_CSRF_ALLOWED_ORIGINS: 'https://ui.example',
    }),
  );
  await api.get('/api/openapi.json').set('Host', host).expect(200);
  await api
    .get('/api/openapi.json')
    .set('Host', 'other.example')
    .set('X-Forwarded-Host', host)
    .expect(403, hostError);
  await api
    .get('/api/openapi.json')
    .set('Host', 'other.example')
    .set('Origin', 'https://ui.example')
    .expect(200);
});

it('does not grant server access to hosts or origins from a resolved suite', async () => {
  onTestFinished(
    mockProcessEnv({ PROMPTFOO_CSRF_ALLOWED_HOSTS: '', PROMPTFOO_CSRF_ALLOWED_ORIGINS: '' }),
  );
  const previous = cliState.config;
  onTestFinished(() => {
    cliState.config = previous;
  });
  cliState.config = {
    env: {
      PROMPTFOO_CSRF_ALLOWED_HOSTS: 'viewer.example',
      PROMPTFOO_CSRF_ALLOWED_ORIGINS: 'https://other.example',
    },
  };
  await api.get('/api/openapi.json').set('Host', host).expect(403, hostError);
  await api
    .get('/api/openapi.json')
    .set('Host', 'api.example')
    .set('Origin', 'https://other.example')
    .expect(403, hostError);
});
