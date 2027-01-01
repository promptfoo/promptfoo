import * as path from 'path';

import { describe, expect, it } from 'vitest';
import { filterProviderConfigs, filterProviders } from '../../src/util/eval/filterProviders';
import { providerDeclarations } from '../../src/util/gradingProvider';
import {
  checkProviderApiKeys,
  createTestProviderFilter,
  getProviderDescription,
  getProviderIdentifier,
  isAnthropicProvider,
  isGoogleProvider,
  isOpenAiProvider,
  isProviderAllowed,
  providerToIdentifier,
  sanitizeProviderIdForLog,
} from '../../src/util/provider';
import { normalizeProviderRef } from '../../src/util/providerRef';
import { createMockProvider } from '../factories/provider';

describe('normalizeProviderRef', () => {
  const key = 'openai:responses:gpt-5.4';
  const config = { temperature: 0.2 };

  it('uses scalar labels for options, maps, function IDs and filters before loading', () => {
    const numeric = { id: 'echo', label: 2.5 };
    expect(normalizeProviderRef(numeric)).toMatchObject({ kind: 'options', label: '2.5' });
    expect(normalizeProviderRef({ echo: { label: true } })).toMatchObject({
      kind: 'map',
      label: 'true',
    });
    const fn = async () => ({ output: 'ok' });
    Object.assign(fn, { label: 3 });
    expect(normalizeProviderRef(fn)).toMatchObject({ kind: 'function', id: '3', label: '3' });
    expect(normalizeProviderRef({ id: '', label: 0 }, { index: 1 })).toMatchObject({
      kind: 'unknown',
      id: '0',
      label: '0',
    });
    const providers = [numeric, { id: 'echo', label: 3 }] as unknown as Parameters<
      typeof filterProviderConfigs
    >[0];
    expect(filterProviderConfigs(providers, '^2\\.5$')).toEqual([numeric]);
    expect(filterProviderConfigs(fn, '^3$')).toBe(fn);
    expect(filterProviderConfigs(fn, '^4$')).toEqual([]);
  });

  it('ignores non-scalar labels', () => {
    for (const label of [null, ['x'], { name: 'x' }]) {
      expect(normalizeProviderRef({ id: 'echo', label }).label).toBeUndefined();
    }
  });

  it('matches numeric labels on an already loaded provider without changing the instance', () => {
    const provider = createMockProvider({ id: 'echo', label: 2.5 as unknown as string });
    expect(isProviderAllowed(provider, ['2.5'])).toBe(true);
    expect(isProviderAllowed(provider, ['2.*'])).toBe(true);
    expect(isProviderAllowed(provider, ['3'])).toBe(false);
    expect(getProviderIdentifier(provider)).toBe('2.5');
    expect(getProviderDescription(provider)).toBe('2.5 (echo)');
    expect(filterProviders([provider], '^2[.]5$')).toEqual([provider]);
    expect(provider.label).toBe(2.5);
  });

  it('loads the map key even when the nested options set a different id', () => {
    const options = { id: 'custom', label: 'Fast', config };
    expect(normalizeProviderRef({ [key]: options })).toMatchObject({
      kind: 'map',
      id: 'custom',
      label: 'Fast',
      loadProviderPath: key,
      loadOptions: options,
    });
    expect(normalizeProviderRef({ [key]: { config } })).toMatchObject({
      kind: 'map',
      id: key,
      loadProviderPath: key,
      loadOptions: { id: key, config },
    });
  });

  it('rejects option-only objects and maps with multiple providers', () => {
    const unknown = { kind: 'unknown', id: 'unknown' };
    for (const option of [
      'id',
      'label',
      'config',
      'prompts',
      'transform',
      'delay',
      'env',
      'inputs',
    ]) {
      expect(normalizeProviderRef({ [option]: { id: key } }), option).toMatchObject(unknown);
    }
    expect(normalizeProviderRef({ [key]: { config }, echo: {} })).toMatchObject(unknown);
  });

  it('keeps a usable label or positional fallback for malformed references', () => {
    expect(normalizeProviderRef({ id: '', label: 'Fast' }, { index: 1 })).toMatchObject({
      kind: 'unknown',
      id: 'Fast',
      label: 'Fast',
    });
    expect(normalizeProviderRef('', { index: 0 })).toMatchObject({
      kind: 'unknown',
      id: 'unknown-0',
    });
    for (const invalid of ['', undefined, null, 42, [{ id: key }]]) {
      expect(normalizeProviderRef(invalid)).toMatchObject({ kind: 'unknown', id: 'unknown' });
    }
  });
});

