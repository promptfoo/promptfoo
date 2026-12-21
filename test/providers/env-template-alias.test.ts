import fs from 'node:fs';
import path from 'node:path';

import { InvokeEndpointCommand, SageMakerRuntimeClient } from '@aws-sdk/client-sagemaker-runtime';
import { aroundEach, expect, it, onTestFinished, vi } from 'vitest';
import cliState from '../../src/cliState';
import { getEnvOverridesProvider, setEnvOverridesProvider } from '../../src/envOverrides';
import { loadApiProvider } from '../../src/providers/index';
import { withCloudProviderResolver } from '../../src/util/cloud';
import { createTempDir, mockProcessEnv, removeTempDir } from '../util/utils';
import { mockHttp } from './mockHttp';
import { withoutCache } from './openai/shared';

import type { ApiProvider, ProviderOptions } from '../../src/types/providers';

vi.mock('../../src/telemetry', () => ({ default: { record: vi.fn() } }));

const send = mockHttp('HF_');
aroundEach(withoutCache);
const cloud = 'promptfoo://provider/00000000-0000-0000-0000-000000000001';
const sources = ['file', 'cloud'] as const;
type Saved = ProviderOptions & { id: string };

function file(config: Saved) {
  const directory = createTempDir();
  onTestFinished(() => removeTempDir(directory));
  const name = path.join(directory, 'provider.json');
  fs.writeFileSync(name, JSON.stringify(config));
  return 'file://' + name;
}

function load(
  source: 'file' | 'cloud',
  config: Saved,
  context?: Parameters<typeof loadApiProvider>[1],
) {
  return source === 'cloud'
    ? withCloudProviderResolver(
        () => config,
        () => loadApiProvider(cloud, context),
      )
    : loadApiProvider(file(config), context);
}

async function request(provider: ApiProvider) {
  send.mockClear();
  await provider.callApi('hello');
  expect(send).toHaveBeenCalledOnce();
  return send.mock.calls[0][0];
}
async function bearer(provider: ApiProvider) {
  return (await request(provider)).headers.get('authorization');
}

const id = 'huggingface:chat:fixture-model';
const saved = { id, env: { HF_TOKEN: 'named-token' } };
const template = { apiKey: '{{env.HF_TOKEN}}' };
const local = { env: { HF_API_TOKEN: 'implicit-token' } };

it('renders inline labels and credentials from the named suite value despite the provider alias', async () => {
  const provider = await loadApiProvider(id, {
    env: saved.env,
    options: { config: template, label: template.apiKey, ...local },
  });
  expect(provider.label).toBe('named-token');
  expect(await bearer(provider)).toBe('Bearer named-token');
});

it.each(sources)(
  'uses the caller alias unless %s config names a credential in a template',
  async (source) => {
    const context = { options: local };
    expect(await bearer(await load(source, saved, context))).toBe('Bearer implicit-token');
    expect(await bearer(await load(source, { ...saved, config: template }, context))).toBe(
      'Bearer named-token',
    );
  },
);

it.each([
  ['replicate:owner/model', 'REPLICATE_API_KEY', 'REPLICATE_API_TOKEN'],
  ['nscale:image:model', 'NSCALE_SERVICE_TOKEN', 'NSCALE_API_KEY'],
])(
  'prefers the native alias in a %s file to the inherited suite credential',
  async (id, first, second) => {
    const route = file({ id, env: { [second]: 'file-key' } });
    const provider = await cliState.withEnv({ [first]: 'suite-key' }, () => loadApiProvider(route));
    expect(await bearer(provider)).toBe('Bearer file-key');
  },
);

it.each(sources)('uses the caller alias for Vertex Express with a %s key', async (source) => {
  const provider = await load(
    source,
    {
      id: 'google:gemini-2.5-flash-image',
      config: { vertexai: true },
      env: { VERTEX_API_KEY: 'referenced-key' },
    },
    { options: { env: { GOOGLE_API_KEY: 'caller-key' } } },
  );
  const req = await request(provider);
  expect(new URL(req.url).host).toBe('aiplatform.googleapis.com');
  expect(req.headers.get('x-goog-api-key')).toBe('caller-key');
});

const named = {
  config: { apiKeyEnvar: '{{env.OPENAI_ORGANIZATION}}' },
  env: { NSCALE_SERVICE_TOKEN: 'implicit-token', OPENAI_ORGANIZATION: 'NSCALE_API_KEY' },
};
const suite = { env: { NSCALE_API_KEY: 'suite-key' } };

it.each(sources)(
  'selects a suite credential by templated name in a %s image provider',
  async (source) => {
    mockProcessEnv({ NSCALE_API_KEY: 'host-key' });
    const provider = await load(source, { id: 'nscale:image:model', ...named }, suite);
    expect(await bearer(provider)).toBe('Bearer suite-key');
  },
);

