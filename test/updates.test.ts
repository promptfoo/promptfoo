import fs from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { VERSION } from '../src/constants';
import { setLogCallback } from '../src/logger';
import { checkForUpdates, checkModelAuditUpdates, getLatestVersion } from '../src/updates';
import * as http from '../src/util/fetch/index';
import { checkModelAuditInstalled } from '../src/util/modelAuditInstall';
import { useTempDir, useTestEnv } from './util/utils';

const newer = '9999.0.0';
const logs: string[] = [];
beforeEach(() => {
  useTestEnv({
    PROMPTFOO_DISABLE_UPDATE: 'false',
    PROMPTFOO_RUNNING_IN_DOCKER: undefined,
    PROMPTFOO_OFFICIAL_DOCKER_IMAGE: undefined,
  });
  logs.length = 0;
  setLogCallback((message) => logs.push(message));
  vi.spyOn(http, 'fetchWithTimeout').mockRejectedValue(new Error('network unavailable'));
});
afterEach(() => {
  setLogCallback(null);
  vi.restoreAllMocks();
});
const respond = (body: unknown, status = 200) =>
  vi.mocked(http.fetchWithTimeout).mockResolvedValueOnce(Response.json(body, { status }));
function expectProbe(url: string) {
  const [[destination, opts, timeout]] = vi.mocked(http.fetchWithTimeout).mock.calls;
  expect(destination).toBe(url);
  expect(new Headers(opts?.headers).get('x-promptfoo-silent')).toBe('true');
  expect(timeout).toBe(10000);
}

const updateAdvice = 'Update the Promptfoo source, dependency, or parent image';
it.each([
  ['package', false, false, 'npx promptfoo@latest', 'npm install -g promptfoo@latest'],
  ['legacy official marker', false, true, 'docker pull ghcr.io/promptfoo/promptfoo:latest', ''],
  ['official image', true, true, 'docker pull ghcr.io/promptfoo/promptfoo:latest', ''],
  ['custom image', true, false, updateAdvice, 'rebuild and redeploy'],
] as const)('prints actionable instructions for a %s upgrade', async (...row) => {
  const [_name, container, official, primary, extra] = row;
  useTestEnv({
    PROMPTFOO_RUNNING_IN_DOCKER: String(container),
    PROMPTFOO_OFFICIAL_DOCKER_IMAGE: String(official),
  });
  respond({ latestVersion: newer });
  expect(await checkForUpdates()).toBe(true);
  expectProbe('https://api.promptfoo.dev/api/latestVersion');
  const message = logs.join();
  [VERSION, newer, primary, extra].forEach((term) => expect(message).toContain(term));
  if (container || official) {
    expect(message).not.toContain('npm install');
  }
  if (container && !official) {
    expect(message).not.toContain('docker pull');
  }
});

it('stays quiet for equal, older and unavailable package versions', async () => {
  respond({ latestVersion: VERSION });
  respond({ latestVersion: '0.0.0-0' });
  respond({ latestVersion: newer }, 403);
  expect(await checkForUpdates()).toBe(false);
  expect(await checkForUpdates()).toBe(false);
  expect(await checkForUpdates()).toBe(false);
  expect(await checkForUpdates()).toBe(false);
  expect(logs).toEqual([]);
  respond({ latestVersion: newer }, 403);
  await expect(getLatestVersion()).rejects.toThrow(/package information/);
});

// Exercise the same PATH lookup and stdout parser as the CLI and installation route.
function install() {
  const bin = useTempDir();
  const called = path.join(bin, 'called');
  fs.writeFileSync(
    path.join(bin, 'modelaudit'),
    [
      '#!/bin/sh',
      '[ "$1" = "--version" ] || exit 7',
      'echo called > "$AUDIT_MARKER"',
      'echo "$AUDIT_OUTPUT"',
      'exit "$AUDIT_STATUS"',
      '',
    ].join('\n'),
    { mode: 0o700 },
  );
  fs.writeFileSync(
    path.join(bin, 'modelaudit.cmd'),
    [
      '@echo off',
      'if not "%1"=="--version" exit /b 7',
      'echo called > "%AUDIT_MARKER%"',
      'echo %AUDIT_OUTPUT%',
      'exit /b %AUDIT_STATUS%',
      '',
    ].join('\r\n'),
  );
  useTestEnv({
    PATH: bin + path.delimiter + process.env.PATH,
    AUDIT_MARKER: called,
    AUDIT_OUTPUT: 'modelaudit, version 0.9.1',
    AUDIT_STATUS: '0',
  });
  return called;
}

it('skips both network lookup and binary launch when updates are disabled', async () => {
  const marker = install();
  useTestEnv({ PROMPTFOO_DISABLE_UPDATE: 'true' });
  expect(await checkForUpdates()).toBe(false);
  expect(await checkModelAuditUpdates()).toBe(false);
  expect(http.fetchWithTimeout).not.toHaveBeenCalled();
  expect(fs.existsSync(marker)).toBe(false);
});

it('parses the installed binary and compares numeric versions with PyPI', async () => {
  install();
  respond({ info: { version: '0.10.0' } });
  expect(await checkModelAuditUpdates()).toBe(true);
  expectProbe('https://pypi.org/pypi/modelaudit/json');
  for (const term of ['0.9.1', '0.10.0', 'pip install --upgrade modelaudit']) {
    expect(logs.join()).toContain(term);
  }
  useTestEnv({ AUDIT_OUTPUT: 'ModelAudit version 0.10.0' });
  expect(await checkModelAuditInstalled()).toEqual({ installed: true, version: '0.10.0' });
  logs.length = 0;
  respond({ info: { version: '0.10.0' } });
  respond({ info: { version: '0.9.1' } });
  respond({ info: { version: '0.11.0' } }, 503);
  expect(await checkModelAuditUpdates()).toBe(false);
  expect(await checkModelAuditUpdates()).toBe(false);
  expect(await checkModelAuditUpdates()).toBe(false);
  expect(await checkModelAuditUpdates()).toBe(false);
  expect(logs).toEqual([]);
});

it('reports an unavailable binary for a nonzero exit or unrecognized version', async () => {
  install();
  useTestEnv({ AUDIT_STATUS: '1' });
  const missing = { installed: false, version: null };
  expect(await checkModelAuditInstalled()).toEqual(missing);
  useTestEnv({ AUDIT_STATUS: '0', AUDIT_OUTPUT: 'other tool 0.9.1' });
  expect(await checkModelAuditInstalled()).toEqual(missing);
  respond({ info: { version: '0.10.0' } });
  expect(await checkModelAuditUpdates()).toBe(false);
  expect(logs).toEqual([]);
});
