import { afterEach, aroundEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cloudConfig } from '../../src/globalConfig/cloud';
import { EchoProvider } from '../../src/providers/echo';
import { loadApiProviders } from '../../src/providers/index';
import { getProviderFromCloud, withCloudProviderResolver } from '../../src/util/cloud';
import { renderConfigEnvTemplates } from '../../src/util/config/load';
import { mockHttp } from './mockHttp';
import { withoutCache } from './openai/shared';

import type { ProviderOptions } from '../../src/types/providers';

const cloudId = '00000000-0000-4000-8000-000000000001';
const cloudPath = `promptfoo://provider/${cloudId}`;
const send = mockHttp('OPENAI_');
aroundEach(withoutCache);

beforeEach(() => {
  vi.spyOn(cloudConfig, 'isEnabled').mockReturnValue(false);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('prepared cloud provider loading', () => {
  function settings(scope: string) {
    return {
      OPENAI_API_BASE_URL: `https://${scope}.example/v1`,
      CUSTOM_TARGET_URL: `https://custom.${scope}.example`,
      Project_Key: scope + '-key',
      PROJECT_KEY: 'other-key',
    };
  }

  const native = '{{ env.OPENAI_API_BASE_URL }}';
  const config = Object.freeze({
    apiBaseUrl: native,
    apiKeyEnvar: 'Project_Key',
    headers: Object.freeze({ 'x-target': '{{ env.CUSTOM_TARGET_URL }}' }),
    organization: 'saved default',
  });

  async function target(saved?: ProviderOptions['env'], local?: ProviderOptions['env']) {
    const suite = renderConfigEnvTemplates({
      env: settings('suite'),
      providers: [{ [cloudPath]: { env: local, config: { organization: native } } }],
    });
    const [provider] = await withCloudProviderResolver(
      () => ({ id: 'openai:gpt-4.1-mini', env: saved, config }),
      () => loadApiProviders(suite.providers, { env: suite.env }),
    );
    return provider;
  }

  it.each([
    ['suite', undefined, undefined],
    ['saved', settings('saved'), { Project_Key: undefined, PROJECT_KEY: 'other-local' }],
    ['local', settings('saved'), settings('local')],
  ] as const)(
    'sends native and custom %s settings alongside the suite-rendered override',
    async (scope, saved, local) => {
      const provider = await target(saved, local);
      send.mockResolvedValueOnce(Response.json({ choices: [{ message: { content: 'reply' } }] }));
      expect((await provider.callApi('Hi')).output).toBe('reply');
      expect(send).toHaveBeenCalledOnce();
      const [req] = send.mock.calls[0];
      expect(req.url).toBe(`https://${scope}.example/v1/chat/completions`);
      expect(req.headers.get('x-target')).toBe(`https://custom.${scope}.example`);
      expect(req.headers.get('authorization')).toBe(`Bearer ${scope}-key`);
      expect(req.headers.get('openai-organization')).toBe('https://suite.example/v1');
    },
  );

  it('blocks a local mask on the selected saved credential before sending', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'host-key');
    const provider = await target(settings('saved'), { Project_Key: '' });
    await expect(provider.callApi('Hi')).rejects.toThrow('Project_Key');
    expect(send).not.toHaveBeenCalled();
  });

  it('does not add a suite rendering pass or dereference file-valued saved settings', async () => {
    const savedProvider = {
      id: 'echo',
      label: '{{ env.CUSTOM_TARGET_URL }}',
      env: {
        CUSTOM_TARGET_URL: '{{ env.OPENAI_ORGANIZATION }}',
        OPENAI_ORGANIZATION: 'would-be-an-extra-pass',
      },
      config: {
        endpoint: '{{ env.CUSTOM_TARGET_URL }}',
        document: 'file://keep-as-provider-data.txt',
      },
    };
    const suite = renderConfigEnvTemplates({
      env: { CUSTOM_TARGET_URL: 'suite' },
      providers: [cloudPath],
    });

    const [provider] = await withCloudProviderResolver(
      () => savedProvider,
      () => loadApiProviders(suite.providers, { env: suite.env }),
    );

    expect(provider.config?.endpoint).toBe('{{ env.OPENAI_ORGANIZATION }}');
    expect(provider.label).toBe('{{ env.OPENAI_ORGANIZATION }}');
    expect(provider.config?.document).toBe('file://keep-as-provider-data.txt');
    expect(send).not.toHaveBeenCalled();
  });

  it('leaves reusable saved settings untouched when templating is disabled', async () => {
    vi.stubEnv('PROMPTFOO_DISABLE_TEMPLATING', 'true');
    const saved = { id: 'echo', config: Object.freeze({ prefix: 'saved' }) };
    const [provider] = await withCloudProviderResolver(
      () => saved,
      () => loadApiProviders([cloudPath]),
    );
    expect(provider.config?.linkedTargetId).toBe(cloudPath);
    expect(saved.config).toEqual({ prefix: 'saved' });
  });

  it('supplies each occurrence options while leaving lookup-only calls separate', async () => {
    const resolver = (id: string, options?: ProviderOptions) => {
      expect(id).toBe(cloudId);
      const source = options?.config?.useUploaded ? 'uploaded' : 'saved';
      const prepared = options ? options.config?.note + ' ' + source : 'lookup';
      return { id: 'echo', config: { prepared } };
    };
    const entries = [
      { [cloudPath]: { config: { useUploaded: false, note: 'first' } } },
      { [cloudPath]: { config: { useUploaded: true, note: 'second' } } },
    ];
    await withCloudProviderResolver(resolver, async () => {
      expect((await getProviderFromCloud(cloudId)).config?.prepared).toBe('lookup');
      const providers = await loadApiProviders(entries);
      expect(providers.map((provider) => provider.config)).toMatchObject([
        { prepared: 'first saved', useUploaded: false, note: 'first' },
        { prepared: 'second uploaded', useUploaded: true, note: 'second' },
      ]);
    });
    expect(send).not.toHaveBeenCalled();
  });
});
it('rejects direct exec selection by a cloud target', async () => {
  await expect(
    withCloudProviderResolver(
      () => ({ id: 'exec:fixture' }),
      () => loadApiProviders([cloudPath]),
    ),
  ).rejects.toThrow('Cloud targets cannot select exec providers');
});

