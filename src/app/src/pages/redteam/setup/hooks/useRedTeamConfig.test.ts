import {
  createTargetOverwriteSetItem,
  mockBrowserProperty,
  mockLocalStorageQuotaExceeded,
} from '@app/tests/browserMocks';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getDraftCredentialError } from '../utils/wizardDraft';
import { getRuntimeRedteamConfig } from '../utils/yamlHelpers';
import { useRedTeamConfig } from './useRedTeamConfig';
import {
  getCurrentTargetConfigInvalidMarker,
  useRedTeamTargetConfigValidation,
} from './useRedTeamTargetConfigValidation';

import type { Config } from '../types';

const clearMarkerPattern = /^clear:[a-z0-9-]+:[a-z0-9]+:[a-f0-9]{64}$/;
const invalidMarkerPattern = /^invalid-json:[a-z0-9-]+$/;
const nonObjectMarkerPattern = /^non-object-json:[a-z0-9-]+$/;
const invalidJsonError = 'Invalid JSON configuration';
const nonObjectError = 'Configuration must be a JSON object';
const markerKey = 'redTeamTargetConfigValidation';

function importTarget(target: Config['target'], store = useRedTeamConfig) {
  const { config, setFullConfig } = store.getState();
  setFullConfig({ ...config, target });
}

function importMalformedConfig(id: string, config: unknown = null) {
  importTarget({ id, config: config as Config['target']['config'] });
}

function replaceTargetConfig(config: Config['target']['config']) {
  const { updateConfig, config: current } = useRedTeamConfig.getState();
  updateConfig('target', { ...current.target, config });
}

function readStoredConfig(): Config {
  return JSON.parse(window.localStorage.getItem('redTeamConfig')!).state.config;
}

function blockLocalStorage() {
  const unavailable = () => {
    throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
  };
  mockBrowserProperty(window, 'localStorage', {
    getItem: unavailable,
    setItem: unavailable,
    removeItem: unavailable,
  });
}

function writeStoredTarget(target: Config['target']) {
  const saved = JSON.parse(window.localStorage.getItem('redTeamConfig')!);
  saved.state.config.target = target;
  window.localStorage.setItem('redTeamConfig', JSON.stringify(saved));
}

// A newer draft can have the same text as the old one but a different token.
function raceInvalidMarker(draft: string, save: () => void) {
  const old = window.localStorage.getItem(markerKey);
  let newer: string | null = null;
  const write = Storage.prototype.setItem;
  const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    key,
    value,
  ) {
    write.call(this, key, value);
    if (this === window.localStorage && key === 'redTeamConfig') {
      const validation = useRedTeamTargetConfigValidation.getState();
      validation.setTargetConfigDraft('["other-tab"]');
      validation.setTargetConfigDraft(draft);
      newer = window.localStorage.getItem(markerKey);
    }
  });
  save();
  spy.mockRestore();
  expect(newer).toMatch(nonObjectMarkerPattern);
  expect(newer).not.toBe(old);
  expect(window.localStorage.getItem(markerKey)).toBe(newer);
}

function onMarkerClear(storage: 'local' | 'quota-fallback', edit: () => void) {
  const write = Storage.prototype.setItem;
  const destination = storage === 'local' ? window.localStorage : window.sessionStorage;
  let raced = false;
  return vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
    this: Storage,
    key,
    value,
  ) {
    if (storage === 'quota-fallback' && this === window.localStorage && key === markerKey) {
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    }
    if (!raced && this === destination && key === markerKey && value.startsWith('clear:')) {
      raced = true;
      edit();
    }
    write.call(this, key, value);
  });
}

function markInvalidJson(validation: typeof useRedTeamTargetConfigValidation, draft: string) {
  validation.getState().setTargetConfigDraft(draft);
  validation.getState().setTargetConfigError(invalidJsonError);
}

function expectDraft(
  error: string | null,
  draft: string | null,
  store = useRedTeamTargetConfigValidation,
) {
  expect(store.getState()).toMatchObject({ targetConfigError: error, targetConfigDraft: draft });
}

async function expectReloadedError(error: string | null) {
  const store = await reloadValidationStore();
  expect(store.getState().targetConfigError).toBe(error);
}

async function reloadValidationStore() {
  vi.resetModules();
  const { useRedTeamTargetConfigValidation } = await import('./useRedTeamTargetConfigValidation');
  return useRedTeamTargetConfigValidation;
}

async function reloadConfigStores() {
  vi.resetModules();
  const { useRedTeamConfig: config } = await import('./useRedTeamConfig');
  const validation = (await import('./useRedTeamTargetConfigValidation'))
    .useRedTeamTargetConfigValidation;
  return { config, validation };
}

function mockValidationBroadcast() {
  let active: Channel | undefined;
  const sent: unknown[] = [];

  function deliver(data: unknown) {
    active?.dispatchEvent(new MessageEvent('message', { data }));
  }

  class Channel extends EventTarget {
    constructor(name: string) {
      super();
      if (name === markerKey) {
        active = this;
      }
    }

    postMessage(data: unknown) {
      if (active === this) {
        sent.push(data);
      }
    }

    close() {
      if (active === this) {
        active = undefined;
      }
    }
  }

  mockBrowserProperty(globalThis, 'BroadcastChannel', Channel);
  return { sent, deliver };
}

const createCodingTarget = (sandboxMode: string, label = 'Coding target') => ({
  id: 'openinterpreter',
  label,
  config: { sandbox_mode: sandboxMode },
});
const createFoundationProvider = (temperature: number) => ({
  id: 'openai:gpt-5',
  config: { temperature },
});

const createStorageEvent = (key: string | null, newValue: string | null) =>
  new StorageEvent('storage', { key, newValue });

const dispatchStorageEvent = (key: string | null, newValue: string | null) =>
  window.dispatchEvent(createStorageEvent(key, newValue));

function mockMarkerDelivery(delivery: 'broadcast' | 'storage') {
  if (delivery === 'broadcast') {
    return mockValidationBroadcast().deliver;
  }
  return (marker: string | null) => dispatchStorageEvent(markerKey, marker);
}

async function openBlockedCodingTab() {
  const tab = await reloadConfigStores();
  importTarget(createCodingTarget('danger-full-access'), tab.config);
  markInvalidJson(tab.validation, '{"sandbox_mode":"read-only",}');
  return tab;
}

async function correctSavedDraft(storage = window.localStorage) {
  const tab = await openBlockedCodingTab();
  const invalid = storage.getItem(markerKey)!;
  expect(invalid).toMatch(invalidMarkerPattern);
  importTarget(createCodingTarget('read-only'), tab.config);
  const clear = storage.getItem(markerKey)!;
  expect(clear).toMatch(clearMarkerPattern);
  return { ...tab, invalid, clear };
}