describe('providerToIdentifier', () => {
  const ref = './provider.js';
  const resolved = `file://${path.join(process.cwd(), 'provider.js')}`;

  it('matches loaded providers and stored options by label, then canonical id', () => {
    const options = { id: ref, label: 'fast' };
    expect(providerToIdentifier(options)).toBe('fast');
    expect(providerToIdentifier(createMockProvider(options))).toBe('fast');
    expect(providerToIdentifier({ id: ref })).toBe(resolved);
    expect(providerToIdentifier(createMockProvider({ id: ref }))).toBe(resolved);
    expect(providerToIdentifier(undefined)).toBeUndefined();
  });

  it('resolves file references and bare script paths', () => {
    expect(providerToIdentifier('file://./provider.js')).toBe(resolved);
    const drivePath = String.raw`C:\providers\echo.js`;
    expect(providerToIdentifier(drivePath)).toBe(`file://${path.resolve(drivePath)}`);
    const socket = 'wss://{{ host }}/echo.js';
    expect(providerToIdentifier(socket)).toBe(socket);
    expect(providerToIdentifier('file:///absolute/provider.js')).toBe(
      'file:///absolute/provider.js',
    );
    for (const file of ['provider.js', 'provider.ts', 'provider.mjs']) {
      expect(providerToIdentifier(`./${file}`)).toBe(`file://${path.join(process.cwd(), file)}`);
      expect(providerToIdentifier(file)).toBe(file);
    }
    expect(providerToIdentifier('openai:responses:gpt-5.4')).toBe('openai:responses:gpt-5.4');
  });

  it.each(['exec', 'python', 'golang'])(
    'resolves %s paths and preserves bare commands',
    (prefix) => {
      expect(providerToIdentifier(`${prefix}:./run`)).toBe(
        `${prefix}:${path.join(process.cwd(), 'run')}`,
      );
      expect(providerToIdentifier(`${prefix}:run`)).toBe(`${prefix}:run`);
    },
  );
});

it('redacts credentials in complete provider URLs while keeping safe parameters', () => {
  const url = 'http://example.com/api?cursor=sk-123456789012345678901234567890&safe=ok';
  const safe = 'http://example.com/api?cursor=%5BREDACTED%5D&safe=ok';
  expect(sanitizeProviderIdForLog(url)).toBe(safe);
  expect(sanitizeProviderIdForLog(`/v1?api_key=fake&cursor=${'abc12345'.repeat(8)} (Model)`)).toBe(
    '/v1?api_key=%5BREDACTED%5D&cursor=%5BREDACTED%5D',
  );
  expect(sanitizeProviderIdForLog('/v1?api_key= (secret123)')).toBe('/v1?api_key=%5BREDACTED%5D');
  expect(
    sanitizeProviderIdForLog('https://user:pa (ss)@example.com/auth/opaquegateway7294/v1'),
  ).toBe('https://***:***@example.com/auth/%5BREDACTED%5D/v1');
  expect(sanitizeProviderIdForLog('/auth/opaquegateway7294 (Foo)')).toBe('/auth/%5BREDACTED%5D');
  expect(sanitizeProviderIdForLog('/auth/opaquegateway7294%20%28Foo%29')).toBe(
    '/auth/%5BREDACTED%5D',
  );
  expect(sanitizeProviderIdForLog('/v1/path+(beta)/auth/opaquegateway7294 (Model)')).toBe(
    '[REDACTED]',
  );
  expect(
    sanitizeProviderIdForLog(
      `/v1?title=some+(test)&api_key=fake&cursor=${'abc12345'.repeat(8)} (Model)`,
    ),
  ).toBe('[REDACTED]');
  expect(sanitizeProviderIdForLog('/models/version (beta)')).toBe('/models/version (beta)');
  expect(sanitizeProviderIdForLog('openai:gpt-4.1')).toBe('openai:gpt-4.1');
});

describe('isProviderAllowed', () => {
  const provider = createMockProvider({ id: 'openai:gpt-4', label: 'team:fast' });

  it('distinguishes omitted and empty filters', () => {
    expect(isProviderAllowed(provider, undefined)).toBe(true);
    expect(isProviderAllowed(provider, [])).toBe(false);
  });

  it('accepts an exact match, wildcard or legacy family in any filter position', () => {
    for (const ref of ['openai:gpt-4', 'team:fast', 'openai:g*', 'team:f*', 'openai', 'team']) {
      expect(isProviderAllowed(provider, ['absent', ref]), ref).toBe(true);
    }
    expect(
      isProviderAllowed(provider, ['openai:gpt', 'gpt-4', 'team:f', 'fast', 'anthropic:*']),
    ).toBe(false);
  });

  it.each([0, false])('matches label %s alongside configured and runtime IDs', (label) => {
    const target = createMockProvider({ id: 'runtime:model', label: label as unknown as string });
    providerDeclarations.set(target, { ids: ['configured:model'], defaultHeaders: new Map() });
    for (const ref of [String(label), 'configured:model', 'configured:*', 'runtime:model']) {
      expect(isProviderAllowed(target, [ref]), ref).toBe(true);
    }
    expect(isProviderAllowed(target, ['absent'])).toBe(false);
    expect(target.label).toBe(label);
  });

  it.each([0, false, 2.5])(
    'does not redirect a scalar label %s to an alias after filtering',
    (label) => {
      const owner = createMockProvider({ id: 'primary', label: label as unknown as string });
      const other = createMockProvider({ id: 'secondary' });
      const ref = String(label);
      providerDeclarations.set(other, { ids: [ref], defaultHeaders: new Map() });
      expect(isProviderAllowed(other, [ref])).toBe(true);
      const providers = [owner, other];
      const matches = createTestProviderFilter(providers, true);
      expect(matches(owner, [ref])).toBe(true);
      expect(matches(other, [ref])).toBe(false);

      const selected = filterProviders(providers, '^secondary$');
      expect(selected).toEqual([other]);
      expect(createTestProviderFilter(selected, true)(other, [ref])).toBe(false);
      expect(owner.label).toBe(label);
    },
  );

  it('matches file paths across relative and absolute forms', () => {
    const absolute = `file://${path.resolve('provider.js')}`;
    expect(isProviderAllowed(createMockProvider({ id: absolute }), ['./provider.js'])).toBe(true);
    expect(isProviderAllowed(createMockProvider({ id: './provider.js' }), [absolute])).toBe(true);
  });
});

