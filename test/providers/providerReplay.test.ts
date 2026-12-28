import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  sanitizeResultForJsonlArtifact,
  toSerializableProviderRef,
} from '../../src/evaluator/resultProcessing';
import { loadApiProviders } from '../../src/providers/index';

import type { ApiProvider } from '../../src/types/providers';

const id = 'portkey:gpt-4o';
const portkeyApiBaseUrl = 'https://private.example/v1';
const privateEnv = { PORTKEY_API_KEY: 'original-gateway-key' };
const replacement = { PORTKEY_API_KEY: 'replacement-gateway-key' };

beforeEach(() => {
  vi.stubEnv('PORTKEY_API_KEY', 'ambient-gateway-key');
  vi.stubEnv('OPENAI_API_KEY', 'ambient-upstream-key');
  vi.stubGlobal('fetch', vi.fn());
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function snapshots(provider: ApiProvider) {
  return (['target', 'grader'] as const).map((role) =>
    JSON.parse(JSON.stringify(toSerializableProviderRef(provider, role))),
  );
}

it.each(['provider', 'suite'] as const)(
  'requires a new %s credential for both targets and graders even when an ambient key exists',
  async (scope) => {
    const [provider] = await loadApiProviders(
      [{ id, config: { portkeyApiBaseUrl }, env: scope === 'provider' ? privateEnv : undefined }],
      { env: scope === 'suite' ? privateEnv : undefined },
    );
    for (const saved of snapshots(provider)) {
      expect(JSON.stringify(saved)).not.toContain(privateEnv.PORTKEY_API_KEY);
      await expect(loadApiProviders([saved])).rejects.toThrow(/redacted provider credential/);
      const [replayed] = await loadApiProviders([saved], { env: replacement });
      expect(replayed.config).toMatchObject({
        apiBaseUrl: portkeyApiBaseUrl,
        headers: { 'x-portkey-api-key': replacement.PORTKEY_API_KEY },
      });
      // Re-supplying one credential must not change the stored snapshot.
      await expect(loadApiProviders([saved])).rejects.toThrow(/redacted provider credential/);
    }
    expect(fetch).not.toHaveBeenCalled();
  },
);

it('retains the scoped gateway when supplying a new key', async () => {
  vi.stubEnv('PORTKEY_API_BASE_URL', 'https://ambient.example/v1');
  const [provider] = await loadApiProviders([
    { id, env: { ...privateEnv, PORTKEY_API_BASE_URL: portkeyApiBaseUrl } },
  ]);
  for (const saved of snapshots(provider)) {
    const [replayed] = await loadApiProviders([saved], { env: replacement });
    expect(replayed.config.apiBaseUrl).toBe(portkeyApiBaseUrl);
    expect(replayed.config.headers['x-portkey-api-key']).toBe(replacement.PORTKEY_API_KEY);
  }
  expect(fetch).not.toHaveBeenCalled();
});

it('refreshes an unchanged ambient credential but preserves a runtime header override', async () => {
  const [provider] = await loadApiProviders([{ id, config: { portkeyApiBaseUrl } }]);
  vi.stubEnv('PORTKEY_API_KEY', 'rotated-gateway-key');
  for (const saved of snapshots(provider)) {
    const [replayed] = await loadApiProviders([saved]);
    expect(replayed.config.headers['x-portkey-api-key']).toBe('rotated-gateway-key');
  }

  provider.config.headers['x-portkey-api-key'] = 'runtime-override';
  for (const saved of snapshots(provider)) {
    expect(JSON.stringify(saved)).not.toContain('runtime-override');
    await expect(loadApiProviders([saved])).rejects.toThrow(/redacted provider credential/);
  }
  expect(fetch).not.toHaveBeenCalled();
});

it.each([
  { portkeyApiKey: 'explicit-credential' },
  { headers: { 'X-Portkey-Api-Key': 'explicit-credential' } },
])(
  'never replaces an explicitly configured Portkey credential with an ambient one',
  async (config) => {
    const [provider] = await loadApiProviders([{ id, config: { ...config, portkeyApiBaseUrl } }]);
    for (const saved of snapshots(provider)) {
      expect(JSON.stringify(saved)).not.toContain('explicit-credential');
      await expect(loadApiProviders([saved])).rejects.toThrow(/redacted provider credential/);
    }
    expect(fetch).not.toHaveBeenCalled();
  },
);

it.each(['openai:chat:gpt-4o', 'novita:chat:example'])(
  'requires a new credential selector after a runtime override on %s',
  async (providerId) => {
    const [provider] = await loadApiProviders([
      { id: providerId, config: { apiBaseUrl: portkeyApiBaseUrl } },
    ]);
    provider.config.apiKeyEnvar = 'PRIVATE_PROXY_KEY';
    for (const saved of snapshots(provider)) {
      expect(JSON.stringify(saved)).not.toContain('PRIVATE_PROXY_KEY');
      expect(saved.config.apiKeyEnvar).toBe('[REDACTED]');
      await expect(loadApiProviders([saved])).rejects.toThrow(/redacted provider credential/);
    }
    expect(fetch).not.toHaveBeenCalled();
  },
);

it('preserves sanitized LiteLLM grader config in persisted snapshots', async () => {
  const [provider] = await loadApiProviders([
    { id: 'litellm:custom', config: { temperature: 0.4, apiKey: 'secret-key' } },
  ]);
  const snapshot = sanitizeResultForJsonlArtifact({ testCase: { options: { provider } } });
  expect(snapshot.testCase.options.provider).toMatchObject({ config: { temperature: 0.4 } });
  expect(JSON.stringify(snapshot)).not.toContain('secret-key');
});
