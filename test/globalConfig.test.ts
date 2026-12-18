import fs, { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { load } from 'js-yaml';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as settings from '../src/globalConfig/globalConfig';
import { setConfigDirectoryPath } from '../src/util/config/manage';

let dir: string;
let file: string;
const stored = () => load(readFileSync(file, 'utf8'));
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'settings-'));
  file = path.join(dir, 'promptfoo.yaml');
  setConfigDirectoryPath(dir);
});
afterEach(() => {
  setConfigDirectoryPath(undefined);
  rmSync(dir, { recursive: true, force: true });
});

it('initializes settings in a missing directory and returns the same ID on reload', () => {
  setConfigDirectoryPath(path.join(dir, 'nested', 'config'));
  file = path.join(dir, 'nested', 'config', 'promptfoo.yaml');
  const { id } = settings.readGlobalConfig();
  expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  expect(stored()).toEqual({ id });
  expect(settings.readGlobalConfig().id).toBe(id);
});

const textCases = ['', 'custom: 123\naccount:\n  email: local@example.com'];
it.each(textCases)('migrates a file without an ID, retaining its fields (%j)', (text) => {
  writeFileSync(file, text);
  const { id } = settings.readGlobalConfig();
  expect(id).toBeTruthy();
  const account = { email: 'local@example.com' };
  expect(stored()).toEqual(text ? { id, custom: 123, account } : { id });
});

it('fails to read broken YAML and leaves its contents available for recovery', () => {
  writeFileSync(file, 'account: [incomplete');
  expect(() => settings.readGlobalConfig()).toThrow();
  expect(readFileSync(file, 'utf8')).toBe('account: [incomplete');
});

it('replaces one section, removes explicitly unset keys and preserves false and unrelated settings', () => {
  const original = {
    id: 'old',
    account: { email: 'a', emailValidated: true },
    cloud: { apiKey: 'secret' },
    hasHarmfulRedteamConsent: true,
  };
  settings.writeGlobalConfig(original);
  expect(stored()).toEqual(original);
  const account = { email: 'b' };
  settings.writeGlobalConfigPartial({ account, cloud: undefined, hasHarmfulRedteamConsent: false });
  expect(stored()).toEqual({ id: 'old', account: { email: 'b' }, hasHarmfulRedteamConsent: false });
});

it('can read a credential on a read-only mount', () => {
  const config = { id: 'mounted', cloud: { apiKey: 'fixture-key' } };
  writeFileSync(file, JSON.stringify(config));
  fs.chmodSync(file, 0o444);
  const chmod = vi.spyOn(fs, 'fchmodSync').mockImplementation(() => {
    throw Object.assign(new Error('Read-only mount'), { code: 'EROFS' });
  });
  syncBuiltinESMExports();
  try {
    expect(settings.readGlobalConfig()).toEqual(config);
    if (process.platform === 'win32') {
      expect(chmod).not.toHaveBeenCalled();
    } else {
      expect(chmod).toHaveBeenCalledWith(expect.any(Number), 0o400);
    }
  } finally {
    chmod.mockRestore();
    syncBuiltinESMExports();
    fs.chmodSync(file, 0o600);
  }
});
