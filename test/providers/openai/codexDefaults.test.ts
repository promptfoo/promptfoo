import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import cliState from '../../../src/cliState';
import * as esm from '../../../src/esm';
import {
  clearCodexDefaultProvidersForTesting,
  getCodexDefaultProviders,
  hasCodexDefaultCredentials,
} from '../../../src/providers/openai/codexDefaults';
import { providerRegistry } from '../../../src/providers/providerRegistry';
import { createTempDir, mockProcessEnv, removeTempDir } from '../../util/utils';
import {
  answer,
  createCodexCli,
  effectiveConfig,
  flags,
  holdCodexDestruction,
} from './codexFixture';

import type { EnvOverrides } from '../../../src/types/env';

const { install, requests, reply, holdReply } = createCodexCli();
let codexHome: string;
const get = getCodexDefaultProviders;
const available = hasCodexDefaultCredentials;
beforeEach(() => {
  install();
  reply.mockImplementation(({ input }) => answer(input));
  codexHome = createTempDir();
  vi.spyOn(os, 'tmpdir').mockReturnValue(codexHome);
  vi.spyOn(os, 'homedir').mockReturnValue(codexHome);
  return mockProcessEnv({ CODEX_HOME: codexHome }, { clearPrefixes: ['CODEX_', 'OPENAI_'] });
});
afterEach(async () => {
  clearCodexDefaultProvidersForTesting();
  await providerRegistry.shutdownAll();
  vi.restoreAllMocks();
  vi.useRealTimers();
  removeTempDir(codexHome);
});

describe('implicit Codex credential selection', () => {
  it('requires a non-empty login file and an available SDK for keyless use', async () => {
    const auth = path.join(codexHome, 'auth.json');
    expect(available()).toBe(false);
    fs.writeFileSync(auth, '');
    expect(available()).toBe(false);
    fs.writeFileSync(auth, '{"ok":true}');
    expect(available()).toBe(true);
    expect(available({ CODEX_HOME: '' })).toBe(false);
    const host = get();
    const masked = get({ CODEX_HOME: '' });
    expect(masked).not.toBe(host);
    expect((await masked.gradingProvider.callApi('masked')).output).toBe('masked');
    expect(requests[0].env.CODEX_HOME).toBeUndefined();
    vi.spyOn(esm, 'resolvePackageEntryPoint').mockReturnValue(null);
    expect(available()).toBe(false);
  });

  async function checkKey(key: string | undefined, env?: EnvOverrides) {
    expect(available(env)).toBe(key !== undefined);
    const bundle = get(env);
    const index = requests.length;
    expect((await bundle.gradingProvider.callApi('grade')).output).toBe('grade');
    expect(requests[index].env.OPENAI_API_KEY).toBe(key);
    expect(requests[index].env.CODEX_API_KEY).toBe(key);
    return bundle;
  }

  it.each(['CODEX_API_KEY', 'OPENAI_API_KEY'])(
    'rotates bundles with the process credential %s',
    async (key) => {
      mockProcessEnv({ [key]: 'first' });
      const first = await checkKey('first');
      mockProcessEnv({ [key]: 'next' });
      expect(await checkKey('next')).not.toBe(first);
    },
  );

  it.each([
    ['provider', (key: string) => checkKey(key, { CODEX_API_KEY: key })],
    ['evaluation', (key: string) => cliState.withEnv({ CODEX_API_KEY: key }, () => checkKey(key))],
    [
      'file',
      (key: string) => cliState.withEnvFileOverrides({ CODEX_API_KEY: key }, () => checkKey(key)),
    ],
  ] as const)('partitions by a %s credential ahead of the lower scope alias', async (_, scoped) => {
    mockProcessEnv({ OPENAI_API_KEY: 'host' });
    const first = await scoped('first');
    expect(await scoped('next')).not.toBe(first);
    expect(await scoped('first')).toBe(first);
  });

  it('reuses a bundle only if the effective credential matches', async () => {
    mockProcessEnv({ OPENAI_API_KEY: 'active', CODEX_API_KEY: 'ignored' });
    const host = await checkKey('active');
    expect(await checkKey('active', { OPENAI_API_KEY: 'active', CODEX_API_KEY: 'another' })).toBe(
      host,
    );
    expect(await checkKey(undefined, { OPENAI_API_KEY: '', CODEX_API_KEY: '' })).not.toBe(host);
  });
});

