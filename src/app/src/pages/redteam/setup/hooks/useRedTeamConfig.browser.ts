import { afterEach, expect, it, vi } from 'vitest';
import { getDraftCredentialError } from '../utils/wizardDraft';
import configUrl from './useRedTeamConfig.ts?url';
import validationUrl from './useRedTeamTargetConfigValidation.ts?url';

import type { useRedTeamConfig } from './useRedTeamConfig';
import type { useRedTeamTargetConfigValidation } from './useRedTeamTargetConfigValidation';

type Tab = Window &
  typeof globalThis & {
    config: typeof useRedTeamConfig.getState;
    store: typeof useRedTeamConfig;
    validation: typeof useRedTeamTargetConfigValidation.getState;
  };
type Delivery = 'storage' | 'broadcast';

const markerKey = 'redTeamTargetConfigValidation';
const invalid = 'Invalid JSON configuration';
const draft = '{"sandbox_mode":"first","apiKey":"draft-secret",}';
const tabs: Tab[] = [];

afterEach(() => {
  for (const tab of tabs.splice(0)) {
    tab.close();
  }
  localStorage.removeItem('redTeamConfig');
  localStorage.removeItem(markerKey);
  document.cookie = markerKey + '=; Path=/; Max-Age=0';
});

// Import each store in the tab that owns its subscriptions and session storage.
async function load(tab: Tab, delivery: Delivery) {
  if (delivery === 'storage') {
    Object.defineProperty(tab, 'BroadcastChannel', { value: undefined });
  } else {
    tab.addEventListener('storage', (event) => event.stopImmediatePropagation());
  }
  const script = tab.document.createElement('script');
  script.type = 'module';
  script.textContent = `
    import { useRedTeamConfig } from '${configUrl}';
    import { useRedTeamTargetConfigValidation } from '${validationUrl}';
    window.config = useRedTeamConfig.getState;
    window.store = useRedTeamConfig;
    window.validation = useRedTeamTargetConfigValidation.getState;
  `;
  tab.document.head.append(script);
  await expect.poll(() => tab.validation, { timeout: 10_000 }).toBeDefined();
  return tab;
}

function openTab(delivery: Delivery = 'storage') {
  const tab = window.open() as Tab;
  tabs.push(tab);
  // Playwright request interception can stall imports in the initial blank document.
  return reload(tab, delivery);
}

async function reload(tab: Tab, delivery: Delivery = 'storage') {
  const previous = tab.document;
  tab.location.reload();
  await expect.poll(() => tab.document === previous).toBe(false);
  return load(tab, delivery);
}

function blockMarkerWrites(tab: Tab) {
  const write = tab.Storage.prototype.setItem;
  tab.Storage.prototype.setItem = function (key, value) {
    if (this === tab.localStorage && key === markerKey) {
      throw new DOMException('Storage full', 'QuotaExceededError');
    }
    write.call(this, key, value);
  };
}

function replace(tab: Tab, mode: string) {
  const target = {
    id: 'openinterpreter',
    config: { sandbox_mode: mode, apiKey: mode + '-secret', approval_policy: 'never' },
  };
  tab.config().setFullConfig(
    tab.structuredClone({
      ...tab.config().config,
      target,
      description: mode + ' target',
    }),
  );
  return tab.sessionStorage.getItem(markerKey) ?? tab.localStorage.getItem(markerKey);
}

function invalidate(tab: Tab) {
  tab.validation().setTargetConfigDraft(draft);
  tab.validation().setTargetConfigError(invalid);
}

const error = (tab: Tab) => tab.validation().targetConfigError;
const target = (tab: Tab) => tab.config().config.target.config.sandbox_mode;