describe('provider families in evaluation telemetry', () => {
  it('identifies OpenAI deployments on Azure', () => {
    for (const id of [
      'OpenAI:chat:gpt-4',
      'openai:gpt-4',
      'openai:embedding:text-embedding-ada-002',
      'AZUREOPENAI:chat:custom',
      'AZURE:chat:my-GPT-35-turbo',
      'azure:completion:davinci-002',
      'azure:embedding:text-embedding-3-small',
    ]) {
      expect(isOpenAiProvider(id), id).toBe(true);
    }
    expect(isOpenAiProvider('azure:chat:custom')).toBe(false);
    expect(isOpenAiProvider('azure:foundry-agent:agent')).toBe(false);
    expect(isOpenAiProvider('other:gpt-4')).toBe(false);
  });

  it('recognizes Claude on Anthropic and Bedrock including regional and Converse ids', () => {
    expect(isAnthropicProvider('ANTHROPIC:messages:claude-3-5-sonnet')).toBe(true);
    expect(isAnthropicProvider('anthropic:claude-opus-4-6')).toBe(true);
    expect(isAnthropicProvider('bedrock:anthropic.claude-opus-4-6-v1')).toBe(true);
    expect(isAnthropicProvider('BEDROCK:us.anthropic.CLAUDE-3-5-sonnet-20240620-v1:0')).toBe(true);
    expect(isAnthropicProvider('bedrock:converse:anthropic.claude-3-opus-20240229-v1:0')).toBe(
      true,
    );
    expect(isAnthropicProvider('bedrock:amazon.titan-text-express-v1')).toBe(false);
    expect(isAnthropicProvider('other:claude')).toBe(false);
  });

  it('counts Claude on Vertex as Anthropic and other Vertex models as Google', () => {
    const claude = 'VERTEX:CLAUDE-3-5-sonnet@20240620';
    const gemini = 'VERTEX:GEMINI-2.0-flash';
    expect(isAnthropicProvider(claude)).toBe(true);
    expect(isGoogleProvider(claude)).toBe(false);
    expect(isAnthropicProvider(gemini)).toBe(false);
    expect(isGoogleProvider(gemini)).toBe(true);
    expect(isGoogleProvider('vertex:llama-3.3-70b')).toBe(true);
    expect(isGoogleProvider('google:gemini-pro')).toBe(true);
    expect(isGoogleProvider('GOOGLE:live:gemini-2.0-flash')).toBe(true);
    expect(isGoogleProvider('other:gemini')).toBe(false);
  });
});

describe('checkProviderApiKeys', () => {
  function missing(id: string, label?: string) {
    return { ...createMockProvider({ id, label }), getApiKey: () => undefined };
  }

  it('groups stable ids by key and adds distinct labels in user-facing diagnostics', () => {
    const providers = [
      missing('openai:gpt-4', 'primary'),
      missing('openai:gpt-5-mini', 'openai:gpt-5-mini'),
      missing('anthropic:claude'),
      { ...missing('openai:custom'), config: { apiKeyEnvar: 'CUSTOM_KEY' } },
    ];
    expect(checkProviderApiKeys(providers)).toEqual(
      new Map([
        ['OPENAI_API_KEY', ['openai:gpt-4', 'openai:gpt-5-mini']],
        ['ANTHROPIC_API_KEY', ['anthropic:claude']],
        ['CUSTOM_KEY', ['openai:custom']],
      ]),
    );
    const descriptions = checkProviderApiKeys(providers, { useDescriptions: true });
    expect(descriptions.get('OPENAI_API_KEY')).toEqual([
      'primary (openai:gpt-4)',
      'openai:gpt-5-mini',
    ]);
    expect(descriptions.get('ANTHROPIC_API_KEY')).toEqual(['anthropic:claude']);
  });

  it('accepts valid credentials, keyless providers, explicit opt-outs and Azure token auth', () => {
    const providers = [
      { ...missing('openai:keyed'), getApiKey: () => 'valid' },
      createMockProvider({ id: 'http:custom' }),
      { ...missing('openai:optional'), requiresApiKey: () => false },
      { ...missing('litellm:gpt-4'), config: { apiKeyRequired: false } },
      { ...missing('azure:gpt-4'), requiresApiKey: () => true },
    ];
    expect(checkProviderApiKeys(providers).size).toBe(0);
  });
});
