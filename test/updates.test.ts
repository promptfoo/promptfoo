import fs from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { VERSION } from '../src/constants';
import { setLogCallback } from '../src/logger';
import { checkForUpdates, checkModelAuditUpdates, getLatestVersion } from '../src/updates';
import * as http from '../src/util/fetch/index';
import { checkModelAuditInstalled } from '../src/util/modelAuditInstall';
import { createTempDir, mockProcessEnv, removeTempDir } from './util/utils';

const newer = '9999.0.0';
const logs: string[] = [];
beforeEach(() => {
  onTestFinished(
    mockProcessEnv({
      PROMPTFOO_DISABLE_UPDATE: 'false',
      PROMPTFOO_RUNNING_IN_DOCKER: undefined,
      PROMPTFOO_OFFICIAL_DOCKER_IMAGE: undefined,
    }),
  );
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

it.each([
  ['package', false, false, 'npx promptfoo@latest', 'npm install -g promptfoo@latest'],
  ['legacy official marker', false, true, 'docker pull ghcr.io/promptfoo/promptfoo:latest', ''],
  ['official image', true, true, 'docker pull ghcr.io/promptfoo/promptfoo:latest', ''],
  [
    'custom image',
    true,
    false,
    'Update the Promptfoo source, dependency, or parent image',
    'rebuild and redeploy',
  ],
] as const)(
  'prints actionable instructions for a %s upgrade',
  async (_name, container, official, primary, extra) => {
    onTestFinished(
      mockProcessEnv({
        PROMPTFOO_RUNNING_IN_DOCKER: String(container),
        PROMPTFOO_OFFICIAL_DOCKER_IMAGE: String(official),
      }),
    );
    respond({ latestVersion: newer });
    expect(await checkForUpdates()).toBe(true);
    expectProbe('https://api.promptfoo.dev/api/latestVersion');
    const message = logs.join();
    for (const term of [VERSION, newer, primary, extra]) {
      expect(message).toContain(term);
    }
    if (container || official) {
      expect(message).not.toContain('npm install');
    }
    if (container && !official) {
      expect(message).not.toContain('docker pull');
    }
  },
);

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
  const bin = createTempDir();
  onTestFinished(() => removeTempDir(bin));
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
  onTestFinished(
    mockProcessEnv({
      PATH: bin + path.delimiter + process.env.PATH,
      AUDIT_MARKER: called,
      AUDIT_OUTPUT: 'modelaudit, version 0.9.1',
      AUDIT_STATUS: '0',
    }),
  );
  return called;
}

it('skips both network lookup and binary launch when updates are disabled', async () => {
  const marker = install();
  onTestFinished(mockProcessEnv({ PROMPTFOO_DISABLE_UPDATE: 'true' }));
  expect(await checkForUpdates()).toBe(false);
  expect(await checkModelAuditUpdates('0.10.0')).toBe(false);
  expect(http.fetchWithTimeout).not.toHaveBeenCalled();
  expect(fs.existsSync(marker)).toBe(false);
});

it('parses the installed binary and compares numeric versions with PyPI', async () => {
  const marker = install();
  const { version } = await checkModelAuditInstalled();
  expect(version).toBe('0.9.1');
  fs.unlinkSync(marker);
  respond({ info: { version: '0.10.0' } });
  expect(await checkModelAuditUpdates(version!)).toBe(true);
  expect(fs.existsSync(marker)).toBe(false);
  expectProbe('https://pypi.org/pypi/modelaudit/json');
  for (const term of ['0.9.1', '0.10.0', 'pip install --upgrade modelaudit']) {
    expect(logs.join()).toContain(term);
  }
  onTestFinished(mockProcessEnv({ AUDIT_OUTPUT: 'ModelAudit version 0.10.0' }));
  expect(await checkModelAuditInstalled()).toEqual({ installed: true, version: '0.10.0' });
  logs.length = 0;
  respond({ info: { version: '0.10.0' } });
  respond({ info: { version: '0.9.1' } });
  respond({ info: { version: '0.11.0' } }, 503);
  expect(await checkModelAuditUpdates('0.10.0')).toBe(false);
  expect(await checkModelAuditUpdates('0.10.0')).toBe(false);
  expect(await checkModelAuditUpdates('0.10.0')).toBe(false);
  expect(await checkModelAuditUpdates('0.10.0')).toBe(false);
  expect(logs).toEqual([]);
});

it('reports an unavailable binary for a nonzero exit or unrecognized version', async () => {
  install();
  onTestFinished(mockProcessEnv({ AUDIT_STATUS: '1' }));
  const missing = { installed: false, version: null };
  expect(await checkModelAuditInstalled()).toEqual(missing);
  onTestFinished(mockProcessEnv({ AUDIT_STATUS: '0', AUDIT_OUTPUT: 'other tool 0.9.1' }));
  expect(await checkModelAuditInstalled()).toEqual(missing);
  expect(logs).toEqual([]);
});