// Wait for the actual notification before checking that a tab ignored it.
async function receiveCorrection(tab: Tab, delivery: Delivery, update: () => string | null) {
  const messages: unknown[] = [];
  const channel = delivery === 'broadcast' ? new tab.BroadcastChannel(markerKey) : null;
  if (channel) {
    channel.onmessage = (event) => {
      messages.push(event.data);
    };
  } else {
    tab.onstorage = (event) => {
      if (event.key === markerKey) {
        messages.push(event.newValue);
      }
    };
  }
  try {
    const message = update();
    expect(message).not.toBeNull();
    await expect.poll(() => messages).toContain(message);
    return message!;
  } finally {
    channel?.close();
    tab.onstorage = null;
  }
}

it('requires re-entry after reloading gateway credentials supplied through provider env', async () => {
  const tab = await openTab();
  const id = 'openai:chat:gateway';
  const apiBaseUrl = 'https://gateway.example.test/v1';
  const target = { id, config: { apiBaseUrl }, env: { OPENAI_API_KEY: 'target-secret' } };
  const provider = {
    id,
    config: { apiKeyEnvar: 'GATEWAY_AUTH_VALUE' },
    env: { OPENAI_BASE_URL: apiBaseUrl, GATEWAY_AUTH_VALUE: 'generator-secret' },
  };
  tab.config().setFullConfig(tab.structuredClone({ ...tab.config().config, target, provider }));
  expect(tab.config().config).toMatchObject({ target, provider });
  expect(localStorage.getItem('redTeamConfig')).not.toMatch(/target-secret|generator-secret/);

  await reload(tab);
  const config = { apiKey: '[Re-enter API key]' };
  expect(tab.config().config).toMatchObject({ target: { config }, provider: { config } });
});

it('requires the fallback key even when a template or a second header refers to a key', async () => {
  const tab = await openTab();
  const id = 'openai:chat:gateway';
  const config = {
    apiBaseUrl: 'https://gateway.example.test/v1',
    apiKey: '{{ env.OPTIONAL_OVERRIDE }}',
  };
  const target = {
    id,
    config: { ...config, headers: { 'X-Api-Key': '{{ env.OPENAI_API_KEY }}' } },
    env: { OPENAI_API_KEY: 'target-secret' },
  };
  const provider = { id, config, env: { OPENAI_API_KEY: 'generator-secret' } };
  tab.config().setFullConfig(tab.structuredClone({ ...tab.config().config, target, provider }));
  expect(tab.config().config).toMatchObject({ target, provider });
  expect(localStorage.getItem('redTeamConfig')).not.toMatch(/target-secret|generator-secret/);

  await reload(tab);
  const marker = '[Re-enter API key]';
  const restored = tab.config().config;
  expect(restored).toMatchObject({
    target: { config: { apiKey: marker, headers: { 'X-Api-Key': marker } } },
    provider: { config: { apiKey: marker } },
  });
  const fixedHeader = { 'X-Api-Key': '{{ env.HEADER }}' };
  tab.config().updateConfig(
    'target',
    tab.structuredClone({
      ...restored.target,
      config: { ...restored.target.config, headers: fixedHeader },
    }),
  );
  await reload(tab);
  expect(getDraftCredentialError(tab.config().config)).toMatch(/target API key/);
});

it('blocks a restored grading provider until a fresh configuration is loaded', async () => {
  const tab = await openTab();
  const grader = (apiKey: string) => ({
    id: 'openai:chat:grader',
    config: { apiBaseUrl: 'https://gateway.example.test/v1', apiKey },
  });
  const loadGrader = (apiKey: string) =>
    tab.config().setFullConfig(
      tab.structuredClone({
        ...tab.config().config,
        defaultTest: { options: { provider: grader(apiKey) } },
      }),
    );
  loadGrader('grading-secret');
  expect(getDraftCredentialError(tab.config().config)).toBeNull();
  expect(localStorage.getItem('redTeamConfig')).not.toContain('grading-secret');
  await reload(tab);
  expect(getDraftCredentialError(tab.config().config)).toMatch(/Load Config/);
  expect(tab.config().config.defaultTest?.options?.provider).toEqual(grader('[Re-enter API key]'));

  loadGrader('{{ env.GRADING_KEY }}');
  await reload(tab);
  expect(tab.config().config.defaultTest?.options?.provider).toEqual(
    grader('{{ env.GRADING_KEY }}'),
  );
  expect(getDraftCredentialError(tab.config().config)).toBeNull();
});

