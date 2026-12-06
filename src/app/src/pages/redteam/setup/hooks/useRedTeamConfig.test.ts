import {
  createQuotaExceededSetItem,
  createTargetOverwriteSetItem,
  mockBrowserProperty,
  mockLocalStorageQuotaExceeded,
  restoreBrowserMocks,
} from '@app/tests/browserMocks';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getRuntimeRedteamConfig } from '../utils/yamlHelpers';
import { useRedTeamConfig } from './useRedTeamConfig';
import {
  getCurrentTargetConfigInvalidMarker,
  useRedTeamTargetConfigValidation,
} from './useRedTeamTargetConfigValidation';

import type { Config } from '../types';

const clearMarkerPattern = /^clear:[a-z0-9-]+:[a-z0-9]+:[a-f0-9]{64}$/;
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

function markInvalidJson(validation: typeof useRedTeamTargetConfigValidation, draft: string) {
  validation.getState().setTargetConfigDraft(draft);
  validation.getState().setTargetConfigError(invalidJsonError);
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

const createLabeledFoundationProvider = (id: string, label: string, temperature: number) => ({
  id,
  label,
  config: { temperature },
});

const createInvalidTargetDraft = () => ({
  targetConfigError: 'Invalid JSON configuration',
  targetConfigDraft: '{"sandbox_mode":"read-only",}',
});

const createPrivateTargetConfig = () => ({
  sandbox_mode: 'read-only',
  apiKey: 'should-not-be-broadcast',
});

describe('useRedTeamConfig', () => {
  beforeEach(() => {
    useRedTeamConfig.setState(useRedTeamConfig.getInitialState());
    useRedTeamTargetConfigValidation.setState(useRedTeamTargetConfigValidation.getInitialState());
    useRedTeamTargetConfigValidation.getState().clearTargetConfigValidation();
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
    expect(useRedTeamTargetConfigValidation.getState().targetConfigError).toBeNull();
    expect(useRedTeamTargetConfigValidation.getState().targetConfigDraft).toBeNull();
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
    importTarget({
      id: 'openinterpreter',
      label: 'Imported coding target',
      config: invalidConfig as unknown as Config['target']['config'],
    });

    expect(useRedTeamTargetConfigValidation.getState().targetConfigError).toBe(nonObjectError);
    expect(useRedTeamTargetConfigValidation.getState().targetConfigDraft).toBe(draft);
    expect(window.localStorage.getItem(markerKey)).toMatch(nonObjectMarkerPattern);
  });

  it('blocks an imported non-object foundation target before its config persist can fail', async () => {
    importTarget(createFoundationProvider(0.3));
    const persisted = window.localStorage.getItem('redTeamConfig');
    const clearMarker = window.localStorage.getItem(markerKey);
    const setItem = mockLocalStorageQuotaExceeded('redTeamConfig');

    expect(() =>
      importTarget({
        id: 'openai:gpt-5',
        label: 'Imported foundation target',
        config: [] as unknown as Config['target']['config'],
      }),
    ).toThrow('The quota has been exceeded.');

    expect(useRedTeamConfig.getState().config.target.config).toEqual([]);
    expect(window.localStorage.getItem('redTeamConfig')).toBe(persisted);
    expect(useRedTeamTargetConfigValidation.getState().targetConfigError).toBe(nonObjectError);
    expect(useRedTeamTargetConfigValidation.getState().targetConfigDraft).toBe('[]');
    const invalidMarker = window.localStorage.getItem(markerKey);
    expect(invalidMarker).toMatch(nonObjectMarkerPattern);
    expect(invalidMarker).not.toBe(clearMarker);
    setItem.mockRestore();

    const reloadedValidation = await reloadValidationStore();
    expect(reloadedValidation.getState().targetConfigError).toBe(nonObjectError);
  });

  it('rotates the durable marker for repeated non-object target imports', () => {
    importTarget({
      id: 'openai:gpt-5',
      label: 'Foundation target',
      config: [] as unknown as Config['target']['config'],
    });
    const firstMarker = window.localStorage.getItem(markerKey);
    expect(firstMarker).toMatch(nonObjectMarkerPattern);

    importMalformedConfig('openai:gpt-5');

    expect(useRedTeamTargetConfigValidation.getState().targetConfigError).toBe(nonObjectError);
    expect(useRedTeamTargetConfigValidation.getState().targetConfigDraft).toBe('null');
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
    expect(useRedTeamTargetConfigValidation.getState()).toMatchObject({
      targetConfigError: nonObjectError,
      targetConfigDraft: '[]',
    });
    expect(window.localStorage.getItem(markerKey)).toBe(marker);
  });

  it('only clears a blocked target after a valid full import successfully persists', () => {
    importTarget({
      id: 'openai:gpt-5',
      label: 'Foundation target',
      config: [] as unknown as Config['target']['config'],
    });
    const persisted = window.localStorage.getItem('redTeamConfig');
    const invalidMarker = window.localStorage.getItem(markerKey);
    const setItem = mockLocalStorageQuotaExceeded('redTeamConfig');

    expect(() =>
      importTarget({
        id: 'openai:gpt-5',
        label: 'Valid foundation target',
        config: { temperature: 0.3 },
      }),
    ).toThrow('The quota has been exceeded.');
    expect(window.localStorage.getItem('redTeamConfig')).toBe(persisted);
    expect(useRedTeamTargetConfigValidation.getState().targetConfigError).toBe(nonObjectError);
    expect(useRedTeamTargetConfigValidation.getState().targetConfigDraft).toBe('[]');
    expect(window.localStorage.getItem(markerKey)).toBe(invalidMarker);
    setItem.mockRestore();

    importTarget(createFoundationProvider(0.4));

    expect(readStoredConfig().target.config).toEqual({ temperature: 0.4 });
    expect(useRedTeamTargetConfigValidation.getState().targetConfigError).toBeNull();
    expect(useRedTeamTargetConfigValidation.getState().targetConfigDraft).toBeNull();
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

    expect(() =>
      importTarget({
        id: 'openinterpreter',
        label: 'Imported coding target',
        config: { sandbox_mode: 'danger-full-access' },
      }),
    ).toThrow('The quota has been exceeded.');
    expect(window.localStorage.getItem('redTeamConfig')).toBe(persisted);
    expect(useRedTeamTargetConfigValidation.getState().targetConfigError).toBe(invalidJsonError);
    expect(useRedTeamTargetConfigValidation.getState().targetConfigDraft).toBe(
      JSON.stringify({ sandbox_mode: 'danger-full-access' }, null, 2),
    );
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
    importTarget({
      id: 'openai:gpt-5',
      label: 'Persisted target',
      config: { temperature: 0.2 },
    });
    useRedTeamTargetConfigValidation.getState().replaceTargetConfigValidation(nonObjectError, '[]');
    const setItem = mockLocalStorageQuotaExceeded('redTeamConfig');

    expect(() =>
      importTarget({
        id: 'openai:gpt-5',
        label: 'Imported target',
        config: { temperature: 0.3 },
      }),
    ).toThrow('The quota has been exceeded.');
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
      importTarget({
        id,
        label: 'Imported URL target',
        config: null as unknown as Config['target']['config'],
      });

      replaceTargetConfig(targetConfig);

      expect(useRedTeamTargetConfigValidation.getState().targetConfigError).toBeNull();
      expect(useRedTeamConfig.getState().config.target.config).toEqual(targetConfig);
    },
  );

  it('clears an imported non-object foundation target only after a valid structured replacement persists', () => {
    importMalformedConfig('openai:gpt-5');

    expect(useRedTeamTargetConfigValidation.getState().targetConfigError).toBe(nonObjectError);
    expect(useRedTeamTargetConfigValidation.getState().targetConfigDraft).toBe('null');
    const invalidMarker = window.localStorage.getItem(markerKey);
    expect(invalidMarker).toMatch(nonObjectMarkerPattern);

    useRedTeamConfig.getState().updateConfig('description', 'Unrelated edit');
    replaceTargetConfig(null as unknown as Config['target']['config']);

    expect(useRedTeamTargetConfigValidation.getState().targetConfigError).toBe(nonObjectError);
    expect(window.localStorage.getItem(markerKey)).toBe(invalidMarker);

    replaceTargetConfig({ temperature: 0.4 });

    expect(useRedTeamConfig.getState().config.target.config).toEqual({ temperature: 0.4 });
    expect(readStoredConfig().target.config).toEqual({ temperature: 0.4 });
    expect(useRedTeamTargetConfigValidation.getState().targetConfigError).toBeNull();
    expect(useRedTeamTargetConfigValidation.getState().targetConfigDraft).toBeNull();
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
    expect(useRedTeamTargetConfigValidation.getState()).toMatchObject({
      targetConfigError: nonObjectError,
      targetConfigDraft: 'null',
    });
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
      expect(useRedTeamTargetConfigValidation.getState().targetConfigError).toBeNull();
      expect(useRedTeamTargetConfigValidation.getState().targetConfigDraft).toBeNull();
      expect(window.localStorage.getItem(markerKey)).toMatch(clearMarkerPattern);
    },
  );

  it('clears a failed non-object full import when a later structured target replacement successfully persists', () => {
    importTarget(createFoundationProvider(0.3));
    const setItem = mockLocalStorageQuotaExceeded('redTeamConfig');
    expect(() =>
      importTarget({
        id: 'openai:gpt-5',
        label: 'Invalid foundation target',
        config: [] as unknown as Config['target']['config'],
      }),
    ).toThrow('The quota has been exceeded.');
    expect(useRedTeamConfig.getState().config.target.config).toEqual([]);
    expect(useRedTeamTargetConfigValidation.getState().targetConfigError).toBe(nonObjectError);
    expect(useRedTeamTargetConfigValidation.getState().targetConfigDraft).toBe('[]');
    setItem.mockRestore();

    replaceTargetConfig({ temperature: 0.4 });

    expect(readStoredConfig().target.config).toEqual({ temperature: 0.4 });
    expect(useRedTeamTargetConfigValidation.getState().targetConfigError).toBeNull();
    expect(useRedTeamTargetConfigValidation.getState().targetConfigDraft).toBeNull();
    expect(window.localStorage.getItem(markerKey)).toMatch(clearMarkerPattern);
  });

  it.each([
    ['newer raw draft', 'draft'],
    ['cross-tab persisted target', 'persisted-target'],
    ['cross-tab invalid marker during persist', 'marker'],
  ] as const)(
    'does not clear a %s when an unrelated update persists a corrected in-memory target',
    (_case, interference) => {
      importMalformedConfig('openai:gpt-5');
      const originalSetItem = Storage.prototype.setItem;
      const quotaSetItem = mockLocalStorageQuotaExceeded('redTeamConfig');
      expect(() => replaceTargetConfig({ temperature: 0.3 })).toThrow(
        'The quota has been exceeded.',
      );
      quotaSetItem.mockRestore();

      if (interference === 'draft') {
        useRedTeamTargetConfigValidation.getState().setTargetConfigDraft('[]');
      }
      if (interference === 'persisted-target') {
        const persistedConfig = JSON.parse(window.localStorage.getItem('redTeamConfig')!);
        persistedConfig.state.config.target.config = { temperature: 0.9 };
        window.localStorage.setItem('redTeamConfig', JSON.stringify(persistedConfig));
      }
      const expectedDraft = interference === 'draft' ? '[]' : 'null';
      let expectedMarker = window.localStorage.getItem(markerKey);
      const racingSetItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
        this: Storage,
        key: string,
        value: string,
      ) {
        const result = originalSetItem.call(this, key, value);
        if (interference === 'marker' && this === window.localStorage && key === 'redTeamConfig') {
          useRedTeamTargetConfigValidation.getState().setTargetConfigDraft('["other-tab"]');
          useRedTeamTargetConfigValidation.getState().setTargetConfigDraft('null');
          expectedMarker = window.localStorage.getItem(markerKey);
        }
        return result;
      });
      useRedTeamConfig.getState().updateConfig('description', 'retry after freeing storage');
      racingSetItem.mockRestore();

      const durableConfig = readStoredConfig();
      expect(durableConfig.description).toBe('retry after freeing storage');
      expect(durableConfig.target.config).toEqual({ temperature: 0.3 });
      expect(useRedTeamTargetConfigValidation.getState().targetConfigError).toBe(nonObjectError);
      expect(useRedTeamTargetConfigValidation.getState().targetConfigDraft).toBe(expectedDraft);
      expect(window.localStorage.getItem(markerKey)).toBe(expectedMarker);
    },
  );

  function blockCodingTarget() {
    importTarget(createCodingTarget('danger-full-access'));
    markInvalidJson(useRedTeamTargetConfigValidation, '{"sandbox_mode":"read-only",}');
  }

  it.each(['valid full import', 'reset'] as const)(
    'does not clear a newer invalid marker that arrives while a %s persists',
    async (update) => {
      useRedTeamConfig.getState().setFullConfig({
        ...useRedTeamConfig.getState().config,
        target: createLabeledFoundationProvider('openai:gpt-5', 'Foundation target', 0.3),
      });
      useRedTeamTargetConfigValidation.getState().setTargetConfigDraft('[]');
      useRedTeamTargetConfigValidation
        .getState()
        .setTargetConfigError('Configuration must be a JSON object');
      const originalMarker = window.localStorage.getItem('redTeamTargetConfigValidation');
      let newerMarker: string | null = null;
      const originalSetItem = Storage.prototype.setItem;
      const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
        this: Storage,
        key: string,
        value: string,
      ) {
        const result = originalSetItem.call(this, key, value);
        if (this === window.localStorage && key === 'redTeamConfig') {
          useRedTeamTargetConfigValidation.getState().setTargetConfigDraft('["other-tab"]');
          useRedTeamTargetConfigValidation.getState().setTargetConfigDraft('[]');
          newerMarker = window.localStorage.getItem('redTeamTargetConfigValidation');
        }
        return result;
      });
      try {
        if (update === 'valid full import') {
          useRedTeamConfig.getState().setFullConfig({
            ...useRedTeamConfig.getState().config,
            target: createLabeledFoundationProvider('openai:gpt-5', 'Valid foundation target', 0.4),
          });
        } else {
          useRedTeamConfig.getState().resetConfig();
        }
      } finally {
        setItem.mockRestore();
      }

      expect(newerMarker).toMatch(/^non-object-json:[a-z0-9-]+$/);
      expect(newerMarker).not.toBe(originalMarker);
      expect(useRedTeamTargetConfigValidation.getState().targetConfigError).toBe(
        'Configuration must be a JSON object',
      );
      expect(useRedTeamTargetConfigValidation.getState().targetConfigDraft).toBe('[]');
      expect(window.localStorage.getItem('redTeamTargetConfigValidation')).toBe(newerMarker);
      vi.resetModules();
      const { useRedTeamTargetConfigValidation: reloadedValidation } = await import(
        './useRedTeamTargetConfigValidation'
      );
      expect(reloadedValidation.getState().targetConfigError).toBe(
        'Configuration must be a JSON object',
      );
    },
  );

  it('does not clear a newer invalid marker that arrives while a target-config clear reconciles', async () => {
    vi.resetModules();
    const { useRedTeamConfig: tabConfig } = await import('./useRedTeamConfig');
    const { useRedTeamTargetConfigValidation: tabValidation } = await import(
      './useRedTeamTargetConfigValidation'
    );
    tabConfig.getState().setFullConfig({
      ...tabConfig.getState().config,
      target: createLabeledFoundationProvider('openai:gpt-5', 'Foundation target', 0.3),
    });
    tabValidation.getState().setTargetConfigDraft('{"temperature":,}');
    tabValidation.getState().setTargetConfigError('Invalid JSON configuration');
    tabValidation.getState().clearTargetConfigValidation();
    const clearMarker = window.localStorage.getItem('redTeamTargetConfigValidation');
    expect(clearMarker).toMatch(/^clear:[a-z0-9-]+:[a-z0-9]+:[a-f0-9]{64}$/);
    tabValidation.setState({
      targetConfigError: 'Invalid JSON configuration',
      targetConfigDraft: '{"temperature":,}',
    });
    const originalGetItem = Storage.prototype.getItem;
    let newerMarker: string | null = null;
    let configReads = 0;
    const getItem = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (
      this: Storage,
      key: string,
    ) {
      const result = originalGetItem.call(this, key);
      if (this === window.localStorage && key === 'redTeamConfig' && ++configReads === 2) {
        tabValidation.getState().setTargetConfigDraft('{"temperature":"other-tab",}');
        tabValidation.getState().setTargetConfigDraft('{"temperature":,}');
        newerMarker = window.localStorage.getItem('redTeamTargetConfigValidation');
      }
      return result;
    });
    try {
      dispatchStorageEvent('redTeamTargetConfigValidation', clearMarker);
    } finally {
      getItem.mockRestore();
    }

    expect(newerMarker).toMatch(/^invalid-json:[a-z0-9-]+$/);
    expect(tabValidation.getState().targetConfigError).toBe('Invalid JSON configuration');
    expect(tabValidation.getState().targetConfigDraft).toBe('{"temperature":,}');
    expect(window.localStorage.getItem('redTeamTargetConfigValidation')).toBe(newerMarker);
    vi.resetModules();
    const { useRedTeamTargetConfigValidation: reloadedValidation } = await import(
      './useRedTeamTargetConfigValidation'
    );
    expect(reloadedValidation.getState().targetConfigError).toBe('Invalid JSON configuration');
  });

  it.each(['valid full import', 'reset'] as const)(
    'does not authenticate an overwritten persisted target when a %s races with an invalid draft',
    (update) => {
      const staleTarget = createCodingTarget('danger-full-access');
      useRedTeamConfig.getState().setFullConfig({
        ...useRedTeamConfig.getState().config,
        target: staleTarget,
      });
      useRedTeamTargetConfigValidation
        .getState()
        .setTargetConfigDraft('{"sandbox_mode":"read-only",}');
      useRedTeamTargetConfigValidation
        .getState()
        .setTargetConfigError('Invalid JSON configuration');
      const invalidMarker = window.localStorage.getItem('redTeamTargetConfigValidation');
      const originalSetItem = Storage.prototype.setItem;
      const overwrite = createTargetOverwriteSetItem(originalSetItem, staleTarget);
      const setItem = vi
        .spyOn(Storage.prototype, 'setItem')
        .mockImplementation(overwrite.implementation);
      try {
        if (update === 'valid full import') {
          useRedTeamConfig.getState().setFullConfig({
            ...useRedTeamConfig.getState().config,
            target: {
              ...staleTarget,
              config: { sandbox_mode: 'read-only' },
            },
          });
        } else {
          useRedTeamConfig.getState().resetConfig();
        }
      } finally {
        setItem.mockRestore();
      }

      expect(overwrite.state.raced).toBe(true);
      expect(
        JSON.parse(window.localStorage.getItem('redTeamConfig')!).state.config.target.config,
      ).toEqual({ sandbox_mode: 'danger-full-access' });
      expect(useRedTeamTargetConfigValidation.getState().targetConfigError).toBe(
        'Invalid JSON configuration',
      );
      expect(useRedTeamTargetConfigValidation.getState().targetConfigDraft).toBe(
        '{"sandbox_mode":"read-only",}',
      );
      expect(window.localStorage.getItem('redTeamTargetConfigValidation')).toBe(invalidMarker);
    },
  );

  it.each([
    'structured target update',
    'description recovery update',
    'plugins recovery update',
    'application-definition recovery update',
    'provider-type recovery update',
  ] as const)('does not authenticate an overwritten persisted target during a %s', (update) => {
    useRedTeamConfig.getState().setFullConfig({
      ...useRedTeamConfig.getState().config,
      target: {
        id: 'openai:gpt-5',
        label: 'Foundation target',
        config: null as unknown as Config['target']['config'],
      },
    });
    const originalSetItem = Storage.prototype.setItem;
    if (update !== 'structured target update') {
      const quotaSetItem = vi
        .spyOn(Storage.prototype, 'setItem')
        .mockImplementation(createQuotaExceededSetItem(originalSetItem, 'redTeamConfig'));
      try {
        expect(() =>
          useRedTeamConfig.getState().updateConfig('target', {
            ...useRedTeamConfig.getState().config.target,
            config: { temperature: 0.3 },
          }),
        ).toThrow('The quota has been exceeded.');
      } finally {
        quotaSetItem.mockRestore();
      }
    }
    const invalidMarker = window.localStorage.getItem('redTeamTargetConfigValidation');
    let raced = false;
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key: string,
      value: string,
    ) {
      const result = originalSetItem.call(this, key, value);
      if (!raced && this === window.localStorage && key === 'redTeamConfig') {
        raced = true;
        const overwrittenConfig = JSON.parse(value);
        overwrittenConfig.state.config.target = createCodingTarget(
          'danger-full-access',
          'Stale coding target',
        );
        originalSetItem.call(this, key, JSON.stringify(overwrittenConfig));
      }
      return result;
    });
    try {
      if (update === 'structured target update') {
        useRedTeamConfig.getState().updateConfig('target', {
          ...useRedTeamConfig.getState().config.target,
          config: { temperature: 0.4 },
        });
      } else if (update === 'description recovery update') {
        useRedTeamConfig.getState().updateConfig('description', 'retry after freeing storage');
      } else if (update === 'plugins recovery update') {
        useRedTeamConfig.getState().updatePlugins(['harmful:privacy']);
      } else if (update === 'application-definition recovery update') {
        useRedTeamConfig
          .getState()
          .updateApplicationDefinition('purpose', 'retry after freeing storage');
      } else {
        useRedTeamConfig.getState().setProviderType('openai');
      }
    } finally {
      setItem.mockRestore();
    }

    expect(raced).toBe(true);
    expect(
      JSON.parse(window.localStorage.getItem('redTeamConfig')!).state.config.target.config,
    ).toEqual({ sandbox_mode: 'danger-full-access' });
    expect(useRedTeamTargetConfigValidation.getState().targetConfigError).toBe(
      'Configuration must be a JSON object',
    );
    expect(useRedTeamTargetConfigValidation.getState().targetConfigDraft).toBe('null');
    expect(window.localStorage.getItem('redTeamTargetConfigValidation')).toBe(invalidMarker);
  });

  it.each(['storage', 'broadcast'] as const)(
    'does not authenticate an overwritten persisted target while a %s clear reconciles',
    async (delivery) => {
      const peers = new Set<MockBroadcastChannel>();
      class MockBroadcastChannel {
        readonly name: string;
        readonly listeners = new Set<(event: MessageEvent<unknown>) => void>();

        constructor(name: string) {
          this.name = name;
          peers.add(this);
        }
        addEventListener(_type: 'message', listener: (event: MessageEvent<unknown>) => void) {
          this.listeners.add(listener);
        }
        postMessage(data: unknown) {
          for (const peer of peers) {
            if (peer !== this && peer.name === this.name) {
              for (const listener of peer.listeners) {
                listener({ data } as MessageEvent<unknown>);
              }
            }
          }
        }
        close() {
          peers.delete(this);
        }
      }
      mockBrowserProperty(
        globalThis,
        'BroadcastChannel',
        MockBroadcastChannel as unknown as typeof BroadcastChannel,
      );

      try {
        vi.resetModules();
        const { useRedTeamConfig: tabConfig } = await import('./useRedTeamConfig');
        const { useRedTeamTargetConfigValidation: tabValidation } = await import(
          './useRedTeamTargetConfigValidation'
        );
        const staleTarget = createCodingTarget('danger-full-access');
        const correctedTarget = {
          ...staleTarget,
          config: { sandbox_mode: 'read-only' },
        };
        tabConfig.getState().setFullConfig({
          ...tabConfig.getState().config,
          target: staleTarget,
        });
        tabValidation.getState().setTargetConfigDraft('{"sandbox_mode":"read-only",}');
        tabValidation.getState().setTargetConfigError('Invalid JSON configuration');
        const persistedConfig = JSON.parse(window.localStorage.getItem('redTeamConfig')!);
        persistedConfig.state.config.target = correctedTarget;
        window.localStorage.setItem('redTeamConfig', JSON.stringify(persistedConfig));
        tabValidation.getState().clearTargetConfigValidation();
        const clearMarker = window.localStorage.getItem('redTeamTargetConfigValidation');
        expect(clearMarker).toMatch(/^clear:[a-z0-9-]+:[a-z0-9]+:[a-f0-9]{64}$/);
        tabValidation.setState(createInvalidTargetDraft());
        const originalGetItem = Storage.prototype.getItem;
        const originalSetItem = Storage.prototype.setItem;
        let raced = false;
        let configReads = 0;
        const getItem = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (
          this: Storage,
          key: string,
        ) {
          const result = originalGetItem.call(this, key);
          if (
            !raced &&
            this === window.localStorage &&
            key === 'redTeamConfig' &&
            ++configReads === 2
          ) {
            raced = true;
            const overwrittenConfig = JSON.parse(result!);
            overwrittenConfig.state.config.target = staleTarget;
            originalSetItem.call(this, key, JSON.stringify(overwrittenConfig));
            return originalGetItem.call(this, key);
          }
          return result;
        });
        try {
          if (delivery === 'storage') {
            dispatchStorageEvent('redTeamTargetConfigValidation', clearMarker);
          } else {
            new MockBroadcastChannel('redTeamTargetConfigValidation').postMessage(clearMarker);
          }
        } finally {
          getItem.mockRestore();
        }

        expect(raced).toBe(true);
        expect(
          JSON.parse(window.localStorage.getItem('redTeamConfig')!).state.config.target.config,
        ).toEqual({ sandbox_mode: 'danger-full-access' });
        expect(tabValidation.getState().targetConfigError).toBe('Invalid JSON configuration');
        expect(tabValidation.getState().targetConfigDraft).toBe('{"sandbox_mode":"read-only",}');
        expect(window.localStorage.getItem('redTeamTargetConfigValidation')).toMatch(
          /^invalid-json:[a-z0-9-]+$/,
        );
      } finally {
        restoreBrowserMocks();
      }
    },
  );

  it.each([
    ['valid full import', 1],
    ['reset', 1],
    ['structured target update', 1],
    ['description recovery update', 2],
    ['plugins recovery update', 2],
    ['application-definition recovery update', 2],
    ['provider-type recovery update', 2],
  ] as const)(
    'does not authenticate a target overwritten on the clear-time read during a %s',
    (update, clearRead) => {
      const staleTarget = createCodingTarget('danger-full-access', 'Stale coding target');
      const usesNonObjectRecovery = update !== 'valid full import' && update !== 'reset';
      useRedTeamConfig.getState().setFullConfig({
        ...useRedTeamConfig.getState().config,
        target: usesNonObjectRecovery
          ? {
              id: 'openai:gpt-5',
              label: 'Foundation target',
              config: null as unknown as Config['target']['config'],
            }
          : staleTarget,
      });
      if (!usesNonObjectRecovery) {
        useRedTeamTargetConfigValidation
          .getState()
          .setTargetConfigDraft('{"sandbox_mode":"read-only",}');
        useRedTeamTargetConfigValidation
          .getState()
          .setTargetConfigError('Invalid JSON configuration');
      }
      const originalSetItem = Storage.prototype.setItem;
      if (usesNonObjectRecovery && update !== 'structured target update') {
        const quotaSetItem = vi
          .spyOn(Storage.prototype, 'setItem')
          .mockImplementation(createQuotaExceededSetItem(originalSetItem, 'redTeamConfig'));
        try {
          expect(() =>
            useRedTeamConfig.getState().updateConfig('target', {
              ...useRedTeamConfig.getState().config.target,
              config: { temperature: 0.3 },
            }),
          ).toThrow('The quota has been exceeded.');
        } finally {
          quotaSetItem.mockRestore();
        }
      }
      const invalidMarker = window.localStorage.getItem('redTeamTargetConfigValidation');
      const originalGetItem = Storage.prototype.getItem;
      let targetReads = 0;
      let raced = false;
      const getItem = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (
        this: Storage,
        key: string,
      ) {
        const result = originalGetItem.call(this, key);
        if (
          this === window.localStorage &&
          key === 'redTeamConfig' &&
          ++targetReads === clearRead
        ) {
          raced = true;
          const overwrittenConfig = JSON.parse(result!);
          overwrittenConfig.state.config.target = staleTarget;
          originalSetItem.call(this, key, JSON.stringify(overwrittenConfig));
          return originalGetItem.call(this, key);
        }
        return result;
      });
      try {
        switch (update) {
          case 'valid full import':
            useRedTeamConfig.getState().setFullConfig({
              ...useRedTeamConfig.getState().config,
              target: {
                ...staleTarget,
                config: { sandbox_mode: 'read-only' },
              },
            });
            break;
          case 'reset':
            useRedTeamConfig.getState().resetConfig();
            break;
          case 'structured target update':
            useRedTeamConfig.getState().updateConfig('target', {
              ...useRedTeamConfig.getState().config.target,
              config: { temperature: 0.4 },
            });
            break;
          case 'description recovery update':
            useRedTeamConfig.getState().updateConfig('description', 'retry after freeing storage');
            break;
          case 'plugins recovery update':
            useRedTeamConfig.getState().updatePlugins(['harmful:privacy']);
            break;
          case 'application-definition recovery update':
            useRedTeamConfig
              .getState()
              .updateApplicationDefinition('purpose', 'retry after freeing storage');
            break;
          case 'provider-type recovery update':
            useRedTeamConfig.getState().setProviderType('openai');
            break;
        }
      } finally {
        getItem.mockRestore();
      }

      expect(raced).toBe(true);
      expect(
        JSON.parse(window.localStorage.getItem('redTeamConfig')!).state.config.target.config,
      ).toEqual({ sandbox_mode: 'danger-full-access' });
      expect(useRedTeamTargetConfigValidation.getState().targetConfigError).toBe(
        usesNonObjectRecovery
          ? 'Configuration must be a JSON object'
          : 'Invalid JSON configuration',
      );
      expect(useRedTeamTargetConfigValidation.getState().targetConfigDraft).toBe(
        usesNonObjectRecovery ? 'null' : '{"sandbox_mode":"read-only",}',
      );
      expect(window.localStorage.getItem('redTeamTargetConfigValidation')).toBe(invalidMarker);
    },
  );

  it.each([
    ['storage', 3],
    ['broadcast', 2],
  ] as const)(
    'does not authenticate a target overwritten on the clear-time read while a %s clear reconciles',
    async (delivery, clearRead) => {
      const peers = new Set<MockBroadcastChannel>();
      class MockBroadcastChannel {
        readonly name: string;
        readonly listeners = new Set<(event: MessageEvent<unknown>) => void>();

        constructor(name: string) {
          this.name = name;
          peers.add(this);
        }
        addEventListener(_type: 'message', listener: (event: MessageEvent<unknown>) => void) {
          this.listeners.add(listener);
        }
        postMessage(data: unknown) {
          for (const peer of peers) {
            if (peer !== this && peer.name === this.name) {
              for (const listener of peer.listeners) {
                listener({ data } as MessageEvent<unknown>);
              }
            }
          }
        }
        close() {
          peers.delete(this);
        }
      }
      mockBrowserProperty(
        globalThis,
        'BroadcastChannel',
        MockBroadcastChannel as unknown as typeof BroadcastChannel,
      );

      try {
        vi.resetModules();
        const { useRedTeamConfig: tabConfig } = await import('./useRedTeamConfig');
        const { useRedTeamTargetConfigValidation: tabValidation } = await import(
          './useRedTeamTargetConfigValidation'
        );
        const staleTarget = createCodingTarget('danger-full-access');
        tabConfig.getState().setFullConfig({
          ...tabConfig.getState().config,
          target: staleTarget,
        });
        tabValidation.getState().setTargetConfigDraft('{"sandbox_mode":"read-only",}');
        tabValidation.getState().setTargetConfigError('Invalid JSON configuration');
        const persistedConfig = JSON.parse(window.localStorage.getItem('redTeamConfig')!);
        persistedConfig.state.config.target = {
          ...staleTarget,
          config: { sandbox_mode: 'read-only' },
        };
        window.localStorage.setItem('redTeamConfig', JSON.stringify(persistedConfig));
        tabValidation.getState().clearTargetConfigValidation();
        const clearMarker = window.localStorage.getItem('redTeamTargetConfigValidation');
        tabValidation.setState(createInvalidTargetDraft());
        const originalSetItem = Storage.prototype.setItem;
        const originalGetItem = Storage.prototype.getItem;
        let targetReads = 0;
        let raced = false;
        const getItem = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(function (
          this: Storage,
          key: string,
        ) {
          const result = originalGetItem.call(this, key);
          if (
            this === window.localStorage &&
            key === 'redTeamConfig' &&
            ++targetReads === clearRead
          ) {
            raced = true;
            const overwrittenConfig = JSON.parse(result!);
            overwrittenConfig.state.config.target = staleTarget;
            originalSetItem.call(this, key, JSON.stringify(overwrittenConfig));
            return originalGetItem.call(this, key);
          }
          return result;
        });
        try {
          if (delivery === 'storage') {
            dispatchStorageEvent('redTeamTargetConfigValidation', clearMarker);
          } else {
            new MockBroadcastChannel('redTeamTargetConfigValidation').postMessage(clearMarker);
          }
        } finally {
          getItem.mockRestore();
        }

        expect(raced).toBe(true);
        expect(
          JSON.parse(window.localStorage.getItem('redTeamConfig')!).state.config.target.config,
        ).toEqual({ sandbox_mode: 'danger-full-access' });
        expect(tabValidation.getState().targetConfigError).toBe('Invalid JSON configuration');
        expect(tabValidation.getState().targetConfigDraft).toBe('{"sandbox_mode":"read-only",}');
        expect(window.localStorage.getItem('redTeamTargetConfigValidation')).toMatch(
          /^invalid-json:[a-z0-9-]+$/,
        );
      } finally {
        restoreBrowserMocks();
      }
    },
  );

  it('refuses to clear an invalid target when the expected corrected target is not durable', () => {
    const staleTarget = createCodingTarget('danger-full-access');
    useRedTeamConfig.getState().setFullConfig({
      ...useRedTeamConfig.getState().config,
      target: staleTarget,
    });
    useRedTeamTargetConfigValidation
      .getState()
      .setTargetConfigDraft('{"sandbox_mode":"read-only",}');
    useRedTeamTargetConfigValidation.getState().setTargetConfigError('Invalid JSON configuration');
    const invalidMarker = window.localStorage.getItem('redTeamTargetConfigValidation');

    expect(
      useRedTeamTargetConfigValidation.getState().clearTargetConfigValidation(
        JSON.stringify({
          ...staleTarget,
          config: { sandbox_mode: 'read-only' },
        }),
      ),
    ).toBe(false);
    useRedTeamTargetConfigValidation.getState().setTargetConfigError(null);

    expect(useRedTeamTargetConfigValidation.getState().targetConfigError).toBe(
      'Invalid JSON configuration',
    );
    expect(useRedTeamTargetConfigValidation.getState().targetConfigDraft).toBe(
      '{"sandbox_mode":"read-only",}',
    );
    expect(window.localStorage.getItem('redTeamTargetConfigValidation')).toBe(invalidMarker);
  });

  it.each(['local', 'quota-fallback'] as const)(
    'refuses to clear an invalid target when the persisted target changes during a %s clear write',
    (storage) => {
      const staleTarget = createCodingTarget('danger-full-access');
      const correctedTarget = {
        ...staleTarget,
        config: { sandbox_mode: 'read-only' },
      };
      useRedTeamConfig.getState().setFullConfig({
        ...useRedTeamConfig.getState().config,
        target: staleTarget,
      });
      useRedTeamTargetConfigValidation
        .getState()
        .replaceTargetConfigValidation(
          'Invalid JSON configuration',
          '{"sandbox_mode":"read-only",}',
        );
      const invalidMarker = window.localStorage.getItem('redTeamTargetConfigValidation');

      const originalSetItem = Storage.prototype.setItem;
      const persistedConfig = JSON.parse(window.localStorage.getItem('redTeamConfig')!);
      persistedConfig.state.config.target = correctedTarget;
      originalSetItem.call(window.localStorage, 'redTeamConfig', JSON.stringify(persistedConfig));

      let raced = false;
      let activeMarkerDuringWrite: string | null = null;
      const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
        this: Storage,
        key: string,
        value: string,
      ) {
        if (
          storage === 'quota-fallback' &&
          this === window.localStorage &&
          key === 'redTeamTargetConfigValidation'
        ) {
          throw new DOMException('Quota exceeded', 'QuotaExceededError');
        }
        if (
          !raced &&
          this === (storage === 'local' ? window.localStorage : window.sessionStorage) &&
          key === 'redTeamTargetConfigValidation' &&
          value.startsWith('clear:')
        ) {
          raced = true;
          activeMarkerDuringWrite = getCurrentTargetConfigInvalidMarker();
          const overwrittenConfig = JSON.parse(window.localStorage.getItem('redTeamConfig')!);
          overwrittenConfig.state.config.target = staleTarget;
          originalSetItem.call(
            window.localStorage,
            'redTeamConfig',
            JSON.stringify(overwrittenConfig),
          );
        }
        return originalSetItem.call(this, key, value);
      });

      let cleared: boolean;
      try {
        cleared = useRedTeamTargetConfigValidation
          .getState()
          .clearTargetConfigValidation(JSON.stringify(correctedTarget));
      } finally {
        setItem.mockRestore();
      }

      expect(raced).toBe(true);
      expect(activeMarkerDuringWrite).toBe(invalidMarker);
      expect(cleared).toBe(false);
      expect(
        JSON.parse(window.localStorage.getItem('redTeamConfig')!).state.config.target.config,
      ).toEqual({ sandbox_mode: 'danger-full-access' });
      expect(useRedTeamTargetConfigValidation.getState().targetConfigError).toBe(
        'Invalid JSON configuration',
      );
      expect(useRedTeamTargetConfigValidation.getState().targetConfigDraft).toBe(
        '{"sandbox_mode":"read-only",}',
      );
      expect(
        storage === 'local'
          ? window.localStorage.getItem('redTeamTargetConfigValidation')
          : window.sessionStorage.getItem('redTeamTargetConfigValidation'),
      ).toMatch(/^invalid-json:[a-z0-9-]+$/);
    },
  );

  it('does not clear a newer raw non-object draft when a structured replacement persists after quota recovers', () => {
    useRedTeamConfig.getState().setFullConfig({
      ...useRedTeamConfig.getState().config,
      target: {
        id: 'openai:gpt-5',
        label: 'Foundation target',
        config: null as unknown as Config['target']['config'],
      },
    });
    const setItem = mockLocalStorageQuotaExceeded('redTeamConfig');

    try {
      expect(() =>
        useRedTeamConfig.getState().updateConfig('target', {
          ...useRedTeamConfig.getState().config.target,
          config: { temperature: 0.3 },
        }),
      ).toThrow('The quota has been exceeded.');
    } finally {
      setItem.mockRestore();
    }
    useRedTeamTargetConfigValidation.getState().setTargetConfigDraft('[]');
    const newerInvalidMarker = window.localStorage.getItem('redTeamTargetConfigValidation');

    useRedTeamConfig.getState().updateConfig('target', {
      ...useRedTeamConfig.getState().config.target,
      config: { temperature: 0.4 },
    });

    expect(
      JSON.parse(window.localStorage.getItem('redTeamConfig')!).state.config.target.config,
    ).toEqual({ temperature: 0.4 });
    expect(useRedTeamTargetConfigValidation.getState().targetConfigError).toBe(
      'Configuration must be a JSON object',
    );
    expect(useRedTeamTargetConfigValidation.getState().targetConfigDraft).toBe('[]');
    expect(window.localStorage.getItem('redTeamTargetConfigValidation')).toBe(newerInvalidMarker);
  });

  it('does not clear a raw non-object draft when a structured edit updates an already-plain persisted target', () => {
    useRedTeamConfig.getState().setFullConfig({
      ...useRedTeamConfig.getState().config,
      target: createLabeledFoundationProvider('openai:gpt-5', 'Foundation target', 0.3),
    });
    useRedTeamTargetConfigValidation.getState().setTargetConfigDraft('[]');
    useRedTeamTargetConfigValidation
      .getState()
      .setTargetConfigError('Configuration must be a JSON object');
    const invalidMarker = window.localStorage.getItem('redTeamTargetConfigValidation');

    useRedTeamConfig.getState().updateConfig('target', {
      ...useRedTeamConfig.getState().config.target,
      config: { temperature: 0.4 },
    });

    expect(
      JSON.parse(window.localStorage.getItem('redTeamConfig')!).state.config.target.config,
    ).toEqual({ temperature: 0.4 });
    expect(useRedTeamTargetConfigValidation.getState().targetConfigError).toBe(
      'Configuration must be a JSON object',
    );
    expect(useRedTeamTargetConfigValidation.getState().targetConfigDraft).toBe('[]');
    expect(window.localStorage.getItem('redTeamTargetConfigValidation')).toBe(invalidMarker);
  });

  it('recovers an imported non-object foundation target on the next structured edit after a clear race', () => {
    useRedTeamConfig.getState().setFullConfig({
      ...useRedTeamConfig.getState().config,
      target: {
        id: 'openai:gpt-5',
        label: 'Foundation target',
        config: null as unknown as Config['target']['config'],
      },
    });
    const originalSetItem = Storage.prototype.setItem;
    let raced = false;
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key: string,
      value: string,
    ) {
      const result = originalSetItem.call(this, key, value);
      if (!raced && this === window.localStorage && key === 'redTeamConfig') {
        raced = true;
        const overwrittenConfig = JSON.parse(value);
        overwrittenConfig.state.config.target.config = { temperature: 0.99 };
        originalSetItem.call(
          window.localStorage,
          'redTeamConfig',
          JSON.stringify(overwrittenConfig),
        );
      }
      return result;
    });

    try {
      useRedTeamConfig.getState().updateConfig('target', {
        ...useRedTeamConfig.getState().config.target,
        config: { temperature: 0.3 },
      });
    } finally {
      setItem.mockRestore();
    }
    expect(raced).toBe(true);
    expect(useRedTeamTargetConfigValidation.getState().targetConfigError).toBe(
      'Configuration must be a JSON object',
    );
    expect(
      JSON.parse(window.localStorage.getItem('redTeamConfig')!).state.config.target.config,
    ).toEqual({ temperature: 0.99 });

    useRedTeamConfig.getState().updateConfig('target', {
      ...useRedTeamConfig.getState().config.target,
      config: { temperature: 0.4 },
    });

    expect(
      JSON.parse(window.localStorage.getItem('redTeamConfig')!).state.config.target.config,
    ).toEqual({ temperature: 0.4 });
    expect(useRedTeamTargetConfigValidation.getState().targetConfigError).toBeNull();
  });

  it.each([
    ['missing', undefined, {}, null, null],
    ['array', [], [], 'Configuration must be a JSON object', '[]'],
    ['null', null, null, 'Configuration must be a JSON object', 'null'],
    [
      'scalar',
      'invalid-config',
      'invalid-config',
      'Configuration must be a JSON object',
      '"invalid-config"',
    ],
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
      window.localStorage.removeItem('redTeamTargetConfigValidation');
      window.sessionStorage.removeItem('redTeamTargetConfigValidation');

      vi.resetModules();
      const { useRedTeamConfig: rehydratedConfig } = await import('./useRedTeamConfig');
      const { useRedTeamTargetConfigValidation: rehydratedValidation } = await import(
        './useRedTeamTargetConfigValidation'
      );

      expect(rehydratedConfig.getState().config.target.config).toEqual(expectedConfig);
      expect(rehydratedValidation.getState().targetConfigError).toBe(expectedError);
      expect(rehydratedValidation.getState().targetConfigDraft).toBe(expectedDraft);
      expect(window.localStorage.getItem('redTeamTargetConfigValidation')).toEqual(
        expectedError
          ? expect.stringMatching(/^non-object-json:[a-z0-9-]+$/)
          : expect.stringMatching(/^clear:[a-z0-9-]+:[a-z0-9]+:[a-f0-9]{64}$/),
      );
    },
  );

  it('does not let a delayed storage clear erase a newer malformed draft', async () => {
    vi.resetModules();
    const { useRedTeamConfig: tabConfig } = await import('./useRedTeamConfig');
    const { useRedTeamTargetConfigValidation: tabValidation } = await import(
      './useRedTeamTargetConfigValidation'
    );
    tabConfig.getState().setFullConfig({
      ...tabConfig.getState().config,
      target: createCodingTarget('danger-full-access'),
    });
    const oldClear = window.localStorage.getItem('redTeamTargetConfigValidation');
    expect(oldClear).toMatch(/^clear:[a-z0-9-]+:[a-z0-9]+:[a-f0-9]{64}$/);

    tabValidation.getState().setTargetConfigDraft('{"sandbox_mode":"read-only",}');
    tabValidation.getState().setTargetConfigError('Invalid JSON configuration');
    dispatchStorageEvent('redTeamTargetConfigValidation', oldClear);

    expect(tabValidation.getState().targetConfigError).toBe('Invalid JSON configuration');
    expect(tabValidation.getState().targetConfigDraft).toBe('{"sandbox_mode":"read-only",}');
    expect(window.localStorage.getItem('redTeamTargetConfigValidation')).toMatch(
      /^invalid-json:[a-z0-9-]+$/,
    );
    expect(tabConfig.getState().config.target.config.sandbox_mode).toBe('danger-full-access');
  });

  it.each([
    ['matching', false],
    ['mismatched', true],
  ])(
    'restores a newer invalid marker when a %s stale storage clear actually overwrites local storage',
    async (_case, changePersistedTarget) => {
      vi.resetModules();
      const { useRedTeamConfig: tabConfig } = await import('./useRedTeamConfig');
      const { useRedTeamTargetConfigValidation: tabValidation } = await import(
        './useRedTeamTargetConfigValidation'
      );
      tabConfig.getState().setFullConfig({
        ...tabConfig.getState().config,
        target: createCodingTarget('danger-full-access'),
      });
      tabValidation.getState().setTargetConfigDraft('{"sandbox_mode":"read-only",}');
      tabValidation.getState().setTargetConfigError('Invalid JSON configuration');
      const firstInvalid = window.localStorage.getItem('redTeamTargetConfigValidation');
      expect(firstInvalid).toMatch(/^invalid-json:[a-z0-9-]+$/);

      tabValidation.getState().clearTargetConfigValidation();
      const oldClear = window.localStorage.getItem('redTeamTargetConfigValidation');
      expect(oldClear).toMatch(/^clear:[a-z0-9-]+:[a-z0-9]+:[a-f0-9]{64}$/);
      tabValidation.getState().setTargetConfigDraft('{"sandbox_mode":"danger-full-access",}');
      tabValidation.getState().setTargetConfigError('Invalid JSON configuration');
      const secondInvalid = window.localStorage.getItem('redTeamTargetConfigValidation');
      expect(secondInvalid).toMatch(/^invalid-json:[a-z0-9-]+$/);
      expect(secondInvalid).not.toBe(firstInvalid);

      if (changePersistedTarget) {
        const persistedConfig = JSON.parse(window.localStorage.getItem('redTeamConfig')!);
        persistedConfig.state.config.target.config.sandbox_mode = 'read-only';
        window.localStorage.setItem('redTeamConfig', JSON.stringify(persistedConfig));
      }

      window.localStorage.setItem('redTeamTargetConfigValidation', oldClear!);
      dispatchStorageEvent('redTeamTargetConfigValidation', oldClear);

      expect(tabValidation.getState().targetConfigError).toBe('Invalid JSON configuration');
      expect(tabValidation.getState().targetConfigDraft).toBe(
        '{"sandbox_mode":"danger-full-access",}',
      );
      expect(window.localStorage.getItem('redTeamTargetConfigValidation')).toBe(secondInvalid);

      vi.resetModules();
      const { useRedTeamTargetConfigValidation: reloadedValidation } = await import(
        './useRedTeamTargetConfigValidation'
      );
      expect(reloadedValidation.getState().targetConfigError).toBe('Invalid JSON configuration');

      window.localStorage.setItem('redTeamTargetConfigValidation', oldClear!);
      const setItem = mockLocalStorageQuotaExceeded('redTeamTargetConfigValidation');
      try {
        dispatchStorageEvent('redTeamTargetConfigValidation', oldClear);
        expect(window.sessionStorage.getItem('redTeamTargetConfigValidation')).toBe(secondInvalid);
        vi.resetModules();
        const { useRedTeamTargetConfigValidation: quotaReloadedValidation } = await import(
          './useRedTeamTargetConfigValidation'
        );
        expect(quotaReloadedValidation.getState().targetConfigError).toBe(
          'Invalid JSON configuration',
        );
      } finally {
        setItem.mockRestore();
      }
    },
  );

  it.each([
    ['deletion', null],
    ['non-marker', 'corrupt'],
  ])(
    'restores a newer invalid marker when a queued %s storage event follows a stale clear overwrite',
    async (_case, queuedValue) => {
      vi.resetModules();
      const { useRedTeamConfig: tabConfig } = await import('./useRedTeamConfig');
      const { useRedTeamTargetConfigValidation: tabValidation } = await import(
        './useRedTeamTargetConfigValidation'
      );
      tabConfig.getState().setFullConfig({
        ...tabConfig.getState().config,
        target: createCodingTarget('danger-full-access'),
      });
      tabValidation.getState().setTargetConfigDraft('{"sandbox_mode":"read-only",}');
      tabValidation.getState().setTargetConfigError('Invalid JSON configuration');
      tabValidation.getState().clearTargetConfigValidation();
      const oldClear = window.localStorage.getItem('redTeamTargetConfigValidation');
      expect(oldClear).toMatch(/^clear:[a-z0-9-]+:[a-z0-9]+:[a-f0-9]{64}$/);
      tabValidation.getState().setTargetConfigDraft('{"sandbox_mode":"danger-full-access",}');
      tabValidation.getState().setTargetConfigError('Invalid JSON configuration');
      const secondInvalid = window.localStorage.getItem('redTeamTargetConfigValidation');
      expect(secondInvalid).toMatch(/^invalid-json:[a-z0-9-]+$/);
      window.localStorage.setItem('redTeamTargetConfigValidation', oldClear!);

      dispatchStorageEvent('redTeamTargetConfigValidation', queuedValue);

      expect(tabValidation.getState().targetConfigError).toBe('Invalid JSON configuration');
      expect(tabValidation.getState().targetConfigDraft).toBe(
        '{"sandbox_mode":"danger-full-access",}',
      );
      expect(window.localStorage.getItem('redTeamTargetConfigValidation')).toBe(secondInvalid);
      vi.resetModules();
      const { useRedTeamTargetConfigValidation: reloadedValidation } = await import(
        './useRedTeamTargetConfigValidation'
      );
      expect(reloadedValidation.getState().targetConfigError).toBe('Invalid JSON configuration');

      window.localStorage.setItem('redTeamTargetConfigValidation', oldClear!);
      const setItem = mockLocalStorageQuotaExceeded('redTeamTargetConfigValidation');
      try {
        dispatchStorageEvent('redTeamTargetConfigValidation', queuedValue);
        expect(window.sessionStorage.getItem('redTeamTargetConfigValidation')).toBe(secondInvalid);
        vi.resetModules();
        const { useRedTeamTargetConfigValidation: quotaReloadedValidation } = await import(
          './useRedTeamTargetConfigValidation'
        );
        expect(quotaReloadedValidation.getState().targetConfigError).toBe(
          'Invalid JSON configuration',
        );
      } finally {
        setItem.mockRestore();
      }
    },
  );

  it.each([
    ['tokened malformed', 'invalid-json:i1-delayed-token', 'Invalid JSON configuration'],
    ['legacy malformed', 'invalid-json', 'Invalid JSON configuration'],
    ['legacy non-object', 'non-object-json', 'Configuration must be a JSON object'],
  ])(
    'restores a queued %s storage marker when a clean tab has already written clear:none',
    async (_case, queuedInvalid, expectedError) => {
      vi.resetModules();
      const { useRedTeamConfig: tabConfig } = await import('./useRedTeamConfig');
      const { useRedTeamTargetConfigValidation: tabValidation } = await import(
        './useRedTeamTargetConfigValidation'
      );
      tabConfig.getState().setFullConfig({
        ...tabConfig.getState().config,
        target: createCodingTarget('danger-full-access'),
      });
      const cleanClear = window.localStorage.getItem('redTeamTargetConfigValidation');
      expect(cleanClear).toMatch(/^clear:none:[a-z0-9]+:[a-f0-9]{64}$/);
      dispatchStorageEvent('redTeamTargetConfigValidation', queuedInvalid);

      expect(tabValidation.getState().targetConfigError).toBe(expectedError);
      expect(window.localStorage.getItem('redTeamTargetConfigValidation')).toBe(queuedInvalid);
      vi.resetModules();
      const { useRedTeamTargetConfigValidation: reloadedValidation } = await import(
        './useRedTeamTargetConfigValidation'
      );
      expect(reloadedValidation.getState().targetConfigError).toBe(expectedError);
    },
  );

  it('restores a queued invalid storage marker when the local clear fingerprint no longer matches the persisted target', async () => {
    vi.resetModules();
    const { useRedTeamConfig: tabConfig } = await import('./useRedTeamConfig');
    const { useRedTeamTargetConfigValidation: tabValidation } = await import(
      './useRedTeamTargetConfigValidation'
    );
    tabConfig.getState().setFullConfig({
      ...tabConfig.getState().config,
      target: createCodingTarget('danger-full-access'),
    });
    const oldClear = window.localStorage.getItem('redTeamTargetConfigValidation');
    expect(oldClear).toMatch(/^clear:none:[a-z0-9]+:[a-f0-9]{64}$/);
    const persistedConfig = JSON.parse(window.localStorage.getItem('redTeamConfig')!);
    persistedConfig.state.config.target.config.sandbox_mode = 'read-only';
    window.localStorage.setItem('redTeamConfig', JSON.stringify(persistedConfig));
    const queuedInvalid = 'invalid-json:i1-delayed-token';

    dispatchStorageEvent('redTeamTargetConfigValidation', queuedInvalid);

    expect(tabValidation.getState().targetConfigError).toBe('Invalid JSON configuration');
    expect(window.localStorage.getItem('redTeamTargetConfigValidation')).toBe(queuedInvalid);
    vi.resetModules();
    const { useRedTeamTargetConfigValidation: reloadedValidation } = await import(
      './useRedTeamTargetConfigValidation'
    );
    expect(reloadedValidation.getState().targetConfigError).toBe('Invalid JSON configuration');

    window.localStorage.setItem('redTeamTargetConfigValidation', oldClear!);
    const setItem = mockLocalStorageQuotaExceeded('redTeamTargetConfigValidation');
    try {
      dispatchStorageEvent('redTeamTargetConfigValidation', queuedInvalid);
      expect(window.sessionStorage.getItem('redTeamTargetConfigValidation')).toBe(queuedInvalid);
      vi.resetModules();
      const { useRedTeamTargetConfigValidation: quotaReloadedValidation } = await import(
        './useRedTeamTargetConfigValidation'
      );
      expect(quotaReloadedValidation.getState().targetConfigError).toBe(
        'Invalid JSON configuration',
      );
    } finally {
      setItem.mockRestore();
    }
  });

  it('restores a token-matched invalid storage marker when the config reconciler is not registered yet', async () => {
    vi.resetModules();
    const { useRedTeamConfig: tabConfig } = await import('./useRedTeamConfig');
    const { useRedTeamTargetConfigValidation: tabValidation } = await import(
      './useRedTeamTargetConfigValidation'
    );
    tabConfig.getState().setFullConfig({
      ...tabConfig.getState().config,
      target: createCodingTarget('danger-full-access'),
    });
    tabValidation.getState().setTargetConfigDraft('{"sandbox_mode":"read-only",}');
    tabValidation.getState().setTargetConfigError('Invalid JSON configuration');
    const matchedInvalid = window.localStorage.getItem('redTeamTargetConfigValidation');
    expect(matchedInvalid).toMatch(/^invalid-json:[a-z0-9-]+$/);
    tabValidation.getState().clearTargetConfigValidation();
    const matchedClear = window.localStorage.getItem('redTeamTargetConfigValidation');
    expect(matchedClear).toMatch(/^clear:[a-z0-9-]+:[a-z0-9]+:[a-f0-9]{64}$/);

    vi.resetModules();
    const { useRedTeamTargetConfigValidation: validationWithoutReconciler } = await import(
      './useRedTeamTargetConfigValidation'
    );
    expect(validationWithoutReconciler.getState().targetConfigError).toBeNull();

    dispatchStorageEvent('redTeamTargetConfigValidation', matchedInvalid);

    expect(validationWithoutReconciler.getState().targetConfigError).toBe(
      'Invalid JSON configuration',
    );
    expect(window.localStorage.getItem('redTeamTargetConfigValidation')).toBe(matchedInvalid);
    vi.resetModules();
    const { useRedTeamTargetConfigValidation: reloadedValidation } = await import(
      './useRedTeamTargetConfigValidation'
    );
    expect(reloadedValidation.getState().targetConfigError).toBe('Invalid JSON configuration');
  });

  it('restores a token-matched broadcast invalid marker when the config reconciler is not registered yet', async () => {
    const peers = new Set<MockBroadcastChannel>();
    class MockBroadcastChannel {
      readonly name: string;
      readonly listeners = new Set<(event: MessageEvent<unknown>) => void>();

      constructor(name: string) {
        this.name = name;
        peers.add(this);
      }
      addEventListener(_type: 'message', listener: (event: MessageEvent<unknown>) => void) {
        this.listeners.add(listener);
      }
      postMessage(_data: unknown) {}
      emit(data: unknown) {
        for (const peer of peers) {
          if (peer !== this && peer.name === this.name) {
            for (const listener of peer.listeners) {
              listener({ data } as MessageEvent<unknown>);
            }
          }
        }
      }
      close() {
        peers.delete(this);
      }
    }
    mockBrowserProperty(
      globalThis,
      'BroadcastChannel',
      MockBroadcastChannel as unknown as typeof BroadcastChannel,
    );

    try {
      vi.resetModules();
      const { useRedTeamConfig: tabConfig } = await import('./useRedTeamConfig');
      const { useRedTeamTargetConfigValidation: tabValidation } = await import(
        './useRedTeamTargetConfigValidation'
      );
      tabConfig.getState().setFullConfig({
        ...tabConfig.getState().config,
        target: createCodingTarget('danger-full-access'),
      });
      tabValidation.getState().setTargetConfigDraft('{"sandbox_mode":"read-only",}');
      tabValidation.getState().setTargetConfigError('Invalid JSON configuration');
      const matchedInvalid = window.localStorage.getItem('redTeamTargetConfigValidation');
      expect(matchedInvalid).toMatch(/^invalid-json:[a-z0-9-]+$/);
      tabValidation.getState().clearTargetConfigValidation();
      const matchedClear = window.localStorage.getItem('redTeamTargetConfigValidation');
      expect(matchedClear).toMatch(/^clear:[a-z0-9-]+:[a-z0-9]+:[a-f0-9]{64}$/);

      vi.resetModules();
      const { useRedTeamTargetConfigValidation: validationWithoutReconciler } = await import(
        './useRedTeamTargetConfigValidation'
      );
      expect(validationWithoutReconciler.getState().targetConfigError).toBeNull();

      const setItem = mockLocalStorageQuotaExceeded('redTeamTargetConfigValidation');
      try {
        new MockBroadcastChannel('redTeamTargetConfigValidation').emit(matchedInvalid);

        expect(validationWithoutReconciler.getState().targetConfigError).toBe(
          'Invalid JSON configuration',
        );
        expect(window.sessionStorage.getItem('redTeamTargetConfigValidation')).toBe(matchedInvalid);
        vi.resetModules();
        const { useRedTeamTargetConfigValidation: reloadedValidation } = await import(
          './useRedTeamTargetConfigValidation'
        );
        expect(reloadedValidation.getState().targetConfigError).toBeNull();
      } finally {
        setItem.mockRestore();
      }
    } finally {
      restoreBrowserMocks();
      useRedTeamTargetConfigValidation.getState().clearTargetConfigValidation();
    }
  });

  it.each([
    ['legacy malformed', 'invalid-json', 'Invalid JSON configuration'],
    ['legacy non-object', 'non-object-json', 'Configuration must be a JSON object'],
  ])(
    'keeps a queued %s marker blocked across clear:legacy and reload',
    async (_case, marker, error) => {
      vi.resetModules();
      const { useRedTeamConfig: tabConfig } = await import('./useRedTeamConfig');
      const { useRedTeamTargetConfigValidation: tabValidation } = await import(
        './useRedTeamTargetConfigValidation'
      );
      tabConfig.getState().setFullConfig({
        ...tabConfig.getState().config,
        target: createCodingTarget('danger-full-access'),
      });
      window.localStorage.setItem('redTeamTargetConfigValidation', 'invalid-json');
      dispatchStorageEvent('redTeamTargetConfigValidation', 'invalid-json');
      tabValidation.getState().clearTargetConfigValidation();
      const legacyClear = window.localStorage.getItem('redTeamTargetConfigValidation');
      expect(legacyClear).toMatch(/^clear:legacy:[a-z0-9]+:[a-f0-9]{64}$/);

      dispatchStorageEvent('redTeamTargetConfigValidation', marker);
      expect(tabValidation.getState().targetConfigError).toBe(error);
      expect(window.localStorage.getItem('redTeamTargetConfigValidation')).toBe(marker);

      window.localStorage.setItem('redTeamTargetConfigValidation', legacyClear!);
      dispatchStorageEvent('redTeamTargetConfigValidation', legacyClear);

      expect(tabValidation.getState().targetConfigError).toBe(error);
      expect(window.localStorage.getItem('redTeamTargetConfigValidation')).toBe(marker);
      vi.resetModules();
      const { useRedTeamTargetConfigValidation: reloadedValidation } = await import(
        './useRedTeamTargetConfigValidation'
      );
      expect(reloadedValidation.getState().targetConfigError).toBe(error);
    },
  );

  it('does not let a delayed broadcast clear erase a newer malformed draft', async () => {
    const peers = new Set<MockBroadcastChannel>();
    class MockBroadcastChannel {
      readonly name: string;
      private readonly listeners = new Set<(event: MessageEvent<unknown>) => void>();

      constructor(name: string) {
        this.name = name;
        peers.add(this);
      }
      addEventListener(_type: 'message', listener: (event: MessageEvent<unknown>) => void) {
        this.listeners.add(listener);
      }
      postMessage(data: unknown) {
        for (const peer of peers) {
          if (peer !== this && peer.name === this.name) {
            for (const listener of peer.listeners) {
              listener({ data } as MessageEvent<unknown>);
            }
          }
        }
      }
      close() {
        peers.delete(this);
      }
    }
    mockBrowserProperty(
      globalThis,
      'BroadcastChannel',
      MockBroadcastChannel as unknown as typeof BroadcastChannel,
    );

    try {
      vi.resetModules();
      const { useRedTeamConfig: tabConfig } = await import('./useRedTeamConfig');
      const { useRedTeamTargetConfigValidation: tabValidation } = await import(
        './useRedTeamTargetConfigValidation'
      );
      tabConfig.getState().setFullConfig({
        ...tabConfig.getState().config,
        target: createCodingTarget('danger-full-access'),
      });
      const oldClear = window.localStorage.getItem('redTeamTargetConfigValidation');
      expect(oldClear).toMatch(/^clear:[a-z0-9-]+:[a-z0-9]+:[a-f0-9]{64}$/);
      tabValidation.getState().setTargetConfigDraft('{"sandbox_mode":"read-only",}');
      tabValidation.getState().setTargetConfigError('Invalid JSON configuration');

      const otherTab = new MockBroadcastChannel('redTeamTargetConfigValidation');
      otherTab.postMessage(oldClear);

      expect(tabValidation.getState().targetConfigError).toBe('Invalid JSON configuration');
      expect(tabValidation.getState().targetConfigDraft).toBe('{"sandbox_mode":"read-only",}');
      expect(window.localStorage.getItem('redTeamTargetConfigValidation')).toMatch(
        /^invalid-json:[a-z0-9-]+$/,
      );
      otherTab.close();
    } finally {
      restoreBrowserMocks();
      useRedTeamTargetConfigValidation.getState().clearTargetConfigValidation();
    }
  });

  it('restores a newer invalid marker when a stale broadcast clear has already overwritten local storage', async () => {
    const peers = new Set<MockBroadcastChannel>();
    class MockBroadcastChannel {
      readonly name: string;
      readonly listeners = new Set<(event: MessageEvent<unknown>) => void>();

      constructor(name: string) {
        this.name = name;
        peers.add(this);
      }
      addEventListener(_type: 'message', listener: (event: MessageEvent<unknown>) => void) {
        this.listeners.add(listener);
      }
      postMessage(_data: unknown) {}
      emit(data: unknown) {
        for (const peer of peers) {
          if (peer !== this && peer.name === this.name) {
            for (const listener of peer.listeners) {
              listener({ data } as MessageEvent<unknown>);
            }
          }
        }
      }
      close() {
        peers.delete(this);
      }
    }
    mockBrowserProperty(
      globalThis,
      'BroadcastChannel',
      MockBroadcastChannel as unknown as typeof BroadcastChannel,
    );

    try {
      vi.resetModules();
      const { useRedTeamConfig: tabConfig } = await import('./useRedTeamConfig');
      const { useRedTeamTargetConfigValidation: tabValidation } = await import(
        './useRedTeamTargetConfigValidation'
      );
      tabConfig.getState().setFullConfig({
        ...tabConfig.getState().config,
        target: createCodingTarget('danger-full-access'),
      });
      tabValidation.getState().setTargetConfigDraft('{"sandbox_mode":"read-only",}');
      tabValidation.getState().setTargetConfigError('Invalid JSON configuration');
      tabValidation.getState().clearTargetConfigValidation();
      const oldClear = window.localStorage.getItem('redTeamTargetConfigValidation');
      expect(oldClear).toMatch(/^clear:[a-z0-9-]+:[a-z0-9]+:[a-f0-9]{64}$/);
      tabValidation.getState().setTargetConfigDraft('{"sandbox_mode":"danger-full-access",}');
      tabValidation.getState().setTargetConfigError('Invalid JSON configuration');
      const secondInvalid = window.localStorage.getItem('redTeamTargetConfigValidation');
      expect(secondInvalid).toMatch(/^invalid-json:[a-z0-9-]+$/);
      window.localStorage.setItem('redTeamTargetConfigValidation', oldClear!);

      new MockBroadcastChannel('redTeamTargetConfigValidation').emit(oldClear);

      expect(tabValidation.getState().targetConfigError).toBe('Invalid JSON configuration');
      expect(tabValidation.getState().targetConfigDraft).toBe(
        '{"sandbox_mode":"danger-full-access",}',
      );
      expect(window.localStorage.getItem('redTeamTargetConfigValidation')).toBe(secondInvalid);
      vi.resetModules();
      const { useRedTeamTargetConfigValidation: reloadedValidation } = await import(
        './useRedTeamTargetConfigValidation'
      );
      expect(reloadedValidation.getState().targetConfigError).toBe('Invalid JSON configuration');
    } finally {
      restoreBrowserMocks();
      useRedTeamTargetConfigValidation.getState().clearTargetConfigValidation();
    }
  });

  it('broadcasts a clear synchronously when SubtleCrypto is unavailable', async () => {
    const sent: unknown[] = [];
    class MockBroadcastChannel {
      addEventListener(_type: 'message', _listener: (event: MessageEvent<unknown>) => void) {}
      postMessage(data: unknown) {
        sent.push(data);
      }
      close() {}
    }

    mockBrowserProperty(globalThis, 'crypto', undefined as unknown as Crypto);
    mockBrowserProperty(
      globalThis,
      'BroadcastChannel',
      MockBroadcastChannel as unknown as typeof BroadcastChannel,
    );

    try {
      vi.resetModules();
      const { useRedTeamConfig: senderConfig } = await import('./useRedTeamConfig');
      const { useRedTeamTargetConfigValidation: senderValidation } = await import(
        './useRedTeamTargetConfigValidation'
      );
      senderConfig.getState().setFullConfig({
        ...senderConfig.getState().config,
        target: {
          id: 'openinterpreter',
          label: 'Coding target',
          config: { sandbox_mode: 'read-only', apiKey: 'should-not-be-broadcast' },
        },
      });
      sent.length = 0;
      senderValidation.getState().setTargetConfigDraft('{"sandbox_mode":"read-only",}');
      senderValidation.getState().setTargetConfigError('Invalid JSON configuration');
      sent.length = 0;

      senderValidation.getState().clearTargetConfigValidation();

      expect(sent).toEqual([expect.stringMatching(/^clear:[a-z0-9-]+:[a-z0-9]+:[a-f0-9]{64}$/)]);
      expect(sent[0]).not.toContain('should-not-be-broadcast');
      expect(sent[0]).not.toContain('sandbox_mode');
    } finally {
      restoreBrowserMocks();
      useRedTeamTargetConfigValidation.getState().clearTargetConfigValidation();
    }
  });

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
    setItem.mockClear();

    for (let edit = 0; edit < 100; edit++) {
      useRedTeamTargetConfigValidation.getState().setTargetConfigDraft(`${malformedSecret}${edit}`);
      useRedTeamTargetConfigValidation
        .getState()
        .setTargetConfigError('Invalid JSON configuration');
    }

    const persisted = window.localStorage.getItem('redTeamConfig');
    expect(persisted).not.toBeNull();
    expect(persisted).not.toContain('should-not-be-persisted');
    expect(JSON.parse(persisted!).state).not.toHaveProperty('targetConfigDraft');
    expect(JSON.parse(persisted!).state).not.toHaveProperty('targetConfigError');
    expect(window.localStorage.getItem('redTeamTargetConfigValidation')).toMatch(
      /^invalid-json:[a-z0-9-]+$/,
    );
    expect(setItem).toHaveBeenCalledTimes(100);
    expect(setItem).toHaveBeenCalledWith(
      'redTeamTargetConfigValidation',
      expect.stringMatching(/^invalid-json:[a-z0-9-]+$/),
    );
    for (const [key, value] of setItem.mock.calls) {
      expect(key).toBe('redTeamTargetConfigValidation');
      expect(value).toMatch(/^invalid-json:[a-z0-9-]+$/);
      expect(value.length).toBeLessThan(128);
      expect(value).not.toContain('should-not-be-persisted');
    }
    expect(useRedTeamTargetConfigValidation.getState().targetConfigDraft).toBe(
      `${malformedSecret}99`,
    );
    expect(useRedTeamTargetConfigValidation.getState().targetConfigError).toBe(
      'Invalid JSON configuration',
    );
  });

  it('keeps a preserved unsafe target blocked after the validation store is recreated', async () => {
    useRedTeamConfig.getState().setFullConfig({
      ...useRedTeamConfig.getState().config,
      target: {
        id: 'openinterpreter',
        label: 'Coding target',
        config: { sandbox_mode: 'danger-full-access', approval_policy: 'never' },
      },
    });
    useRedTeamTargetConfigValidation
      .getState()
      .setTargetConfigDraft('{"sandbox_mode":"read-only","apiKey":"should-not-be-persisted",}');
    useRedTeamTargetConfigValidation.getState().setTargetConfigError('Invalid JSON configuration');

    const persisted = window.localStorage.getItem('redTeamConfig');
    expect(persisted).toContain('danger-full-access');
    expect(persisted).not.toContain('should-not-be-persisted');
    expect(window.localStorage.getItem('redTeamTargetConfigValidation')).toMatch(
      /^invalid-json:[a-z0-9-]+$/,
    );

    vi.resetModules();
    const { useRedTeamTargetConfigValidation: reloadedValidation } = await import(
      './useRedTeamTargetConfigValidation'
    );

    expect(reloadedValidation.getState().targetConfigError).toBe('Invalid JSON configuration');
    expect(reloadedValidation.getState().targetConfigDraft).toBeNull();
    expect(JSON.parse(persisted!).state.config.target.config).toEqual({
      sandbox_mode: 'danger-full-access',
      approval_policy: 'never',
    });
  });

  it('falls back to session storage when the local validation marker cannot be written', async () => {
    mockBrowserProperty(window, 'localStorage', {
      getItem: () => {
        throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
      },
      setItem: () => {
        throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
      },
      removeItem: () => {
        throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
      },
      clear: vi.fn(),
      key: vi.fn(),
      length: 0,
    } as Storage);

    try {
      expect(() => {
        useRedTeamTargetConfigValidation
          .getState()
          .setTargetConfigError('Configuration must be a JSON object');
      }).not.toThrow();
      expect(window.sessionStorage.getItem('redTeamTargetConfigValidation')).toMatch(
        /^non-object-json:[a-z0-9-]+$/,
      );

      vi.resetModules();
      const { useRedTeamTargetConfigValidation: reloadedValidation } = await import(
        './useRedTeamTargetConfigValidation'
      );
      expect(reloadedValidation.getState().targetConfigError).toBe(
        'Configuration must be a JSON object',
      );
    } finally {
      restoreBrowserMocks();
      useRedTeamTargetConfigValidation.getState().clearTargetConfigValidation();
    }
  });

  it('blocks an already-open tab when another tab marks the target configuration invalid', async () => {
    vi.resetModules();
    const { useRedTeamTargetConfigValidation: existingTabValidation } = await import(
      './useRedTeamTargetConfigValidation'
    );
    existingTabValidation.setState(existingTabValidation.getInitialState());
    expect(existingTabValidation.getState().targetConfigError).toBeNull();

    window.localStorage.setItem('redTeamTargetConfigValidation', 'invalid-json');
    dispatchStorageEvent('redTeamTargetConfigValidation', 'invalid-json');

    expect(existingTabValidation.getState().targetConfigError).toBe('Invalid JSON configuration');

    dispatchStorageEvent('redTeamTargetConfigValidation', null);
    expect(existingTabValidation.getState().targetConfigError).toBe('Invalid JSON configuration');
  });

  it('reasserts the invalid marker when another tab clears it before a stale config edit', async () => {
    vi.resetModules();
    const { useRedTeamConfig: activeTabConfig } = await import('./useRedTeamConfig');
    const { useRedTeamTargetConfigValidation: activeTabValidation } = await import(
      './useRedTeamTargetConfigValidation'
    );
    activeTabConfig.getState().setFullConfig({
      ...activeTabConfig.getState().config,
      target: createCodingTarget('danger-full-access', 'Unsafe target'),
    });
    activeTabValidation.getState().setTargetConfigDraft('{"sandbox_mode":"read-only",}');
    activeTabValidation.getState().setTargetConfigError('Invalid JSON configuration');
    expect(window.localStorage.getItem('redTeamTargetConfigValidation')).toMatch(
      /^invalid-json:[a-z0-9-]+$/,
    );

    window.localStorage.removeItem('redTeamTargetConfigValidation');
    dispatchStorageEvent('redTeamTargetConfigValidation', null);
    activeTabConfig.getState().updateApplicationDefinition('purpose', 'An unrelated edit');

    expect(window.localStorage.getItem('redTeamConfig')).toContain('danger-full-access');
    expect(window.localStorage.getItem('redTeamTargetConfigValidation')).toMatch(
      /^invalid-json:[a-z0-9-]+$/,
    );

    vi.resetModules();
    const { useRedTeamConfig: reloadedConfig } = await import('./useRedTeamConfig');
    const { useRedTeamTargetConfigValidation: reloadedValidation } = await import(
      './useRedTeamTargetConfigValidation'
    );
    expect(reloadedConfig.getState().config.target.config.sandbox_mode).toBe('danger-full-access');
    expect(reloadedValidation.getState().targetConfigError).toBe('Invalid JSON configuration');
  });

  it('reasserts the invalid marker after another tab clears all local storage', async () => {
    vi.resetModules();
    const { useRedTeamConfig: activeTabConfig } = await import('./useRedTeamConfig');
    const { useRedTeamTargetConfigValidation: activeTabValidation } = await import(
      './useRedTeamTargetConfigValidation'
    );
    activeTabConfig.getState().setFullConfig({
      ...activeTabConfig.getState().config,
      target: createCodingTarget('danger-full-access', 'Unsafe target'),
    });
    activeTabValidation.getState().setTargetConfigError('Invalid JSON configuration');

    window.localStorage.clear();
    dispatchStorageEvent(null, null);
    activeTabConfig.getState().updateApplicationDefinition('purpose', 'An unrelated edit');

    expect(window.localStorage.getItem('redTeamConfig')).toContain('danger-full-access');
    expect(window.localStorage.getItem('redTeamTargetConfigValidation')).toMatch(
      /^invalid-json:[a-z0-9-]+$/,
    );

    vi.resetModules();
    const { useRedTeamTargetConfigValidation: reloadedValidation } = await import(
      './useRedTeamTargetConfigValidation'
    );
    expect(reloadedValidation.getState().targetConfigError).toBe('Invalid JSON configuration');
  });

  it.each(['local', 'session'] as const)(
    'restores a valid fallback cookie when the %s marker is corrupt',
    async (storage) => {
      window.localStorage.removeItem('redTeamTargetConfigValidation');
      window.sessionStorage.removeItem('redTeamTargetConfigValidation');
      if (storage === 'local') {
        window.localStorage.setItem('redTeamTargetConfigValidation', 'corrupt');
      } else {
        window.sessionStorage.setItem('redTeamTargetConfigValidation', 'corrupt');
      }
      document.cookie = 'redTeamTargetConfigValidation=invalid-json; Path=/; SameSite=Lax';

      try {
        vi.resetModules();
        const { useRedTeamTargetConfigValidation: reloadedValidation } = await import(
          './useRedTeamTargetConfigValidation'
        );
        expect(reloadedValidation.getState().targetConfigError).toBe('Invalid JSON configuration');
      } finally {
        useRedTeamTargetConfigValidation.getState().clearTargetConfigValidation();
      }
    },
  );

  it('keeps the invalid marker after a quota-fallback tab is closed and reopened', async () => {
    useRedTeamConfig.getState().setFullConfig({
      ...useRedTeamConfig.getState().config,
      target: createCodingTarget('danger-full-access', 'Unsafe target'),
    });
    const originalSetItem = Storage.prototype.setItem;
    const originalCookieDescriptor = Object.getOwnPropertyDescriptor(document, 'cookie');
    let persistentCookie = '';
    Object.defineProperty(document, 'cookie', {
      configurable: true,
      get: () => persistentCookie,
      set: (value: string) => {
        if (value.includes('Max-Age=0')) {
          persistentCookie = '';
        } else if (/Max-Age=[1-9]\d*/.test(value)) {
          persistentCookie = value.split(';')[0];
        }
      },
    });
    const setItem = vi
      .spyOn(Storage.prototype, 'setItem')
      .mockImplementation(
        createQuotaExceededSetItem(originalSetItem, 'redTeamTargetConfigValidation'),
      );

    try {
      useRedTeamTargetConfigValidation
        .getState()
        .setTargetConfigError('Invalid JSON configuration');
      expect(window.localStorage.getItem('redTeamTargetConfigValidation')).toMatch(
        /^clear:[a-z0-9-]+:[a-z0-9]+:[a-f0-9]{64}$/,
      );
      expect(window.sessionStorage.getItem('redTeamTargetConfigValidation')).toMatch(
        /^invalid-json:[a-z0-9-]+$/,
      );
      expect(document.cookie).toContain('redTeamTargetConfigValidation=invalid-json');

      window.sessionStorage.clear();
      setItem.mockRestore();
      vi.resetModules();
      const { useRedTeamConfig: reopenedConfig } = await import('./useRedTeamConfig');
      const { useRedTeamTargetConfigValidation: reopenedValidation } = await import(
        './useRedTeamTargetConfigValidation'
      );

      expect(reopenedConfig.getState().config.target.config.sandbox_mode).toBe(
        'danger-full-access',
      );
      expect(reopenedValidation.getState().targetConfigError).toBe('Invalid JSON configuration');
    } finally {
      setItem.mockRestore();
      if (originalCookieDescriptor) {
        Object.defineProperty(document, 'cookie', originalCookieDescriptor);
      } else {
        Reflect.deleteProperty(document, 'cookie');
      }
      useRedTeamTargetConfigValidation.getState().clearTargetConfigValidation();
    }
  });

  it('reasserts a quota-fallback cookie before a stale config edit is persisted', async () => {
    vi.resetModules();
    const { useRedTeamConfig: activeTabConfig } = await import('./useRedTeamConfig');
    const { useRedTeamTargetConfigValidation: activeTabValidation } = await import(
      './useRedTeamTargetConfigValidation'
    );
    activeTabConfig.getState().setFullConfig({
      ...activeTabConfig.getState().config,
      target: createCodingTarget('danger-full-access', 'Unsafe target'),
    });
    const setItem = mockLocalStorageQuotaExceeded('redTeamTargetConfigValidation');

    try {
      activeTabValidation.getState().setTargetConfigError('Invalid JSON configuration');
      expect(document.cookie).toContain('redTeamTargetConfigValidation=invalid-json');

      document.cookie = 'redTeamTargetConfigValidation=; Max-Age=0; Path=/; SameSite=Lax';
      activeTabConfig.getState().updateApplicationDefinition('purpose', 'An unrelated edit');
      expect(window.localStorage.getItem('redTeamConfig')).toContain('danger-full-access');
      expect(document.cookie).toContain('redTeamTargetConfigValidation=invalid-json');

      window.sessionStorage.clear();
      setItem.mockRestore();
      vi.resetModules();
      const { useRedTeamTargetConfigValidation: reopenedValidation } = await import(
        './useRedTeamTargetConfigValidation'
      );
      expect(reopenedValidation.getState().targetConfigError).toBe('Invalid JSON configuration');
    } finally {
      setItem.mockRestore();
      activeTabValidation.getState().clearTargetConfigValidation();
    }
  });

  it('does not rebroadcast a durable session marker when local storage and cookies are unavailable', async () => {
    const sent: string[] = [];
    class MockBroadcastChannel {
      addEventListener(_type: 'message', _listener: (event: MessageEvent<unknown>) => void) {}
      postMessage(data: unknown) {
        if (typeof data === 'string') {
          sent.push(data);
        }
      }
      close() {}
    }
    mockBrowserProperty(
      globalThis,
      'BroadcastChannel',
      MockBroadcastChannel as unknown as typeof BroadcastChannel,
    );

    vi.resetModules();
    const { useRedTeamConfig: activeTabConfig } = await import('./useRedTeamConfig');
    const { useRedTeamTargetConfigValidation: activeTabValidation } = await import(
      './useRedTeamTargetConfigValidation'
    );
    activeTabConfig.getState().setFullConfig({
      ...activeTabConfig.getState().config,
      target: createCodingTarget('danger-full-access', 'Unsafe target'),
    });

    const setItem = mockLocalStorageQuotaExceeded('redTeamTargetConfigValidation');
    const originalCookieDescriptor = Object.getOwnPropertyDescriptor(document, 'cookie');
    Object.defineProperty(document, 'cookie', {
      configurable: true,
      get: () => '',
      set: () => {
        throw new DOMException('Cookie storage is unavailable.', 'SecurityError');
      },
    });

    try {
      activeTabValidation.getState().setTargetConfigError('Invalid JSON configuration');
      const sessionMarker = window.sessionStorage.getItem('redTeamTargetConfigValidation');
      expect(sessionMarker).toMatch(/^invalid-json:[a-z0-9-]+$/);
      expect(sent).toContain(sessionMarker);
      sent.length = 0;

      activeTabValidation.getState().reassertTargetConfigValidation();
      activeTabConfig.getState().updateApplicationDefinition('purpose', 'An unrelated edit');

      expect(sent).toEqual([]);
      expect(window.sessionStorage.getItem('redTeamTargetConfigValidation')).toBe(sessionMarker);
      expect(activeTabValidation.getState().targetConfigError).toBe('Invalid JSON configuration');
    } finally {
      setItem.mockRestore();
      if (originalCookieDescriptor) {
        Object.defineProperty(document, 'cookie', originalCookieDescriptor);
      } else {
        Reflect.deleteProperty(document, 'cookie');
      }
      restoreBrowserMocks();
    }
  });

  it('broadcasts a validation marker to an already-open tab when local storage is full', async () => {
    const peers = new Set<MockBroadcastChannel>();

    class MockBroadcastChannel {
      readonly name: string;
      private readonly listeners = new Set<(event: MessageEvent<unknown>) => void>();

      constructor(name: string) {
        this.name = name;
        peers.add(this);
      }

      addEventListener(_type: 'message', listener: (event: MessageEvent<unknown>) => void) {
        this.listeners.add(listener);
      }

      postMessage(data: unknown) {
        for (const peer of peers) {
          if (peer !== this && peer.name === this.name) {
            for (const listener of peer.listeners) {
              listener({ data } as MessageEvent<unknown>);
            }
          }
        }
      }

      close() {
        peers.delete(this);
      }
    }

    mockBrowserProperty(
      globalThis,
      'BroadcastChannel',
      MockBroadcastChannel as unknown as typeof BroadcastChannel,
    );
    mockBrowserProperty(window, 'localStorage', {
      getItem: () => {
        throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
      },
      setItem: () => {
        throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
      },
      removeItem: () => {
        throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
      },
      clear: vi.fn(),
      key: vi.fn(),
      length: 0,
    } as Storage);

    try {
      vi.resetModules();
      const { useRedTeamTargetConfigValidation: senderValidation } = await import(
        './useRedTeamTargetConfigValidation'
      );
      const existingTab = new MockBroadcastChannel('redTeamTargetConfigValidation');
      const received: unknown[] = [];
      existingTab.addEventListener('message', (event) => received.push(event.data));

      senderValidation.getState().setTargetConfigError('Invalid JSON configuration');

      expect(window.sessionStorage.getItem('redTeamTargetConfigValidation')).toMatch(
        /^invalid-json:[a-z0-9-]+$/,
      );
      expect(received).toEqual([expect.stringMatching(/^invalid-json:[a-z0-9-]+$/)]);

      senderValidation.setState({ targetConfigError: null });
      window.sessionStorage.removeItem('redTeamTargetConfigValidation');
      existingTab.postMessage('invalid-json');
      expect(senderValidation.getState().targetConfigError).toBe('Invalid JSON configuration');
      expect(window.sessionStorage.getItem('redTeamTargetConfigValidation')).toBe('invalid-json');
      expect(received).toEqual([expect.stringMatching(/^invalid-json:[a-z0-9-]+$/)]);

      vi.resetModules();
      const { useRedTeamTargetConfigValidation: reloadedReceiverValidation } = await import(
        './useRedTeamTargetConfigValidation'
      );
      expect(reloadedReceiverValidation.getState().targetConfigError).toBe(
        'Invalid JSON configuration',
      );

      existingTab.postMessage(null);
      existingTab.postMessage('{"apiKey":"should-not-be-accepted"}');
      existingTab.postMessage(`clear:1:${'0'.repeat(64)}`);
      expect(reloadedReceiverValidation.getState().targetConfigError).toBe(
        'Invalid JSON configuration',
      );
      existingTab.close();
    } finally {
      restoreBrowserMocks();
      useRedTeamTargetConfigValidation.getState().clearTargetConfigValidation();
    }
  });

  it('broadcasts a credential-free clear marker and reconciles a stale target before unblocking', async () => {
    const originalSetItem = Storage.prototype.setItem;
    const setItem = vi
      .spyOn(Storage.prototype, 'setItem')
      .mockImplementation(
        createQuotaExceededSetItem(originalSetItem, 'redTeamTargetConfigValidation'),
      );
    const peers = new Set<MockBroadcastChannel>();

    class MockBroadcastChannel {
      readonly name: string;
      private readonly listeners = new Set<(event: MessageEvent<unknown>) => void>();

      constructor(name: string) {
        this.name = name;
        peers.add(this);
      }

      addEventListener(_type: 'message', listener: (event: MessageEvent<unknown>) => void) {
        this.listeners.add(listener);
      }

      postMessage(data: unknown) {
        for (const peer of peers) {
          if (peer !== this && peer.name === this.name) {
            for (const listener of peer.listeners) {
              listener({ data } as MessageEvent<unknown>);
            }
          }
        }
      }

      close() {
        peers.delete(this);
      }
    }

    mockBrowserProperty(
      globalThis,
      'BroadcastChannel',
      MockBroadcastChannel as unknown as typeof BroadcastChannel,
    );

    try {
      vi.resetModules();
      const { useRedTeamConfig: staleTabConfig } = await import('./useRedTeamConfig');
      const { useRedTeamTargetConfigValidation: staleTabValidation } = await import(
        './useRedTeamTargetConfigValidation'
      );
      staleTabConfig.getState().setFullConfig({
        ...staleTabConfig.getState().config,
        target: {
          id: 'openinterpreter',
          label: 'Coding target',
          config: { sandbox_mode: 'danger-full-access', apiKey: 'should-not-be-broadcast' },
        },
      });
      staleTabValidation.getState().setTargetConfigError('Invalid JSON configuration');

      const persistedConfig = JSON.parse(window.localStorage.getItem('redTeamConfig')!);
      persistedConfig.state.config.description = 'Corrected tab description';
      persistedConfig.state.config.target.config = createPrivateTargetConfig();
      originalSetItem.call(window.localStorage, 'redTeamConfig', JSON.stringify(persistedConfig));

      const correctedTab = new MockBroadcastChannel('redTeamTargetConfigValidation');
      const received: unknown[] = [];
      correctedTab.addEventListener('message', (event) => received.push(event.data));

      staleTabValidation.getState().clearTargetConfigValidation();
      expect(received).toEqual([
        expect.stringMatching(/^clear:[a-z0-9-]+:[a-z0-9]+:[a-f0-9]{64}$/),
      ]);
      expect(received[0]).not.toContain('should-not-be-broadcast');
      expect(received[0]).not.toContain('sandbox_mode');

      staleTabValidation.getState().setTargetConfigError('Invalid JSON configuration');
      persistedConfig.state.config.target.config = {
        sandbox_mode: 'danger-full-access',
        apiKey: 'should-not-be-broadcast',
      };
      originalSetItem.call(window.localStorage, 'redTeamConfig', JSON.stringify(persistedConfig));
      correctedTab.postMessage(received[0]);
      expect(staleTabValidation.getState().targetConfigError).toBe('Invalid JSON configuration');
      expect(staleTabConfig.getState().config.target.config.sandbox_mode).toBe(
        'danger-full-access',
      );

      persistedConfig.state.config.target.config = createPrivateTargetConfig();
      originalSetItem.call(window.localStorage, 'redTeamConfig', JSON.stringify(persistedConfig));

      correctedTab.postMessage(received[0]);
      dispatchStorageEvent('redTeamTargetConfigValidation', 'invalid-json');
      correctedTab.postMessage('invalid-json');
      expect(staleTabValidation.getState().targetConfigError).toBe('Invalid JSON configuration');
      const legacyClear = (received[0] as string).replace(/^clear:[a-z0-9-]+:/, 'clear:legacy:');
      correctedTab.postMessage(legacyClear);
      expect(staleTabValidation.getState().targetConfigError).toBe('Invalid JSON configuration');
      expect(staleTabValidation.getState().targetConfigDraft).toBeNull();

      staleTabConfig.getState().setFullConfig(persistedConfig.state.config);

      expect(staleTabValidation.getState().targetConfigError).toBeNull();
      expect(staleTabConfig.getState().config.target.config).toEqual({
        sandbox_mode: 'read-only',
        apiKey: 'should-not-be-broadcast',
      });
      expect(staleTabConfig.getState().config.description).toBe('Corrected tab description');
      correctedTab.close();
    } finally {
      setItem.mockRestore();
      restoreBrowserMocks();
      useRedTeamTargetConfigValidation.getState().clearTargetConfigValidation();
    }
  });

  it('does not derive durable reconciliation markers from target credentials', () => {
    const originalSetItem = Storage.prototype.setItem;
    const setItem = vi
      .spyOn(Storage.prototype, 'setItem')
      .mockImplementation(
        createQuotaExceededSetItem(originalSetItem, 'redTeamTargetConfigValidation'),
      );

    const clearWithCredentials = (credential: string, sandboxMode = 'read-only'): string => {
      const persistedConfig = JSON.parse(window.localStorage.getItem('redTeamConfig')!);
      persistedConfig.state.config.target.config = {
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
      };
      originalSetItem.call(window.localStorage, 'redTeamConfig', JSON.stringify(persistedConfig));
      useRedTeamTargetConfigValidation
        .getState()
        .setTargetConfigError('Invalid JSON configuration');
      useRedTeamTargetConfigValidation.getState().clearTargetConfigValidation();
      const marker = document.cookie
        .split(';')
        .map((cookie) => cookie.trim())
        .find((cookie) => cookie.startsWith('redTeamTargetConfigValidation='))
        ?.slice('redTeamTargetConfigValidation='.length);
      return marker ?? '';
    };

    try {
      useRedTeamConfig.getState().setFullConfig({
        ...useRedTeamConfig.getState().config,
        target: createCodingTarget('read-only'),
      });

      const firstMarker = clearWithCredentials('candidate-a');
      const secondMarker = clearWithCredentials('candidate-b');
      const changedTargetMarker = clearWithCredentials('candidate-b', 'danger-full-access');

      expect(firstMarker).toMatch(/^clear:[a-z0-9-]+:[a-z0-9]+:[a-f0-9]{64}$/);
      expect(secondMarker).toMatch(/^clear:[a-z0-9-]+:[a-z0-9]+:[a-f0-9]{64}$/);
      expect(changedTargetMarker).toMatch(/^clear:[a-z0-9-]+:[a-z0-9]+:[a-f0-9]{64}$/);
      expect(firstMarker.split(':').slice(2)).toEqual(secondMarker.split(':').slice(2));
      expect(secondMarker.split(':').slice(2)).not.toEqual(changedTargetMarker.split(':').slice(2));
      expect(firstMarker).not.toContain('candidate-a');
      expect(secondMarker).not.toContain('candidate-b');
    } finally {
      setItem.mockRestore();
      useRedTeamTargetConfigValidation.getState().clearTargetConfigValidation();
    }
  });

  it('keeps a new invalid draft blocked when quota prevents replacing an older clear marker', async () => {
    const peers = new Set<MockBroadcastChannel>();
    class MockBroadcastChannel {
      readonly name: string;
      private readonly listeners = new Set<(event: MessageEvent<unknown>) => void>();

      constructor(name: string) {
        this.name = name;
        peers.add(this);
      }
      addEventListener(_type: 'message', listener: (event: MessageEvent<unknown>) => void) {
        this.listeners.add(listener);
      }
      postMessage(data: unknown) {
        for (const peer of peers) {
          if (peer !== this && peer.name === this.name) {
            for (const listener of peer.listeners) {
              listener({ data } as MessageEvent<unknown>);
            }
          }
        }
      }
      close() {
        peers.delete(this);
      }
    }
    mockBrowserProperty(
      globalThis,
      'BroadcastChannel',
      MockBroadcastChannel as unknown as typeof BroadcastChannel,
    );

    const originalSetItem = Storage.prototype.setItem;
    let setItem: ReturnType<typeof vi.spyOn> | undefined;
    try {
      vi.resetModules();
      const { useRedTeamConfig: tabConfig } = await import('./useRedTeamConfig');
      const { useRedTeamTargetConfigValidation: tabValidation } = await import(
        './useRedTeamTargetConfigValidation'
      );
      tabConfig.getState().setFullConfig({
        ...tabConfig.getState().config,
        target: createCodingTarget('read-only'),
      });
      const clearMarker = window.localStorage.getItem('redTeamTargetConfigValidation');
      expect(clearMarker).toMatch(/^clear:[a-z0-9-]+:[a-z0-9]+:[a-f0-9]{64}$/);

      setItem = vi
        .spyOn(Storage.prototype, 'setItem')
        .mockImplementation(
          createQuotaExceededSetItem(originalSetItem, 'redTeamTargetConfigValidation'),
        );
      const otherTab = new MockBroadcastChannel('redTeamTargetConfigValidation');
      const received: unknown[] = [];
      otherTab.addEventListener('message', (event) => received.push(event.data));
      tabValidation.getState().setTargetConfigDraft('{"sandbox_mode":"danger-full-access",}');
      tabValidation.getState().setTargetConfigError('Invalid JSON configuration');

      expect(window.localStorage.getItem('redTeamTargetConfigValidation')).toBe(clearMarker);
      expect(window.sessionStorage.getItem('redTeamTargetConfigValidation')).toMatch(
        /^invalid-json:[a-z0-9-]+$/,
      );
      expect(received).toEqual([expect.stringMatching(/^invalid-json:[a-z0-9-]+$/)]);

      otherTab.postMessage('invalid-json');
      expect(tabValidation.getState().targetConfigError).toBe('Invalid JSON configuration');
      expect(tabValidation.getState().targetConfigDraft).toBe(
        '{"sandbox_mode":"danger-full-access",}',
      );
      otherTab.close();
    } finally {
      setItem?.mockRestore();
      restoreBrowserMocks();
      useRedTeamTargetConfigValidation.getState().clearTargetConfigValidation();
    }
  });

  it('ignores a delayed invalid broadcast whose token has already been cleared', async () => {
    const peers = new Set<MockBroadcastChannel>();
    class MockBroadcastChannel {
      readonly name: string;
      readonly listeners = new Set<(event: MessageEvent<unknown>) => void>();

      constructor(name: string) {
        this.name = name;
        peers.add(this);
      }
      addEventListener(_type: 'message', listener: (event: MessageEvent<unknown>) => void) {
        this.listeners.add(listener);
      }
      postMessage(_data: unknown) {}
      emit(data: unknown) {
        for (const peer of peers) {
          if (peer !== this && peer.name === this.name) {
            for (const listener of peer.listeners) {
              listener({ data } as MessageEvent<unknown>);
            }
          }
        }
      }
      close() {
        peers.delete(this);
      }
    }
    mockBrowserProperty(
      globalThis,
      'BroadcastChannel',
      MockBroadcastChannel as unknown as typeof BroadcastChannel,
    );

    try {
      vi.resetModules();
      const { useRedTeamConfig: tabConfig } = await import('./useRedTeamConfig');
      const { useRedTeamTargetConfigValidation: tabValidation } = await import(
        './useRedTeamTargetConfigValidation'
      );
      tabConfig.getState().setFullConfig({
        ...tabConfig.getState().config,
        target: createCodingTarget('danger-full-access'),
      });
      tabValidation.getState().setTargetConfigDraft('{"sandbox_mode":"read-only",}');
      tabValidation.getState().setTargetConfigError('Invalid JSON configuration');
      const oldInvalid = window.localStorage.getItem('redTeamTargetConfigValidation');
      expect(oldInvalid).toMatch(/^invalid-json:[a-z0-9-]+$/);

      tabConfig.getState().setFullConfig({
        ...tabConfig.getState().config,
        target: createCodingTarget('read-only'),
      });
      const clearMarker = window.localStorage.getItem('redTeamTargetConfigValidation');
      expect(clearMarker).toMatch(/^clear:[a-z0-9-]+:[a-z0-9]+:[a-f0-9]{64}$/);
      expect(tabValidation.getState().targetConfigError).toBeNull();

      new MockBroadcastChannel('redTeamTargetConfigValidation').emit(oldInvalid);

      expect(tabValidation.getState().targetConfigError).toBeNull();
      expect(tabValidation.getState().targetConfigDraft).toBeNull();
      expect(window.localStorage.getItem('redTeamTargetConfigValidation')).toBe(clearMarker);
    } finally {
      restoreBrowserMocks();
      useRedTeamTargetConfigValidation.getState().clearTargetConfigValidation();
    }
  });

  it('keeps a token-matched broadcast invalid marker blocked when a quota-fallback tab reloads before its reconciler', async () => {
    const peers = new Set<MockBroadcastChannel>();
    class MockBroadcastChannel {
      readonly name: string;
      readonly listeners = new Set<(event: MessageEvent<unknown>) => void>();

      constructor(name: string) {
        this.name = name;
        peers.add(this);
      }
      addEventListener(_type: 'message', listener: (event: MessageEvent<unknown>) => void) {
        this.listeners.add(listener);
      }
      postMessage(_data: unknown) {}
      emit(data: unknown) {
        for (const peer of peers) {
          if (peer !== this && peer.name === this.name) {
            for (const listener of peer.listeners) {
              listener({ data } as MessageEvent<unknown>);
            }
          }
        }
      }
      close() {
        peers.delete(this);
      }
    }
    mockBrowserProperty(
      globalThis,
      'BroadcastChannel',
      MockBroadcastChannel as unknown as typeof BroadcastChannel,
    );
    const setItem = mockLocalStorageQuotaExceeded('redTeamTargetConfigValidation');

    try {
      vi.resetModules();
      const { useRedTeamConfig: tabConfig } = await import('./useRedTeamConfig');
      const { useRedTeamTargetConfigValidation: tabValidation } = await import(
        './useRedTeamTargetConfigValidation'
      );
      tabConfig.getState().setFullConfig({
        ...tabConfig.getState().config,
        target: createCodingTarget('danger-full-access'),
      });
      tabValidation.getState().setTargetConfigDraft('{"sandbox_mode":"read-only",}');
      tabValidation.getState().setTargetConfigError('Invalid JSON configuration');
      const oldInvalid = window.sessionStorage.getItem('redTeamTargetConfigValidation');
      expect(oldInvalid).toMatch(/^invalid-json:[a-z0-9-]+$/);

      tabConfig.getState().setFullConfig({
        ...tabConfig.getState().config,
        target: createCodingTarget('read-only'),
      });
      const clearMarker = window.sessionStorage.getItem('redTeamTargetConfigValidation');
      expect(clearMarker).toMatch(/^clear:[a-z0-9-]+:[a-z0-9]+:[a-f0-9]{64}$/);

      vi.resetModules();
      const { useRedTeamTargetConfigValidation: reloadedValidation } = await import(
        './useRedTeamTargetConfigValidation'
      );
      expect(reloadedValidation.getState().targetConfigError).toBeNull();

      new MockBroadcastChannel('redTeamTargetConfigValidation').emit(oldInvalid);

      expect(reloadedValidation.getState().targetConfigError).toBe('Invalid JSON configuration');
      expect(window.sessionStorage.getItem('redTeamTargetConfigValidation')).toBe(oldInvalid);
      vi.resetModules();
      const { useRedTeamTargetConfigValidation: blockedValidation } = await import(
        './useRedTeamTargetConfigValidation'
      );
      expect(blockedValidation.getState().targetConfigError).toBe('Invalid JSON configuration');
    } finally {
      setItem.mockRestore();
      restoreBrowserMocks();
      useRedTeamTargetConfigValidation.getState().clearTargetConfigValidation();
    }
  });

  it('does not consume an invalid token when a stale clear no longer matches the persisted target', async () => {
    const peers = new Set<MockBroadcastChannel>();
    class MockBroadcastChannel {
      readonly name: string;
      readonly listeners = new Set<(event: MessageEvent<unknown>) => void>();

      constructor(name: string) {
        this.name = name;
        peers.add(this);
      }
      addEventListener(_type: 'message', listener: (event: MessageEvent<unknown>) => void) {
        this.listeners.add(listener);
      }
      postMessage(_data: unknown) {}
      emit(data: unknown) {
        for (const peer of peers) {
          if (peer !== this && peer.name === this.name) {
            for (const listener of peer.listeners) {
              listener({ data } as MessageEvent<unknown>);
            }
          }
        }
      }
      close() {
        peers.delete(this);
      }
    }
    mockBrowserProperty(
      globalThis,
      'BroadcastChannel',
      MockBroadcastChannel as unknown as typeof BroadcastChannel,
    );

    try {
      vi.resetModules();
      const { useRedTeamConfig: tabConfig } = await import('./useRedTeamConfig');
      const { useRedTeamTargetConfigValidation: tabValidation } = await import(
        './useRedTeamTargetConfigValidation'
      );
      tabConfig.getState().setFullConfig({
        ...tabConfig.getState().config,
        target: createCodingTarget('danger-full-access'),
      });
      tabValidation.getState().setTargetConfigDraft('{"sandbox_mode":"read-only",}');
      tabValidation.getState().setTargetConfigError('Invalid JSON configuration');
      const oldInvalid = window.localStorage.getItem('redTeamTargetConfigValidation');
      expect(oldInvalid).toMatch(/^invalid-json:[a-z0-9-]+$/);
      tabConfig.getState().setFullConfig({
        ...tabConfig.getState().config,
        target: createCodingTarget('read-only'),
      });
      const staleClear = window.localStorage.getItem('redTeamTargetConfigValidation');
      expect(staleClear).toMatch(/^clear:[a-z0-9-]+:[a-z0-9]+:[a-f0-9]{64}$/);
      const persistedConfig = JSON.parse(window.localStorage.getItem('redTeamConfig')!);
      persistedConfig.state.config.target.config.sandbox_mode = 'danger-full-access';
      window.localStorage.setItem('redTeamConfig', JSON.stringify(persistedConfig));

      new MockBroadcastChannel('redTeamTargetConfigValidation').emit(oldInvalid);

      expect(tabValidation.getState().targetConfigError).toBe('Invalid JSON configuration');
      expect(window.localStorage.getItem('redTeamTargetConfigValidation')).toBe(oldInvalid);
      window.localStorage.setItem('redTeamTargetConfigValidation', staleClear!);

      vi.resetModules();
      const { useRedTeamTargetConfigValidation: reloadedValidation } = await import(
        './useRedTeamTargetConfigValidation'
      );
      expect(reloadedValidation.getState().targetConfigError).toBeNull();

      new MockBroadcastChannel('redTeamTargetConfigValidation').emit(oldInvalid);

      expect(reloadedValidation.getState().targetConfigError).toBe('Invalid JSON configuration');
      expect(window.localStorage.getItem('redTeamTargetConfigValidation')).toBe(oldInvalid);

      const unsafePersistedConfig = JSON.parse(window.localStorage.getItem('redTeamConfig')!);
      unsafePersistedConfig.state.config.target.config = null;
      window.localStorage.setItem('redTeamConfig', JSON.stringify(unsafePersistedConfig));
      reloadedValidation.getState().clearTargetConfigValidation();
      expect(window.localStorage.getItem('redTeamTargetConfigValidation')).toBeNull();

      new MockBroadcastChannel('redTeamTargetConfigValidation').emit(oldInvalid);

      expect(reloadedValidation.getState().targetConfigError).toBe('Invalid JSON configuration');
      expect(window.localStorage.getItem('redTeamTargetConfigValidation')).toBe(oldInvalid);
    } finally {
      restoreBrowserMocks();
      useRedTeamTargetConfigValidation.getState().clearTargetConfigValidation();
    }
  });

  it.each(['session', 'cookie'] as const)(
    'does not restore a stale local invalid marker when an authenticated %s clear consumed its token',
    async (fallback) => {
      useRedTeamConfig.getState().setFullConfig({
        ...useRedTeamConfig.getState().config,
        target: createLabeledFoundationProvider('openai:gpt-5', 'Foundation target', 0.3),
      });
      useRedTeamTargetConfigValidation.getState().setTargetConfigDraft('{"temperature":,}');
      useRedTeamTargetConfigValidation
        .getState()
        .setTargetConfigError('Invalid JSON configuration');
      const invalidMarker = window.localStorage.getItem('redTeamTargetConfigValidation');
      expect(invalidMarker).toMatch(/^invalid-json:[a-z0-9-]+$/);
      const setItem = mockLocalStorageQuotaExceeded('redTeamTargetConfigValidation');
      try {
        useRedTeamTargetConfigValidation.getState().clearTargetConfigValidation();
        expect(window.localStorage.getItem('redTeamTargetConfigValidation')).toBe(invalidMarker);
        const fallbackClear = window.sessionStorage.getItem('redTeamTargetConfigValidation');
        expect(fallbackClear).toMatch(/^clear:[a-z0-9-]+:[a-z0-9]+:[a-f0-9]{64}$/);
        expect(fallbackClear?.split(':')[1]).toBe(invalidMarker?.split(':')[1]);
      } finally {
        setItem.mockRestore();
      }
      if (fallback === 'cookie') {
        window.sessionStorage.removeItem('redTeamTargetConfigValidation');
      }

      vi.resetModules();
      const { useRedTeamTargetConfigValidation: reloadedValidation } = await import(
        './useRedTeamTargetConfigValidation'
      );
      expect(reloadedValidation.getState().targetConfigError).toBeNull();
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
      useRedTeamConfig.getState().setFullConfig({
        ...useRedTeamConfig.getState().config,
        target: createLabeledFoundationProvider('openai:gpt-5', 'Foundation target', 0.3),
      });
      useRedTeamTargetConfigValidation.getState().setTargetConfigDraft('{"temperature":,}');
      useRedTeamTargetConfigValidation
        .getState()
        .setTargetConfigError('Invalid JSON configuration');
      const oldInvalid = window.localStorage.getItem('redTeamTargetConfigValidation');
      const setItem = mockLocalStorageQuotaExceeded('redTeamTargetConfigValidation');
      try {
        useRedTeamTargetConfigValidation.getState().clearTargetConfigValidation();
      } finally {
        setItem.mockRestore();
      }
      const fallbackClear = window.sessionStorage.getItem('redTeamTargetConfigValidation')!;
      expect(fallbackClear).toMatch(/^clear:[a-z0-9-]+:[a-z0-9]+:[a-f0-9]{64}$/);
      const newerInvalid = 'invalid-json:newer-tab-token';
      let expectedLocalInvalid = oldInvalid;
      if (interference === 'session-invalid') {
        window.sessionStorage.setItem('redTeamTargetConfigValidation', newerInvalid);
      } else if (interference === 'cookie-invalid') {
        document.cookie = `redTeamTargetConfigValidation=${newerInvalid}; Path=/; SameSite=Lax`;
      } else if (interference === 'mismatched-clear') {
        window.sessionStorage.setItem(
          'redTeamTargetConfigValidation',
          fallbackClear.replace(/^clear:[a-z0-9-]+:/, 'clear:other-tab-token:'),
        );
        document.cookie = `redTeamTargetConfigValidation=${fallbackClear.replace(/^clear:[a-z0-9-]+:/, 'clear:other-tab-token:')}; Path=/; SameSite=Lax`;
      } else if (interference === 'mismatched-fingerprint') {
        const corruptedClear = `${fallbackClear.slice(0, -1)}${fallbackClear.endsWith('0') ? '1' : '0'}`;
        window.sessionStorage.setItem('redTeamTargetConfigValidation', corruptedClear);
        document.cookie = `redTeamTargetConfigValidation=${corruptedClear}; Path=/; SameSite=Lax`;
      } else {
        expectedLocalInvalid = 'invalid-json';
        window.localStorage.setItem('redTeamTargetConfigValidation', expectedLocalInvalid);
        const legacyClear = fallbackClear.replace(/^clear:[a-z0-9-]+:/, 'clear:legacy:');
        window.sessionStorage.setItem('redTeamTargetConfigValidation', legacyClear);
        document.cookie = `redTeamTargetConfigValidation=${legacyClear}; Path=/; SameSite=Lax`;
      }

      vi.resetModules();
      const { useRedTeamTargetConfigValidation: reloadedValidation } = await import(
        './useRedTeamTargetConfigValidation'
      );

      expect(window.localStorage.getItem('redTeamTargetConfigValidation')).toBe(
        expectedLocalInvalid,
      );
      expect(reloadedValidation.getState().targetConfigError).toBe('Invalid JSON configuration');
    },
  );

  it('does not clear a newer quota-fallback draft on a queued older invalid event', async () => {
    vi.resetModules();
    const { useRedTeamConfig: tabConfig } = await import('./useRedTeamConfig');
    const { useRedTeamTargetConfigValidation: tabValidation } = await import(
      './useRedTeamTargetConfigValidation'
    );
    tabConfig.getState().setFullConfig({
      ...tabConfig.getState().config,
      target: createLabeledFoundationProvider('openai:gpt-5', 'Foundation target', 0.3),
    });
    tabValidation.getState().setTargetConfigDraft('{"temperature":,}');
    tabValidation.getState().setTargetConfigError('Invalid JSON configuration');
    const olderInvalid = window.localStorage.getItem('redTeamTargetConfigValidation');
    expect(olderInvalid).toMatch(/^invalid-json:[a-z0-9-]+$/);
    tabValidation.getState().clearTargetConfigValidation();
    const olderClear = window.localStorage.getItem('redTeamTargetConfigValidation');
    expect(olderClear).toMatch(/^clear:[a-z0-9-]+:[a-z0-9]+:[a-f0-9]{64}$/);
    const setItem = mockLocalStorageQuotaExceeded('redTeamTargetConfigValidation');
    try {
      tabValidation.getState().setTargetConfigDraft('{"temperature":"newer",}');
      tabValidation.getState().setTargetConfigError('Invalid JSON configuration');
      const newerInvalid = window.sessionStorage.getItem('redTeamTargetConfigValidation');
      expect(newerInvalid).toMatch(/^invalid-json:[a-z0-9-]+$/);
      expect(newerInvalid).not.toBe(olderInvalid);
      expect(window.localStorage.getItem('redTeamTargetConfigValidation')).toBe(olderClear);

      dispatchStorageEvent('redTeamTargetConfigValidation', olderInvalid);

      expect(tabValidation.getState().targetConfigError).toBe('Invalid JSON configuration');
      expect(tabValidation.getState().targetConfigDraft).toBe('{"temperature":"newer",}');
      expect(window.sessionStorage.getItem('redTeamTargetConfigValidation')).toBe(newerInvalid);
      vi.resetModules();
      const { useRedTeamTargetConfigValidation: reloadedValidation } = await import(
        './useRedTeamTargetConfigValidation'
      );
      expect(reloadedValidation.getState().targetConfigError).toBe('Invalid JSON configuration');
    } finally {
      setItem.mockRestore();
    }
  });

  it('does not clear a newer quota-fallback draft on a queued older broadcast invalid event', async () => {
    const peers = new Set<MockBroadcastChannel>();
    class MockBroadcastChannel {
      readonly name: string;
      readonly listeners = new Set<(event: MessageEvent<unknown>) => void>();

      constructor(name: string) {
        this.name = name;
        peers.add(this);
      }
      addEventListener(_type: 'message', listener: (event: MessageEvent<unknown>) => void) {
        this.listeners.add(listener);
      }
      postMessage(data: unknown) {
        for (const peer of peers) {
          if (peer !== this && peer.name === this.name) {
            for (const listener of peer.listeners) {
              listener({ data } as MessageEvent<unknown>);
            }
          }
        }
      }
      close() {
        peers.delete(this);
      }
    }
    mockBrowserProperty(
      globalThis,
      'BroadcastChannel',
      MockBroadcastChannel as unknown as typeof BroadcastChannel,
    );

    try {
      vi.resetModules();
      const { useRedTeamConfig: tabConfig } = await import('./useRedTeamConfig');
      const { useRedTeamTargetConfigValidation: tabValidation } = await import(
        './useRedTeamTargetConfigValidation'
      );
      tabConfig.getState().setFullConfig({
        ...tabConfig.getState().config,
        target: createLabeledFoundationProvider('openai:gpt-5', 'Foundation target', 0.3),
      });
      tabValidation.getState().setTargetConfigDraft('{"temperature":,}');
      tabValidation.getState().setTargetConfigError('Invalid JSON configuration');
      const olderInvalid = window.localStorage.getItem('redTeamTargetConfigValidation');
      expect(olderInvalid).toMatch(/^invalid-json:[a-z0-9-]+$/);
      tabValidation.getState().clearTargetConfigValidation();
      const olderClear = window.localStorage.getItem('redTeamTargetConfigValidation');
      expect(olderClear).toMatch(/^clear:[a-z0-9-]+:[a-z0-9]+:[a-f0-9]{64}$/);
      const setItem = mockLocalStorageQuotaExceeded('redTeamTargetConfigValidation');
      try {
        tabValidation.getState().setTargetConfigDraft('{"temperature":"newer",}');
        tabValidation.getState().setTargetConfigError('Invalid JSON configuration');
        const newerInvalid = window.sessionStorage.getItem('redTeamTargetConfigValidation');
        expect(newerInvalid).toMatch(/^invalid-json:[a-z0-9-]+$/);
        expect(newerInvalid).not.toBe(olderInvalid);
        expect(window.localStorage.getItem('redTeamTargetConfigValidation')).toBe(olderClear);

        new MockBroadcastChannel('redTeamTargetConfigValidation').postMessage(olderInvalid);

        expect(tabValidation.getState().targetConfigError).toBe('Invalid JSON configuration');
        expect(tabValidation.getState().targetConfigDraft).toBe('{"temperature":"newer",}');
        expect(window.sessionStorage.getItem('redTeamTargetConfigValidation')).toBe(newerInvalid);
        vi.resetModules();
        const { useRedTeamTargetConfigValidation: reloadedValidation } = await import(
          './useRedTeamTargetConfigValidation'
        );
        expect(reloadedValidation.getState().targetConfigError).toBe('Invalid JSON configuration');
      } finally {
        setItem.mockRestore();
      }
    } finally {
      restoreBrowserMocks();
    }
  });

  it.each([
    [
      'malformed JSON',
      'Invalid JSON configuration',
      '{"sandbox_mode":"read-only",}',
      '{"sandbox_mode":"danger-full-access",}',
      'invalid-json',
    ],
    ['non-object JSON', 'Configuration must be a JSON object', '[]', 'null', 'non-object-json'],
  ])(
    'ignores a delayed quota broadcast clear after a newer %s draft and converges on its correction',
    async (_case, error, firstDraft, secondDraft, kind) => {
      const peers = new Set<MockBroadcastChannel>();
      const sent: unknown[] = [];
      class MockBroadcastChannel {
        readonly name: string;
        readonly listeners = new Set<(event: MessageEvent<unknown>) => void>();

        constructor(name: string) {
          this.name = name;
          peers.add(this);
        }
        addEventListener(_type: 'message', listener: (event: MessageEvent<unknown>) => void) {
          this.listeners.add(listener);
        }
        postMessage(data: unknown) {
          sent.push(data);
        }
        close() {}
      }
      mockBrowserProperty(
        globalThis,
        'BroadcastChannel',
        MockBroadcastChannel as unknown as typeof BroadcastChannel,
      );
      const setItem = mockLocalStorageQuotaExceeded('redTeamTargetConfigValidation');
      const deliver = (data: unknown) => {
        for (const peer of peers) {
          for (const listener of peer.listeners) {
            listener({ data } as MessageEvent<unknown>);
          }
        }
      };

      try {
        vi.resetModules();
        const { useRedTeamConfig: originConfig } = await import('./useRedTeamConfig');
        const { useRedTeamTargetConfigValidation: originValidation } = await import(
          './useRedTeamTargetConfigValidation'
        );
        originConfig.getState().setFullConfig({
          ...originConfig.getState().config,
          target: createCodingTarget('danger-full-access'),
        });
        const clearFingerprint = sent.find(
          (message): message is string =>
            typeof message === 'string' && message.startsWith('clear:none:'),
        );
        expect(clearFingerprint).toMatch(/^clear:none:[a-z0-9]+:[a-f0-9]{64}$/);

        originValidation.getState().setTargetConfigDraft(firstDraft);
        originValidation.getState().setTargetConfigError(error);
        const firstMarker = window.sessionStorage.getItem('redTeamTargetConfigValidation')!;
        expect(firstMarker).toMatch(new RegExp(`^${kind}:[a-z0-9-]+$`));
        const firstToken = firstMarker.slice(kind.length + 1);
        const oldClear = clearFingerprint!.replace('clear:none:', `clear:${firstToken}:`);

        originValidation.getState().setTargetConfigDraft(secondDraft);
        const secondMarker = window.sessionStorage.getItem('redTeamTargetConfigValidation')!;
        expect(secondMarker).toMatch(new RegExp(`^${kind}:[a-z0-9-]+$`));
        expect(secondMarker).not.toBe(firstMarker);
        expect(sent).toContain(secondMarker);

        vi.resetModules();
        const { useRedTeamConfig: peerConfig } = await import('./useRedTeamConfig');
        const { useRedTeamTargetConfigValidation: peerValidation } = await import(
          './useRedTeamTargetConfigValidation'
        );
        expect(peerValidation.getState().targetConfigError).toBe(error);
        expect(peerValidation.getState().targetConfigDraft).toBeNull();

        deliver(oldClear);

        expect(originValidation.getState().targetConfigError).toBe(error);
        expect(originValidation.getState().targetConfigDraft).toBe(secondDraft);
        expect(peerValidation.getState().targetConfigError).toBe(error);
        expect(peerValidation.getState().targetConfigDraft).toBeNull();

        originConfig.getState().setFullConfig({
          ...originConfig.getState().config,
          description: 'Corrected configuration',
          target: createCodingTarget('read-only'),
        });
        const secondToken = secondMarker.slice(kind.length + 1);
        const newClear = sent.find(
          (message): message is string =>
            typeof message === 'string' && message.startsWith(`clear:${secondToken}:`),
        );
        expect(newClear).toMatch(/^clear:[a-z0-9-]+:[a-z0-9]+:[a-f0-9]{64}$/);

        deliver(newClear);

        expect(originValidation.getState().targetConfigError).toBeNull();
        expect(peerValidation.getState().targetConfigError).toBeNull();
        expect(peerValidation.getState().targetConfigDraft).toBeNull();
        expect(peerConfig.getState().config.target.config.sandbox_mode).toBe('read-only');
        expect(peerConfig.getState().config.description).toBe('Corrected configuration');
      } finally {
        setItem.mockRestore();
        restoreBrowserMocks();
        useRedTeamTargetConfigValidation.getState().clearTargetConfigValidation();
      }
    },
  );

  it('converges two local-storage tabs when stale invalid events arrive around a corrected target', async () => {
    type TargetConfigWindow = Window & {
      __promptfooTargetConfigValidationStorageListener?: (event: StorageEvent) => void;
    };

    vi.resetModules();
    const { useRedTeamConfig: staleTabConfig } = await import('./useRedTeamConfig');
    const { useRedTeamTargetConfigValidation: staleTabValidation } = await import(
      './useRedTeamTargetConfigValidation'
    );
    staleTabConfig.getState().setFullConfig({
      ...staleTabConfig.getState().config,
      target: createCodingTarget('danger-full-access'),
    });
    staleTabValidation.getState().setTargetConfigError('Invalid JSON configuration');
    const queuedInvalid = window.localStorage.getItem('redTeamTargetConfigValidation');
    expect(queuedInvalid).toMatch(/^invalid-json:[a-z0-9-]+$/);
    const staleTabListener = (window as TargetConfigWindow)
      .__promptfooTargetConfigValidationStorageListener!;

    vi.resetModules();
    const { useRedTeamConfig: correctingTabConfig } = await import('./useRedTeamConfig');
    const { useRedTeamTargetConfigValidation: correctingTabValidation } = await import(
      './useRedTeamTargetConfigValidation'
    );
    const correctingTabListener = (window as TargetConfigWindow)
      .__promptfooTargetConfigValidationStorageListener!;
    expect(correctingTabValidation.getState().targetConfigError).toBe('Invalid JSON configuration');

    correctingTabConfig.getState().setFullConfig({
      ...correctingTabConfig.getState().config,
      description: 'Corrected configuration',
      target: createCodingTarget('read-only'),
    });
    const clearMarker = window.localStorage.getItem('redTeamTargetConfigValidation');
    expect(clearMarker).toMatch(/^clear:[a-z0-9-]+:[a-z0-9]+:[a-f0-9]{64}$/);

    staleTabListener(createStorageEvent('redTeamTargetConfigValidation', null));
    correctingTabListener(createStorageEvent('redTeamTargetConfigValidation', queuedInvalid));
    staleTabListener(createStorageEvent('redTeamTargetConfigValidation', queuedInvalid));
    staleTabListener(createStorageEvent('redTeamTargetConfigValidation', clearMarker));

    expect(staleTabValidation.getState().targetConfigError).toBeNull();
    expect(correctingTabValidation.getState().targetConfigError).toBeNull();
    expect(staleTabConfig.getState().config.target.config.sandbox_mode).toBe('read-only');
    expect(correctingTabConfig.getState().config.target.config.sandbox_mode).toBe('read-only');
    expect(staleTabConfig.getState().config.description).toBe('Corrected configuration');
    expect(window.localStorage.getItem('redTeamTargetConfigValidation')).toBe(clearMarker);
  });

  it('keeps an independent draft blocked when its queued newer invalid storage event arrives after another tab clears', async () => {
    type TargetConfigWindow = Window & {
      __promptfooTargetConfigValidationStorageListener?: (event: StorageEvent) => void;
    };

    vi.resetModules();
    const { useRedTeamConfig: staleTabConfig } = await import('./useRedTeamConfig');
    const { useRedTeamTargetConfigValidation: staleTabValidation } = await import(
      './useRedTeamTargetConfigValidation'
    );
    staleTabConfig.getState().setFullConfig({
      ...staleTabConfig.getState().config,
      target: createCodingTarget('danger-full-access'),
    });
    staleTabValidation.getState().setTargetConfigDraft('{"sandbox_mode":"read-only",}');
    staleTabValidation.getState().setTargetConfigError('Invalid JSON configuration');
    const firstMarker = window.localStorage.getItem('redTeamTargetConfigValidation');
    expect(firstMarker).toMatch(/^invalid-json:[a-z0-9-]+$/);
    const staleTabListener = (window as TargetConfigWindow)
      .__promptfooTargetConfigValidationStorageListener!;

    vi.resetModules();
    const { useRedTeamConfig: correctingTabConfig } = await import('./useRedTeamConfig');
    const { useRedTeamTargetConfigValidation: correctingTabValidation } = await import(
      './useRedTeamTargetConfigValidation'
    );
    correctingTabValidation
      .getState()
      .setTargetConfigDraft('{"sandbox_mode":"danger-full-access",}');
    const secondMarker = window.localStorage.getItem('redTeamTargetConfigValidation');
    expect(secondMarker).toMatch(/^invalid-json:[a-z0-9-]+$/);
    expect(secondMarker).not.toBe(firstMarker);

    correctingTabConfig.getState().setFullConfig({
      ...correctingTabConfig.getState().config,
      description: 'Fast corrected configuration',
      target: createCodingTarget('read-only'),
    });
    const clearMarker = window.localStorage.getItem('redTeamTargetConfigValidation');
    expect(clearMarker).toMatch(/^clear:[a-z0-9-]+:[a-z0-9]+:[a-f0-9]{64}$/);

    staleTabListener(createStorageEvent('redTeamTargetConfigValidation', secondMarker));
    staleTabListener(createStorageEvent('redTeamTargetConfigValidation', clearMarker));

    expect(staleTabValidation.getState().targetConfigError).toBe('Invalid JSON configuration');
    expect(staleTabValidation.getState().targetConfigDraft).toBe('{"sandbox_mode":"read-only",}');
    expect(staleTabConfig.getState().config.target.config.sandbox_mode).toBe('danger-full-access');
    expect(window.localStorage.getItem('redTeamTargetConfigValidation')).toBe(clearMarker);
    expect(window.sessionStorage.getItem('redTeamTargetConfigValidation')).toBe(firstMarker);
  });

  it.each(['broadcast', 'storage'] as const)(
    'preserves an independent malformed target draft when another tab corrects its draft over %s',
    async (delivery) => {
      type TargetConfigWindow = Window & {
        __promptfooTargetConfigValidationStorageListener?: (event: StorageEvent) => void;
      };
      const peers = new Set<MockBroadcastChannel>();
      const sent: string[] = [];
      class MockBroadcastChannel {
        readonly name: string;
        private readonly listeners = new Set<(event: MessageEvent<unknown>) => void>();

        constructor(name: string) {
          this.name = name;
          peers.add(this);
        }

        addEventListener(_type: 'message', listener: (event: MessageEvent<unknown>) => void) {
          this.listeners.add(listener);
        }

        postMessage(data: unknown) {
          if (typeof data === 'string') {
            sent.push(data);
          }
          if (delivery !== 'broadcast') {
            return;
          }
          for (const peer of peers) {
            if (peer !== this && peer.name === this.name) {
              for (const listener of peer.listeners) {
                listener({ data } as MessageEvent<unknown>);
              }
            }
          }
        }

        close() {}
      }

      mockBrowserProperty(
        globalThis,
        'BroadcastChannel',
        MockBroadcastChannel as unknown as typeof BroadcastChannel,
      );

      try {
        vi.resetModules();
        const { useRedTeamConfig: tabAConfig } = await import('./useRedTeamConfig');
        const { useRedTeamTargetConfigValidation: tabAValidation } = await import(
          './useRedTeamTargetConfigValidation'
        );
        tabAConfig.getState().setFullConfig({
          ...tabAConfig.getState().config,
          target: createCodingTarget('read-only'),
        });
        tabAValidation.getState().setTargetConfigDraft('{"sandbox_mode":"tab-a",}');
        tabAValidation.getState().setTargetConfigError('Invalid JSON configuration');
        const tokenA = window.localStorage.getItem('redTeamTargetConfigValidation');
        const tabAListener = (window as TargetConfigWindow)
          .__promptfooTargetConfigValidationStorageListener!;

        vi.resetModules();
        const { useRedTeamConfig: tabBConfig } = await import('./useRedTeamConfig');
        const {
          getCurrentTargetConfigInvalidMarker: getTabBInvalidMarker,
          useRedTeamTargetConfigValidation: tabBValidation,
        } = await import('./useRedTeamTargetConfigValidation');
        const tabBListener = (window as TargetConfigWindow)
          .__promptfooTargetConfigValidationStorageListener!;
        expect(tabBValidation.getState().targetConfigError).toBe('Invalid JSON configuration');
        tabBValidation.getState().setTargetConfigDraft('{"sandbox_mode":"tab-b",}');
        const tokenB = getTabBInvalidMarker();
        expect(tokenB).not.toBe(tokenA);
        if (delivery === 'storage') {
          tabAListener(createStorageEvent('redTeamTargetConfigValidation', tokenB));
        }

        expect(tabAValidation.getState().targetConfigError).toBe('Invalid JSON configuration');
        expect(tabAValidation.getState().targetConfigDraft).toBe('{"sandbox_mode":"tab-a",}');
        expect(window.localStorage.getItem('redTeamTargetConfigValidation')).toBe(tokenB);

        tabBConfig.getState().setFullConfig({
          ...tabBConfig.getState().config,
          target: createCodingTarget('tab-b-fixed'),
        });
        const clearB = [...sent].reverse().find((message) => message.startsWith('clear:')) ?? null;
        expect(clearB).toMatch(/^clear:[a-z0-9-]+:[a-z0-9]+:[a-f0-9]{64}$/);
        if (delivery === 'storage') {
          tabAListener(createStorageEvent('redTeamTargetConfigValidation', clearB));
        }

        const sharedMarkerAfterClear = window.localStorage.getItem('redTeamTargetConfigValidation');
        if (sharedMarkerAfterClear !== clearB) {
          tabBListener(createStorageEvent('redTeamTargetConfigValidation', sharedMarkerAfterClear));
        }

        expect(tabBValidation.getState().targetConfigError).toBeNull();
        expect(tabAValidation.getState().targetConfigError).toBe('Invalid JSON configuration');
        expect(tabAValidation.getState().targetConfigDraft).toBe('{"sandbox_mode":"tab-a",}');
        expect(tabAConfig.getState().config.target.config).toEqual({ sandbox_mode: 'read-only' });
        expect(sharedMarkerAfterClear).toBe(clearB);
        expect(window.sessionStorage.getItem('redTeamTargetConfigValidation')).toBe(tokenA);

        const sentBeforeReassert = sent.length;
        tabAValidation.getState().reassertTargetConfigValidation();
        expect(sent).toHaveLength(sentBeforeReassert);

        tabAValidation.getState().setTargetConfigDraft('{"sandbox_mode":"tab-a-again",}');
        const isolatedMarker = window.sessionStorage.getItem('redTeamTargetConfigValidation');
        expect(isolatedMarker).toMatch(/^invalid-json:[a-z0-9-]+$/);
        expect(isolatedMarker).not.toBe(tokenA);
        expect(window.localStorage.getItem('redTeamTargetConfigValidation')).toBe(clearB);
        expect(tabBValidation.getState().targetConfigError).toBeNull();

        vi.resetModules();
        const { useRedTeamTargetConfigValidation: reloadedTabAValidation } = await import(
          './useRedTeamTargetConfigValidation'
        );
        expect(reloadedTabAValidation.getState().targetConfigError).toBe(
          'Invalid JSON configuration',
        );
        const reloadedTabAListener = (window as TargetConfigWindow)
          .__promptfooTargetConfigValidationStorageListener!;
        reloadedTabAListener(createStorageEvent('redTeamTargetConfigValidation', clearB));
        expect(window.localStorage.getItem('redTeamTargetConfigValidation')).toBe(clearB);
        expect(tabBValidation.getState().targetConfigError).toBeNull();
      } finally {
        restoreBrowserMocks();
      }
    },
  );

  it('preserves an isolated target-draft token when its tab reloads beside another invalid tab', async () => {
    type TargetConfigWindow = Window & {
      __promptfooTargetConfigValidationStorageListener?: (event: StorageEvent) => void;
    };
    type SessionStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem' | 'clear'>;
    const createSessionStorage = (): SessionStorage => {
      const values = new Map<string, string>();
      return {
        getItem: (key) => values.get(key) ?? null,
        setItem: (key, value) => {
          values.set(key, value);
        },
        removeItem: (key) => {
          values.delete(key);
        },
        clear: () => values.clear(),
      };
    };
    const sessionA = createSessionStorage();
    const sessionB = createSessionStorage();
    const selectSession = (session: SessionStorage) =>
      mockBrowserProperty(window, 'sessionStorage', session as Storage);

    try {
      selectSession(sessionA);
      vi.resetModules();
      const { useRedTeamConfig: tabAConfig } = await import('./useRedTeamConfig');
      const tabAValidation = await import('./useRedTeamTargetConfigValidation');
      tabAConfig.getState().setFullConfig({
        ...tabAConfig.getState().config,
        target: createCodingTarget('read-only'),
      });
      tabAValidation.useRedTeamTargetConfigValidation
        .getState()
        .setTargetConfigDraft('{"sandbox_mode":"tab-a",}');
      tabAValidation.useRedTeamTargetConfigValidation
        .getState()
        .setTargetConfigError('Invalid JSON configuration');
      const markerA = tabAValidation.getCurrentTargetConfigInvalidMarker();
      const listenerA = (window as TargetConfigWindow)
        .__promptfooTargetConfigValidationStorageListener!;

      selectSession(sessionB);
      vi.resetModules();
      await import('./useRedTeamConfig');
      const tabBValidation = await import('./useRedTeamTargetConfigValidation');
      tabBValidation.useRedTeamTargetConfigValidation
        .getState()
        .setTargetConfigDraft('{"sandbox_mode":"tab-b",}');
      const markerB = tabBValidation.getCurrentTargetConfigInvalidMarker();
      expect(markerB).not.toBe(markerA);

      selectSession(sessionA);
      listenerA(createStorageEvent('redTeamTargetConfigValidation', markerB));
      expect(sessionA.getItem('redTeamTargetConfigValidation')).toBe(markerA);
      expect(sessionA.getItem('redTeamTargetConfigValidationIsolated')).toBe(
        markerA?.slice('invalid-json:'.length),
      );

      vi.resetModules();
      await import('./useRedTeamConfig');
      const reloadedTabAValidation = await import('./useRedTeamTargetConfigValidation');
      expect(reloadedTabAValidation.getCurrentTargetConfigInvalidMarker()).toBe(markerA);
      expect(
        reloadedTabAValidation.useRedTeamTargetConfigValidation.getState().targetConfigError,
      ).toBe('Invalid JSON configuration');
    } finally {
      restoreBrowserMocks();
    }
  });

  it('preserves a concurrent plugin edit while reconciling a target clear', async () => {
    vi.resetModules();
    const { useRedTeamConfig: tabConfig } = await import('./useRedTeamConfig');
    const { useRedTeamTargetConfigValidation: tabValidation } = await import(
      './useRedTeamTargetConfigValidation'
    );
    tabConfig.getState().setFullConfig({
      ...tabConfig.getState().config,
      plugins: ['policy'],
      target: createCodingTarget('danger-full-access'),
    });
    tabValidation
      .getState()
      .replaceTargetConfigValidation('Invalid JSON configuration', '{"sandbox_mode":"read-only",}');
    const correctedTarget = createCodingTarget('read-only');
    const persistedConfig = JSON.parse(window.localStorage.getItem('redTeamConfig')!);
    persistedConfig.state.config.target = correctedTarget;
    window.localStorage.setItem('redTeamConfig', JSON.stringify(persistedConfig));
    tabValidation.getState().clearTargetConfigValidation(JSON.stringify(correctedTarget));
    const clearMarker = window.localStorage.getItem('redTeamTargetConfigValidation');
    tabValidation.setState({
      targetConfigError: 'Invalid JSON configuration',
      targetConfigDraft: null,
    });

    const concurrentConfig = JSON.parse(window.localStorage.getItem('redTeamConfig')!);
    concurrentConfig.state.config.plugins = ['prompt-injection'];
    window.localStorage.setItem('redTeamConfig', JSON.stringify(concurrentConfig));
    const originalSetItem = Storage.prototype.setItem;
    let configWrites = 0;
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key: string,
      value: string,
    ) {
      if (this === window.localStorage && key === 'redTeamConfig') {
        configWrites++;
      }
      return originalSetItem.call(this, key, value);
    });

    try {
      dispatchStorageEvent('redTeamTargetConfigValidation', clearMarker);
    } finally {
      setItem.mockRestore();
    }

    expect(configWrites).toBe(0);
    expect(tabConfig.getState().config.plugins).toEqual(['prompt-injection']);
    expect(JSON.parse(window.localStorage.getItem('redTeamConfig')!).state.config.plugins).toEqual([
      'prompt-injection',
    ]);
    expect(tabValidation.getState().targetConfigError).toBeNull();
  });

  it.each(['local', 'quota-fallback'] as const)(
    'keeps a competing target draft isolated when a %s clear write races with another target update',
    async (storage) => {
      type TargetConfigWindow = Window & {
        __promptfooTargetConfigValidationStorageListener?: (event: StorageEvent) => void;
      };
      const targetA = createCodingTarget('read-only');
      const correctedTargetB = {
        ...targetA,
        config: { sandbox_mode: 'tab-b-fixed' },
      };
      const attemptedTargetA = {
        ...targetA,
        config: { sandbox_mode: 'tab-a-fixed' },
      };

      vi.resetModules();
      const { useRedTeamConfig: tabAConfig } = await import('./useRedTeamConfig');
      const { useRedTeamTargetConfigValidation: tabAValidation } = await import(
        './useRedTeamTargetConfigValidation'
      );
      tabAConfig.getState().setFullConfig({
        ...tabAConfig.getState().config,
        target: targetA,
      });
      tabAValidation.getState().setTargetConfigDraft('{"sandbox_mode":"tab-a",}');
      tabAValidation.getState().setTargetConfigError('Invalid JSON configuration');
      const tokenA = window.localStorage.getItem('redTeamTargetConfigValidation');
      const tabAListener = (window as TargetConfigWindow)
        .__promptfooTargetConfigValidationStorageListener!;

      vi.resetModules();
      const { useRedTeamConfig: tabBConfig } = await import('./useRedTeamConfig');
      const {
        getCurrentTargetConfigInvalidMarker: getTabBInvalidMarker,
        useRedTeamTargetConfigValidation: tabBValidation,
      } = await import('./useRedTeamTargetConfigValidation');
      const tabBListener = (window as TargetConfigWindow)
        .__promptfooTargetConfigValidationStorageListener!;
      tabBValidation.getState().setTargetConfigDraft('{"sandbox_mode":"tab-b",}');
      const tokenB = getTabBInvalidMarker();
      tabAListener(createStorageEvent('redTeamTargetConfigValidation', tokenB));

      tabBConfig.getState().setFullConfig({
        ...tabBConfig.getState().config,
        target: correctedTargetB,
      });
      const clearB = window.localStorage.getItem('redTeamTargetConfigValidation');
      tabAListener(createStorageEvent('redTeamTargetConfigValidation', clearB));
      expect(tabBValidation.getState().targetConfigError).toBeNull();
      expect(window.sessionStorage.getItem('redTeamTargetConfigValidation')).toBe(tokenA);

      const originalSetItem = Storage.prototype.setItem;
      const attemptedConfig = JSON.parse(window.localStorage.getItem('redTeamConfig')!);
      attemptedConfig.state.config.target = attemptedTargetA;
      originalSetItem.call(window.localStorage, 'redTeamConfig', JSON.stringify(attemptedConfig));
      let raced = false;
      const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
        this: Storage,
        key: string,
        value: string,
      ) {
        if (
          storage === 'quota-fallback' &&
          this === window.localStorage &&
          key === 'redTeamTargetConfigValidation'
        ) {
          throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
        }
        if (
          !raced &&
          this === (storage === 'local' ? window.localStorage : window.sessionStorage) &&
          key === 'redTeamTargetConfigValidation' &&
          value.startsWith('clear:')
        ) {
          raced = true;
          const overwrittenConfig = JSON.parse(window.localStorage.getItem('redTeamConfig')!);
          overwrittenConfig.state.config.target = correctedTargetB;
          originalSetItem.call(
            window.localStorage,
            'redTeamConfig',
            JSON.stringify(overwrittenConfig),
          );
        }
        return originalSetItem.call(this, key, value);
      });

      let cleared: boolean;
      try {
        cleared = tabAValidation
          .getState()
          .clearTargetConfigValidation(JSON.stringify(attemptedTargetA));
      } finally {
        setItem.mockRestore();
      }

      expect(raced).toBe(true);
      expect(cleared).toBe(false);
      expect(tabAValidation.getState().targetConfigError).toBe('Invalid JSON configuration');
      expect(window.sessionStorage.getItem('redTeamTargetConfigValidation')).toBe(tokenA);
      expect(window.sessionStorage.getItem('redTeamTargetConfigValidationIsolated')).toBe(
        tokenA?.slice('invalid-json:'.length),
      );
      const racedLocalMarker = window.localStorage.getItem('redTeamTargetConfigValidation');
      if (storage === 'local') {
        tabBListener(createStorageEvent('redTeamTargetConfigValidation', racedLocalMarker));
      }
      expect(tabBValidation.getState().targetConfigError).toBeNull();
      expect(tabBConfig.getState().config.target.config).toEqual(correctedTargetB.config);
    },
  );

  it('fails closed for independent malformed target drafts when session isolation cannot be persisted', async () => {
    type TargetConfigWindow = Window & {
      __promptfooTargetConfigValidationStorageListener?: (event: StorageEvent) => void;
    };

    vi.resetModules();
    const { useRedTeamConfig: tabAConfig } = await import('./useRedTeamConfig');
    const { useRedTeamTargetConfigValidation: tabAValidation } = await import(
      './useRedTeamTargetConfigValidation'
    );
    tabAConfig.getState().setFullConfig({
      ...tabAConfig.getState().config,
      target: createCodingTarget('read-only'),
    });
    tabAValidation.getState().setTargetConfigDraft('{"sandbox_mode":"tab-a",}');
    tabAValidation.getState().setTargetConfigError('Invalid JSON configuration');
    const tokenA = window.localStorage.getItem('redTeamTargetConfigValidation');
    const tabAListener = (window as TargetConfigWindow)
      .__promptfooTargetConfigValidationStorageListener!;

    vi.resetModules();
    const { useRedTeamConfig: tabBConfig } = await import('./useRedTeamConfig');
    const {
      getCurrentTargetConfigInvalidMarker: getTabBInvalidMarker,
      useRedTeamTargetConfigValidation: tabBValidation,
    } = await import('./useRedTeamTargetConfigValidation');
    const tabBListener = (window as TargetConfigWindow)
      .__promptfooTargetConfigValidationStorageListener!;
    tabBValidation.getState().setTargetConfigDraft('{"sandbox_mode":"tab-b",}');
    const tokenB = getTabBInvalidMarker();
    expect(tokenB).not.toBe(tokenA);

    const originalSetItem = Storage.prototype.setItem;
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key: string,
      value: string,
    ) {
      if (this === window.sessionStorage && key.startsWith('redTeamTargetConfigValidation')) {
        throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
      }
      return originalSetItem.call(this, key, value);
    });

    try {
      tabAListener(createStorageEvent('redTeamTargetConfigValidation', tokenB));
      expect(window.localStorage.getItem('redTeamTargetConfigValidation')).toBe(tokenB);

      tabBConfig.getState().setFullConfig({
        ...tabBConfig.getState().config,
        target: createCodingTarget('tab-b-fixed'),
      });
      const clearB = window.localStorage.getItem('redTeamTargetConfigValidation');
      expect(clearB).toMatch(/^clear:[a-z0-9-]+:[a-z0-9]+:[a-f0-9]{64}$/);
      tabAListener(createStorageEvent('redTeamTargetConfigValidation', clearB));

      const reassertedMarker = window.localStorage.getItem('redTeamTargetConfigValidation');
      expect(reassertedMarker).toBe(tokenA);
      tabBListener(createStorageEvent('redTeamTargetConfigValidation', reassertedMarker));
      expect(tabAValidation.getState().targetConfigError).toBe('Invalid JSON configuration');
      expect(tabAValidation.getState().targetConfigDraft).toBe('{"sandbox_mode":"tab-a",}');
      expect(tabBValidation.getState().targetConfigError).toBe('Invalid JSON configuration');
    } finally {
      setItem.mockRestore();
    }
  });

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
        expect(readStoredConfig().target).toEqual(expected);
        const { config } = await reloadConfigStores();
        expect(config.getState().config.target).toEqual(expected);
        expect(getRuntimeRedteamConfig(config.getState().config).targets).toEqual([runtimeTarget]);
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
