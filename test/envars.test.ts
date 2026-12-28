import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, expect, it, vi } from 'vitest';
import cliState from '../src/cliState';
import {
  getEnvBool,
  getEnvFloat,
  getEnvInt,
  getEnvString,
  getEvalTimeoutMs,
  getMaxEvalTimeMs,
  getProcessEnv,
  getProviderEnvString,
  isCI,
} from '../src/envars';
import {
  getEnvOverridesProvider,
  setEnvOverridesProvider,
  setExplicitProviderEnv,
} from '../src/envOverrides';
import { createTempDir, mockProcessEnv, removeTempDir } from './util/utils';

import type { EnvVarKey } from '../src/envars';
import type { EnvOverrides } from '../src/types/env';

const registered = getEnvOverridesProvider();
const key = 'CUSTOM_AUTH' as EnvVarKey;
afterEach(() => {
  setEnvOverridesProvider(registered);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it('uses the suite above file values while child processes inherit the file and host', () => {
  vi.stubEnv(key, 'host');
  vi.stubEnv('INHERITED', 'saved');
  const file = { CUSTOM_AUTH: 'file', LOCAL: 'file-only', INHERITED: undefined };
  cliState.withEnvFileOverrides(file, () => {
    expect(getEnvString(key)).toBe('file');
    cliState.withEnv({ CUSTOM_AUTH: 'suite', PRIVATE_SETTING: 'suite-only' }, () => {
      expect(getEnvString(key)).toBe('suite');
      expect(getProcessEnv()).toMatchObject({
        CUSTOM_AUTH: 'file',
        LOCAL: 'file-only',
        INHERITED: 'saved',
      });
      expect(getProcessEnv().PRIVATE_SETTING).toBeUndefined();
      expect(process.env.CUSTOM_AUTH).toBe('host');
    });
    expect(getEnvString(key)).toBe('file');
  });
  expect(getEnvString(key)).toBe('host');
  expect(getProcessEnv().LOCAL).toBeUndefined();
});

it('reads provider credentials in explicit, registered and retained order without ambient fallback', () => {
  vi.stubEnv(key, 'ambient');
  const retained = { CUSTOM_AUTH: 'retained' };
  setExplicitProviderEnv(retained, undefined);
  const read = (env?: EnvOverrides) => getProviderEnvString(env, key);
  expect(read()).toBeUndefined();
  expect(read(Object.create(retained))).toBeUndefined();
  expect(read(retained)).toBe('retained');
  setEnvOverridesProvider((layer) => ({ CUSTOM_AUTH: layer }), { providerLayer: true });
  expect(read(retained)).toBe('provider');
  expect(getEnvString(key)).toBe('provider');
  expect(getProcessEnv()[key]).toBe('file');
  setExplicitProviderEnv(retained, { CUSTOM_AUTH: 'explicit' });
  expect(read(retained)).toBe('explicit');
  expect(read({ CUSTOM_AUTH: undefined })).toBe('provider');
  for (const [value, expected] of [
    ['', ''],
    [false, 'false'],
    [null, 'null'],
    [0, '0'],
  ] as const) {
    expect(read({ CUSTOM_AUTH: value } as unknown as EnvOverrides)).toBe(expected);
  }
});

it('falls back to explicit values and host values when the registered reader throws', () => {
  vi.stubEnv(key, 'host');
  setEnvOverridesProvider(
    () => {
      throw new Error('reader unavailable');
    },
    { providerLayer: true },
  );
  expect(getEnvString(key)).toBe('host');
  expect(getProcessEnv().CUSTOM_AUTH).toBe('host');
  expect(getProviderEnvString({ CUSTOM_AUTH: 'explicit' }, key)).toBe('explicit');
  expect(getProviderEnvString(undefined, key)).toBeUndefined();
});

it('uses defaults for missing and malformed numbers, preserving explicit zero and fractions', () => {
  vi.stubEnv(key, undefined);
  expect(getEnvString(key)).toBeUndefined();
  expect(getEnvString(key, 'fallback')).toBe('fallback');
  expect(getEnvInt(key)).toBeUndefined();
  expect(getEnvFloat(key)).toBeUndefined();
  for (const value of [undefined, '', 'bad']) {
    vi.stubEnv(key, value);
    expect(getEnvInt(key, 9)).toBe(9);
    expect(getEnvFloat(key, 0.9)).toBe(0.9);
  }
  vi.stubEnv(key, '0');
  expect(getEnvInt(key, 9)).toBe(0);
  expect(getEnvFloat(key, 0.9)).toBe(0);
  cliState.withEnv({ CUSTOM_AUTH: -2.5 } as unknown as EnvOverrides, () => {
    expect(getEnvString(key)).toBe('-2.5');
    expect(getEnvInt(key)).toBe(-2);
    expect(getEnvFloat(key)).toBe(-2.5);
  });
});

it('recognizes the supported affirmative strings and honors explicit negatives over a default', () => {
  vi.stubEnv(key, undefined);
  expect(getEnvBool(key)).toBe(false);
  expect(getEnvBool(key, true)).toBe(true);
  for (const value of ['1', 'TRUE', 'Yes', 'yup', 'yeppers']) {
    vi.stubEnv(key, value);
    expect(getEnvBool(key), value).toBe(true);
  }
  for (const value of ['false', '0', 'maybe']) {
    cliState.withEnv({ CUSTOM_AUTH: value }, () =>
      expect(getEnvBool(key, true), value).toBe(false),
    );
  }
});

it('keeps whole-evaluation and individual timeouts independent', () => {
  expect(getMaxEvalTimeMs()).toBe(0);
  vi.stubEnv('PROMPTFOO_MAX_EVAL_TIME_MS', '2000');
  vi.stubEnv('PROMPTFOO_EVAL_TIMEOUT_MS', '100');
  cliState.withEnv({ PROMPTFOO_MAX_EVAL_TIME_MS: '0' }, () => {
    expect(getMaxEvalTimeMs(10)).toBe(0);
    expect(getEvalTimeoutMs()).toBe(100);
  });
  expect(getMaxEvalTimeMs()).toBe(2000);
});

const ciVars = {
  CI: 'true',
  GITHUB_ACTIONS: 'true',
  TRAVIS: 'true',
  CIRCLECI: 'true',
  JENKINS: 'true',
  GITLAB_CI: 'true',
  APPVEYOR: 'true',
  TF_BUILD: 'True',
  BUDDY: 'true',
  BUILDKITE: 'true',
  CODEBUILD_BUILD_ID: 'project:12',
  BITBUCKET_COMMIT: 'abc123',
  TEAMCITY_VERSION: '2026.1.2',
  JENKINS_URL: 'https://jenkins.test',
};
it.each(Object.entries(ciVars))('detects %s=%s and honors explicit CI opt-outs', (name, value) => {
  for (const variable of Object.keys(ciVars)) {
    vi.stubEnv(variable, 'false');
  }
  vi.stubEnv(name, value);
  expect(isCI()).toBe(true);
  cliState.withEnv({ [name]: '0' }, () => expect(isCI()).toBe(false));
  vi.stubEnv(name, 'false');
  expect(isCI()).toBe(false);
});

it('reads injected values before the CLI state module is available', async () => {
  vi.resetModules();
  vi.doMock('../src/cliState', () => {
    throw new Error('unexpected cliState import');
  });
  try {
    const env = await import('../src/envars');
    const overrides = await import('../src/envOverrides');
    overrides.setEnvOverridesProvider(() => ({ CUSTOM_AUTH: 'injected' }));
    expect(env.getEnvString(key)).toBe('injected');
  } finally {
    vi.doUnmock('../src/cliState');
    vi.resetModules();
  }
});

const probe = 'PROMPTFOO_DOTENV_PROBE';
it.each([undefined, 'DOTENV_PATH', 'DOTENV_CONFIG_PATH', 'cleared'])(
  'isolates repository imports and implicit setup from developer files (%s)',
  async (selection) => {
    const dir = createTempDir();
    const file = path.join(dir, '.env');
    fs.writeFileSync(file, probe + '=fixture');
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
    vi.stubEnv(probe, undefined);
    vi.stubEnv('DOTENV_PATH', undefined);
    const restore = selection === 'cleared' ? mockProcessEnv({}, { clear: true }) : undefined;
    if (selection && selection !== 'cleared') {
      vi.stubEnv(selection, file);
    }
    vi.resetModules();
    try {
      await import('../src/envars');
      expect(process.env[probe]).toBeUndefined();
      const { setupEnv } = await import('../src/util/env');
      setupEnv(undefined);
      expect(process.env[probe]).toBeUndefined();
      setupEnv(file);
      expect(process.env[probe]).toBe('fixture');
    } finally {
      restore?.();
      vi.resetModules();
      removeTempDir(dir);
    }
  },
);

it('keeps implicit file loading for downstream Vitest consumers', () => {
  const dir = createTempDir();
  fs.writeFileSync(path.join(dir, '.env'), probe + '=fixture');
  const url = pathToFileURL(path.resolve(__dirname, '../src/envars.ts')).href;
  const tsx = pathToFileURL(require.resolve('tsx')).href;
  try {
    const script =
      'globalThis.__vitest_worker__={}; await import(' +
      JSON.stringify(url) +
      '); process.stdout.write(process.env.PROMPTFOO_DOTENV_PROBE ?? "missing");';
    const output = execFileSync(
      process.execPath,
      ['--import', tsx, '--input-type=module', '--eval', script],
      {
        cwd: dir,
        encoding: 'utf8',
        env: {
          VITEST: 'true',
          SystemRoot: process.env.SystemRoot,
          TEMP: dir,
          TMP: dir,
          TMPDIR: dir,
        },
      },
    );
    expect(output).toBe('fixture');
  } finally {
    removeTempDir(dir);
  }
});
it.each(['process', 'file', 'suite', 'provider', 'none'])(
  'respects the sharing restriction from %s',
  (source) => {
    const key = 'PROMPTFOO_DISABLE_SHARING';
    vi.stubEnv(key, source === 'process' ? '1' : 'false');
    setEnvOverridesProvider(
      (layer) => ({
        // YAML values reach the env layer before conversion to strings.
        [key]:
          source === 'suite' && layer === source
            ? (1 as unknown as string)
            : String(layer === source),
      }),
      {
        providerLayer: true,
      },
    );
    expect(getEnvBool(key)).toBe(source !== 'none');
    if (source === 'process') {
      expect(getProcessEnv()[key]).toBe('1');
    }
  },
);