it('protects Cloudera credentials for both domain selectors on reload', async () => {
  const tab = await openTab();
  const id = 'cloudera:gateway';
  const domain = 'gateway.example.test';
  const target = { id, config: { domain, apiKey: 'target-secret' } };
  const provider = { id, env: { CDP_DOMAIN: domain, CDP_TOKEN: 'generator-secret' } };
  tab.config().setFullConfig(tab.structuredClone({ ...tab.config().config, target, provider }));
  expect(tab.config().config).toMatchObject({ target, provider });
  expect(localStorage.getItem('redTeamConfig')).not.toMatch(/target-secret|generator-secret/);
  await reload(tab);
  const apiKey = '[Re-enter API key]';
  expect(tab.config().config).toMatchObject({
    target: { config: { domain, apiKey } },
    provider: { env: { CDP_DOMAIN: domain }, config: { apiKey } },
  });
});

it('does not redirect references to server credentials when a local override was removed', async () => {
  const tab = await openTab();
  const apiBaseUrl = 'https://gateway.example.test/v1';
  const apiKey = '{{ env.SAFE_REF }}';
  const target = {
    id: 'openai:chat:gateway',
    config: { apiBaseUrl, apiKey: '{{ env.OPENAI_API_KEY }}' },
    env: { OPENAI_API_KEY: 'target-secret' },
  };
  const provider = {
    id: 'portkey:example',
    config: {
      apiKey,
      portkeyApiBaseUrl: apiBaseUrl,
      portkeyApiKey: '{{ env.PORTKEY_API_KEY }}',
      headers: { 'X-Api-Key': 'Bearer {{ env["GATEWAY_PASS"] | trim }}' },
    },
    env: { PORTKEY_API_KEY: 'generator-secret', GATEWAY_PASS: 'header-secret' },
  };
  tab.config().setFullConfig(tab.structuredClone({ ...tab.config().config, target, provider }));
  expect(tab.config().config).toMatchObject({ target, provider });
  expect(localStorage.getItem('redTeamConfig')).not.toMatch(
    /target-secret|generator-secret|header-secret/,
  );
  await reload(tab);
  const marker = '[Re-enter API key]';
  expect(tab.config().config).toMatchObject({
    target: { config: { apiKey: marker } },
    provider: { config: { apiKey, portkeyApiKey: marker, headers: { 'X-Api-Key': marker } } },
  });
});

it('protects credentials for nested Codex endpoints on reload', async () => {
  const tab = await openTab();
  const id = 'openai:codex-sdk';
  const cli_config = { openai_base_url: 'https://gateway.example.test/v1' };
  const target = { id, config: { cli_config, apiKey: 'target-secret' } };
  const provider = {
    id,
    config: { cli_config, cli_env: { OPENAI_API_KEY: 'generator-secret' } },
  };
  tab.config().setFullConfig(tab.structuredClone({ ...tab.config().config, target, provider }));
  expect(localStorage.getItem('redTeamConfig')).not.toMatch(/target-secret|generator-secret/);
  await reload(tab);
  const marker = '[Re-enter API key]';
  const restored = structuredClone(tab.config().config);
  expect(restored).toMatchObject({
    target: { config: { cli_config, apiKey: marker } },
    provider: { config: { cli_config, cli_env: { OPENAI_API_KEY: marker } } },
  });
  expect(getDraftCredentialError({ ...restored, target })).toMatch(/test generation API key/);
});

