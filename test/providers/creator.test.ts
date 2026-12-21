import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { resolveProviderCreatorInput } from '../../src/providers/creator';
import { loadApiProvider } from '../../src/providers/index';
import { createLiteLLMProvider } from '../../src/providers/litellm';
import { createNovitaProvider } from '../../src/providers/novita';
import { getProviderFactories } from '../../src/providers/registry';
import { mockHttp } from './mockHttp';

import type { ApiProvider } from '../../src/types/providers';

const http = mockHttp('OPENAI_');
afterEach(() => {
  vi.unstubAllEnvs();
});

it('passes canonical options through without reinterpreting model config', () => {
  const providerOptions = {
    id: 'custom',
    config: { config: { modelOption: true } },
    env: { OPENAI_API_KEY: 'scoped' },
  };
  const input = resolveProviderCreatorInput({
    providerOptions,
    config: { id: 'legacy' },
    env: { OPENAI_API_KEY: 'outer' },
  });
  expect(input).toEqual(providerOptions);
});

it('adapts the legacy nested shape with scoped environment precedence', () => {
  expect(
    resolveProviderCreatorInput({
      config: { id: 'nested', config: { temperature: 0 }, env: { OPENAI_API_KEY: 'scoped' } },
      env: { OPENAI_API_KEY: 'suite', LITELLM_API_KEY: 'suite-proxy' },
    }),
  ).toEqual({
    id: 'nested',
    config: { temperature: 0 },
    env: { OPENAI_API_KEY: 'scoped', LITELLM_API_KEY: 'suite-proxy' },
  });
});

const cases = [
  ['cerebras', 'CEREBRAS_API_KEY'],
  ['envoy', 'OPENAI_API_KEY'],
  ['litellm', 'LITELLM_API_KEY'],
  ['novita', 'NOVITA_API_KEY'],
  ['nscale', 'NSCALE_SERVICE_TOKEN'],
  ['togetherai', 'TOGETHER_API_KEY'],
] as const;

async function verifyWire(provider: ApiProvider, model: string, key: string) {
  onTestFinished(() => provider.cleanup?.());
  http.mockResolvedValueOnce(
    Response.json({ choices: [{ message: { role: 'assistant', content: 'reply' } }] }),
  );
  const result = await provider.callApi('example', {
    vars: {},
    prompt: { raw: 'example', label: 'example' },
    bustCache: true,
  });
  expect(result.output, result.error).toBe('reply');
  expect(http).toHaveBeenCalledOnce();
  const [request] = http.mock.calls[0];
  expect(request.headers.get('authorization')).toBe('Bearer ' + key);
  expect((await request.json()).model).toBe(model);
  return request.url;
}

describe.each(cases)('%s normalized lazy factory', (prefix, key) => {
  it('sends the scoped key and colon-bearing model using the loader ahead of the script fallback', async () => {
    const model = 'org/model:tag.js';
    const provider = await loadApiProvider(prefix + ':' + model, {
      env: { [key]: 'suite' },
      options: {
        id: 'custom',
        env: { [key]: 'scoped' },
        config: { apiBaseUrl: 'http://127.0.0.1:1/v1' },
      },
    });
    expect(provider.id()).toBe('custom');
    await verifyWire(provider, model, 'scoped');
  });

  it('inherits the context credential through the direct factory', async () => {
    const path = prefix + ':org/model:tag';
    const selected = (await getProviderFactories(path)).find((f) => f.test(path))!;
    const provider = await selected.create(
      path,
      { id: 'direct', config: { apiBaseUrl: 'http://127.0.0.1:1/v1' } },
      { env: { [key]: 'context-fixture' } },
    );
    expect(provider.id()).toBe('direct');
    await verifyWire(provider, 'org/model:tag', 'context-fixture');
  });
});

it.each(['chat', 'completion', 'embedding'])(
  'preserves the custom ID on the LiteLLM %s wrapper',
  (type) => {
    const canonical = createLiteLLMProvider(`litellm:${type}:model`, {
      providerOptions: { id: 'canonical-id' },
    });
    const legacy = createLiteLLMProvider(`litellm:${type}:model`, {
      id: 'outer-id',
      config: { id: 'nested-id' },
    });
    expect(canonical.id()).toBe('canonical-id');
    expect(legacy.id()).toBe('nested-id');
  },
);

it.each([
  [{ NOVITA_API_KEY: 'outer-key' }, 'outer-key'],
  [{}, 'process-fixture'],
  [undefined, 'nested-key'],
] as const)('preserves legacy Novita environment selection (%j)', async (env, expected) => {
  vi.stubEnv('NOVITA_API_KEY', 'process-fixture');
  const provider = createNovitaProvider('novita:org/model', {
    env,
    config: { env: { NOVITA_API_KEY: 'nested-key' } },
  });
  await verifyWire(provider, 'org/model', expected);
});

it('keeps canonical Novita environment independent of legacy fields', async () => {
  const provider = createNovitaProvider('novita:org/model', {
    providerOptions: { env: { NOVITA_API_KEY: 'canonical-key' } },
    env: { NOVITA_API_KEY: 'outer-key' },
    config: { env: { NOVITA_API_KEY: 'nested-key' } },
  });
  await verifyWire(provider, 'org/model', 'canonical-key');
});

it('merges direct Envoy context endpoints with provider-scoped credentials', async () => {
  const path = 'envoy:model';
  const factory = (await getProviderFactories(path)).find((entry) => entry.test(path))!;
  const provider = await factory.create(
    path,
    { env: { OPENAI_API_KEY: 'provider-key' } },
    { env: { ENVOY_API_BASE_URL: 'http://127.0.0.1:1/gateway', OPENAI_API_KEY: 'context-key' } },
  );
  expect(await verifyWire(provider, 'model', 'provider-key')).toBe(
    'http://127.0.0.1:1/gateway/v1/chat/completions',
  );
});

it('keeps higher-priority Nscale aliases when merging direct factory contexts', async () => {
  const path = 'nscale:model';
  const factory = (await getProviderFactories(path)).find((entry) => entry.test(path))!;
  const provider = await factory.create(
    path,
    { env: { NSCALE_API_KEY: 'provider-key' } },
    { env: { NSCALE_SERVICE_TOKEN: 'context-token' } },
  );
  await verifyWire(provider, 'model', 'provider-key');
});

it('ignores undefined legacy env entries while preserving explicit empty masks', () => {
  expect(
    resolveProviderCreatorInput({
      env: { OPENAI_API_KEY: 'suite', LITELLM_API_KEY: 'suite-proxy' },
      config: { env: { OPENAI_API_KEY: undefined, LITELLM_API_KEY: '' } },
    }).env,
  ).toEqual({ OPENAI_API_KEY: 'suite', LITELLM_API_KEY: '' });
});
