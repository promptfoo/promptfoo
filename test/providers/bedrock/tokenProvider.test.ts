import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  BedrockTokenProvider,
  type BedrockTokenProviderConfig,
} from '../../../src/providers/bedrock/tokenProvider';
import { createDeferred, mockProcessEnv } from '../../util/utils';

import type { EnvOverrides } from '../../../src/types/env';

const { generateToken, getTokenProvider } = vi.hoisted(() => ({
  generateToken: vi.fn<() => Promise<string>>(),
  getTokenProvider: vi.fn(),
}));
vi.mock('@aws/bedrock-token-generator', () => ({ getTokenProvider }));

const region = 'us-west-2';
const provider = (config: BedrockTokenProviderConfig = {}, env?: EnvOverrides) =>
  new BedrockTokenProvider(config, env, region);
const token = { AWS_BEARER_TOKEN_BEDROCK: 'provider-token' };
const keys = { accessKeyId: 'key', secretAccessKey: 'secret' };
const credentials = { ...keys, sessionToken: 'session' };
const vars = {
  AWS_ACCESS_KEY_ID: 'key',
  AWS_SECRET_ACCESS_KEY: 'secret',
  AWS_SESSION_TOKEN: 'session',
};
const ambient = { AWS_BEARER_TOKEN_BEDROCK: 'ambient-token' };
const profile = { profile: 'selected' };
const selected = { AWS_PROFILE: 'selected' };
const template = '{{ env.MISSING }}';
const optional = { apiKeyRequired: false, ...profile };
let restore: () => void;
beforeEach(() => {
  restore = mockProcessEnv({}, { clearPrefixes: ['AWS_'] });
  generateToken.mockReset().mockResolvedValue('generated');
  getTokenProvider.mockReset().mockReturnValue(generateToken);
});
afterEach(() => {
  restore();
  vi.resetAllMocks();
});

it.each([
  [{ ...profile, apiKey: 'configured' }, token, 'configured'],
  [{ ...optional, apiKey: 'configured' }, token, 'configured'],
  [optional, token, undefined],
  [{ apiKeyRequired: false }, undefined, undefined],
  [{ apiKeyRequired: false, apiKey: template }, token, undefined],
  [{ apiKey: template }, token, 'provider-token'],
  [
    { profile: '', accessKeyId: '  ', secretAccessKey: template, sessionToken: template },
    undefined,
    'ambient-token',
  ],
] as const)(
  'resolves %j with provider environment %j without generation',
  async (config, env, expected) => {
    mockProcessEnv(ambient);
    expect(await provider(config, env).getToken()).toBe(expected);
    expect(getTokenProvider).not.toHaveBeenCalled();
  },
);

it.each([
  [credentials, token, ambient, { credentials }],
  [profile, { ...vars, ...token }, { ...vars, ...ambient }, profile],
  [keys, { AWS_SESSION_TOKEN: 'other' }, ambient, { credentials: keys }],
  [{}, selected, vars, profile],
  [{}, vars, selected, { credentials }],
  [{}, {}, { ...vars, ...selected }, profile],
  [{}, {}, vars, { credentials }],
  [{}, {}, {}, {}],
] as const)(
  'selects one credential source (config %j, provider %j, process %j)',
  async (config, env, processVars, expected) => {
    mockProcessEnv(processVars);
    expect(await provider(config, env).getToken()).toBe('generated');
    expect(getTokenProvider).toHaveBeenCalledExactlyOnceWith({ region, ...expected });
  },
);

it.each([{ accessKeyId: 'partial' }, { secretAccessKey: 'partial' }, { sessionToken: 'partial' }])(
  'rejects incomplete config %j despite other credentials and bearers',
  async (config) => {
    mockProcessEnv(ambient);
    await expect(provider(config, { ...vars, ...token }).getToken()).rejects.toThrow(/incomplete/);
    expect(getTokenProvider).not.toHaveBeenCalled();
  },
);

it('reports the missing secret for incomplete provider credentials', async () => {
  await expect(provider({}, { AWS_ACCESS_KEY_ID: 'partial' }).getToken()).rejects.toThrow(
    'AWS_SECRET_ACCESS_KEY',
  );
  expect(getTokenProvider).not.toHaveBeenCalled();
});

it('shares a pending token despite one caller cancelling, then refreshes on a later call', async () => {
  const pending = createDeferred<string>();
  const started = createDeferred<void>();
  generateToken.mockImplementationOnce(() => {
    started.resolve();
    return pending.promise;
  });
  const tokens = provider();
  const controller = new AbortController();
  const cancelled = tokens.getToken(controller.signal);
  const first = tokens.getToken();
  await started.promise;
  controller.abort();
  await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
  const second = tokens.getToken();
  pending.resolve('shared');
  expect(await Promise.all([first, second])).toEqual(['shared', 'shared']);
  expect(generateToken).toHaveBeenCalledTimes(1);
  expect(await tokens.getToken()).toBe('generated');
});

it('skips credential discovery for an already cancelled request', async () => {
  await expect(provider().getToken(AbortSignal.abort())).rejects.toMatchObject({
    name: 'AbortError',
  });
  expect(getTokenProvider).not.toHaveBeenCalled();
});

it('retries the selected profile after generation fails without falling back to another account', async () => {
  mockProcessEnv(ambient);
  const tokens = provider(profile, token);
  generateToken.mockRejectedValueOnce(new Error('expired role'));
  await expect(tokens.getToken()).rejects.toThrow('expired role');
  expect(await tokens.getToken()).toBe('generated');
});

it('retries generator construction after a recoverable failure', async () => {
  const tokens = provider();
  getTokenProvider.mockImplementationOnce(() => {
    throw new Error('transient failure');
  });
  await expect(tokens.getToken()).rejects.toThrow(
    'Unable to load Amazon Bedrock token generation support',
  );
  expect(await tokens.getToken()).toBe('generated');
});