it('requires a Portkey gateway key after reload even with an upstream key', async () => {
  const tab = await openTab();
  const id = 'portkey:example';
  const portkeyApiBaseUrl = 'https://gateway.example.test/v1';
  const apiKey = '{{ env.UPSTREAM_KEY }}';
  const target = { id, config: { portkeyApiBaseUrl, apiKey, portkeyApiKey: 'target-secret' } };
  const provider = {
    id,
    config: { apiKey, headers: { 'x-portkey-api-key': 'generator-secret' } },
    env: { PORTKEY_API_BASE_URL: portkeyApiBaseUrl },
  };
  tab.config().setFullConfig(tab.structuredClone({ ...tab.config().config, target, provider }));
  expect(tab.config().config).toMatchObject({ target, provider });
  expect(localStorage.getItem('redTeamConfig')).not.toMatch(/target-secret|generator-secret/);

  await reload(tab);
  const restored = structuredClone(tab.config().config);
  expect(restored).toMatchObject({
    target: { config: { apiKey, portkeyApiKey: '[Re-enter API key]' } },
    provider: { config: { apiKey, headers: { 'x-portkey-api-key': '[Re-enter API key]' } } },
  });
  expect(getDraftCredentialError(restored)).toMatch(/target API key/);
  const reference = {
    id,
    config: { portkeyApiBaseUrl, apiKey, portkeyApiKey: '{{ env.GATEWAY_KEY }}' },
  };
  tab.config().updateConfig('target', tab.structuredClone(reference));
  expect(getDraftCredentialError(structuredClone(tab.config().config))).toMatch(
    /test generation API key/,
  );
  tab.config().updateConfig('provider', tab.structuredClone(reference));
  await reload(tab);
  expect(tab.config().config).toMatchObject({ target: reference, provider: reference });
  expect(getDraftCredentialError(structuredClone(tab.config().config))).toBeNull();
});

it('reconciles a corrected target by broadcast under storage pressure without sharing its credentials', async () => {
  const first = await openTab('broadcast');
  replace(first, 'danger-full-access');
  const peer = await openTab('broadcast');
  blockMarkerWrites(first);
  blockMarkerWrites(peer);
  Object.defineProperty(peer, 'crypto', { value: undefined });
  invalidate(first);
  await expect.poll(() => error(peer)).toBe(invalid);
  const sent = vi.spyOn(peer.BroadcastChannel.prototype, 'postMessage');
  const message = await receiveCorrection(first, 'broadcast', () => {
    const clear = replace(peer, 'read-only');
    expect(sent.mock.calls).toEqual([[clear]]);
    peer.close();
    return clear;
  });
  expect(message).not.toMatch(/secret|sandbox_mode/);
  expect(error(first)).toBeNull();
  expect(first.config().config).toMatchObject({
    description: 'read-only target',
    target: { config: { sandbox_mode: 'read-only' } },
  });
  expect(first.config().config.target.config.apiKey).toBe('[Re-enter API key]');
  expect(localStorage.getItem('redTeamConfig')).not.toContain('read-only-secret');
});

it.each(['storage', 'broadcast'] as const)(
  'keeps independent drafts isolated when the peer corrects its target via %s',
  async (delivery) => {
    const first = await openTab(delivery);
    replace(first, 'danger-full-access');
    const peer = await openTab(delivery);
    invalidate(first);
    await expect.poll(() => error(peer)).toBe(invalid);
    const original = localStorage.getItem(markerKey);
    const clear = await receiveCorrection(first, delivery, () => {
      peer.validation().setTargetConfigDraft('{"sandbox_mode":"second",}');
      return replace(peer, 'read-only');
    });
    expect(first.sessionStorage.getItem(markerKey)).toBe(original);
    expect(peer.sessionStorage.getItem(markerKey)).toBeNull();
    expect(first.validation()).toMatchObject({
      targetConfigError: invalid,
      targetConfigDraft: draft,
    });
    expect(target(first)).toBe('danger-full-access');
    expect(error(peer)).toBeNull();
    const post =
      delivery === 'broadcast' && vi.spyOn(first.BroadcastChannel.prototype, 'postMessage');
    first.validation().reassertTargetConfigValidation();
    if (post) {
      expect(post).not.toHaveBeenCalled();
    }
    first.validation().setTargetConfigDraft('{"sandbox_mode":"first again",}');
    expect(first.sessionStorage.getItem(markerKey)).not.toBe(original);
    expect(localStorage.getItem(markerKey)).toBe(clear);
    await reload(first, delivery);
    expect(error(peer)).toBeNull();
    await reload(peer, delivery);
    expect(error(first)).toBe(invalid);
    expect(error(peer)).toBeNull();
    expect(target(peer)).toBe('read-only');
  },
);

