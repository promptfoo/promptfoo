import { gzipSync } from 'node:zlib';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as envars from '../../../src/envars';
import { getUserEmail, setUserEmail } from '../../../src/globalConfig/accounts';
import { CloudConfig, cloudConfig } from '../../../src/globalConfig/cloud';
import { readGlobalConfig, writeGlobalConfig } from '../../../src/globalConfig/globalConfig';
import { createApp } from '../../../src/server/server';
import telemetry from '../../../src/telemetry';
import { setupTestServer } from '../../util/testServer';

vi.mock('../../../src/telemetry');

const api = setupTestServer(createApp);
const email = 'test@example.com';

beforeEach(() => {
  cloudConfig.delete();
  setUserEmail('old@example.com');
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected network request'));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it('serves a stable ID after migrating an email-only installation', async () => {
  writeGlobalConfig({ id: 'old', account: { email } });
  expect((await api.get('/api/user/id').expect(200)).body.id).toBe('old');
  writeGlobalConfig({ account: { email } });
  const first = await api.get('/api/user/id').expect(200);
  expect(first.body.id).toMatch(/^[0-9a-f-]{36}$/i);
  expect(readGlobalConfig()).toEqual({ id: first.body.id, account: { email } });
  expect((await api.get('/api/user/id').expect(200)).body).toEqual(first.body);
});

describe('POST /api/user/email', () => {
  it.each([{}, { email: 123 }, { email: 'bad-email' }])(
    'preserves the saved email for invalid body %j',
    async (body) => {
      const response = await api.post('/api/user/email').send(body).expect(400);
      expect(response.body.error).toContain('email');
      expect(getUserEmail()).toBe('old@example.com');
    },
  );

  it('continues serving after a gzip frame followed by invalid trailing bytes', async () => {
    const body = Buffer.concat([
      gzipSync('{"email":"test@example.com"}'),
      Buffer.from([0]),
      Buffer.alloc(128 * 1024, 0x58),
    ]);
    await api
      .post('/api/user/email')
      .set('Content-Type', 'application/json')
      .set('Content-Encoding', 'gzip')
      .serialize((bytes) => bytes)
      .send(body)
      .expect(200);
    await api.get('/health').expect(200);
    expect(getUserEmail()).toBe(email);
  });

  it('asks for a missing email before storing the submitted address and its consent', async () => {
    vi.spyOn(envars, 'isCI').mockReturnValue(false);
    await api.put('/api/user/email/clear').expect(200);
    const { body } = await api.get('/api/user/email/status').expect(200);
    expect(body).toEqual({
      status: 'no_email',
      hasEmail: false,
      message: expect.stringContaining('work email'),
    });
    expect(fetch).not.toHaveBeenCalled();
    const response = await api.post('/api/user/email').send({ email }).expect(200);
    expect(response.body).toMatchObject({ success: true, message: 'Email updated' });
    await api.get('/api/user/email').expect(200, { email, telemetryEnabled: true });
    expect(telemetry.record).toHaveBeenCalledWith(
      'webui_api',
      expect.objectContaining({ email, event: 'email_set' }),
    );
    expect(telemetry.saveConsent).toHaveBeenCalledWith(email, { source: 'webui_redteam' });
  });
});

describe('GET /api/user/email/status', () => {
  it.each([
    ['', false],
    ['?validate=true', true],
    ['?validate=yes', false],
    ['?validate=1', false],
    ['?validate=true&validate=false', false],
  ] as const)('requests validation only for the literal true: %s', async (query, validate) => {
    vi.spyOn(envars, 'isCI').mockReturnValue(false);
    writeGlobalConfig({ account: { email, emailValidated: true, emailNeedsValidation: false } });
    vi.mocked(fetch).mockResolvedValue(
      Response.json({ status: 'email_verification_required', message: 'check your inbox' }),
    );
    const response = await api.get('/api/user/email/status' + query).expect(200);
    expect(response.body).toMatchObject({
      hasEmail: true,
      email,
      status: 'email_verification_required',
      message: 'check your inbox',
    });
    expect(readGlobalConfig().account).toEqual({
      email,
      emailValidated: !validate,
      emailNeedsValidation: validate,
    });
    const sent = new URL(new Request(...vi.mocked(fetch).mock.calls[0]).url);
    expect(sent.searchParams.get('email')).toBe(email);
    expect(sent.searchParams.get('validate')).toBe(validate ? 'true' : null);
  });
});