it('retains the same selected credential inline and through a templated nested file', async () => {
  const id = 'nscale:chat:model';
  const inner = file({ id, ...named });
  const outer = file({ id: '{{ env.OPENAI_API_BASE_URL }}' });
  mockProcessEnv({ NSCALE_API_KEY: 'host-key', OPENAI_API_BASE_URL: inner });
  expect(await bearer(await loadApiProvider(id, { ...suite, options: named }))).toBe(
    'Bearer suite-key',
  );
  expect(await bearer(await loadApiProvider(outer, suite))).toBe('Bearer suite-key');
});

it.each(['PROMPTFOO_DISABLE_TEMPLATE_ENV_VARS', 'PROMPTFOO_DISABLE_TEMPLATING'])(
  'applies the caller %s flag before rendering the cloud credential',
  async (flag) => {
    mockProcessEnv({ FIXTURE_MARKER: 'shell-fixture' });
    const config = { apiKey: '{{env.FIXTURE_MARKER}}' };
    const provider = await load('cloud', { id, config }, { options: { env: { [flag]: 'true' } } });
    expect(await bearer(provider)).toBe('Bearer {{env.FIXTURE_MARKER}}');
  },
);

it.each(sources)('renders %s credentials and labels once', async (source) => {
  const provider = await load(source, {
    id,
    label: '{{env.FIXTURE_MARKER}}',
    config: { apiKey: '{{env.FIXTURE_MARKER}}' },
    env: { FIXTURE_MARKER: '{{env.OTHER_FIXTURE}}', OTHER_FIXTURE: 'second-pass' },
  });
  expect(provider.label).toBe('{{env.OTHER_FIXTURE}}');
  expect(await bearer(provider)).toBe('Bearer {{env.OTHER_FIXTURE}}');
});

it.each(sources)(
  'invokes the %s endpoint named by its saved region in the caller region',
  async (source) => {
    const provider = await load(
      source,
      {
        id: 'sagemaker:llama:{{env.AWS_REGION}}-fixture',
        env: { AWS_REGION: 'us-east-1' },
        config: { accessKeyId: 'fixture', secretAccessKey: 'fixture' },
      },
      { options: { env: { AWS_DEFAULT_REGION: 'us-west-2' } } },
    );
    const invoke = vi
      .spyOn(SageMakerRuntimeClient.prototype, 'send')
      .mockImplementation(async () => ({ Body: Buffer.from('{}') }));
    onTestFinished(() => invoke.mockRestore());
    expect(provider.id()).toBe('sagemaker:llama:us-east-1-fixture');
    await provider.callApi('hello');
    const client = invoke.mock.contexts[0] as SageMakerRuntimeClient;
    expect(await client.config.region()).toBe('us-west-2');
    const command = invoke.mock.calls[0][0] as InvokeEndpointCommand;
    expect(command.input.EndpointName).toBe('us-east-1-fixture');
  },
);

function register(env: Record<string, string>) {
  const previous = getEnvOverridesProvider();
  setEnvOverridesProvider((layer) => (layer === 'provider' ? env : previous?.(layer)), {
    providerLayer: true,
  });
  onTestFinished(() => setEnvOverridesProvider(previous));
}

it.each([
  ['file', undefined, 'registered-key'],
  ['file', 'saved-key', 'registered-key'],
  ['cloud', undefined, 'registered-key'],
  ['cloud', 'saved-key', 'saved-key'],
] as const)(
  'resolves the registered credential against %s value %s',
  async (source, key, expected) => {
    register({ OPENAI_API_KEY: 'registered-key' });
    const saved = { id: 'openai:chat:fixture', env: { OPENAI_API_KEY: key } };
    const env = { OPENAI_API_KEY: 'suite-key' };
    expect(await bearer(await load(source, saved, { env }))).toBe('Bearer ' + expected);
    const options = { env: { OPENAI_API_KEY: 'explicit-key' } };
    expect(await bearer(await load(source, saved, { env, options }))).toBe('Bearer explicit-key');
  },
);

it('retains the selected cloud Azure credential when a local alias prunes implicit lookup', async () => {
  register({ AZURE_API_KEY: 'registered-key' });
  const provider = await load(
    'cloud',
    {
      id: 'azure:chat:fixture',
      env: { AZURE_API_KEY: 'cloud-key' },
      config: { apiKeyEnvar: 'AZURE_API_KEY', apiHost: 'azure.example' },
    },
    {
      env: { AZURE_API_KEY: 'suite-key' },
      options: { env: { AZURE_OPENAI_API_KEY: 'local-alias' } },
    },
  );
  expect((await request(provider)).headers.get('api-key')).toBe('cloud-key');
});
