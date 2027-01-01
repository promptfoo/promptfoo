import { propagation } from '@opentelemetry/api';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import cliState from '../../src/cliState';
import { readGlobalConfig } from '../../src/globalConfig/globalConfig';
import { hasCodexDefaultCredentials } from '../../src/providers/openai/codexDefaults';
import {
  getRemoteGenerationExplicitlyDisabledError,
  getRemoteGenerationHeaders,
  getRemoteGenerationUrl,
  getRemoteGenerationUrlForUnaligned,
  getRemoteHealthUrl,
  getRemoteVersionUrl,
  neverGenerateRemoteForRegularEvals,
  shouldGenerateRemote,
} from '../../src/redteam/remoteGeneration';
import { mockProcessEnv } from '../util/utils';

vi.mock('../../src/globalConfig/globalConfig');
vi.mock('../../src/providers/openai/codexDefaults', () => ({
  hasCodexDefaultCredentials: vi.fn(),
}));

const cloud = { apiHost: 'https://cloud.example.test', apiKey: 'test-cloud-key' };
const taskUrl = 'https://tasks.example.test/custom';
const generalFlag = 'PROMPTFOO_DISABLE_REMOTE_GENERATION';
const redteamFlag = 'PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION';
let restoreEnv: () => void;

beforeEach(() => {
  restoreEnv = mockProcessEnv({ OPENAI_API_KEY: 'local-key' });
  vi.mocked(readGlobalConfig).mockReturnValue({ id: 'test' });
});

