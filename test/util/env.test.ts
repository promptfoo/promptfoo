import fs from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  getConfigDirectoryPath,
  refreshConfigDirectoryPathFromEnv,
} from '../../src/util/config/manage';
import { setupEnv } from '../../src/util/env';
import { createTempDir, removeTempDir } from './utils';

vi.mock('../../src/util/envFile', async (importOriginal) => importOriginal());
let dir: string;
const key = 'PROMPTFOO_ENV_TEST_VALUE';
beforeEach(() => {
  dir = createTempDir();
  vi.stubEnv(key, undefined);
  vi.stubEnv('DOTENV_PATH', undefined);
  vi.spyOn(process, 'cwd').mockReturnValue(dir);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  refreshConfigDirectoryPathFromEnv();
  removeTempDir(dir);
});
function file(name: string, content: string, encoding: BufferEncoding = 'utf8') {
  const filename = path.join(dir, name);
  fs.writeFileSync(filename, content, encoding);
  return filename;
}

it.each([undefined, ' , ', [], ['', '  ']].map((paths) => ({ paths })))(
  'uses the implicit file for an empty selection $paths',
  ({ paths }) => {
    file('.env', key + '=implicit\nPRESERVE_ME=file');
    vi.stubEnv('PRESERVE_ME', 'host');
    setupEnv(paths);
    expect(process.env[key]).toBe('implicit');
    expect(process.env.PRESERVE_ME).toBe('host');
  },
);

it.each(['DOTENV_', 'DOTENV_CONFIG_'])(
  'inherits %s settings for an implicit file but replaces values from an explicit file',
  (prefix) => {
    const implicit = file('implicit', key + '=café', 'latin1');
    vi.stubEnv(prefix + 'PATH', implicit);
    vi.stubEnv(prefix + 'ENCODING', 'latin1');
    vi.stubEnv(prefix + 'OVERRIDE', 'yes');
    vi.stubEnv(key, 'host');
    setupEnv(undefined);
    expect(process.env[key]).toBe('café');
    vi.stubEnv(prefix + 'OVERRIDE', 'false');
    setupEnv(' ' + file('explicit', key + '=explicit') + ' ');
    expect(process.env[key]).toBe('explicit');
  },
);

it.each([true, false])(
  'retains host values outside the isolated implicit environment (override=%s)',
  (override) => {
    vi.stubEnv(key, 'host');
    vi.stubEnv('DOTENV_OVERRIDE', String(override));
    file('.env', key + '=hidden\nLOCAL=loaded\nEMPTY=file\nMISSING=file');
    const env = { EMPTY: '', MISSING: undefined };
    setupEnv(undefined, { processEnv: env });
    expect(env).toStrictEqual(
      override
        ? { LOCAL: 'loaded', EMPTY: 'file', MISSING: 'file' }
        : { LOCAL: 'loaded', EMPTY: '', MISSING: undefined },
    );
    expect(process.env[key]).toBe('host');
    expect(process.env.LOCAL).toBeUndefined();
  },
);

it('applies trimmed, mixed and repeated paths in order to the selected destination', () => {
  vi.stubEnv(key, 'host');
  const first = file('first', key + '=first\nOTHER=first');
  const middle = file('middle', key + '=middle\nMIDDLE=yes');
  const last = file('last', key + '=');
  const env = { [key]: 'saved' };
  setupEnv([' ' + first + ', ' + middle + ', ', first], { processEnv: env });
  expect(env).toEqual({ [key]: 'first', MIDDLE: 'yes', OTHER: 'first' });
  setupEnv(first + ',' + last, { processEnv: env });
  expect(env[key]).toBe('');
  expect(process.env[key]).toBe('host');
});

it('validates every explicit file before mutating the destination', () => {
  const found = file('found', key + '=loaded');
  const missing = path.join(dir, 'missing');
  expect(() => setupEnv([found, missing])).toThrow('Environment file not found: ' + missing);
  expect(process.env[key]).toBeUndefined();
  const env = { [key]: 'original' };
  expect(() => setupEnv([found, missing], { processEnv: env })).toThrow(missing);
  expect(env[key]).toBe('original');
  setupEnv([dir, found]);
  expect(process.env[key]).toBe('loaded');
});

it('refreshes the config directory from the host during early loading and holds it across later file changes', () => {
  vi.stubEnv('PROMPTFOO_CONFIG_DIR', 'initial');
  setupEnv(undefined, { refreshConfigDirectory: true });
  expect(getConfigDirectoryPath()).toBe('initial');
  setupEnv(file('early', 'PROMPTFOO_CONFIG_DIR=early'), { refreshConfigDirectory: true });
  expect(getConfigDirectoryPath()).toBe('early');
  setupEnv(file('later', 'PROMPTFOO_CONFIG_DIR=later'));
  expect(process.env.PROMPTFOO_CONFIG_DIR).toBe('later');
  expect(getConfigDirectoryPath()).toBe('early');
  const processEnv = {};
  setupEnv(file('isolated', 'PROMPTFOO_CONFIG_DIR=isolated'), {
    processEnv,
    refreshConfigDirectory: true,
  });
  expect(processEnv).toEqual({ PROMPTFOO_CONFIG_DIR: 'isolated' });
  expect(process.env.PROMPTFOO_CONFIG_DIR).toBe('later');
  expect(getConfigDirectoryPath()).toBe('later');
});

const disable = 'PROMPTFOO_DISABLE_SHARING';
it.each(['false', ''])('preserves process sharing restrictions against %j', (value) => {
  vi.stubEnv(disable, '1');
  setupEnv(file('override.env', disable + '=' + value));
  expect(process.env[disable]).toBe('1');
});
it('preserves sharing restrictions in selected files without leaking across invocations', () => {
  vi.stubEnv(disable, 'false');
  const restrict = file('.env', disable + '=yes\n' + disable + '=false');
  const clear = file('clear.env', disable + '=0');
  const first = {};
  const second = {};
  setupEnv(undefined, { processEnv: first });
  expect(first).toEqual({ [disable]: 'yes' });
  setupEnv([restrict, clear], { processEnv: first });
  setupEnv(clear, { processEnv: second });
  expect(first).toEqual({ [disable]: 'yes' });
  expect(second).toEqual({ [disable]: '0' });
  expect(process.env[disable]).toBe('false');
});
