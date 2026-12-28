import { AzureCliCredential, ClientSecretCredential } from '@azure/identity';
import { afterEach, aroundEach, beforeEach, describe, expect, it, vi } from 'vitest';
import logger from '../../../src/logger';
import { AzureChatCompletionProvider } from '../../../src/providers/azure/chat';
import { createDeferred, mockProcessEnv } from '../../util/utils';
import { mockHttp } from '../mockHttp';
import { withoutCache } from '../openai/shared';
import type { AccessToken } from '@azure/identity';

import type { AzureChatResponsesOptions } from '../../../src/providers/azure/types';
import type { EnvOverrides } from '../../../src/types/env';

const mcp = vi.hoisted(() => ({ initialize: vi.fn(), cleanup: vi.fn(), getAllTools: () => [] }));
vi.mock('@azure/identity', () => ({
  AzureCliCredential: vi.fn(),
  ClientSecretCredential: vi.fn(),
}));
vi.mock('../../../src/providers/mcp/client', () => ({
  MCPClient: vi.fn(function () {
    return mcp;
  }),
}));

const principal = {
  azureClientId: 'private-client',
  azureClientSecret: 'private-secret',
  azureTenantId: 'private-tenant',
};
function chat(config: AzureChatResponsesOptions = {}, env?: EnvOverrides) {
  return new AzureChatCompletionProvider('writer', {
    config: { apiHost: 'models.example', ...config },
    env,
  });
}

const hour = 3_600_000;
const refreshAt = hour - 5 * 60_000;

function token(value: string): AccessToken {
  return { token: value, expiresOnTimestamp: Date.now() + hour };
}

const getToken = vi.fn<() => Promise<AccessToken | null>>();
aroundEach(withoutCache);
const http = mockHttp('AZURE_');

function sentTokens() {
  return http.mock.calls.map(([request]) => request.headers.get('authorization'));
}

function concurrent(provider: AzureChatCompletionProvider) {
  return [provider.callApi('one'), provider.callApi('two')];
}