it('restores the same independent draft marker when the tab reloads before its peer corrects', async () => {
  const first = await openTab();
  replace(first, 'danger-full-access');
  invalidate(first);
  const marker = localStorage.getItem(markerKey);
  const peer = await openTab();
  peer.validation().setTargetConfigDraft('{"sandbox_mode":"second",}');
  await expect.poll(() => first.sessionStorage.getItem(markerKey)).toBe(marker);
  await reload(first);
  await receiveCorrection(first, 'storage', () => replace(peer, 'read-only'));
  expect(error(first)).toBe(invalid);
  expect(first.sessionStorage.getItem(markerKey)).toBe(marker);
  expect(error(peer)).toBeNull();
});

it.each(['the marker', 'all storage'])(
  'keeps the old target blocked when another tab clears %s',
  async (which) => {
    const first = await openTab();
    replace(first, 'danger-full-access');
    invalidate(first);
    if (which === 'the marker') {
      localStorage.removeItem(markerKey);
    } else {
      localStorage.clear();
    }
    await expect.poll(() => localStorage.getItem(markerKey)).not.toBeNull();
    first.config().updateApplicationDefinition('purpose', 'an unrelated edit');
    expect(localStorage.getItem('redTeamConfig')).not.toContain('draft-secret');
    await reload(first);
    expect(first.config().config.target.config).toMatchObject({
      sandbox_mode: 'danger-full-access',
      approval_policy: 'never',
    });
    expect(error(first)).toBe(invalid);
    expect(first.validation().targetConfigDraft).toBeNull();
  },
);

it('restores a persistent quota marker after cookie eviction, another edit and closing the tab', async () => {
  const first = await openTab();
  replace(first, 'danger-full-access');
  blockMarkerWrites(first);
  invalidate(first);
  await expect
    .poll(() => cookieStore.get(markerKey))
    .toMatchObject({ expires: expect.any(Number) });
  document.cookie = markerKey + '=; Path=/; Max-Age=0';
  first.config().updateApplicationDefinition('purpose', 'an unrelated edit');
  await expect
    .poll(() => cookieStore.get(markerKey))
    .toMatchObject({ expires: expect.any(Number) });
  first.close();
  const reopened = await openTab();
  expect(reopened.sessionStorage.getItem(markerKey)).toBeNull();
  expect(error(reopened)).toBe(invalid);
  expect(target(reopened)).toBe('danger-full-access');
});

it('keeps a correction after queued removal and invalidation of the older target', async () => {
  const { first, peer } = await openDraftTabs();
  const old = localStorage.getItem(markerKey)!;
  const clear = await receiveCorrection(first, 'storage', () => {
    localStorage.removeItem(markerKey);
    localStorage.setItem(markerKey, old);
    return replace(peer, 'read-only');
  });
  for (const tab of [first, peer]) {
    expect(error(tab)).toBeNull();
    expect(target(tab)).toBe('read-only');
    expect(tab.config().config.description).toBe('read-only target');
  }
  expect(localStorage.getItem(markerKey)).toBe(clear);
});