describe('POST /api/user/login', () => {
  it.each([
    { kind: 'malformed host', body: { apiKey: 'valid', apiHost: 'not-a-url' }, message: 'apiHost' },
    { kind: 'missing key', body: {}, message: 'apiKey' },
    { kind: 'numeric key', body: { apiKey: 123 }, message: 'apiKey' },
    { kind: 'empty key', body: { apiKey: '' }, message: 'API key is required' },
    { kind: '513-character key', body: { apiKey: 'k'.repeat(513) }, message: 'API key too long' },
  ])('rejects a $kind before authentication', async ({ body, message }) => {
    const response = await api.post('/api/user/login').send(body).expect(400);
    expect(response.body.error).toContain(message);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([undefined, 'X-Login'])(
    'persists a 512-character key at the requested host with custom header %s',
    async (header) => {
      cloudConfig.setApiKey('previous');
      cloudConfig.setCurrentOrganization('previous-org');
      cloudConfig.setCurrentTeamId('previous-team', 'org');
      vi.stubEnv('PROMPTFOO_CLOUD_AUTH_HEADER', header);
      const apiKey = 'k'.repeat(512);
      const apiHost = 'https://tenant.example';
      const identity = {
        user: { id: 'user', name: 'Tester', email },
        organization: { id: 'org', name: 'Organization' },
        app: { url: 'https://app.example' },
      };
      vi.mocked(fetch).mockResolvedValue(
        Response.json({ ...identity, user: { ...identity.user, apiKey }, hasActiveLicense: false }),
      );
      const response = await api
        .post('/api/user/login')
        .send({ apiKey, apiHost: apiHost + '/' })
        .expect(200);
      const request = new Request(...vi.mocked(fetch).mock.calls[0]);
      expect(request.url).toBe(apiHost + '/api/v1/users/me');
      expect(request.headers.get(header ?? 'authorization')).toBe('Bearer ' + apiKey);
      if (header) {
        expect(request.headers.has('authorization')).toBe(false);
      }
      vi.unstubAllEnvs();
      expect(response.body).toEqual({ success: true, ...identity });
      expect(getUserEmail()).toBe(email);
      const saved = new CloudConfig();
      expect(saved.getApiHost()).toBe(apiHost);
      expect(saved.getCurrentOrganizationId()).toBe('org');
      expect(saved.getCurrentTeamId('org')).toBeUndefined();
      expect(saved.getApiKey()).toBe(apiKey);
      expect(saved.getAppUrl()).toBe(identity.app.url);
      expect(saved.getSharing()).toBe(true);
      expect(saved.getAuthHeaders()).toEqual({ [header ?? 'Authorization']: 'Bearer ' + apiKey });
    },
  );

  it('preserves the saved profile when a successful HTTP response is missing the user', async () => {
    cloudConfig.setApiKey('previous');
    const before = readGlobalConfig();
    vi.mocked(fetch).mockResolvedValue(
      Response.json({ organization: { id: 'org' }, app: { url: 'https://app.example' } }),
    );
    await api.post('/api/user/login').send({ apiKey: 'candidate-key' }).expect(401);
    expect(readGlobalConfig()).toEqual(before);
    expect(cloudConfig.getApiKey()).toBe('previous');
  });

  it('hides upstream error details and preserves the saved login after a 401', async () => {
    cloudConfig.setApiHost('https://previous.example');
    cloudConfig.setApiKey('previous');
    const before = readGlobalConfig();
    vi.mocked(fetch).mockResolvedValue(
      Response.json(
        { error: 'Invalid candidate-key' },
        { status: 401, statusText: 'private-reason' },
      ),
    );
    const response = await api
      .post('/api/user/login')
      .send({ apiKey: 'candidate-key', apiHost: 'https://tenant.example' })
      .expect(401);
    expect(fetch).toHaveBeenCalled();
    expect(response.body).toEqual({ error: 'Invalid API key or authentication failed' });
    expect(readGlobalConfig()).toEqual(before);
    expect(cloudConfig.getApiKey()).toBe('previous');
  });
});