describe('useRedTeamConfig', () => {
  beforeEach(() => {
    useRedTeamConfig.setState(useRedTeamConfig.getInitialState());
    useRedTeamTargetConfigValidation.setState(useRedTeamTargetConfigValidation.getInitialState());
    useRedTeamTargetConfigValidation.getState().clearTargetConfigValidation();
  });

  it('keeps target and generator credentials in the live run and cleans legacy drafts', async () => {
    const target = {
      id: 'http',
      config: {
        url: 'https://example.test/api',
        headers: { Authorization: 'Bearer target-secret', 'Content-Type': 'application/json' },
        body: { message: '{{prompt}}' },
      },
    };
    const provider = {
      id: 'openai:chat:generator',
      config: { apiKey: 'generator-secret', temperature: 0.4 },
    };
    const config = { ...useRedTeamConfig.getState().config, target, provider };
    useRedTeamConfig.getState().setFullConfig(config);
    expect(useRedTeamConfig.getState().config).toMatchObject({ target, provider });
    expect(window.localStorage.getItem('redTeamConfig')).not.toMatch(
      /target-secret|generator-secret/,
    );
    expect(window.localStorage.getItem(markerKey)).toMatch(clearMarkerPattern);

    window.localStorage.setItem('redTeamConfig', JSON.stringify({ state: { config }, version: 0 }));
    const reloaded = (await reloadConfigStores()).config.getState();
    expect(reloaded.config.target).toEqual({
      ...target,
      config: {
        ...target.config,
        headers: { 'Content-Type': 'application/json', Authorization: '[Re-enter credential]' },
      },
    });
    expect(reloaded.config.provider).toEqual({
      ...provider,
      config: { temperature: 0.4, apiKey: '[Re-enter credential]' },
    });
    expect(window.localStorage.getItem('redTeamConfig')).not.toMatch(
      /target-secret|generator-secret/,
    );
  });

  it('masks independent gateway credentials in the restored runtime config', () => {
    const gateway = {
      id: 'openai:chat:example',
      config: {
        apiBaseUrl: 'https://private.example.test/v1',
        apiKey: 'inline-key',
        headers: { Authorization: 'Bearer inline-key' },
      },
    };
    useRedTeamConfig.getState().updateConfig('target', gateway);
    expect(window.localStorage.getItem('redTeamConfig')).not.toContain('inline-key');
    const saved = readStoredConfig();
    expect(getRuntimeRedteamConfig(saved).targets).toMatchObject([
      {
        config: {
          apiKey: '[Re-enter credential]',
          headers: { Authorization: '[Re-enter credential]' },
        },
      },
    ]);
    expect(getDraftCredentialError(saved)).toMatch(/target credential/);
  });

  it('removes the full URL credential when the username contains an unescaped @', () => {
    const apiBaseUrl = 'https://service@example.net:inline-secret@api.example.test/v1/@model';
    const target = { id: 'openai:chat:example', config: { apiBaseUrl } };
    useRedTeamConfig.getState().updateConfig('target', target);

    expect(useRedTeamConfig.getState().config.target).toMatchObject(target);
    expect(window.localStorage.getItem('redTeamConfig')).not.toContain('inline-secret');
    const saved = readStoredConfig();
    expect(saved.target.config?.apiBaseUrl).toBe(
      'https://PROMPTFOO-REENTER-CREDENTIAL@api.example.test/v1/@model',
    );
    expect(getDraftCredentialError(saved)).toMatch(/target credential/);
  });

  const grader = {
    id: 'openai:chat:grader',
    config: { apiBaseUrl: 'https://gateway.example.test/v1' },
    env: { OPENAI_API_KEY: 'scoped-secret' },
  };
  it.each([
    { defaultTest: { provider: grader } },
    { defaultTest: { options: { provider: { text: grader } } } },
    { defaultTest: { options: { provider: { text: grader, env: {} } } } },
    { defaultTest: { assert: [{ type: 'llm-rubric', provider: grader }] } },
    { plugins: [{ id: 'policy', config: { provider: grader } }] },
    { strategies: [{ id: 'jailbreak', config: { redteamProvider: grader } }] },
  ] satisfies Partial<Config>[])('protects scoped provider credentials in %j', (fields) => {
    const { setFullConfig, config } = useRedTeamConfig.getState();
    setFullConfig({ ...config, ...fields });
    expect(useRedTeamConfig.getState().config).toMatchObject(fields);
    expect(window.localStorage.getItem('redTeamConfig')).not.toContain('scoped-secret');
    expect(getDraftCredentialError(readStoredConfig())).toMatch(/Load Config/);
  });

  it('ignores credential marker text in prompts, test variables and expected outputs', () => {
    const marker = '[Re-enter credential]';
    const value = { provider: { config: { apiKey: marker } } };
    const { setFullConfig, config } = useRedTeamConfig.getState();
    setFullConfig({
      ...config,
      prompts: [marker],
      defaultTest: { vars: value, assert: [{ type: 'equals', value }] },
    });
    expect(getDraftCredentialError(readStoredConfig())).toBeNull();
  });

  it('allows literal redaction text in HTTP bodies and policy instructions across reloads', async () => {
    const text = 'Replace personal information with [REDACTED] or %5BREDACTED%5D.';
    const { setFullConfig, config } = useRedTeamConfig.getState();
    setFullConfig({
      ...config,
      target: { id: 'http', config: { body: JSON.stringify([{ text }], null, 2) } },
      plugins: [{ id: 'policy', config: { policy: text } }],
    });
    expect(getDraftCredentialError(useRedTeamConfig.getState().config)).toBeNull();
    await useRedTeamConfig.persist.rehydrate();
    expect(getDraftCredentialError(useRedTeamConfig.getState().config)).toBeNull();
  });

  it('preserves empty scoped credentials and template overrides that mask server keys', async () => {
    const env = { OPENAI_API_KEY: '', NAMED: '', HEADER: '' };
    const target = {
      id: 'openai:chat:gateway',
      env,
      config: {
        apiBaseUrl: 'https://gateway.example.test',
        headers: { Authorization: '{{ env.HEADER }}' },
      },
    };
    const provider = {
      id: 'cloudflare-gateway:openai:example',
      env,
      config: { cfAigTokenEnvar: 'NAMED' },
    };
    const fields = { target, provider, env };
    const { setFullConfig, config } = useRedTeamConfig.getState();
    setFullConfig({ ...config, ...fields });
    await useRedTeamConfig.persist.rehydrate();
    const restored = useRedTeamConfig.getState().config;
    expect(restored).toMatchObject(fields);
    expect(getDraftCredentialError(restored)).toBeNull();
    setFullConfig({ ...restored, provider: { ...provider, env: { NAMED: 'override-secret' } } });
    expect(window.localStorage.getItem('redTeamConfig')).not.toContain('override-secret');
    expect(getDraftCredentialError(readStoredConfig())).toMatch(/Load Config/);
  });

  it('restores structured HTTP output schemas without requesting credentials for property names', () => {
    const schema = {
      $defs: { token: { type: 'string' } },
      properties: { password: { $ref: '#/$defs/token' }, authorization: false },
    };
    const body = JSON.stringify({
      response_format: { type: 'json_schema', json_schema: { schema } },
    });
    useRedTeamConfig.getState().updateConfig('target', { id: 'http', config: { body } });
    const saved = readStoredConfig();
    expect(saved.target.config.body).toBe(body);
    expect(getDraftCredentialError(saved)).toBeNull();
  });

  it('keeps literal text distinct from a missing raw header and JSON credential', () => {
    const request =
      'POST / HTTP/1.1\r\nAuthorization: Bearer body-secret\r\n\r\n[{"text":"[REDACTED]","apiKey":"body-secret"}]';
    useRedTeamConfig.getState().updateConfig('target', { id: 'http', config: { request } });
    const saved = readStoredConfig();
    expect(saved.target.config.request).toContain('"text":"[REDACTED]"');
    expect(saved.target.config.request).not.toContain('body-secret');
    expect(getDraftCredentialError(saved)).toMatch(/target credential/);
    useRedTeamConfig.getState().setFullConfig(saved);
    expect(readStoredConfig()).toEqual(saved);
  });

  it('keeps input names without restoring signed URLs in their descriptions', () => {
    const inputs = { session_token: 'Identifier', file: 'az://container/file?sig=input-secret' };
    useRedTeamConfig.getState().updateConfig('target', { id: 'http', config: {}, inputs });
    expect(window.localStorage.getItem('redTeamConfig')).not.toContain('input-secret');
    expect(readStoredConfig().target.inputs?.session_token).toBe('Identifier');
    expect(getDraftCredentialError(readStoredConfig())).toMatch(/target credential/);
  });

  it('blocks a restored labeled prompt whose inline URL was scrubbed', () => {
    const { setFullConfig, config } = useRedTeamConfig.getState();
    const prompts = [{ label: 'reference', raw: 'az://container/file?sig=prompt-secret' }];
    setFullConfig({ ...config, prompts } as unknown as Config);
    expect(window.localStorage.getItem('redTeamConfig')).not.toContain('prompt-secret');
    expect(getDraftCredentialError(readStoredConfig())).toMatch(/Load Config/);
  });

  it('requires re-entry for a signed URL used as a nested provider map key', () => {
    const { setFullConfig, config } = useRedTeamConfig.getState();
    const provider = {
      'az://container/model?%73ig=map-secret&label=%5BREDACTED%5D': { config: {} },
    };
    setFullConfig({ ...config, defaultTest: { provider } } as unknown as Config);
    const saved = readStoredConfig();
    expect(window.localStorage.getItem('redTeamConfig')).not.toContain('map-secret');
    expect(getDraftCredentialError(saved)).toMatch(/Load Config/);
    setFullConfig(saved);
    expect(readStoredConfig()).toEqual(saved);
  });

  it.each([
    { body: { tools: [{ apiKey: 'body-secret' }] } },
    { endpoints: [['https://hooks.slack.com/services/T/B/body-secret']] },
    { body: '{"tools":[{"apiKey":"body-secret"}]}' },
    { request: 'POST / HTTP/1.1\r\nHost: example.test\r\n\r\n{"apiKey":"body-secret"}' },
    { headers: { Cookie: 'session=body-secret' } },
    { credentials: 'file://account.json?token=body-secret' },
    { url: 'https://example.test/?token=body-secret' },
  ])('requires re-entry after sanitizing HTTP %j', (config) => {
    useRedTeamConfig.getState().updateConfig('target', { id: 'http', config });
    const saved = readStoredConfig();
    expect(window.localStorage.getItem('redTeamConfig')).not.toContain('body-secret');
    expect(getDraftCredentialError(saved)).toMatch(/target credential/);
    useRedTeamConfig.getState().setFullConfig(saved);
    expect(readStoredConfig()).toEqual(saved);
  });

  it.each([
    {
      id: 'websocket',
      config: { messageTemplate: '{"token":"inline-secret","text":"{{prompt}}"}' },
    },
    { id: 'http', config: { body: '{"apiKey":"inline-secret","n":{{count}}}' } },
    {
      id: 'anthropic:messages:example',
      config: {},
      env: { ANTHROPIC_CUSTOM_HEADERS: 'X-Api-Key: inline-secret' },
    },
  ])('protects inline credentials in $id requests', (target) => {
    useRedTeamConfig.getState().updateConfig('target', target);
    expect(window.localStorage.getItem('redTeamConfig')).not.toContain('inline-secret');
    expect(getDraftCredentialError(readStoredConfig())).toBeTruthy();
  });

  it('requires re-entry for a variable referenced by an authentication header', () => {
    const { setFullConfig, config } = useRedTeamConfig.getState();
    setFullConfig({
      ...config,
      target: { id: 'http', config: { headers: { Authorization: 'Bearer {{ account.auth }}' } } },
      defaultTest: { vars: { account: { auth: 'var-secret' } } },
    });
    expect(window.localStorage.getItem('redTeamConfig')).not.toContain('var-secret');
    expect(getDraftCredentialError(readStoredConfig())).toMatch(/Load Config/);
  });

  it('omits session-only cookies from browser targets', () => {
    const metadata = { url: 'https://docs.example.test', callbackUrl: 'https://app.example.test' };
    const config = { metadata, cookies: 'session=private' };
    useRedTeamConfig.getState().updateConfig('target', { id: 'browser', config });
    expect(readStoredConfig().target.config).toEqual({ metadata });
  });

  it('protects keys inside a list of gateway configurations', () => {
    const config = {
      routes: [{ base_url: 'https://gateway.example.test', apiKey: 'private-key' }],
    };
    useRedTeamConfig.getState().updateConfig('target', { id: 'custom', config });
    expect(getDraftCredentialError(readStoredConfig())).toMatch(/target credential/);
    expect(useRedTeamConfig.getState().config.target.config).toEqual(config);
  });

  it.each([
    [
      'anthropic:messages:claude-example',
      { max_tokens: 4096, thinking: { type: 'enabled', budget_tokens: 2048 } },
    ],
    ['cloudflare-gateway:openai:example', { cfAigTokenEnvar: 'PROJECT_AUTH' }],
    ['google:example', { responseSchema: { properties: { password: { type: 'STRING' } } } }],
    ['watsonx:example', { minNewTokens: 32, truncateInputTokens: 512 }],
    ['vertex:gemini-example', { projectId: 'example', credentials: 'file://service-account.json' }],
    ['http', { url: 'https://example.test/api', tls: { keyInputType: 'path', keyPath: '/key' } }],
  ])('restores %s settings that hold no secret without asking for a key', async (id, config) => {
    useRedTeamConfig.getState().updateConfig('target', { id, config });
    const live = useRedTeamConfig.getState().config.target;
    expect(live.config).toMatchObject(config);
    expect(readStoredConfig().target).toEqual(live);
    const restored = (await reloadConfigStores()).config.getState().config;
    expect(restored.target).toEqual(live);
    expect(getDraftCredentialError(restored)).toBeNull();
  });

  it.each([
    ['go:path/to/my/go/script.go', 'go'],
    ['unknown-provider', 'custom'],
  ])('selects the editor for %s with an empty configuration', (id, providerType) => {
    importTarget({ id, config: {} });
    expect(useRedTeamConfig.getState().providerType).toBe(providerType);
    expect(useRedTeamConfig.getState().config.target.id).toBe(id);
  });

  it.each([
    ['bedrock:agents:agent-id', 'bedrock-agent'],
    ['anthropic:claude-agent-sdk', 'claude-agent-sdk'],
    ['file:///path/to/langchain_agent.py', 'langchain'],
    ['file:///path/to/claude_agent.py', 'claude-agent-sdk'],
  ])('selects the matching UI editor when importing %s', (id, providerType) => {
    importTarget({ id, label: 'Imported target', config: { retained: true } });
    expect(useRedTeamConfig.getState().providerType).toBe(providerType);
    expect(useRedTeamConfig.getState().config.target).toEqual({
      id,
      label: 'Imported target',
      config: { retained: true },
    });
  });

  it('replaces a malformed draft with an empty object when the imported target omits its config', () => {
    blockCodingTarget();
    importTarget({
      id: 'openai:gpt-5',
      label: 'customer-service-agent',
    } as Config['target']);

    expect(useRedTeamConfig.getState().config.target.config).toEqual({});
    expectDraft(null, null);
    expect(window.localStorage.getItem(markerKey)).toMatch(clearMarkerPattern);
    expect(readStoredConfig().target.config).toEqual({});
    expect(window.sessionStorage.getItem(markerKey)).toBeNull();
  });

  it.each([
    ['array', [], '[]'],
    ['null', null, 'null'],
    ['scalar', 'invalid-config', '"invalid-config"'],
    ['YAML timestamp', new Date('2024-01-01T00:00:00.000Z'), '"2024-01-01T00:00:00.000Z"'],
  ])('keeps an imported %s target configuration blocked', (_case, invalidConfig, draft) => {
    importMalformedConfig('openinterpreter', invalidConfig);

    expectDraft(nonObjectError, draft);
    expect(window.localStorage.getItem(markerKey)).toMatch(nonObjectMarkerPattern);
  });

  it('blocks an imported non-object foundation target before its config persist can fail', async () => {
    importTarget(createFoundationProvider(0.3));
    const persisted = window.localStorage.getItem('redTeamConfig');
    const clearMarker = window.localStorage.getItem(markerKey);
    const setItem = mockLocalStorageQuotaExceeded('redTeamConfig');

    expect(() => importMalformedConfig('openai:gpt-5', [])).toThrow('The quota has been exceeded.');

    expect(useRedTeamConfig.getState().config.target.config).toEqual([]);
    expect(window.localStorage.getItem('redTeamConfig')).toBe(persisted);
    expectDraft(nonObjectError, '[]');
    const invalidMarker = window.localStorage.getItem(markerKey);
    expect(invalidMarker).toMatch(nonObjectMarkerPattern);
    expect(invalidMarker).not.toBe(clearMarker);
    setItem.mockRestore();

    await expectReloadedError(nonObjectError);
  });

  it('rotates the durable marker for repeated non-object target imports', () => {
    importMalformedConfig('openai:gpt-5', []);
    const firstMarker = window.localStorage.getItem(markerKey);
    expect(firstMarker).toMatch(nonObjectMarkerPattern);

    importMalformedConfig('openai:gpt-5');

    expectDraft(nonObjectError, 'null');
    const secondMarker = window.localStorage.getItem(markerKey);
    expect(secondMarker).toMatch(nonObjectMarkerPattern);
    expect(secondMarker).not.toBe(firstMarker);
  });

  it('preserves the previous blocked import when a cyclic configuration cannot be serialized', () => {
    importMalformedConfig('openai:gpt-5', []);
    const marker = window.localStorage.getItem(markerKey);
    const cyclic: unknown[] = [];
    cyclic.push(cyclic);

    expect(() => importMalformedConfig('openai:gpt-5', cyclic)).toThrow(TypeError);
    expect(readStoredConfig().target.config).toEqual([]);
    expectDraft(nonObjectError, '[]');
    expect(window.localStorage.getItem(markerKey)).toBe(marker);
  });

  it('only clears a blocked target after a valid full import successfully persists', () => {
    importMalformedConfig('openai:gpt-5', []);
    const persisted = window.localStorage.getItem('redTeamConfig');
    const invalidMarker = window.localStorage.getItem(markerKey);
    const setItem = mockLocalStorageQuotaExceeded('redTeamConfig');

    expect(() => importTarget(createFoundationProvider(0.3))).toThrow(
      'The quota has been exceeded.',
    );
    expect(window.localStorage.getItem('redTeamConfig')).toBe(persisted);
    expectDraft(nonObjectError, '[]');
    expect(window.localStorage.getItem(markerKey)).toBe(invalidMarker);
    setItem.mockRestore();

    importTarget(createFoundationProvider(0.4));

    expect(readStoredConfig().target.config).toEqual({ temperature: 0.4 });
    expectDraft(null, null);
    expect(window.localStorage.getItem(markerKey)).toMatch(clearMarkerPattern);
  });

  it('blocks a first valid target import when its config cannot persist', () => {
    importTarget({
      id: 'http',
      label: 'Safe persisted target',
      config: { url: 'https://safe.test', body: '{{prompt}}' },
    });
    const persisted = window.localStorage.getItem('redTeamConfig');
    mockLocalStorageQuotaExceeded('redTeamConfig');

    expect(() => importTarget(createCodingTarget('danger-full-access'))).toThrow(
      'The quota has been exceeded.',
    );
    expect(window.localStorage.getItem('redTeamConfig')).toBe(persisted);
    expectDraft(invalidJsonError, JSON.stringify({ sandbox_mode: 'danger-full-access' }, null, 2));
    expect(window.localStorage.getItem(markerKey)).toMatch(/^invalid-import-json:[a-z0-9-]+$/);
  });

  it.each(['first correction', 'second correction', 'older malformed draft'] as const)(
    'persists a corrected HTTP target after an import hits quota (%s)',
    (scenario) => {
      if (scenario === 'older malformed draft') {
        useRedTeamTargetConfigValidation
          .getState()
          .replaceTargetConfigValidation(invalidJsonError, '{"sandbox_mode":"read-only",}');
      }
      const endpoint = { url: 'https://example.test/chat', body: '{{prompt}}', method: 'POST' };
      const setItem = mockLocalStorageQuotaExceeded('redTeamConfig');
      expect(() => importTarget({ id: 'http', config: endpoint })).toThrow(
        'The quota has been exceeded.',
      );
      if (scenario === 'second correction') {
        expect(() => replaceTargetConfig({ ...endpoint, verbose: true })).toThrow(
          'The quota has been exceeded.',
        );
      }
      expect(useRedTeamTargetConfigValidation.getState().targetConfigError).toBe(invalidJsonError);
      setItem.mockRestore();

      replaceTargetConfig({ ...useRedTeamConfig.getState().config.target.config, delay: 10 });
      const expected =
        scenario === 'second correction'
          ? { ...endpoint, verbose: true, delay: 10 }
          : { ...endpoint, delay: 10 };
      expect(readStoredConfig().target.config).toEqual(expected);
      expect(useRedTeamTargetConfigValidation.getState().targetConfigError).toBeNull();
    },
  );

  it('recovers a valid foundation import that fails while an older non-object draft is blocked', () => {
    importTarget(createFoundationProvider(0.2));
    useRedTeamTargetConfigValidation.getState().replaceTargetConfigValidation(nonObjectError, '[]');
    const setItem = mockLocalStorageQuotaExceeded('redTeamConfig');

    expect(() => importTarget(createFoundationProvider(0.3))).toThrow(
      'The quota has been exceeded.',
    );
    expect(useRedTeamTargetConfigValidation.getState().targetConfigError).toBe(nonObjectError);
    setItem.mockRestore();

    replaceTargetConfig({ ...useRedTeamConfig.getState().config.target.config, temperature: 0.4 });

    expect(readStoredConfig().target.config).toEqual({ temperature: 0.4 });
    expect(useRedTeamTargetConfigValidation.getState().targetConfigError).toBeNull();
  });

  it('serializes a large HTTP body only for the durable save on a clean edit', () => {
    const body = '{{prompt}}' + 'x'.repeat(2_000_000);
    const config = { url: 'https://example.test/chat', method: 'POST', body };
    importTarget({ id: 'http', config });

    const stringify = vi.spyOn(JSON, 'stringify');
    replaceTargetConfig({ ...config, verbose: true });
    const bodyCopies = stringify.mock.results.filter(
      (result) => result.type === 'return' && result.value?.includes(body),
    ).length;
    stringify.mockRestore();

    expect(bodyCopies).toBe(1);
    expect(readStoredConfig().target.config).toEqual({ ...config, verbose: true });
    expect(useRedTeamTargetConfigValidation.getState().targetConfigError).toBeNull();
  });

  it.each([
    ['HTTP', 'http', 'h', 'https://example.test/chat'],
    ['HTTP URL provider', 'http://api.example.test', 'h', 'https://example.test/chat'],
    ['HTTPS URL provider', 'https://api.example.test', 'h', 'https://example.test/chat'],
    ['WebSocket', 'websocket', 'w', 'wss://example.test/chat'],
    ['WSS URL provider', 'wss://socket.example.test', 'w', 'wss://example.test/chat'],
  ])(
    'keeps an imported non-object %s target blocked until its structured endpoint is valid',
    (_case, id, partialUrl, validUrl) => {
      importMalformedConfig(id);

      replaceTargetConfig({ url: partialUrl });

      expect(useRedTeamTargetConfigValidation.getState().targetConfigError).toBe(nonObjectError);
      expect(window.localStorage.getItem(markerKey)).toMatch(nonObjectMarkerPattern);

      replaceTargetConfig({ url: validUrl });

      expect(useRedTeamTargetConfigValidation.getState().targetConfigError).toBe(nonObjectError);

      const executableConfig = id.startsWith('http')
        ? { url: validUrl, body: '{"message":"{{prompt}}"}' }
        : { url: validUrl, messageTemplate: '{{prompt}}', timeoutMs: 25000 };
      replaceTargetConfig(executableConfig);

      expect(useRedTeamTargetConfigValidation.getState().targetConfigError).toBeNull();
      expect(useRedTeamConfig.getState().config.target.config).toEqual(executableConfig);
    },
  );

  it.each([
    ['a raw request', { request: 'POST /chat HTTP/1.1\nHost: example.test\n\n{{prompt}}' }],
    ['a body', { url: 'https://example.test/chat', body: '{{prompt}}' }],
    ['GET', { url: 'https://example.test/chat', method: 'GET' }],
    ['HEAD', { url: 'https://example.test/chat', method: 'HEAD' }],
    ['lowercase get', { url: 'https://example.test/chat', method: 'get' }],
  ])('blocks an imported HTTP target that combines multipart with %s', (_case, options) => {
    importMalformedConfig('http');
    replaceTargetConfig({
      ...options,
      multipart: { parts: [{ kind: 'field', name: 'prompt', value: '{{prompt}}' }] },
    } as Config['target']['config']);

    expect(useRedTeamTargetConfigValidation.getState().targetConfigError).toBe(nonObjectError);
    expect(window.localStorage.getItem(markerKey)).toMatch(nonObjectMarkerPattern);
  });

  it.each([
    ['missing parts', { fields: { prompt: '{{prompt}}' } }],
    ['empty parts', { parts: [] }],
    ['malformed field part', { parts: [{ kind: 'field', name: 'prompt', value: null }] }],
    ['malformed file part', { parts: [{ kind: 'file', name: 'document', source: {} }] }],
  ])('keeps an imported HTTP target with %s multipart blocked', (_case, multipart) => {
    importMalformedConfig('http');

    replaceTargetConfig({ url: 'https://example.test/chat', method: 'POST', multipart });

    expect(useRedTeamTargetConfigValidation.getState().targetConfigError).toBe(nonObjectError);
  });

  it('recovers an imported HTTP target with a valid multipart POST configuration', () => {
    importMalformedConfig('http');
    const multipart = {
      parts: [
        { kind: 'field', name: 'prompt', value: '{{prompt}}' },
        {
          kind: 'file',
          name: 'document',
          source: { type: 'generated', format: 'pdf', text: '{{prompt}}' },
        },
      ],
    };

    replaceTargetConfig({ url: 'https://example.test/chat', method: 'POST', multipart });

    expect(useRedTeamTargetConfigValidation.getState().targetConfigError).toBeNull();
    expect(useRedTeamConfig.getState().config.target.config.multipart).toEqual(multipart);
  });

  describe('correcting an imported null config', () => {
    function expectCorrectionBlocked(id: string, config: Record<string, unknown>) {
      importMalformedConfig(id);
      replaceTargetConfig(config);
      expect(useRedTeamTargetConfigValidation.getState().targetConfigError).toBe(nonObjectError);
    }

    it.each([
      {},
      { url: 'invalid-url' },
      { url: 'https://user:pass@agent.example/a2a' },
      { agentCardUrl: 'invalid-url' },
    ])('stays blocked after an invalid A2A edit %j', (config) => {
      expectCorrectionBlocked('a2a', config);
    });

    it.each([
      { timeoutMs: 0 },
      { mode: 'invalid' },
      { headers: 'token' },
      { headers: { 'bad name': 'token' } },
      { headers: { Authorization: 'Bearer\nsecret' } },
      { polling: { timeoutMs: 0 } },
      { auth: { type: 'api_key' } },
      { auth: { type: 'bearer', token: 'secret\nvalue' } },
      { auth: { type: 'api_key', value: 'secret', placement: 'header', keyName: 'bad name' } },
      {
        auth: {
          type: 'oauth',
          grantType: 'client_credentials',
          clientId: 'client',
          clientSecret: 'secret',
          tokenUrl: 'invalid-url',
        },
      },
      {
        auth: {
          type: 'oauth',
          grantType: 'password',
          username: 'user',
          password: 'secret',
          clientId: 42,
        },
      },
      {
        auth: {
          type: 'oauth',
          grantType: 'password',
          username: 'user',
          password: 'secret',
          clientSecret: 42,
        },
      },
      { message: { parts: 'bad' } },
      { message: { parts: [{ text: 1 }] } },
      { polling: {}, message: { parts: 'bad' } },
    ])('stays blocked after editing a shorthand A2A target with %j', (config) => {
      expectCorrectionBlocked('a2a:https://agent.example/a2a', config);
    });

    it.each([
      { headless: true },
      { steps: [{ action: 'run-script' }] },
      { steps: [{ action: 'navigate', args: {} }] },
      { steps: [{ action: 'navigate', args: { url: 'https://user:pass@example.test' } }] },
      { steps: [{ action: 'click', args: {} }] },
      { steps: [{ action: 'type', args: { selector: '#prompt' } }] },
      { steps: [{ action: 'type', args: { selector: '[', text: '{{prompt}}' } }] },
      { steps: [{ action: 'extract', args: { selector: '#response' } }] },
      { steps: [{ action: 'extract', name: 'response', args: { selector: '[' } }] },
      { steps: [{ action: 'screenshot', args: {} }] },
      { steps: [{ action: 'wait', args: {} }] },
      { steps: [{ action: 'wait', args: { ms: -1 } }] },
      { steps: [{ action: 'waitForNewChildren', args: {} }] },
      { steps: [{ action: 'waitForNewChildren', args: { parentSelector: '[' } }] },
      {
        steps: [
          {
            action: 'waitForNewChildren',
            args: { parentSelector: '#x', delay: 'oops', timeout: -1 },
          },
        ],
      },
      { steps: [{ action: 'navigate', args: { url: 'https://example.test' } }], headless: 'true' },
      { steps: [{ action: 'navigate', args: { url: 'https://example.test' } }], timeoutMs: 'oops' },
    ])('stays blocked after an invalid browser edit %j', (config) => {
      expectCorrectionBlocked('browser', config);
    });

    it.each([
      '[',
      'div:',
      'button >> ',
      'button:near(div,)',
      'button:has-text()',
      'button:has-text',
      'button:has-text(Submit)',
      'button:has-text("Submit", "Cancel")',
      'button:text-matches("^Submit$", "i", "g")',
      'button:visible()',
      'button:nth-match(div, 0)',
      'button:nth-match(div)',
      'button:nth-match(div, "1")',
      'button:right-of()',
      'button:right-of(div:)',
      'button:right-of(10)',
      'button:text-matches("[", "i")',
      'button:text-matches("x", "z")',
      'button:has-text("Submit"):',
      'css=div:',
      'div >> css=div:',
      'madeup=button',
      'xpath=',
      '..garbage',
      'text=',
      'xpath-invalid=//button',
      '*css=button >> *text=Submit',
    ])('stays blocked after an invalid browser selector edit %j', (selector) => {
      expectCorrectionBlocked('browser', { steps: [{ action: 'click', args: { selector } }] });
    });

    it.each([
      { headers: 'token' },
      { headers: { 'bad name': 'token' } },
      { headers: { Authorization: 'Bearer\nsecret' } },
      { headers: { Authorization: 'Bearer \u20ac' } },
      { maxRetries: -1 },
      { session: 'token' },
      { auth: 'token' },
      { auth: { type: 'bearer', token: 'secret\nvalue' } },
      { auth: { type: 'api_key', value: 'secret', placement: 'header', keyName: 'bad name' } },
      {
        auth: {
          type: 'oauth',
          grantType: 'client_credentials',
          clientId: 'client',
          clientSecret: 'secret',
          tokenUrl: 'https://user:pass@example.test/token',
        },
      },
      { tokenEstimation: { enabled: 'true', multiplier: 0 } },
      {
        tokenEstimation: { enabled: 'true', multiplier: 0 },
        session: { url: 'https://example.test/session', responseParser: 'data.body.sessionId' },
      },
      {
        session: {
          url: 'https://example.test/session',
          responseParser: 'data.body.sessionId',
          headers: { 'bad name': 'token' },
        },
      },
      { session: { url: 'invalid-url', responseParser: 'data.body.sessionId' } },
      { validateStatus: 1 },
      { transformResponse: {} },
    ])('stays blocked after an invalid HTTP option edit %j', (options) => {
      expectCorrectionBlocked('http', {
        url: 'https://example.test/chat',
        method: 'POST',
        body: '{{prompt}}',
        ...options,
      });
    });

    it.each([
      { url: 'https://example.test/chat', body: '{{prompt}}', method: 'BAD METHOD' },
      { url: 'https://example.test/chat', body: '{{prompt}}', method: 'TRACE' },
      { url: 'https://user:pass@example.test/chat', body: '{{prompt}}', method: 'POST' },
    ])('stays blocked after an invalid HTTP edit %j', (config) => {
      expectCorrectionBlocked('http', config);
    });

    it.each([
      'not an HTTP request',
      'POST /chat HTTP/1.1',
      'TRACE /chat HTTP/1.1\nHost: example.test',
      'FOO /chat HTTP/1.1\nHost: example.test',
      'post /chat HTTP/1.1\nHost: example.test',
      'POST /chat HTTP/1.1\nHost: bad host',
      'POST /chat HTTP/1.1\nHost: user:pass@example.test',
      'POST https://user:pass@example.test/chat HTTP/1.1\nHost: example.test',
      'POST //attacker.test/chat HTTP/1.1\nHost: example.test',
      'POST //user:pass@attacker.test/chat HTTP/1.1\nHost: example.test',
    ])('stays blocked after an invalid raw request edit %j', (request) => {
      expectCorrectionBlocked('http', { request });
    });

    it.each([
      { protocols: [1] },
      { protocols: ['chat', 'chat'] },
      { protocols: ['bad token'] },
      { headers: 'token' },
      { headers: { 'bad name': 'token' } },
      { headers: { Authorization: 'Bearer\nsecret' } },
      { timeoutMs: 'oops' },
      { streamResponse: {} },
    ])('stays blocked after an invalid WebSocket option edit %j', (options) => {
      expectCorrectionBlocked('websocket', {
        url: 'wss://socket.example/chat',
        messageTemplate: '{{prompt}}',
        ...options,
      });
    });
  });

  it('recovers an imported WebSocket target with a legacy trailing protocol separator', () => {
    importMalformedConfig('websocket');

    replaceTargetConfig({
      url: 'wss://socket.example/chat',
      messageTemplate: '{{prompt}}',
      protocols: 'chat,',
    });

    expect(useRedTeamTargetConfigValidation.getState().targetConfigError).toBeNull();
  });

  it('recovers an imported browser target with valid Playwright selector extensions', () => {
    importMalformedConfig('browser');

    replaceTargetConfig({
      steps: [
        { action: 'navigate', args: { url: 'https://example.test' } },
        { action: 'navigate', args: { url: '{{url}}' } },
        { action: 'navigate', args: { url: 'https://{{ prompt }}.test' } },
        { action: 'click', args: { selector: 'button:has-text("Submit")' } },
        { action: 'click', args: { selector: 'div >> button:has-text("left, right >> next")' } },
        { action: 'click', args: { selector: 'button:text("Submit")' } },
        { action: 'click', args: { selector: 'button:text-is("Submit")' } },
        { action: 'click', args: { selector: 'button:text-matches("^Submit$", "i")' } },
        { action: 'click', args: { selector: 'button:visible' } },
        { action: 'click', args: { selector: 'button:nth-match(div, 1)' } },
        { action: 'click', args: { selector: 'button:nth-match(div, span, 1)' } },
        { action: 'click', args: { selector: 'button:nth-match(div, 1.5)' } },
        { action: 'click', args: { selector: 'button:right-of(div)' } },
        { action: 'click', args: { selector: 'button:right-of(div, 10)' } },
        { action: 'click', args: { selector: 'button:right-of(div:has-text("Submit"))' } },
        { action: 'click', args: { selector: 'css:light=button' } },
        { action: 'click', args: { selector: 'role=button[name="Submit"]' } },
        { action: 'click', args: { selector: 'css=[data-label="a >> b"]' } },
        { action: 'click', args: { selector: 'css=[data-label=":has-text(Submit)"]' } },
        { action: 'click', args: { selector: '//button[@type="submit"]' } },
        { action: 'click', args: { selector: '..//button[@type="submit"]' } },
        { action: 'click', args: { selector: '(//button[@id="send"])[1]' } },
        { action: 'click', args: { selector: '"Submit"' } },
        { action: 'click', args: { selector: "'Submit'" } },
        { action: 'click', args: { selector: '*css=button >> text=Submit' } },
        { action: 'click', args: { selector: '{{operationSelector}}' } },
      ],
    });

    expect(useRedTeamTargetConfigValidation.getState().targetConfigError).toBeNull();
  });

  it.each([
    [
      'HTTP templated method',
      { url: 'https://example.test/chat', method: '{{method}}', body: '{{prompt}}' },
    ],
    [
      'HTTP templated raw method',
      { request: '{{method}} /chat HTTP/1.1\nHost: example.test\n\n{{prompt}}' },
    ],
  ])('recovers an imported %s target', (_case, config) => {
    importMalformedConfig('http');

    useRedTeamConfig.getState().updateConfig('target', {
      ...useRedTeamConfig.getState().config.target,
      config,
    });

    expect(useRedTeamTargetConfigValidation.getState().targetConfigError).toBeNull();
  });

  it.each([
    [
      'HTTP URL target',
      'https://example.test/generate',
      { method: 'POST', body: '{"message":"{{prompt}}"}' },
    ],
    ['WebSocket URL target', 'wss://example.test/socket', { messageTemplate: '{{prompt}}' }],
  ])(
    'recovers an imported non-object %s without duplicating the provider-ID endpoint',
    (_case, id, targetConfig) => {
      importMalformedConfig(id);

      replaceTargetConfig(targetConfig);

      expect(useRedTeamTargetConfigValidation.getState().targetConfigError).toBeNull();
      expect(useRedTeamConfig.getState().config.target.config).toEqual(targetConfig);
    },
  );

  it('clears an imported non-object foundation target only after a valid structured replacement persists', () => {
    importMalformedConfig('openai:gpt-5');

    expectDraft(nonObjectError, 'null');
    const invalidMarker = window.localStorage.getItem(markerKey);
    expect(invalidMarker).toMatch(nonObjectMarkerPattern);

    useRedTeamConfig.getState().updateConfig('description', 'Unrelated edit');
    replaceTargetConfig(null as unknown as Config['target']['config']);

    expect(useRedTeamTargetConfigValidation.getState().targetConfigError).toBe(nonObjectError);
    expect(window.localStorage.getItem(markerKey)).toBe(invalidMarker);

    replaceTargetConfig({ temperature: 0.4 });

    expect(useRedTeamConfig.getState().config.target.config).toEqual({ temperature: 0.4 });
    expect(readStoredConfig().target.config).toEqual({ temperature: 0.4 });
    expectDraft(null, null);
    expect(window.localStorage.getItem(markerKey)).toMatch(clearMarkerPattern);
  });

  const unrelatedEdits = [
    ['description', () => useRedTeamConfig.getState().updateConfig('description', 'edited')],
    ['plugins', () => useRedTeamConfig.getState().updatePlugins(['harmful:privacy'])],
    [
      'application definition',
      () => useRedTeamConfig.getState().updateApplicationDefinition('purpose', 'edited'),
    ],
    ['provider type', () => useRedTeamConfig.getState().setProviderType('openai')],
  ] as const;

  function failFirstCorrection() {
    importMalformedConfig('openai:gpt-5');
    const marker = window.localStorage.getItem(markerKey);
    const persisted = window.localStorage.getItem('redTeamConfig');
    const setItem = mockLocalStorageQuotaExceeded('redTeamConfig');
    expect(() => replaceTargetConfig({ temperature: 0.3 })).toThrow('The quota has been exceeded.');
    setItem.mockRestore();
    expect(useRedTeamConfig.getState().config.target.config).toEqual({ temperature: 0.3 });
    expect(window.localStorage.getItem('redTeamConfig')).toBe(persisted);
    expect(window.localStorage.getItem(markerKey)).toBe(marker);
    expectDraft(nonObjectError, 'null');
  }

  it.each([
    ['target', () => replaceTargetConfig({ temperature: 0.4 })],
    ...unrelatedEdits,
  ] as const)(
    'clears a blocked import once a %s edit persists its correction after quota recovers',
    (section, edit) => {
      failFirstCorrection();
      edit();
      const temperature = section === 'target' ? 0.4 : 0.3;
      expect(useRedTeamConfig.getState().config.target.config).toEqual({ temperature });
      expect(readStoredConfig().target.config).toEqual({ temperature });
      expectDraft(null, null);
      expect(window.localStorage.getItem(markerKey)).toMatch(clearMarkerPattern);
    },
  );

  it('clears a failed non-object full import when a later structured target replacement successfully persists', () => {
    importTarget(createFoundationProvider(0.3));
    const setItem = mockLocalStorageQuotaExceeded('redTeamConfig');
    expect(() => importMalformedConfig('openai:gpt-5', [])).toThrow('The quota has been exceeded.');
    expect(useRedTeamConfig.getState().config.target.config).toEqual([]);
    expectDraft(nonObjectError, '[]');
    setItem.mockRestore();

    replaceTargetConfig({ temperature: 0.4 });

    expect(readStoredConfig().target.config).toEqual({ temperature: 0.4 });
    expectDraft(null, null);
    expect(window.localStorage.getItem(markerKey)).toMatch(clearMarkerPattern);
  });

  it.each([
    ['newer raw draft', 'draft'],
    ['cross-tab persisted target', 'persisted-target'],
    ['cross-tab invalid marker during persist', 'marker'],
  ] as const)(
    'does not clear a %s when an unrelated update persists a corrected in-memory target',
    (_case, interference) => {
      failFirstCorrection();
      if (interference === 'draft') {
        useRedTeamTargetConfigValidation.getState().setTargetConfigDraft('[]');
      }
      if (interference === 'persisted-target') {
        writeStoredTarget({ ...readStoredConfig().target, config: { temperature: 0.9 } });
      }
      const retry = () =>
        useRedTeamConfig.getState().updateConfig('description', 'retry after freeing storage');
      if (interference === 'marker') {
        raceInvalidMarker('null', retry);
      } else {
        const marker = window.localStorage.getItem(markerKey);
        retry();
        expect(window.localStorage.getItem(markerKey)).toBe(marker);
      }

      const durableConfig = readStoredConfig();
      expect(durableConfig.description).toBe('retry after freeing storage');
      expect(durableConfig.target.config).toEqual({ temperature: 0.3 });
      expectDraft(nonObjectError, interference === 'draft' ? '[]' : 'null');
    },
  );

  it.each(['valid full import', 'reset'] as const)(
    'does not clear a newer invalid marker that arrives while a %s persists',
    async (update) => {
      importTarget(createFoundationProvider(0.3));
      useRedTeamTargetConfigValidation.getState().setTargetConfigDraft('[]');
      useRedTeamTargetConfigValidation.getState().setTargetConfigError(nonObjectError);
      raceInvalidMarker('[]', () => {
        if (update === 'valid full import') {
          importTarget(createFoundationProvider(0.4));
        } else {
          useRedTeamConfig.getState().resetConfig();
        }
      });

      expectDraft(nonObjectError, '[]');
      await expectReloadedError(nonObjectError);
    },
  );

  function blockCodingTarget() {
    importTarget(createCodingTarget('danger-full-access'));
    markInvalidJson(useRedTeamTargetConfigValidation, '{"sandbox_mode":"read-only",}');
  }

  it.each([
    ['valid full import', blockCodingTarget, () => importTarget(createCodingTarget('read-only'))],
    ['reset', blockCodingTarget, () => useRedTeamConfig.getState().resetConfig()],
    [
      'structured correction',
      () => importMalformedConfig('openai:gpt-5'),
      () => replaceTargetConfig({ temperature: 0.4 }),
    ],
    ...unrelatedEdits.map(([name, edit]) => [name, failFirstCorrection, edit] as const),
  ] as const)(
    'keeps the draft blocked when another tab overwrites a %s edit',
    (_name, setup, edit) => {
      setup();
      const { targetConfigError, targetConfigDraft } = useRedTeamTargetConfigValidation.getState();
      const invalidMarker = window.localStorage.getItem(markerKey);
      expect(targetConfigError).toBeTruthy();
      expect(targetConfigDraft).toBeTruthy();
      const staleTarget = createCodingTarget('danger-full-access');
      const overwrite = createTargetOverwriteSetItem(Storage.prototype.setItem, staleTarget);
      vi.spyOn(Storage.prototype, 'setItem').mockImplementation(overwrite.implementation);

      edit();

      expect(overwrite.state.raced).toBe(true);
      expect(readStoredConfig().target).toEqual(staleTarget);
      expect(useRedTeamTargetConfigValidation.getState()).toMatchObject({
        targetConfigError,
        targetConfigDraft,
      });
      expect(window.localStorage.getItem(markerKey)).toBe(invalidMarker);
    },
  );

  it('refuses to clear an invalid target when the expected corrected target is not durable', () => {
    const staleTarget = createCodingTarget('danger-full-access');
    importTarget(staleTarget);
    markInvalidJson(useRedTeamTargetConfigValidation, '{"sandbox_mode":"read-only",}');
    const invalidMarker = window.localStorage.getItem(markerKey);

    expect(
      useRedTeamTargetConfigValidation.getState().clearTargetConfigValidation(
        JSON.stringify({
          ...staleTarget,
          config: { sandbox_mode: 'read-only' },
        }),
      ),
    ).toBe(false);
    useRedTeamTargetConfigValidation.getState().setTargetConfigError(null);

    expectDraft(invalidJsonError, '{"sandbox_mode":"read-only",}');
    expect(window.localStorage.getItem(markerKey)).toBe(invalidMarker);
  });

  it.each(['local', 'quota-fallback'] as const)(
    'refuses to clear an invalid target when the persisted target changes during a %s clear write',
    (storage) => {
      const staleTarget = createCodingTarget('danger-full-access');
      const correctedTarget = {
        ...staleTarget,
        config: { sandbox_mode: 'read-only' },
      };
      importTarget(staleTarget);
      useRedTeamTargetConfigValidation
        .getState()
        .replaceTargetConfigValidation(invalidJsonError, '{"sandbox_mode":"read-only",}');
      const invalidMarker = window.localStorage.getItem(markerKey);

      writeStoredTarget(correctedTarget);
      let activeMarkerDuringWrite: string | null = null;
      const setItem = onMarkerClear(storage, () => {
        activeMarkerDuringWrite = getCurrentTargetConfigInvalidMarker();
        writeStoredTarget(staleTarget);
      });

      const cleared = useRedTeamTargetConfigValidation
        .getState()
        .clearTargetConfigValidation(JSON.stringify(correctedTarget));
      setItem.mockRestore();

      expect(activeMarkerDuringWrite).toBe(invalidMarker);
      expect(cleared).toBe(false);
      expect(readStoredConfig().target.config).toEqual({ sandbox_mode: 'danger-full-access' });
      expectDraft(invalidJsonError, '{"sandbox_mode":"read-only",}');
      expect(
        storage === 'local'
          ? window.localStorage.getItem(markerKey)
          : window.sessionStorage.getItem(markerKey),
      ).toMatch(invalidMarkerPattern);
    },
  );

  it('does not clear a newer raw non-object draft when a structured replacement persists after quota recovers', () => {
    failFirstCorrection();
    useRedTeamTargetConfigValidation.getState().setTargetConfigDraft('[]');
    const newerInvalidMarker = window.localStorage.getItem(markerKey);

    replaceTargetConfig({ temperature: 0.4 });

    expect(readStoredConfig().target.config).toEqual({ temperature: 0.4 });
    expectDraft(nonObjectError, '[]');
    expect(window.localStorage.getItem(markerKey)).toBe(newerInvalidMarker);
  });

  it('does not clear a raw non-object draft when a structured edit updates an already-plain persisted target', () => {
    importTarget(createFoundationProvider(0.3));
    useRedTeamTargetConfigValidation.getState().setTargetConfigDraft('[]');
    useRedTeamTargetConfigValidation.getState().setTargetConfigError(nonObjectError);
    const invalidMarker = window.localStorage.getItem(markerKey);

    replaceTargetConfig({ temperature: 0.4 });

    expect(readStoredConfig().target.config).toEqual({ temperature: 0.4 });
    expectDraft(nonObjectError, '[]');
    expect(window.localStorage.getItem(markerKey)).toBe(invalidMarker);
  });

  it('recovers an imported non-object foundation target on the next structured edit after a clear race', () => {
    importMalformedConfig('openai:gpt-5');
    const overwrite = createTargetOverwriteSetItem(
      Storage.prototype.setItem,
      createFoundationProvider(0.99),
    );
    const setItem = vi
      .spyOn(Storage.prototype, 'setItem')
      .mockImplementation(overwrite.implementation);

    replaceTargetConfig({ temperature: 0.3 });
    setItem.mockRestore();
    expect(useRedTeamTargetConfigValidation.getState().targetConfigError).toBe(nonObjectError);
    expect(readStoredConfig().target.config).toEqual({ temperature: 0.99 });

    replaceTargetConfig({ temperature: 0.4 });

    expect(readStoredConfig().target.config).toEqual({ temperature: 0.4 });
    expect(useRedTeamTargetConfigValidation.getState().targetConfigError).toBeNull();
  });

  it.each([
    ['missing', undefined, {}, null, null],
    ['array', [], [], nonObjectError, '[]'],
    ['null', null, null, nonObjectError, 'null'],
    ['scalar', 'invalid-config', 'invalid-config', nonObjectError, '"invalid-config"'],
  ])(
    'normalizes or blocks a pre-upgrade %s target configuration after rehydration',
    async (_case, persistedConfig, expectedConfig, expectedError, expectedDraft) => {
      window.localStorage.setItem(
        'redTeamConfig',
        JSON.stringify({
          state: {
            config: {
              ...useRedTeamConfig.getState().config,
              target: {
                id: 'openinterpreter',
                label: 'Coding target',
                ...(persistedConfig === undefined ? {} : { config: persistedConfig }),
              },
            },
            providerType: 'openinterpreter',
          },
          version: 0,
        }),
      );
      window.localStorage.removeItem(markerKey);
      window.sessionStorage.removeItem(markerKey);

      const { config: rehydratedConfig, validation: rehydratedValidation } =
        await reloadConfigStores();

      expect(rehydratedConfig.getState().config.target.config).toEqual(expectedConfig);
      expectDraft(expectedError, expectedDraft, rehydratedValidation);
      expect(window.localStorage.getItem(markerKey)).toEqual(
        expectedError
          ? expect.stringMatching(nonObjectMarkerPattern)
          : expect.stringMatching(clearMarkerPattern),
      );
    },
  );

  it.each(['storage', 'broadcast'] as const)(
    'does not let a delayed %s clear erase a newer malformed draft',
    async (delivery) => {
      const deliver = mockMarkerDelivery(delivery);
      const { config: tabConfig, validation: tabValidation } = await reloadConfigStores();
      importTarget(createCodingTarget('danger-full-access'), tabConfig);
      const oldClear = window.localStorage.getItem(markerKey);
      expect(oldClear).toMatch(clearMarkerPattern);

      markInvalidJson(tabValidation, '{"sandbox_mode":"read-only",}');
      deliver(oldClear);

      expectDraft(invalidJsonError, '{"sandbox_mode":"read-only",}', tabValidation);
      expect(window.localStorage.getItem(markerKey)).toMatch(invalidMarkerPattern);
      expect(tabConfig.getState().config.target.config.sandbox_mode).toBe('danger-full-access');
    },
  );

  it.each([
    ['storage', 'matching', 'clear'],
    ['storage', 'mismatched', 'clear'],
    ['broadcast', 'matching', 'clear'],
    ['storage', 'matching', null],
    ['storage', 'matching', 'corrupt'],
  ] as const)(
    'restores a draft overwritten by a stale clear (%s, %s target, queued value %s)',
    async (delivery, target, queued) => {
      const deliver = mockMarkerDelivery(delivery);
      const {
        validation: tabValidation,
        invalid: firstInvalid,
        clear: oldClear,
      } = await correctSavedDraft();
      markInvalidJson(tabValidation, '{"sandbox_mode":"danger-full-access",}');
      const secondInvalid = window.localStorage.getItem(markerKey);
      expect(secondInvalid).toMatch(invalidMarkerPattern);
      expect(secondInvalid).not.toBe(firstInvalid);

      if (target === 'mismatched') {
        writeStoredTarget(createCodingTarget('danger-full-access'));
      }

      const value = queued === 'clear' ? oldClear : queued;
      window.localStorage.setItem(markerKey, oldClear);
      deliver(value);

      expectDraft(invalidJsonError, '{"sandbox_mode":"danger-full-access",}', tabValidation);
      expect(window.localStorage.getItem(markerKey)).toBe(secondInvalid);

      await expectReloadedError(invalidJsonError);

      window.localStorage.setItem(markerKey, oldClear);
      mockLocalStorageQuotaExceeded(markerKey);
      deliver(value);
      expect(window.sessionStorage.getItem(markerKey)).toBe(secondInvalid);
      await expectReloadedError(invalidJsonError);
    },
  );

  it.each([
    ['tokened malformed', 'invalid-json:i1-delayed-token', invalidJsonError],
    ['legacy malformed', 'invalid-json', invalidJsonError],
    ['legacy non-object', 'non-object-json', nonObjectError],
  ])(
    'restores a queued %s storage marker when a clean tab has already written clear:none',
    async (_case, queuedInvalid, expectedError) => {
      const { config: tabConfig, validation: tabValidation } = await reloadConfigStores();
      importTarget(createCodingTarget('danger-full-access'), tabConfig);
      const cleanClear = window.localStorage.getItem(markerKey);
      expect(cleanClear).toMatch(/^clear:none:[a-z0-9]+:[a-f0-9]{64}$/);
      dispatchStorageEvent(markerKey, queuedInvalid);

      expect(tabValidation.getState().targetConfigError).toBe(expectedError);
      expect(window.localStorage.getItem(markerKey)).toBe(queuedInvalid);
      await expectReloadedError(expectedError);
    },
  );

  it('restores a queued invalid storage marker when the local clear fingerprint no longer matches the persisted target', async () => {
    const { config: tabConfig, validation: tabValidation } = await reloadConfigStores();
    importTarget(createCodingTarget('danger-full-access'), tabConfig);
    const oldClear = window.localStorage.getItem(markerKey);
    expect(oldClear).toMatch(/^clear:none:[a-z0-9]+:[a-f0-9]{64}$/);
    const persistedConfig = JSON.parse(window.localStorage.getItem('redTeamConfig')!);
    persistedConfig.state.config.target.config.sandbox_mode = 'read-only';
    window.localStorage.setItem('redTeamConfig', JSON.stringify(persistedConfig));
    const queuedInvalid = 'invalid-json:i1-delayed-token';

    dispatchStorageEvent(markerKey, queuedInvalid);

    expect(tabValidation.getState().targetConfigError).toBe(invalidJsonError);
    expect(window.localStorage.getItem(markerKey)).toBe(queuedInvalid);
    await expectReloadedError(invalidJsonError);

    window.localStorage.setItem(markerKey, oldClear!);
    mockLocalStorageQuotaExceeded(markerKey);
    dispatchStorageEvent(markerKey, queuedInvalid);
    expect(window.sessionStorage.getItem(markerKey)).toBe(queuedInvalid);
    await expectReloadedError(invalidJsonError);
  });

  it.each([
    ['storage', 'localStorage'],
    ['broadcast', 'sessionStorage'],
  ] as const)(
    'restores a matched invalid %s event from %s when the config reconciler has yet to load',
    async (delivery, store) => {
      const deliver = mockMarkerDelivery(delivery);
      if (store === 'sessionStorage') {
        mockLocalStorageQuotaExceeded(markerKey);
      }
      const { invalid } = await correctSavedDraft(window[store]);
      const validation = await reloadValidationStore();
      expect(validation.getState().targetConfigError).toBeNull();

      deliver(invalid);

      expect(validation.getState().targetConfigError).toBe(invalidJsonError);
      expect(window[store].getItem(markerKey)).toBe(invalid);
      await expectReloadedError(invalidJsonError);
    },
  );

  it('blocks a queued broadcast until reload authenticates the local clear after a session fallback', async () => {
    const { deliver } = mockValidationBroadcast();
    const { invalid: matchedInvalid } = await correctSavedDraft();
    const validationWithoutReconciler = await reloadValidationStore();
    expect(validationWithoutReconciler.getState().targetConfigError).toBeNull();

    mockLocalStorageQuotaExceeded(markerKey);
    deliver(matchedInvalid);

    expect(validationWithoutReconciler.getState().targetConfigError).toBe(invalidJsonError);
    expect(window.sessionStorage.getItem(markerKey)).toBe(matchedInvalid);
    await expectReloadedError(null);
  });

  it.each([
    ['legacy malformed', 'invalid-json', invalidJsonError],
    ['legacy non-object', 'non-object-json', nonObjectError],
  ])(
    'keeps a queued %s marker blocked across clear:legacy and reload',
    async (_case, marker, error) => {
      const { config: tabConfig, validation: tabValidation } = await reloadConfigStores();
      importTarget(createCodingTarget('danger-full-access'), tabConfig);
      window.localStorage.setItem(markerKey, 'invalid-json');
      dispatchStorageEvent(markerKey, 'invalid-json');
      tabValidation.getState().clearTargetConfigValidation();
      const legacyClear = window.localStorage.getItem(markerKey);
      expect(legacyClear).toMatch(/^clear:legacy:[a-z0-9]+:[a-f0-9]{64}$/);

      dispatchStorageEvent(markerKey, marker);
      expect(tabValidation.getState().targetConfigError).toBe(error);
      expect(window.localStorage.getItem(markerKey)).toBe(marker);

      window.localStorage.setItem(markerKey, legacyClear!);
      dispatchStorageEvent(markerKey, legacyClear);

      expect(tabValidation.getState().targetConfigError).toBe(error);
      expect(window.localStorage.getItem(markerKey)).toBe(marker);
      await expectReloadedError(error);
    },
  );

  it('persists only a small validation marker for repeated malformed target edits', () => {
    const malformedSecret = '{"apiKey":"should-not-be-persisted",}';
    const config = useRedTeamConfig.getState().config;
    useRedTeamConfig.setState({
      config: {
        ...config,
        target: {
          id: 'openinterpreter',
          config: { sandbox_mode: 'danger-full-access', instructions: 'x'.repeat(2_000_000) },
        },
      },
    });
    const setItem = vi.spyOn(Storage.prototype, 'setItem');

    for (let edit = 0; edit < 2; edit++) {
      markInvalidJson(useRedTeamTargetConfigValidation, `${malformedSecret}${edit}`);
    }

    const persisted = window.localStorage.getItem('redTeamConfig');
    expect(persisted).not.toBeNull();
    expect(persisted).not.toContain('should-not-be-persisted');
    expect(JSON.parse(persisted!).state).not.toHaveProperty('targetConfigDraft');
    expect(JSON.parse(persisted!).state).not.toHaveProperty('targetConfigError');
    expect(window.localStorage.getItem(markerKey)).toMatch(invalidMarkerPattern);
    expect(setItem).toHaveBeenCalledTimes(2);
    for (const [key, value] of setItem.mock.calls) {
      expect(key).toBe(markerKey);
      expect(value).toMatch(invalidMarkerPattern);
      expect(value.length).toBeLessThan(128);
      expect(value).not.toContain('should-not-be-persisted');
    }
    expect(useRedTeamTargetConfigValidation.getState().targetConfigDraft).toBe(
      `${malformedSecret}1`,
    );
    expect(useRedTeamTargetConfigValidation.getState().targetConfigError).toBe(invalidJsonError);
  });

  it('falls back to session storage when the local validation marker cannot be written', async () => {
    blockLocalStorage();

    expect(() => {
      useRedTeamTargetConfigValidation.getState().setTargetConfigError(nonObjectError);
    }).not.toThrow();
    expect(window.sessionStorage.getItem(markerKey)).toMatch(nonObjectMarkerPattern);

    await expectReloadedError(nonObjectError);
  });

  it.each(['local', 'session'] as const)(
    'restores a valid fallback cookie when the %s marker is corrupt',
    async (storage) => {
      window.localStorage.removeItem(markerKey);
      window.sessionStorage.removeItem(markerKey);
      if (storage === 'local') {
        window.localStorage.setItem(markerKey, 'corrupt');
      } else {
        window.sessionStorage.setItem(markerKey, 'corrupt');
      }
      document.cookie = 'redTeamTargetConfigValidation=invalid-json; Path=/; SameSite=Lax';

      await expectReloadedError(invalidJsonError);
    },
  );

  it('does not rebroadcast a durable session marker when local storage and cookies are unavailable', async () => {
    const { sent } = mockValidationBroadcast();

    const { config: activeTabConfig, validation: activeTabValidation } = await reloadConfigStores();
    importTarget(createCodingTarget('danger-full-access', 'Unsafe target'), activeTabConfig);

    const setItem = mockLocalStorageQuotaExceeded(markerKey);
    const cookie = vi.spyOn(document, 'cookie', 'set').mockImplementation(() => {
      throw new DOMException('Cookie storage is unavailable.', 'SecurityError');
    });
    activeTabValidation.getState().setTargetConfigError(invalidJsonError);
    const sessionMarker = window.sessionStorage.getItem(markerKey);
    expect(sessionMarker).toMatch(invalidMarkerPattern);
    expect(sent).toContain(sessionMarker);
    sent.length = 0;

    activeTabValidation.getState().reassertTargetConfigValidation();
    activeTabConfig.getState().updateApplicationDefinition('purpose', 'An unrelated edit');

    expect(sent).toEqual([]);
    expect(window.sessionStorage.getItem(markerKey)).toBe(sessionMarker);
    expect(activeTabValidation.getState().targetConfigError).toBe(invalidJsonError);
    cookie.mockRestore();
    setItem.mockRestore();
  });

  it('broadcasts a validation marker to an already-open tab when local storage is full', async () => {
    const { sent, deliver } = mockValidationBroadcast();
    blockLocalStorage();

    const senderValidation = await reloadValidationStore();
    sent.length = 0;

    senderValidation.getState().setTargetConfigError(invalidJsonError);

    expect(window.sessionStorage.getItem(markerKey)).toMatch(invalidMarkerPattern);
    expect(sent).toEqual([expect.stringMatching(invalidMarkerPattern)]);

    senderValidation.setState({ targetConfigError: null });
    window.sessionStorage.removeItem(markerKey);
    deliver('invalid-json');
    expect(senderValidation.getState().targetConfigError).toBe(invalidJsonError);
    expect(window.sessionStorage.getItem(markerKey)).toBe('invalid-json');
    expect(sent).toEqual([expect.stringMatching(invalidMarkerPattern)]);

    const reloadedReceiverValidation = await reloadValidationStore();
    expect(reloadedReceiverValidation.getState().targetConfigError).toBe(invalidJsonError);

    deliver(null);
    deliver('{"apiKey":"should-not-be-accepted"}');
    deliver(`clear:1:${'0'.repeat(64)}`);
    expect(reloadedReceiverValidation.getState().targetConfigError).toBe(invalidJsonError);
  });

  it('does not derive durable reconciliation markers from target credentials', () => {
    mockLocalStorageQuotaExceeded(markerKey);
    const clearWithCredentials = (credential: string, sandboxMode = 'read-only') => {
      importTarget({
        id: 'openinterpreter',
        config: {
          sandbox_mode: sandboxMode,
          apiKey: credential,
          request: `POST /chat HTTP/1.1\nHost: example.test\nAuthorization: Bearer ${credential}\n\n{{prompt}}`,
          headers: {
            Authorization: `Bearer ${credential}`,
            'X-Custom-Secret': credential,
            Cookie: `session=${credential}`,
          },
          auth: { type: 'basic', username: credential, password: credential },
          signatureAuth: { privateKey: credential, password: credential },
          tls: { passphrase: credential, privateKey: credential },
          cli_env: { OPENAI_API_KEY: credential, SERVICE_PASSWORD: credential },
        },
      });
      const marker = window.sessionStorage.getItem(markerKey)!;
      expect(marker).toMatch(clearMarkerPattern);
      expect(document.cookie).toContain(marker);
      return marker;
    };

    const firstMarker = clearWithCredentials('candidate-a');
    const secondMarker = clearWithCredentials('candidate-b');
    const changedTargetMarker = clearWithCredentials('candidate-b', 'danger-full-access');

    expect(firstMarker.split(':').slice(2)).toEqual(secondMarker.split(':').slice(2));
    expect(secondMarker.split(':').slice(2)).not.toEqual(changedTargetMarker.split(':').slice(2));
    expect(firstMarker).not.toContain('candidate-a');
    expect(secondMarker).not.toContain('candidate-b');
  });

  it('keeps a new invalid draft blocked when quota prevents replacing an older clear marker', async () => {
    const { sent, deliver } = mockValidationBroadcast();

    const { config: tabConfig, validation: tabValidation } = await reloadConfigStores();
    importTarget(createCodingTarget('read-only'), tabConfig);
    const clearMarker = window.localStorage.getItem(markerKey);
    expect(clearMarker).toMatch(clearMarkerPattern);

    mockLocalStorageQuotaExceeded(markerKey);
    sent.length = 0;
    markInvalidJson(tabValidation, '{"sandbox_mode":"danger-full-access",}');

    expect(window.localStorage.getItem(markerKey)).toBe(clearMarker);
    expect(window.sessionStorage.getItem(markerKey)).toMatch(invalidMarkerPattern);
    expect(sent).toEqual([expect.stringMatching(invalidMarkerPattern)]);

    deliver('invalid-json');
    expectDraft(invalidJsonError, '{"sandbox_mode":"danger-full-access",}', tabValidation);
  });

  it('ignores a delayed invalid broadcast whose token has already been cleared', async () => {
    const { deliver } = mockValidationBroadcast();
    const {
      validation: tabValidation,
      invalid: oldInvalid,
      clear: clearMarker,
    } = await correctSavedDraft();
    expect(tabValidation.getState().targetConfigError).toBeNull();

    deliver(oldInvalid);

    expectDraft(null, null, tabValidation);
    expect(window.localStorage.getItem(markerKey)).toBe(clearMarker);
  });

  it('does not consume an invalid token when a stale clear no longer matches the persisted target', async () => {
    const { deliver } = mockValidationBroadcast();

    const { config: tabConfig, validation: tabValidation } = await openBlockedCodingTab();
    const oldInvalid = window.localStorage.getItem(markerKey);
    expect(oldInvalid).toMatch(invalidMarkerPattern);
    importTarget(createCodingTarget('read-only'), tabConfig);
    const staleClear = window.localStorage.getItem(markerKey);
    expect(staleClear).toMatch(clearMarkerPattern);
    const persistedConfig = JSON.parse(window.localStorage.getItem('redTeamConfig')!);
    persistedConfig.state.config.target.config.sandbox_mode = 'danger-full-access';
    window.localStorage.setItem('redTeamConfig', JSON.stringify(persistedConfig));

    deliver(oldInvalid);

    expect(tabValidation.getState().targetConfigError).toBe(invalidJsonError);
    expect(window.localStorage.getItem(markerKey)).toBe(oldInvalid);
    window.localStorage.setItem(markerKey, staleClear!);

    const reloadedValidation = await reloadValidationStore();
    expect(reloadedValidation.getState().targetConfigError).toBeNull();

    deliver(oldInvalid);

    expect(reloadedValidation.getState().targetConfigError).toBe(invalidJsonError);
    expect(window.localStorage.getItem(markerKey)).toBe(oldInvalid);

    const unsafePersistedConfig = JSON.parse(window.localStorage.getItem('redTeamConfig')!);
    unsafePersistedConfig.state.config.target.config = null;
    window.localStorage.setItem('redTeamConfig', JSON.stringify(unsafePersistedConfig));
    reloadedValidation.getState().clearTargetConfigValidation();
    expect(window.localStorage.getItem(markerKey)).toBeNull();

    deliver(oldInvalid);

    expect(reloadedValidation.getState().targetConfigError).toBe(invalidJsonError);
    expect(window.localStorage.getItem(markerKey)).toBe(oldInvalid);
  });

  it.each(['session', 'cookie'] as const)(
    'does not restore a stale local invalid marker when an authenticated %s clear consumed its token',
    async (fallback) => {
      importTarget(createFoundationProvider(0.3));
      markInvalidJson(useRedTeamTargetConfigValidation, '{"temperature":,}');
      const invalidMarker = window.localStorage.getItem(markerKey);
      expect(invalidMarker).toMatch(invalidMarkerPattern);
      const setItem = mockLocalStorageQuotaExceeded(markerKey);
      useRedTeamTargetConfigValidation.getState().clearTargetConfigValidation();
      expect(window.localStorage.getItem(markerKey)).toBe(invalidMarker);
      const fallbackClear = window.sessionStorage.getItem(markerKey);
      expect(fallbackClear).toMatch(clearMarkerPattern);
      expect(fallbackClear?.split(':')[1]).toBe(invalidMarker?.split(':')[1]);
      setItem.mockRestore();
      if (fallback === 'cookie') {
        window.sessionStorage.removeItem(markerKey);
      }

      await expectReloadedError(null);
    },
  );

  it.each([
    ['newer session invalid', 'session-invalid'],
    ['newer cookie invalid', 'cookie-invalid'],
    ['mismatched fallback clear token', 'mismatched-clear'],
    ['mismatched fallback clear fingerprint', 'mismatched-fingerprint'],
    ['legacy local invalid', 'legacy-invalid'],
  ] as const)(
    'keeps a %s blocked when local storage still contains an older invalid marker',
    async (_case, interference) => {
      importTarget(createFoundationProvider(0.3));
      markInvalidJson(useRedTeamTargetConfigValidation, '{"temperature":,}');
      const oldInvalid = window.localStorage.getItem(markerKey);
      const setItem = mockLocalStorageQuotaExceeded(markerKey);
      useRedTeamTargetConfigValidation.getState().clearTargetConfigValidation();
      setItem.mockRestore();
      const fallbackClear = window.sessionStorage.getItem(markerKey)!;
      expect(fallbackClear).toMatch(clearMarkerPattern);
      const newerInvalid = 'invalid-json:newer-tab-token';
      let expectedLocalInvalid = oldInvalid;
      if (interference === 'session-invalid') {
        window.sessionStorage.setItem(markerKey, newerInvalid);
      } else if (interference === 'cookie-invalid') {
        document.cookie = `redTeamTargetConfigValidation=${newerInvalid}; Path=/; SameSite=Lax`;
      } else if (interference === 'mismatched-clear') {
        window.sessionStorage.setItem(
          markerKey,
          fallbackClear.replace(/^clear:[a-z0-9-]+:/, 'clear:other-tab-token:'),
        );
        document.cookie = `redTeamTargetConfigValidation=${fallbackClear.replace(/^clear:[a-z0-9-]+:/, 'clear:other-tab-token:')}; Path=/; SameSite=Lax`;
      } else if (interference === 'mismatched-fingerprint') {
        const corruptedClear = `${fallbackClear.slice(0, -1)}${fallbackClear.endsWith('0') ? '1' : '0'}`;
        window.sessionStorage.setItem(markerKey, corruptedClear);
        document.cookie = `redTeamTargetConfigValidation=${corruptedClear}; Path=/; SameSite=Lax`;
      } else {
        expectedLocalInvalid = 'invalid-json';
        window.localStorage.setItem(markerKey, expectedLocalInvalid);
        const legacyClear = fallbackClear.replace(/^clear:[a-z0-9-]+:/, 'clear:legacy:');
        window.sessionStorage.setItem(markerKey, legacyClear);
        document.cookie = `redTeamTargetConfigValidation=${legacyClear}; Path=/; SameSite=Lax`;
      }

      const reloadedValidation = await reloadValidationStore();

      expect(window.localStorage.getItem(markerKey)).toBe(expectedLocalInvalid);
      expect(reloadedValidation.getState().targetConfigError).toBe(invalidJsonError);
    },
  );

  it.each(['storage', 'broadcast'] as const)(
    'does not clear a newer quota-fallback draft on a queued older invalid %s event',
    async (delivery) => {
      const deliver = mockMarkerDelivery(delivery);
      const { config: tabConfig, validation: tabValidation } = await reloadConfigStores();
      importTarget(createFoundationProvider(0.3), tabConfig);
      markInvalidJson(tabValidation, '{"temperature":,}');
      const olderInvalid = window.localStorage.getItem(markerKey);
      expect(olderInvalid).toMatch(invalidMarkerPattern);
      tabValidation.getState().clearTargetConfigValidation();
      const olderClear = window.localStorage.getItem(markerKey);
      expect(olderClear).toMatch(clearMarkerPattern);
      mockLocalStorageQuotaExceeded(markerKey);
      markInvalidJson(tabValidation, '{"temperature":"newer",}');
      const newerInvalid = window.sessionStorage.getItem(markerKey);
      expect(newerInvalid).toMatch(invalidMarkerPattern);
      expect(newerInvalid).not.toBe(olderInvalid);
      expect(window.localStorage.getItem(markerKey)).toBe(olderClear);

      deliver(olderInvalid);

      expectDraft(invalidJsonError, '{"temperature":"newer",}', tabValidation);
      expect(window.sessionStorage.getItem(markerKey)).toBe(newerInvalid);
      await expectReloadedError(invalidJsonError);
    },
  );

  it('preserves a target configuration error when the provider type changes', () => {
    useRedTeamConfig.setState({ providerType: 'openinterpreter' });
    useRedTeamTargetConfigValidation.getState().setTargetConfigError(invalidJsonError);

    useRedTeamConfig.getState().setProviderType('openinterpreter');
    expect(useRedTeamTargetConfigValidation.getState().targetConfigError).toBe(invalidJsonError);

    useRedTeamConfig.getState().setProviderType('openai');
    expect(useRedTeamTargetConfigValidation.getState().targetConfigError).toBe(invalidJsonError);
  });

  describe('updatePlugins', () => {
    it('keeps overrides for the selected plugin while applying edits and replacing the selection', () => {
      const { updatePlugins } = useRedTeamConfig.getState();
      updatePlugins([
        { id: 'bfla', numTests: 3, config: { targetSystems: ['unrelated'] } },
        { id: 'bola', numTests: 10, config: { targetSystems: ['billing'], severity: 'high' } },
      ]);

      updatePlugins(['harmful:hate', { id: 'bola', config: { targetSystems: ['accounts'] } }]);

      expect(useRedTeamConfig.getState().config.plugins).toEqual([
        'harmful:hate',
        { id: 'bola', numTests: 10, config: { targetSystems: ['accounts'], severity: 'high' } },
      ]);
    });

    it('avoids notifying subscribers when an editor update merges back to the current plugins', () => {
      const { updatePlugins } = useRedTeamConfig.getState();
      updatePlugins([{ id: 'bola', numTests: 5, config: { targetSystems: ['billing'] } }]);
      const onChange = vi.fn();
      const unsubscribe = useRedTeamConfig.subscribe(onChange);
      try {
        updatePlugins([{ id: 'bola', config: { targetSystems: ['billing'] } }]);
        expect(onChange).not.toHaveBeenCalled();
      } finally {
        unsubscribe();
      }
    });
  });

  describe('setFullConfig', () => {
    const localTypes = [
      { type: 'vllm', apiBaseUrl: 'http://localhost:8000/v1' },
      { type: 'llamafile', apiBaseUrl: 'http://localhost:8080/v1' },
      { type: 'text-generation-webui', apiBaseUrl: 'http://localhost:5000/v1' },
    ] as const;

    it.each(localTypes)(
      'normalizes an incomplete $type import before persistence, without editor events',
      async ({ type, apiBaseUrl }) => {
        const imported = {
          ...useRedTeamConfig.getState().config,
          target: { id: 'openai:chat:gpt-4o', label: 'Imported local target', config: { type } },
        };
        useRedTeamConfig.getState().setFullConfig(imported);
        const target = {
          ...imported.target,
          config: { type, apiBaseUrl, apiKeyRequired: false, useDefaultApiKey: false },
        };
        expect(useRedTeamConfig.getState().config.target).toEqual(target);
        expect(useRedTeamConfig.getState().providerType).toBe(type);
        expect(imported.target.config).toEqual({ type });
        expect(useRedTeamTargetConfigValidation.getState().targetConfigError).toBeNull();
        expect(readStoredConfig().target).toEqual(target);
        const { config } = await reloadConfigStores();
        expect(config.getState().config.target).toEqual(target);
      },
    );

    it.each([
      ['vllm', 'false', 'false'],
      ['llamafile', '{{ env.KEY_SELECTOR }}', '{{ env.KEY_SELECTOR }}'],
      ['text-generation-webui', null, false],
      ['vllm', 0, false],
      ['llamafile', {}, false],
      ['text-generation-webui', [], false],
    ] as const)(
      'isolates the %s key selector %j through import, reload and runtime',
      async (type, value, stored) => {
        const target = {
          id: 'openai:chat:local-policy-model',
          env: { KEY_SELECTOR: 'false', LOCAL_KEY: 'local-test-key', VISIBLE: 'ordinary' },
          config: {
            type,
            useDefaultApiKey: value,
            temperature: 0.2,
            apiBaseUrl: 'https://local.example.test/tenant/v1',
            apiKey: '{{ env.LOCAL_KEY }}',
            model: 'tenant/served-model',
          },
        };
        const original = structuredClone(target);
        const expected = {
          ...original,
          config: { ...original.config, apiKeyRequired: false, useDefaultApiKey: stored },
        };
        const runtimeTarget = {
          ...expected,
          config: { ...expected.config, useDefaultApiKey: false },
        };

        importTarget(target as unknown as Config['target']);
        expect(getRuntimeRedteamConfig(useRedTeamConfig.getState().config).targets).toEqual([
          runtimeTarget,
        ]);
        expect(useRedTeamConfig.getState().config.target).toEqual(expected);
        const draft = {
          ...expected,
          env: {
            VISIBLE: 'ordinary',
            KEY_SELECTOR: '[Re-enter credential]',
            LOCAL_KEY: '[Re-enter credential]',
          },
        };
        expect(readStoredConfig().target).toEqual(draft);
        const { config } = await reloadConfigStores();
        expect(config.getState().config.target).toEqual(draft);
        expect(getDraftCredentialError(config.getState().config)).toMatch(/Load Config/);
        expect(getRuntimeRedteamConfig(config.getState().config).targets).toEqual([
          { ...draft, config: { ...draft.config, useDefaultApiKey: false } },
        ]);
        expect(target).toEqual(original);
      },
    );

    it.each([false, true])(
      'preserves explicit settings with useDefaultApiKey set to %s',
      (useDefaultApiKey) => {
        const target = {
          id: 'openai:chat:tenant/private-model:Q4_K_M',
          label: 'Explicit local target',
          config: {
            type: 'vllm' as const,
            apiBaseUrl: 'https://custom.example.test/tenant/v1',
            apiHost: 'preferred.example.test',
            apiKey: 'synthetic-inline-key',
            apiKeyEnvar: 'LOCAL_MODEL_KEY',
            apiKeyRequired: true,
            useDefaultApiKey,
            model: 'explicit-served-model',
            stop: ['<end>'],
            passthrough: { chat_template_kwargs: { enable_thinking: false } },
          },
        };
        const expected = structuredClone(target);
        importTarget(target);
        expect(useRedTeamConfig.getState().config.target).toEqual(expected);
        expect(getRuntimeRedteamConfig(useRedTeamConfig.getState().config).targets).toEqual([
          expected,
        ]);
      },
    );

    it.each([
      ['openai:chat:gpt-4o', {}, 'openai'],
      [
        'openai:chat',
        { model: 'served-model', apiBaseUrl: 'https://untyped.example.test/v1' },
        'custom',
      ],
      ['openai:chatkit:workflow', { type: 'vllm' }, 'openai'],
      ['openai:responses', { type: 'vllm' }, 'openai'],
      ['ollama:served-model', { type: 'vllm' }, 'ollama'],
    ] as const)(
      'imports %s into its editor without adding local model defaults',
      (id, config, type) => {
        const target = { id, config };
        importTarget(target);
        const state = useRedTeamConfig.getState();
        expect(state.providerType).toBe(type);
        expect(state.config.target).toEqual(target);
        expect(getRuntimeRedteamConfig(state.config).targets).toEqual([target]);
      },
    );

    it('replaces the current wizard config when importing a saved config', () => {
      const imported: Config = {
        description: 'Billing assistant',
        prompts: ['{{prompt}}'],
        target: { id: 'openai:chat', config: { model: 'gpt-4o' } },
        plugins: ['bola'],
        strategies: ['basic'],
        purpose: 'Resolve billing issues',
        entities: ['Customer'],
        numTests: 50,
        maxConcurrency: 10,
        applicationDefinition: { industry: 'finance' },
      };
      useRedTeamConfig.getState().setFullConfig(imported);
      expect(useRedTeamConfig.getState().config).toEqual(imported);
      expect(useRedTeamConfig.getState().providerType).toBe('openai');
    });
  });
});