async function openDraftTabs(delivery: Delivery = 'storage') {
  const first = await openTab(delivery);
  replace(first, 'danger-full-access');
  invalidate(first);
  const peer = await openTab(delivery);
  expect(error(peer)).toBe(invalid);
  return { first, peer };
}

function afterConfigRead(tab: Tab, edit: () => void) {
  const read = tab.Storage.prototype.getItem;
  tab.Storage.prototype.getItem = function (key) {
    const value = read.call(this, key);
    if (this === tab.localStorage && key === 'redTeamConfig') {
      tab.Storage.prototype.getItem = read;
      edit();
    }
    return value;
  };
}

it.each([
  ['storage', 'read'],
  ['storage', 'hydration'],
  ['broadcast', 'hydration'],
] as const)(
  'rejects a %s correction if the peer replaces the target during %s',
  async (delivery, when) => {
    const { first, peer } = await openDraftTabs(delivery);
    const overwrite = () =>
      peer.config().updateConfig('target', {
        id: 'openinterpreter',
        config: { sandbox_mode: 'danger-full-access' },
      });
    if (when === 'read') {
      afterConfigRead(first, overwrite);
    } else {
      first.store.persist.onHydrate(overwrite);
    }
    await receiveCorrection(first, delivery, () => replace(peer, 'read-only'));
    expect(error(first)).toBe(invalid);
    expect(first.validation().targetConfigDraft).toBe(draft);
    await reload(first, delivery);
    expect(target(first)).toBe('danger-full-access');
    expect(error(first)).toBe(invalid);
  },
);

it('keeps a plugin added by a peer while a corrected target is being read', async () => {
  const { first, peer } = await openDraftTabs('broadcast');
  afterConfigRead(first, () => peer.config().updatePlugins(['prompt-injection']));
  await receiveCorrection(first, 'broadcast', () => replace(peer, 'read-only'));
  expect(error(first)).toBeNull();
  expect(target(first)).toBe('read-only');
  expect(first.config().config.plugins).toEqual(['prompt-injection']);
  await reload(first, 'broadcast');
  expect(first.config().config.plugins).toEqual(['prompt-injection']);
});

it('keeps a new draft even when typing during peer hydration restores the same invalid text', async () => {
  const { first, peer } = await openDraftTabs();
  const old = localStorage.getItem(markerKey);
  let newest: string | null = null;
  const unsubscribe = first.store.subscribe(() => {
    unsubscribe();
    first.validation().setTargetConfigDraft('{"sandbox_mode":"workspace-write",}');
    first.validation().setTargetConfigDraft(draft);
    newest = first.localStorage.getItem(markerKey);
  });
  await receiveCorrection(first, 'storage', () => replace(peer, 'read-only'));
  expect(newest).not.toBeNull();
  expect(newest).not.toBe(old);
  await expect.poll(() => first.localStorage.getItem(markerKey)).toBe(newest);
  expect(error(first)).toBe(invalid);
  expect(first.validation().targetConfigDraft).toBe(draft);
  await reload(first);
  expect(error(first)).toBe(invalid);
});

function editPeer(peer: Tab) {
  peer.validation().setTargetConfigDraft('{"sandbox_mode":"peer",}');
  return peer.localStorage.getItem(markerKey);
}

it('blocks both tabs when the isolated draft cannot be retained in session storage', async () => {
  const { first, peer } = await openDraftTabs();
  const marker = localStorage.getItem(markerKey);
  const write = first.Storage.prototype.setItem;
  first.Storage.prototype.setItem = function (key, value) {
    if (this === first.sessionStorage && key.startsWith(markerKey)) {
      throw new DOMException('Storage full', 'QuotaExceededError');
    }
    write.call(this, key, value);
  };
  const another = await receiveCorrection(first, 'storage', () => editPeer(peer));
  expect(localStorage.getItem(markerKey)).toBe(another);
  expect(another).not.toBe(marker);
  await receiveCorrection(first, 'storage', () => replace(peer, 'read-only'));
  expect(first.validation().targetConfigDraft).toBe(draft);
  expect(error(first)).toBe(invalid);
  expect(localStorage.getItem(markerKey)).toBe(marker);
  await expect.poll(() => error(peer)).toBe(invalid);
});