beforeEach(async () => {
  http.mockImplementation(async () => Response.json({ choices: [{ message: { content: 'ok' } }] }));
  vi.useFakeTimers({ toFake: ['Date'] });
  mcp.initialize.mockReset();
  mcp.cleanup.mockReset();
  getToken.mockReset().mockImplementation(async () => token('initial'));
  for (const constructor of [AzureCliCredential, ClientSecretCredential]) {
    vi.mocked(constructor)
      .mockReset()
      .mockImplementation(function () {
        return Object.assign(Object.create(constructor.prototype), { getToken });
      });
  }
  // Settle the SDK import before deliberately overlapping credential requests.
  await import('@azure/identity');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('Azure authentication', () => {
  it.each([
    ['CLI', {}, AzureCliCredential],
    ['service principal', principal, ClientSecretCredential],
  ] as const)(
    'shares %s authentication and refreshes five minutes before expiry',
    async (_, config, credential) => {
      const warn = vi.spyOn(logger, 'warn');
      const initial = createDeferred<AccessToken>();
      getToken.mockReturnValueOnce(initial.promise);
      const provider = chat(config);
      const pending = Promise.all([...concurrent(provider), provider.getAzureTokenCredential()]);
      await vi.dynamicImportSettled();
      expect(getToken).toHaveBeenCalledOnce();
      expect(http).not.toHaveBeenCalled();
      initial.resolve(token('initial'));
      await pending;

      vi.advanceTimersByTime(refreshAt - 1);
      await provider.callApi('still valid');
      expect(getToken).toHaveBeenCalledOnce();
      expect(sentTokens()).toEqual(['Bearer initial', 'Bearer initial', 'Bearer initial']);

      vi.advanceTimersByTime(1);
      const refresh = createDeferred<AccessToken>();
      getToken.mockReturnValueOnce(refresh.promise);
      const refreshing = Promise.all(concurrent(provider));
      await vi.dynamicImportSettled();
      expect(getToken).toHaveBeenCalledTimes(2);
      expect(http).toHaveBeenCalledTimes(3);
      refresh.resolve(token('fresh'));
      await refreshing;
      await provider.callApi('another');
      expect(sentTokens().slice(3)).toEqual(['Bearer fresh', 'Bearer fresh', 'Bearer fresh']);
      expect(getToken).toHaveBeenCalledTimes(2);
      expect(credential).toHaveBeenCalledOnce();
      expect(warn).not.toHaveBeenCalled();
    },
  );

  it('passes service principal credentials to the SDK and keeps them out of diagnostics', async () => {
    const debug = vi.spyOn(logger, 'debug');
    await chat(principal).callApi('hello');
    expect(ClientSecretCredential).toHaveBeenCalledWith(
      'private-tenant',
      'private-client',
      'private-secret',
      {
        authorityHost: 'https://login.microsoftonline.com',
      },
    );
    expect(getToken).toHaveBeenCalledWith('https://cognitiveservices.azure.com/.default');
    expect(AzureCliCredential).not.toHaveBeenCalled();
    expect(JSON.stringify(debug.mock.calls)).not.toMatch(/private-(client|secret|tenant)/);
  });

  it('honors native authority, scope and principal masks before acquiring a chat token', async () => {
    const native = {
      AZURE_CLIENT_ID: 'host-client',
      AZURE_TENANT_ID: 'host-tenant',
      AZURE_CLIENT_SECRET: 'host-secret',
    };
    mockProcessEnv({
      ...native,
      AZURE_AUTHORITY_HOST: 'https://other.example',
      AZURE_TOKEN_SCOPE: 'other-scope',
    });
    const env = { AZURE_AUTHORITY_HOST: '', AZURE_TOKEN_SCOPE: '' };
    await chat({}, env).callApi('hello');
    expect(ClientSecretCredential).toHaveBeenCalledWith(
      'host-tenant',
      'host-client',
      'host-secret',
      {
        authorityHost: 'https://login.microsoftonline.com',
      },
    );
    expect(getToken).toHaveBeenCalledWith('https://cognitiveservices.azure.com/.default');

    for (const name of Object.keys(native)) {
      const provider = chat({}, { [name]: '' });
      await provider.callApi('hello');
      expect(ClientSecretCredential, name).toHaveBeenCalledOnce();
    }
    expect(AzureCliCredential).toHaveBeenCalledTimes(3);
  });

  it('warns once per provider before falling back to the CLI for a partial service principal', async () => {
    const warn = vi.spyOn(logger, 'warn');
    for (const count of [1, 2]) {
      const provider = chat({ azureClientSecret: 'private-secret' });
      await Promise.all([...concurrent(provider), provider.getAzureTokenCredential()]);
      expect(warn).toHaveBeenCalledTimes(count);
      expect(warn.mock.invocationCallOrder[count - 1]).toBeLessThan(
        getToken.mock.invocationCallOrder[count - 1],
      );
    }
    expect(AzureCliCredential).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Falling back to Azure CLI'), {
      missing: ['azureClientId (AZURE_CLIENT_ID)', 'azureTenantId (AZURE_TENANT_ID)'],
    });
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private-secret');
  });

  it('names the missing secret in a partial-credential warning', async () => {
    const warn = vi.spyOn(logger, 'warn');
    await chat({ azureClientId: 'private-client', azureTenantId: 'private-tenant' }).callApi(
      'hello',
    );
    const message = warn.mock.calls[0][0];
    expect(message).toContain('azureClientSecret');
    expect(message).not.toMatch(/azureClientId|azureTenantId|private/);
  });

  it('uses the API key ahead of partial service principal credentials', async () => {
    const warn = vi.spyOn(logger, 'warn');
    const provider = chat({ apiKey: 'explicit-key', azureClientId: 'client' });
    await provider.callApi('one');
    vi.advanceTimersByTime(24 * hour);
    await provider.callApi('two');
    expect(http.mock.calls.map(([request]) => request.headers.get('api-key'))).toEqual([
      'explicit-key',
      'explicit-key',
    ]);
    expect(sentTokens()).toEqual([null, null]);
    expect(AzureCliCredential).not.toHaveBeenCalled();
    expect(ClientSecretCredential).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it('keeps credentials and refresh scopes isolated between providers', async () => {
    const firstToken = vi.fn(async () => token('first'));
    const secondToken = vi.fn(async () => token('second'));
    for (const issue of [firstToken, secondToken]) {
      vi.mocked(ClientSecretCredential).mockImplementationOnce(function () {
        return Object.assign(Object.create(ClientSecretCredential.prototype), { getToken: issue });
      });
    }
    const first = chat(
      { ...principal, azureTokenScope: 'https://first.example/.default' },
      {
        AZURE_TOKEN_SCOPE: 'https://ignored.example/.default',
      },
    );
    await first.callApi('a');
    const second = chat(principal, { AZURE_TOKEN_SCOPE: 'https://second.example/.default' });
    await second.callApi('b');
    vi.advanceTimersByTime(hour);
    await Promise.all([first.callApi('a'), second.callApi('b')]);
    expect(firstToken).toHaveBeenCalledTimes(2);
    expect(firstToken).toHaveBeenLastCalledWith('https://first.example/.default');
    expect(secondToken).toHaveBeenCalledTimes(2);
    expect(secondToken).toHaveBeenLastCalledWith('https://second.example/.default');
    const tokens = new Map();
    for (const [request] of http.mock.calls) {
      tokens.set((await request.json()).messages[0].content, request.headers.get('authorization'));
    }
    expect(Object.fromEntries(tokens)).toEqual({ a: 'Bearer first', b: 'Bearer second' });
  });

  it('retains a token with an unknown expiry', async () => {
    getToken.mockResolvedValueOnce({ token: 'unknown' } as AccessToken);
    const provider = chat();
    await provider.callApi('one');
    vi.advanceTimersByTime(24 * hour);
    await provider.callApi('two');
    expect(sentTokens()).toEqual(['Bearer unknown', 'Bearer unknown']);
    expect(getToken).toHaveBeenCalledOnce();
  });
});

describe('Azure authentication recovery', () => {
  it.each([0, refreshAt, hour])(
    'blocks overlapping requests after authentication fails at %d ms, then retries',
    async (elapsed) => {
      const failure = createDeferred<AccessToken>();
      if (elapsed) {
        getToken.mockResolvedValueOnce(token('initial'));
      }
      getToken.mockReturnValueOnce(failure.promise);
      const provider = chat();
      if (elapsed) {
        await provider.callApi('before refresh');
        vi.advanceTimersByTime(elapsed);
        http.mockClear();
        getToken.mockClear();
      }
      const pending = Promise.allSettled(concurrent(provider));
      await vi.dynamicImportSettled();
      failure.reject(new Error('temporarily unavailable'));
      expect((await pending).map((result) => result.status)).toEqual(['rejected', 'rejected']);
      expect(getToken).toHaveBeenCalledOnce();
      expect(http).not.toHaveBeenCalled();

      getToken.mockResolvedValueOnce(token('recovered'));
      await Promise.all(concurrent(provider));
      expect(sentTokens()).toEqual(['Bearer recovered', 'Bearer recovered']);
      expect(getToken).toHaveBeenCalledTimes(2);
      expect(AzureCliCredential).toHaveBeenCalledOnce();
    },
  );

  it('recovers when eager authentication failed before the first request', async () => {
    getToken.mockRejectedValueOnce(new Error('temporarily unavailable'));
    const provider = chat();
    await vi.dynamicImportSettled();
    await provider.callApi('hello');
    expect(sentTokens()).toEqual(['Bearer initial']);
    expect(getToken).toHaveBeenCalledTimes(2);
  });

  it('retries credential construction after a failed SDK initialization', async () => {
    vi.mocked(AzureCliCredential).mockImplementationOnce(function () {
      throw new Error('credential unavailable');
    });
    const provider = chat();
    await expect(provider.callApi('one')).rejects.toThrow('Azure Authentication failed');
    await provider.callApi('two');
    expect(sentTokens()).toEqual(['Bearer initial']);
    expect(AzureCliCredential).toHaveBeenCalledTimes(2);
  });

  it('retries a null token without sending an unauthenticated request', async () => {
    getToken.mockResolvedValueOnce(null);
    const provider = chat();
    await expect(provider.callApi('one')).rejects.toThrow('Azure Authentication failed');
    await provider.callApi('two');
    expect(sentTokens()).toEqual(['Bearer initial']);
    expect(getToken).toHaveBeenCalledTimes(2);
  });

  it('awaits and retries authentication while MCP initializes independently', async () => {
    mcp.initialize.mockResolvedValue(undefined);
    const initial = createDeferred<AccessToken>();
    getToken.mockReturnValueOnce(initial.promise);
    const provider = chat({ mcp: { enabled: true, server: { command: 'unused' } } });
    const pending = Promise.allSettled(concurrent(provider));
    await vi.dynamicImportSettled();
    expect(mcp.initialize).toHaveBeenCalledOnce();
    initial.reject(new Error('temporarily unavailable'));
    expect((await pending).map((result) => result.status)).toEqual(['rejected', 'rejected']);
    await provider.callApi('retry');
    expect(sentTokens()).toEqual(['Bearer initial']);
    expect(getToken).toHaveBeenCalledTimes(2);
    expect(mcp.initialize).toHaveBeenCalledOnce();
    await provider.cleanup();
    expect(mcp.cleanup).toHaveBeenCalledOnce();
  });
});