it('runs grading and live search in an isolated, read-only workspace with the requested schema', async () => {
  const bundle = get();
  expect(get()).toBe(bundle);
  expect(bundle.suggestionsProvider).toBe(bundle.gradingProvider);
  expect(bundle.synthesizeProvider).toBe(bundle.gradingProvider);
  expect(bundle.llmRubricProvider).toBe(bundle.gradingJsonProvider);
  const schema = {
    type: 'object',
    properties: {
      pass: { type: 'boolean' },
      score: { type: 'number' },
      reason: { type: 'string' },
    },
    required: ['pass', 'score', 'reason'],
    additionalProperties: false,
  };
  for (const provider of [
    bundle.gradingProvider,
    bundle.gradingJsonProvider,
    bundle.webSearchProvider!,
  ]) {
    expect(provider.id()).toBe('openai:codex-sdk');
    expect((await provider.callApi('grade')).output).toBe('grade');
  }
  const [plain, json, search] = requests;
  const [dir] = flags(plain.args, '--cd');
  expect(path.dirname(dir)).toBe(codexHome);
  expect(fs.statSync(dir).isDirectory()).toBe(true);
  for (const { args, env } of requests) {
    expect(env.CODEX_HOME).toBe(codexHome);
    expect(flags(args, '--cd')).toEqual([dir]);
    expect(flags(args, '--sandbox')).toEqual(['read-only']);
    expect(effectiveConfig(args)).toContain('approval_policy="never"');
    expect(args).toContain('--skip-git-repo-check');
  }
  expect(plain.schema).toBeUndefined();
  expect(json.schema).toEqual(schema);
  expect(search.schema).toEqual(schema);
  expect(effectiveConfig(search.args)).toEqual(
    expect.arrayContaining(['sandbox_workspace_write.network_access=true', 'web_search="live"']),
  );

  clearCodexDefaultProvidersForTesting();
  const fresh = get();
  expect(fresh).not.toBe(bundle);
  expect((await fresh.gradingProvider.callApi('fresh')).output).toBe('fresh');
  const [freshDir] = flags(requests.at(-1)!.args, '--cd');
  expect(path.dirname(freshDir)).toBe(codexHome);
  expect(freshDir).not.toBe(dir);
});

function fill() {
  for (let i = 1; i <= 32; i++) {
    get({ CODEX_API_KEY: 'key-' + i });
  }
}
function registered(bundle: ReturnType<typeof get>) {
  return [bundle.gradingProvider, bundle.gradingJsonProvider, bundle.webSearchProvider!].map((p) =>
    providerRegistry.has(p),
  );
}

describe('default provider eviction', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });

  it('evicts the least recently used bundle, then closes a resurrected bundle after its next idle period', async () => {
    const first = get();
    const retained = get({ CODEX_API_KEY: 'key-1' });
    get(); // Refresh the first bundle before filling the remaining slots.
    for (let i = 2; i <= 32; i++) {
      get({ CODEX_API_KEY: 'key-' + i });
    }
    expect(get()).toBe(first);
    expect(get({ CODEX_API_KEY: 'key-1' })).not.toBe(retained);
    expect(registered(retained)).toEqual([true, true, true]);
    await vi.runOnlyPendingTimersAsync();
    expect(registered(retained)).toEqual([false, false, false]);
    expect(registered(first)).toEqual([true, true, true]);

    expect((await retained.gradingProvider.callApi('Reuse')).output).toBe('Reuse');
    expect(registered(retained)).toEqual([true, true, true]);
    await vi.runOnlyPendingTimersAsync();
    expect(registered(retained)).toEqual([false, false, false]);
  });

  it('defers shutdown across an active call and the next call inside its grace period', async () => {
    const held = holdReply('first');
    const bundle = get();
    const first = bundle.gradingProvider.callApi('first');
    await held.started;
    fill();
    try {
      await vi.advanceTimersByTimeAsync(60_000);
      expect(registered(bundle)).toEqual([true, true, true]);
    } finally {
      held.resolve();
    }
    expect((await first).output).toBe('first');
    await vi.advanceTimersByTimeAsync(30_000);
    expect((await bundle.gradingProvider.callApi('next')).output).toBe('next');
    await vi.advanceTimersByTimeAsync(30_000);
    expect(registered(bundle)).toEqual([true, true, true]);
    await vi.runOnlyPendingTimersAsync();
    expect(registered(bundle)).toEqual([false, false, false]);
  });

  it('leaves no shutdown timer when an evicted call finishes after cache cleanup', async () => {
    const held = holdReply('grade');
    const pending = get().gradingProvider.callApi('grade');
    await held.started;
    try {
      fill();
      clearCodexDefaultProvidersForTesting();
    } finally {
      held.resolve();
    }
    expect((await pending).output).toBe('grade');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('waits for an in-progress shutdown before starting a turn through a retained reference', async () => {
    const closing = holdCodexDestruction();
    const bundle = get();
    expect((await bundle.gradingProvider.callApi('first')).output).toBe('first');
    fill();
    await vi.runOnlyPendingTimersAsync();
    const next = bundle.gradingProvider.callApi('next');
    try {
      expect(closing.destroy).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      expect(registered(bundle)).toEqual([false, false, false]);
      expect(requests).toHaveLength(1);
    } finally {
      closing.resolve();
    }
    expect((await next).output).toBe('next');
    expect(registered(bundle)).toEqual([true, true, true]);
  });
});
