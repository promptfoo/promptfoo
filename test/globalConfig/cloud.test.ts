import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import cliState from '../../src/cliState';
import { getEnvString } from '../../src/envars';
import { CloudConfig, cloudConfig } from '../../src/globalConfig/cloud';
import * as profile from '../../src/globalConfig/globalConfig';
import logger from '../../src/logger';

const publicApi = 'https://api.promptfoo.app';
const publicApp = 'https://www.promptfoo.app';
const privateApi = 'https://reports.example/api';
const privateApp = 'https://reports.example';
const cutoff = '2026-03-09T00:00:00.000Z';
const beforeCutoff = '2026-03-08T23:59:59.999Z';
const identity = {
  user: { id: 'user-1', name: 'User', email: 'user@example.com', createdAt: cutoff },
  organization: { id: 'org-1', name: 'Organization' },
  app: { url: privateApp },
};

describe('CloudConfig', () => {
  beforeEach(() => {
    cloudConfig.delete();
    vi.stubEnv('API_HOST', undefined);
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json(identity));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('reads the selected configuration when a deferred instance is first used', () => {
    profile.writeGlobalConfig({ cloud: { apiKey: 'early' } });
    const eager = new CloudConfig();
    const deferred = new CloudConfig(false);
    profile.writeGlobalConfig({ cloud: { apiKey: 'selected' } });
    expect(eager.getApiKey()).toBe('early');
    expect(deferred.getApiKey()).toBe('selected');
  });

  it('has a public destination but no credentials or sharing preference on a fresh install', () => {
    expect(cloudConfig.getAppUrl()).toBe(publicApp);
    expect(cloudConfig.getApiHost()).toBe(publicApi);
    expect(cloudConfig.getAuthHeaderName()).toBe('Authorization');
    expect(cloudConfig.getApiKey()).toBeUndefined();
    expect(cloudConfig.getAuthHeaders()).toBeUndefined();
    expect(cloudConfig.isEnabled()).toBe(false);
    expect(cloudConfig.getSharing()).toBeUndefined();
    vi.stubEnv('PROMPTFOO_API_KEY', 'env-key');
    expect(cloudConfig.getAuthHeaders()).toEqual({ Authorization: 'Bearer env-key' });
  });

  it('prefers saved credentials and restores the environment fallback on logout', () => {
    vi.stubEnv('PROMPTFOO_CLOUD_API_URL', 'https://env.example/prefix///');
    vi.stubEnv('PROMPTFOO_CLOUD_AUTH_HEADER', 'X-Env');
    vi.stubEnv('PROMPTFOO_API_KEY', 'env-key');
    profile.writeGlobalConfig({
      id: 'installation',
      account: { email: identity.user.email },
      cloud: {
        apiHost: privateApi + '///',
        authHeaderName: 'X-Saved',
        apiKey: 'saved-key',
        appUrl: privateApp,
        sharing: false,
      },
    });
    const saved = new CloudConfig();
    expect(saved.isEnabled()).toBe(true);
    expect(saved.getApiHost()).toBe(privateApi);
    expect(saved.getAuthHeaders()).toEqual({ 'X-Saved': 'Bearer saved-key' });
    expect(saved.getAppUrl()).toBe(privateApp);
    expect(saved.getSharing()).toBe(false);
    saved.logout();
    const persisted = profile.readGlobalConfig();
    expect(persisted.id).toBe('installation');
    expect(persisted.account).toBeUndefined();
    expect(persisted.cloud?.apiKey).toBeUndefined();
    expect(saved.getApiHost()).toBe('https://env.example/prefix');
    expect(saved.getAuthHeaders()).toEqual({ 'X-Env': 'Bearer env-key' });
    expect(saved.getAppUrl()).toBe(publicApp);
    expect(saved.getSharing()).toBeUndefined();
    expect(saved.isEnabled()).toBe(true);
  });

  it('validates a login token under its requested header instead of the saved header', async () => {
    profile.writeGlobalConfig({ cloud: { authHeaderName: 'X-Saved' } });
    const saved = new CloudConfig();
    await saved.validateApiToken('candidate-token', privateApi, 'X-Login');
    const [url, options] = vi.mocked(fetch).mock.calls[0];
    expect(url).toBe(`${privateApi}/api/v1/users/me`);
    const headers = new Headers(options?.headers);
    expect(headers.get('X-Login')).toBe('Bearer candidate-token');
    expect(headers.has('X-Saved')).toBe(false);
  });

  it.each([
    { success: false },
    { organization: { ...identity.organization, id: ' ' } },
    { app: { url: 'invalid' } },
    { app: { url: 'javascript:alert(1)' } },
    { app: { url: 'https://secret@reports.example' } },
  ])('leaves the previous profile intact on an invalid login response', async (invalid) => {
    cloudConfig.setApiKey('previous');
    const before = profile.readGlobalConfig();
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ ...identity, ...invalid }));
    await expect(cloudConfig.validateAndSetApiToken('new', privateApi)).rejects.toThrow(
      'Invalid Cloud login response',
    );
    expect(profile.readGlobalConfig()).toEqual(before);
  });

  it('drops verification on a host switch, even for the same email', async () => {
    profile.writeGlobalConfigPartial({
      account: { email: identity.user.email, emailValidated: true },
    });
    await cloudConfig.validateAndSetApiToken('next', privateApi);
    expect(profile.readGlobalConfig().account).toEqual({ email: identity.user.email });
  });

  it.each([
    'https://www.promptfoo.app@reports.example',
    'https://reports.example/?token=x',
    'file:///tmp/host',
  ])('rejects an unsafe login URL before sending credentials', async (host) => {
    await expect(cloudConfig.validateApiToken('candidate', host)).rejects.toThrow('host URL');
    expect(fetch).not.toHaveBeenCalled();
  });
  it('saves a validated key and its destination together, even when switching hosts', async () => {
    cloudConfig.setApiKey('previous');
    const save = vi.spyOn(profile, 'writeGlobalConfigPartial');
    save.mockImplementationOnce(() => {
      throw new Error('write failed');
    });

    await expect(cloudConfig.validateAndSetApiToken('next', privateApi)).rejects.toThrow(
      'write failed',
    );
    expect(cloudConfig.getApiKey()).toBe('previous');
    expect(cloudConfig.getApiHost()).toBe(publicApi);
    expect(new CloudConfig().getApiKey()).toBe('previous');

    save.mockClear();
    await cloudConfig.validateAndSetApiToken('next', privateApi);
    expect(save).toHaveBeenCalledExactlyOnceWith({
      cloud: expect.objectContaining({
        apiKey: 'next',
        apiHost: privateApi,
        appUrl: privateApp,
        currentOrganizationId: identity.organization.id,
      }),
      account: expect.objectContaining({ email: identity.user.email }),
    });
  });

  it('warns once if the generic API_HOST might be mistaken for the cloud destination', () => {
    const warn = vi.spyOn(logger, 'warn');
    vi.stubEnv('API_HOST', privateApi);
    expect(cloudConfig.getApiHost()).toBe(publicApi);
    expect(warn).not.toHaveBeenCalled();
    cloudConfig.setApiKey('saved');
    vi.stubEnv('PROMPTFOO_CLOUD_API_URL', privateApi);
    expect(cloudConfig.getApiHost()).toBe(privateApi);
    expect(warn).not.toHaveBeenCalled();
    vi.stubEnv('PROMPTFOO_CLOUD_API_URL', undefined);
    expect(cloudConfig.getApiHost()).toBe(publicApi);
    expect(cloudConfig.getApiHost()).toBe(publicApi);
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('Ignoring the API_HOST'));
  });

  it('keeps eval-level env overrides out of cloud credential routing', () => {
    const original = cliState.config;
    cliState.config = {
      env: {
        API_HOST: privateApi,
        PROMPTFOO_CLOUD_API_URL: privateApi,
        PROMPTFOO_CLOUD_AUTH_HEADER: 'X-Eval',
      },
    };
    cloudConfig.setApiKey('saved');
    try {
      expect(getEnvString('API_HOST')).toBe(privateApi);
      expect(cloudConfig.getApiHost()).toBe(publicApi);
      expect(cloudConfig.getAuthHeaders()).toEqual({ Authorization: 'Bearer saved' });
    } finally {
      cliState.config = original;
    }
  });

  it.each([
    [publicApi, privateApp, false, cutoff, false],
    [publicApi, privateApp, false, beforeCutoff, true],
    [publicApi, privateApp, true, cutoff, true],
    ['https://WWW.PROMPTFOO.APP./prefix', privateApp, false, cutoff, false],
    ['https://promptfoo.app', privateApp, false, cutoff, false],
    [privateApi, publicApp, false, cutoff, false],
    [privateApi, privateApp, undefined, cutoff, true],
    ['https://api.promptfoo.app.internal.example', privateApp, false, cutoff, true],
    ['https://reports.example/prefix/promptfoo.app', privateApp, false, cutoff, true],
  ] as const)(
    'sets sharing for API %s, app %s, license %s, created %s',
    async (apiHost, url, hasActiveLicense, createdAt, expected) => {
      cloudConfig.setSharing(!expected);
      vi.mocked(fetch).mockResolvedValue(
        Response.json({
          ...identity,
          app: { url },
          user: { ...identity.user, createdAt },
          hasActiveLicense,
        }),
      );
      const result = await cloudConfig.validateAndSetApiToken('candidate', apiHost);
      expect(result.hasActiveLicense).toBe(hasActiveLicense ?? false);
      expect(new CloudConfig().getSharing()).toBe(expected);
    },
  );

  it.each([true, false])(
    'preserves public sharing preference %s when the license field is omitted',
    async (previous) => {
      cloudConfig.setSharing(previous);
      await cloudConfig.validateAndSetApiToken('candidate', publicApi);
      expect(new CloudConfig().getSharing()).toBe(previous);
    },
  );
});