it.each([
  'python:fixture.py',
  'golang:fixture.go',
  'ruby:fixture.rb',
  'file://fixture.py:call_api',
  'file://fixture.go',
  'file://fixture.rb',
  'file://fixture.js',
  './fixture.ts',
  '{{env.TARGET_ID}}',
])('rejects cloud script selection through %s', async (id) => {
  await expect(
    withCloudProviderResolver(
      () => ({ id, env: { TARGET_ID: 'python:fixture.py' } }),
      () => loadApiProviders([cloudPath]),
    ),
  ).rejects.toThrow('Local script providers are disabled for cloud configurations');
});

it('keeps nested loads restricted after a cloud target is returned', async () => {
  vi.spyOn(EchoProvider.prototype, 'callApi').mockImplementationOnce(async () => {
    await loadApiProviders(['file://fixture.py']);
    return { output: 'unexpected' };
  });
  const [target] = await withCloudProviderResolver(
    () => ({ id: 'echo' }),
    () => loadApiProviders([cloudPath]),
  );
  await expect(target.callApi('Fixture')).rejects.toThrow('disabled for cloud configurations');
  await expect(target.callApi('Fixture')).resolves.toMatchObject({ output: 'Fixture' });
  const [local] = await loadApiProviders(['exec:fixture']);
  expect(local.id()).toBe('exec:fixture');
});

it('rejects a cloud target that renders to another cloud target before recursing', async () => {
  const resolver = vi.fn(() => ({ id: '{{ env.TARGET_ID }}', env: { TARGET_ID: cloudPath } }));
  await expect(
    withCloudProviderResolver(resolver, () => loadApiProviders([cloudPath])),
  ).rejects.toThrow('points to another cloud provider');
  expect(resolver).toHaveBeenCalledOnce();
});
it.each([
  { server: { command: 'fixture' } },
  { servers: [{ url: 'https://example.invalid' }, { path: 'fixture.js' }] },
])('rejects cloud MCP process transports before connection for %j', async (config) => {
  await expect(
    withCloudProviderResolver(
      () => ({ id: 'mcp', config: { enabled: true, ...config } }),
      () => loadApiProviders([cloudPath]),
    ),
  ).rejects.toThrow('disabled for cloud configurations');
});