afterEach(() => {
  restoreEnv();
  cliState.remote = undefined;
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

describe('remote generation routing', () => {
  it('uses a local OpenAI key unless the caller requests --remote', () => {
    expect(shouldGenerateRemote()).toBe(false);
    cliState.remote = true;
    expect(shouldGenerateRemote()).toBe(true);
  });

  it('can opt into remote inference with a local key in CI', () => {
    mockProcessEnv({ PROMPTFOO_ENABLE_REMOTE_GENERATION: 'true' });
    expect(shouldGenerateRemote()).toBe(true);
  });

  it('accepts an invocation file opt-in and ignores a suite opt-in', () => {
    const enable = { PROMPTFOO_ENABLE_REMOTE_GENERATION: '1' };
    expect(cliState.withEnvFileOverrides(enable, () => shouldGenerateRemote())).toBe(true);
    expect(cliState.withEnv(enable, () => shouldGenerateRemote())).toBe(false);
  });

  it.each([generalFlag, redteamFlag])('does not let a suite override %s', (flag) => {
    mockProcessEnv({ [flag]: 'true', PROMPTFOO_ENABLE_REMOTE_GENERATION: 'true' });
    cliState.withEnv({ [flag]: 'false' }, () => {
      expect(shouldGenerateRemote()).toBe(false);
      expect(getRemoteGenerationExplicitlyDisabledError('Hydra')).toContain(`unset ${flag}`);
    });
  });

  it('prefers cloud login over a local key', () => {
    vi.mocked(readGlobalConfig).mockReturnValue({ id: 'test', cloud });
    expect(shouldGenerateRemote()).toBe(true);
  });

  it('prefers a custom endpoint over a local key', () => {
    mockProcessEnv({ PROMPTFOO_REMOTE_GENERATION_URL: taskUrl });
    expect(shouldGenerateRemote()).toBe(true);
  });

  it('uses remote generation without local credentials', () => {
    mockProcessEnv({ OPENAI_API_KEY: undefined });
    expect(shouldGenerateRemote()).toBe(true);
    expect(shouldGenerateRemote({ canUseCodexDefaultProvider: true })).toBe(true);
  });

  it('accepts Codex credentials only for tasks that can use the default text provider', () => {
    mockProcessEnv({ OPENAI_API_KEY: undefined });
    vi.mocked(hasCodexDefaultCredentials).mockReturnValue(true);

    expect(shouldGenerateRemote()).toBe(true);
    expect(shouldGenerateRemote({ canUseCodexDefaultProvider: true })).toBe(false);
    expect(
      shouldGenerateRemote({ canUseCodexDefaultProvider: true, requireEmbeddingProvider: true }),
    ).toBe(true);
  });

  it.each([
    { flag: generalFlag, blocksRegularEvals: true, inactive: redteamFlag },
    { flag: redteamFlag, blocksRegularEvals: false, inactive: generalFlag },
  ])(
    'honors $flag across cloud, custom endpoints, and --remote',
    ({ flag, blocksRegularEvals, inactive }) => {
      mockProcessEnv({
        [flag]: 'true',
        PROMPTFOO_ENABLE_REMOTE_GENERATION: '1',
        PROMPTFOO_REMOTE_GENERATION_URL: taskUrl,
      });
      vi.mocked(readGlobalConfig).mockReturnValue({ id: 'test', cloud });
      cliState.remote = true;

      expect(shouldGenerateRemote()).toBe(false);
      expect(getRemoteHealthUrl()).toBeNull();
      expect(neverGenerateRemoteForRegularEvals()).toBe(blocksRegularEvals);
      const error = getRemoteGenerationExplicitlyDisabledError('Best-of-N');
      expect(error).toContain(`unset ${flag}`);
      expect(error).not.toContain(inactive);
    },
  );

  it('keeps remote generation disabled without credentials and names both active flags', () => {
    mockProcessEnv({ OPENAI_API_KEY: undefined, [generalFlag]: 'true', [redteamFlag]: 'true' });
    expect(shouldGenerateRemote()).toBe(false);
    expect(getRemoteGenerationExplicitlyDisabledError('Best-of-N')).toContain(
      `unset ${generalFlag} and ${redteamFlag}`,
    );
  });

  it('suggests checking either disable flag when neither is visible', () => {
    expect(neverGenerateRemoteForRegularEvals()).toBe(false);
    const error = getRemoteGenerationExplicitlyDisabledError('Best-of-N');
    expect(error).toContain(`unset ${generalFlag} or ${redteamFlag}`);
    expect(error).toContain('PROMPTFOO_REMOTE_GENERATION_URL');
    expect(error).toContain('promptfoo auth login');
  });
});

describe('remote endpoints', () => {
  it('uses independent task and harmful overrides ahead of the cloud host', () => {
    vi.mocked(readGlobalConfig).mockReturnValue({ id: 'test', cloud });
    mockProcessEnv({
      PROMPTFOO_REMOTE_GENERATION_URL: taskUrl,
      PROMPTFOO_UNALIGNED_INFERENCE_ENDPOINT: 'https://other.example.test/unaligned',
    });

    expect(getRemoteGenerationUrl()).toBe(taskUrl);
    expect(getRemoteGenerationUrlForUnaligned()).toBe('https://other.example.test/unaligned');
    expect(getRemoteHealthUrl()).toBe('https://tasks.example.test/health');
    expect(getRemoteVersionUrl()).toBe('https://tasks.example.test/version');
  });

  it.each([
    { apiKey: cloud.apiKey, host: cloud.apiHost },
    { apiKey: undefined, host: 'https://api.promptfoo.app' },
  ])('uses $host without endpoint overrides', ({ apiKey, host }) => {
    vi.mocked(readGlobalConfig).mockReturnValue({ id: 'test', cloud: { ...cloud, apiKey } });
    expect(getRemoteGenerationUrl()).toBe(`${host}/api/v1/task`);
    expect(getRemoteGenerationUrlForUnaligned()).toBe(`${host}/api/v1/task/harmful`);
    expect(getRemoteHealthUrl()).toBe(`${host}/health`);
  });

  it('falls back to the public health endpoint for malformed task URLs', () => {
    mockProcessEnv({ PROMPTFOO_REMOTE_GENERATION_URL: 'invalid-url' });
    expect(getRemoteHealthUrl()).toBe('https://api.promptfoo.app/health');
  });
});

describe('getRemoteGenerationHeaders', () => {
  it('keeps cloud credentials out of headers shared with custom harmful endpoints', () => {
    vi.mocked(readGlobalConfig).mockReturnValue({ id: 'test', cloud });
    mockProcessEnv({ PROMPTFOO_UNALIGNED_INFERENCE_ENDPOINT: 'https://other.example.test' });
    expect(getRemoteGenerationHeaders()).toEqual({ 'Content-Type': 'application/json' });
  });

  it('propagates W3C trace headers without baggage and respects caller overrides', () => {
    const traceparent = '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01';
    vi.spyOn(propagation, 'inject').mockImplementation((_context, carrier) => {
      Object.assign(carrier as Record<string, string>, {
        traceparent,
        tracestate: 'vendor=state',
        baggage: 'customer-secret=do-not-forward',
      });
    });

    expect(getRemoteGenerationHeaders({ 'X-Custom': 'value' })).toEqual({
      'Content-Type': 'application/json',
      traceparent,
      tracestate: 'vendor=state',
      'X-Custom': 'value',
    });
    expect(getRemoteGenerationHeaders({ traceparent: 'explicit-parent' }).traceparent).toBe(
      'explicit-parent',
    );
  });
});
