import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { toSerializableProviderRef } from '../../src/evaluator/resultProcessing';
import { loadApiProviders } from '../../src/providers/index';
import { prepareOpenAiResponseFormat } from '../../src/providers/openai/prepare';
import { renderEnvOnlyInObject } from '../../src/util/render';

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

it('replays deferred schema values without recapturing secrets or reinterpreting templates', async () => {
  const literal = '{{ env.FORMAT_CANARY }}';
  vi.stubEnv('FORMAT_CANARY', 'unexpected-second-lookup');
  const [provider] = await loadApiProviders([
    {
      id: 'openai:responses:gpt-4o',
      env: {
        CATEGORY: 'a',
        FORMAT_FLAG: 'on',
        'VAR-NAME': literal,
        UNUSED: 'outside-the-schema',
        PRIVATE_TOKEN: 'sensitive-value',
      },
      config: {
        response_format: {
          type: 'json_schema',
          schema: {
            type: 'string',
            enum: ['{{ env.CATEGORY }}', '{{ choice }}'],
            description: '{{ env["VAR-NAME"] }}',
            title: "{{ 'env.UNUSED' }}{% raw %}{{ env.UNUSED }}{% endraw %}",
            active: "{{ env.FORMAT_FLAG == 'on' }}",
          },
        },
      },
    },
  ]);
  const schema = (api: ApiProvider, choice: string) =>
    prepareOpenAiResponseFormat(api.config.response_format, { choice })?.schema;
  expect(schema(provider, 'b')).toMatchObject({ enum: ['a', 'b'], description: literal });
  for (const saved of snapshots(provider)) {
    expect(JSON.stringify(saved)).not.toMatch(/outside-the-schema|sensitive-value/);
    const [replayed] = await loadApiProviders(renderEnvOnlyInObject([saved]));
    expect(replayed.config).not.toHaveProperty('__promptfooResponseFormatEnv');
    expect(schema(replayed, 'c')).toMatchObject({
      enum: ['a', 'c'],
      description: literal,
      active: 'true',
    });
    const [again] = await loadApiProviders([snapshots(replayed)[0]]);
    expect(schema(again, 'd')).toMatchObject({ enum: ['a', 'd'], description: literal });
    const [changed] = await loadApiProviders([saved], { env: { CATEGORY: 'updated' } });
    expect(schema(changed, 'e')).toMatchObject({ enum: ['updated', 'e'] });
  }
  expect(fetch).not.toHaveBeenCalled();
});

it('requires replacements for redacted schema values even when ambient values exist', async () => {
  vi.stubEnv('PRIVATE_TOKEN', 'ambient');
  const [provider] = await loadApiProviders([
    {
      id: 'openai:responses:gpt-4o',
      env: { PRIVATE_TOKEN: 'sensitive-value', CATEGORY: 'sk-abcdefghijklmnopqrstuvwxyz' },
      config: {
        response_format: {
          type: 'json_schema',
          schema: { enum: ['{{ env.PRIVATE_TOKEN }}', '{{ env.CATEGORY }}'] },
        },
      },
    },
  ]);
  for (const saved of snapshots(provider)) {
    expect(JSON.stringify(saved)).not.toMatch(/sensitive-value|sk-abc/);
    await expect(loadApiProviders([saved])).rejects.toThrow(/redacted schema/);
    const env = { PRIVATE_TOKEN: 'new-value', CATEGORY: 'new-category' };
    const [replayed] = await loadApiProviders([saved], { env });
    expect(prepareOpenAiResponseFormat(replayed.config.response_format)?.schema).toEqual({
      enum: ['new-value', 'new-category'],
    });
  }
});

it.each([
  { apiKeyEnvar: 'CATEGORY' },
  { apiKey: '{{ env.CATEGORY }}' },
  { headers: { Authorization: 'Bearer {{ env.CATEGORY }} ' } },
])('never snapshots a credential as schema data with %o', async (credential) => {
  const [provider] = await loadApiProviders([
    {
      id: 'openai:responses:gpt-4o',
      env: { CATEGORY: '  private-credential  ', 'TEST-TOKEN': 'private-token' },
      config: {
        ...credential,
        response_format: {
          type: 'json_schema',
          schema: { enum: ['{{ env.CATEGORY }}', "{{ env['TEST-TOKEN'] }}"] },
        },
      },
    },
  ]);
  expect(JSON.stringify(snapshots(provider))).not.toMatch(/private-credential|private-token/);
});

it.each(['{{ env[field] }}', '{% set e = env %}{{ e[field] }}'])(
  'requires fresh inputs for a dynamic scoped lookup with %s',
  async (lookup) => {
    vi.stubEnv('CATEGORY', 'ambient');
    const [provider] = await loadApiProviders([
      {
        id: 'openai:responses:gpt-4o',
        env: { CATEGORY: 'scoped-value' },
        config: {
          response_format: { type: 'json_schema', schema: { enum: [lookup] } },
        },
      },
    ]);
    const vars = { field: 'CATEGORY' };
    expect(prepareOpenAiResponseFormat(provider.config.response_format, vars)?.schema).toEqual({
      enum: ['scoped-value'],
    });
    for (const saved of snapshots(provider)) {
      expect(JSON.stringify(saved)).not.toContain('scoped-value');
      await expect(loadApiProviders([saved])).rejects.toThrow(/provider environment/);
      const [replayed] = await loadApiProviders([saved], { env: { CATEGORY: 'replacement' } });
      expect(prepareOpenAiResponseFormat(replayed.config.response_format, vars)?.schema).toEqual({
        enum: ['replacement'],
      });
    }
  },
);
