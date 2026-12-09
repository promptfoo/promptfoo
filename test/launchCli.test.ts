import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, expect, it, vi } from 'vitest';
import { launchCli } from '../src/launchCli';
import { VERSION } from '../src/version';

const originalArgv = process.argv;
const mainPath = path.resolve('app directory', 'main.js');
const mainUrl = pathToFileURL(mainPath);

afterEach(() => {
  process.argv = originalArgv;
  vi.restoreAllMocks();
  vi.doUnmock('../src/main');
});

it.each(['--version', '-V'])('handles %s without rewriting argv or loading main', async (flag) => {
  process.argv = [process.execPath, 'launcher', flag];
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  const loadMain = vi.fn(() => ({}));
  vi.doMock('../src/main', loadMain);

  await launchCli(mainUrl);

  expect(loadMain).not.toHaveBeenCalled();
  expect(log).toHaveBeenCalledExactlyOnceWith(VERSION);
  expect(process.argv[1]).toBe('launcher');
});

it.each([{ args: ['eval'] }, { args: ['--version', 'eval'] }])(
  'sets the main module path before forwarding $args',
  async ({ args }) => {
    process.argv = [process.execPath, 'launcher', ...args];
    let forwarded: string[] | undefined;
    vi.doMock('../src/main', () => {
      forwarded = [...process.argv];
      return {};
    });

    await launchCli(mainUrl);

    expect(forwarded).toEqual([process.execPath, mainPath, ...args]);
  },
);