it.each(['local', 'quota-fallback'])(
  'keeps the isolated tab blocked when its %s clear loses a race',
  async (storage) => {
    const { first, peer } = await openDraftTabs();
    const marker = localStorage.getItem(markerKey);
    await receiveCorrection(first, 'storage', () => editPeer(peer));
    await receiveCorrection(first, 'storage', () => replace(peer, 'read-only'));
    expect(first.sessionStorage.getItem(markerKey)).toBe(marker);
    expect(error(peer)).toBeNull();
    if (storage === 'quota-fallback') {
      blockMarkerWrites(first);
    }
    const destination = storage === 'local' ? first.localStorage : first.sessionStorage;
    const write = first.Storage.prototype.setItem;
    first.Storage.prototype.setItem = function (key, value) {
      if (this === destination && key === markerKey && value.startsWith('clear:')) {
        first.Storage.prototype.setItem = write;
        peer.config().updatePlugins(['prompt-injection']);
      }
      write.call(this, key, value);
    };
    replace(first, 'workspace-write');
    expect(first.sessionStorage.getItem(markerKey)).toBe(marker);
    expect(error(first)).toBe(invalid);
    await reload(first);
    expect(error(first)).toBe(invalid);
    expect(target(first)).toBe('read-only');
    expect(error(peer)).toBeNull();
    expect(target(peer)).toBe('read-only');
    await reload(peer);
    expect(error(peer)).toBeNull();
    expect(target(peer)).toBe('read-only');
  },
);

it.each([
  [invalid, '{"sandbox_mode":"read-only",}', '{"sandbox_mode":"danger-full-access",}'],
  ['Configuration must be a JSON object', '[]', 'null'],
])('ignores old quota broadcasts after a newer draft (%s)', async (problem, one, two) => {
  const first = await openTab('broadcast');
  const peer = await openTab('broadcast');
  blockMarkerWrites(first);
  blockMarkerWrites(peer);
  replace(first, 'danger-full-access');
  const edit = (text: string) => {
    first.validation().setTargetConfigDraft(text);
    first.validation().setTargetConfigError(problem);
    return first.sessionStorage.getItem(markerKey);
  };
  await receiveCorrection(peer, 'broadcast', () => edit(one));
  const prior = await receiveCorrection(peer, 'broadcast', () =>
    replace(first, 'danger-full-access'),
  );
  expect(error(peer)).toBeNull();
  const old = await receiveCorrection(peer, 'broadcast', () => edit(one));
  const current = await receiveCorrection(peer, 'broadcast', () => edit(two));
  expect(current).not.toBe(old);
  const channel = new BroadcastChannel(markerKey);
  try {
    for (const message of [prior, prior.replace(/^clear:[a-z0-9-]+:/, 'clear:legacy:')]) {
      await receiveCorrection(peer, 'broadcast', () => {
        channel.postMessage(message);
        return message;
      });
      expect(error(first)).toBe(problem);
      expect(first.validation().targetConfigDraft).toBe(two);
      expect(error(peer)).toBe(problem);
      expect(peer.validation().targetConfigDraft).toBeNull();
    }
  } finally {
    channel.close();
  }
  await receiveCorrection(peer, 'broadcast', () => replace(first, 'read-only'));
  expect(error(first)).toBeNull();
  expect(error(peer)).toBeNull();
  expect(peer.validation().targetConfigDraft).toBeNull();
  expect(target(peer)).toBe('read-only');
  expect(peer.config().config.description).toBe('read-only target');
});
