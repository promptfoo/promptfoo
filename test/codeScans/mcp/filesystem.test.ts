import { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import { PassThrough } from 'node:stream';
import { text } from 'node:stream/consumers';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockProcessEnv } from '../../util/utils';

const mocks = vi.hoisted(() => ({ execFile: vi.fn(), resolve: vi.fn(), spawn: vi.fn() }));

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return { ...actual, execFile: mocks.execFile, spawn: mocks.spawn };
});

vi.mock('module', async (importOriginal) => {
  const actual = await importOriginal<typeof import('module')>();
  return {
    ...actual,
    createRequire: (url: string | URL) =>
      Object.assign(actual.createRequire(url), { resolve: mocks.resolve }),
  };
});

import * as filesystem from '../../../src/codeScan/mcp/filesystem';

const createChild = () =>
  Object.assign(new ChildProcess(), {
    pid: 1234,
    kill: vi.fn<ChildProcess['kill']>(),
    stdin: new PassThrough(),
    stderr: new PassThrough(),
  });

async function settledAfter(promise: Promise<void>, milliseconds: number) {
  const settled = vi.fn();
  void promise.then(settled, settled);
  await vi.advanceTimersByTimeAsync(milliseconds);
  return settled.mock.calls.length > 0;
}

describe('filesystem MCP lifecycle', () => {
  let child: ReturnType<typeof createChild>;
  const listener = () => {};
  const { platform } = process;

  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers();
    child = createChild();
    child.on('error', listener);
    child.on('exit', listener);
  });

  afterEach(() => {
    const timers = vi.getTimerCount();
    vi.useRealTimers();
    Object.defineProperty(process, 'platform', { value: platform });
    expect(timers).toBe(0);
    expect(child.listeners('error')).toEqual([listener]);
    expect(child.listeners('exit')).toEqual([listener]);
    expect(child.stderr?.listenerCount('data') ?? 0).toBe(0);
    expect(child.stdin.listenerCount('error')).toBe(0);
  });

  it('waits for the complete marker across stderr chunks', async () => {
    const ready = filesystem.waitForFilesystemMcpServerReady(child);
    child.stderr.emit('data', Buffer.from('Secure MCP Filesystem Server running on '));
    expect(await settledAfter(ready, 1)).toBe(false);
    child.stderr.emit('data', Buffer.from('stdio\n'));
    expect(await settledAfter(ready, 1)).toBe(true);
    await ready;
  });

  it('reports a child exit before the marker', async () => {
    const ready = filesystem.waitForFilesystemMcpServerReady(child);
    child.emit('exit', 1, null);
    await expect(ready).rejects.toThrow('Filesystem MCP server exited before ready: code 1');
  });

  it.each([
    [{ exitCode: 1 }, 'exited before ready: code 1'],
    [{ signalCode: 'SIGTERM' }, 'exited before ready: signal SIGTERM'],
    [{ killed: true }, 'exited before ready: unknown reason'],
    [{ stderr: null }, 'stderr pipe unavailable'],
  ] as const)('rejects before waiting on a child with %j', async (state, reason) => {
    Object.assign(child, state);
    const pending = filesystem.waitForFilesystemMcpServerReady(child);
    await expect(pending).rejects.toThrow(`Filesystem MCP server ${reason}`);
  });

  it('expires at the requested deadline without a ready marker', async () => {
    const ready = filesystem.waitForFilesystemMcpServerReady(child, 1000);
    expect(await settledAfter(ready, 999)).toBe(false);
    expect(await settledAfter(ready, 1)).toBe(true);
    const expectedError = 'Timed out waiting for filesystem MCP server to be ready after 1000ms';
    await expect(ready).rejects.toThrow(expectedError);
  });
  describe('Windows termination', () => {
    const windowsDir = path.resolve('/windows');
    let restoreEnv: () => void;

    beforeEach(() => {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      restoreEnv = mockProcessEnv({ SystemRoot: windowsDir });
    });

    afterEach(() => restoreEnv());

    it('waits for Windows process-tree termination even if the server exits first', async () => {
      const stopped = filesystem.stopFilesystemMcpServer(child);

      expect(mocks.execFile).toHaveBeenCalledWith(
        path.join(windowsDir, 'System32', 'taskkill.exe'),
        ['/PID', '1234', '/T', '/F'],
        { windowsHide: true, timeout: 5000 },
        expect.any(Function),
      );
      child.emit('exit', null, 'SIGTERM');
      expect(await settledAfter(stopped, 0)).toBe(false);
      mocks.execFile.mock.calls[0][3](null);
      await expect(stopped).resolves.toBeUndefined();
      expect(child.kill).not.toHaveBeenCalled();
    });

    it('reports Windows process-tree termination failures', async () => {
      const stopped = filesystem.stopFilesystemMcpServer(child);
      mocks.execFile.mock.calls[0][3](new Error('Access denied'));
      const expectedError = 'Failed to stop filesystem MCP process tree: Access denied';
      await expect(stopped).rejects.toThrow(expectedError);
    });

    it('rejects a relative Windows system directory before launching cleanup', async () => {
      mockProcessEnv({ SystemRoot: 'relative' });
      const expectedError = 'Cannot locate the Windows system directory for MCP cleanup';
      await expect(filesystem.stopFilesystemMcpServer(child)).rejects.toThrow(expectedError);
      expect(mocks.execFile).not.toHaveBeenCalled();
    });

    it('does not launch cleanup for a process that already exited', async () => {
      Object.assign(child, { exitCode: 0 });
      await filesystem.stopFilesystemMcpServer(child);
      expect(mocks.execFile).not.toHaveBeenCalled();
      expect(child.kill).not.toHaveBeenCalled();
    });
  });

  describe('POSIX termination', () => {
    beforeEach(() => {
      Object.defineProperty(process, 'platform', { value: 'linux' });
    });

    it.each([
      [true, 'previously signaled'],
      [false, 'already dead'],
    ] as const)('waits for exit when SIGTERM returns %s (%s)', async (sent, state) => {
      Object.assign(child, { killed: state === 'previously signaled' });
      child.kill.mockReturnValue(sent);
      const stopped = filesystem.stopFilesystemMcpServer(child);
      expect(await settledAfter(stopped, 4999)).toBe(false);
      child.emit('exit', 0, null);
      await stopped;
      expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM');
      expect(mocks.execFile).not.toHaveBeenCalled();
    });

    it.each([true, false])(
      'allows a full confirmation window after delayed SIGKILL returns %s',
      async (sent) => {
        const schedule = setTimeout;
        const delayed = vi
          .spyOn(globalThis, 'setTimeout')
          .mockImplementationOnce((callback, ms = 0) => schedule(callback, ms + 60_000));
        child.kill.mockReturnValueOnce(true).mockReturnValue(sent);
        const stopped = filesystem.stopFilesystemMcpServer(child);
        delayed.mockRestore();
        expect(await settledAfter(stopped, 65_000)).toBe(false);
        expect(child.kill).toHaveBeenLastCalledWith('SIGKILL');
        expect(await settledAfter(stopped, 4999)).toBe(false);
        child.emit('exit', null, 'SIGKILL');
        await stopped;
      },
    );

    const sentCases = [true, false];
    it.each(sentCases)('bounds both waits when kill returns %s without an exit', async (sent) => {
      child.kill.mockReturnValue(sent);
      const stopped = filesystem.stopFilesystemMcpServer(child);
      expect(await settledAfter(stopped, 4999)).toBe(false);
      expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM');
      await vi.advanceTimersByTimeAsync(1);
      expect(child.kill).toHaveBeenLastCalledWith('SIGKILL');
      expect(await settledAfter(stopped, 4999)).toBe(false);
      expect(await settledAfter(stopped, 1)).toBe(true);
      await expect(stopped).rejects.toThrow('Timed out waiting for process 1234 to exit');
    });

    it.each([
      ['SIGTERM', 'throw'],
      ['SIGTERM', 'error'],
      ['SIGKILL', 'throw'],
      ['SIGKILL', 'error'],
    ] as const)('reports %s failure via %s', async (failedSignal, failure) => {
      child.kill.mockImplementation((signal) => {
        if (signal !== failedSignal) {
          return true;
        }
        if (failure === 'throw') {
          throw new Error('Access denied');
        }
        child.emit('error', new Error('Access denied'));
        return false;
      });
      const expectedError = 'Failed to stop filesystem MCP server: Access denied';
      const failureResult = expect(filesystem.stopFilesystemMcpServer(child)).rejects.toThrow(
        expectedError,
      );
      await vi.advanceTimersByTimeAsync(5000);
      await failureResult;
    });
  });
});

describe('filesystem MCP launcher', () => {
  const originalPnp = process.versions.pnp;
  const allowed = { HOME: '/home/runner', Path: '/usr/bin', SystemRoot: 'C:\\Windows' };
  let restoreEnv: () => void;
  let temp: string;
  let repo: string;
  let tools: string;
  let server: string;
  let pnp: string;
  let esm: string;

  beforeEach(() => {
    vi.resetAllMocks();
    temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-launch-')));
    repo = path.join(temp, 'repo');
    tools = path.join(temp, 'repo-tools #1');
    fs.mkdirSync(repo);
    server = path.join(tools, 'package', 'index.js');
    fs.mkdirSync(path.dirname(server), { recursive: true });
    pnp = path.join(tools, '.pnp.cjs');
    esm = path.join(tools, '.pnp.loader.mjs');
    [server, pnp, esm].forEach((file) => fs.writeFileSync(file, ''));
    const installed = path.join(temp, 'installed');
    fs.symlinkSync(tools, installed, 'junction');
    const modules: Record<string, string> = {
      '@modelcontextprotocol/server-filesystem/dist/index.js': path.join(
        installed,
        'package',
        'index.js',
      ),
      pnpapi: path.join(installed, '.pnp.cjs'),
    };
    mocks.resolve.mockImplementation((name: string) => modules[name]);
    mocks.spawn.mockReturnValue(new ChildProcess());
    delete process.versions.pnp;
    restoreEnv = mockProcessEnv(
      {
        ...allowed,
        GITHUB_TOKEN: 'test-token',
        PROMPTFOO_API_KEY: 'test-key',
        NODE_OPTIONS: '--require=/untrusted/preload.cjs --import=/untrusted/loader.mjs',
        npm_config_before: '2026-03-29T00:00:00.000Z',
        NPM_CONFIG_BEFORE: '2026-03-29T00:00:00.000Z',
        Npm_Config_Before: '2026-03-29T00:00:00.000Z',
      },
      { clear: true },
    );
  });

  afterEach(() => {
    restoreEnv();
    fs.rmSync(temp, { recursive: true, force: true });
    if (originalPnp === undefined) {
      delete process.versions.pnp;
    } else {
      process.versions.pnp = originalPnp;
    }
  });

  it.each([
    ['--max-old-space-size=4096 --require=/untrusted/preload.cjs', '4096'],
    ['--import=/untrusted/loader.mjs --max_old_space_size 128', '128'],
    ['--max-old-space-size=64 --max_old_space_size=96 --require=/untrusted/preload.cjs', '96'],
    [
      ['0', '-1', '4g', '4.5', '64--require=/untrusted/preload.cjs']
        .map((value) => '--max-old-space-size=' + value)
        .join(' '),
      '',
    ],
  ])(
    'runs the sibling installation with a minimal environment and safe heap limit: %s',
    (nodeOptions, limit) => {
      mockProcessEnv({ NODE_OPTIONS: nodeOptions });
      filesystem.startFilesystemMcpServer(repo);
      const args = limit ? [`--max-old-space-size=${limit}`] : [];
      expect(mocks.spawn).toHaveBeenCalledExactlyOnceWith(
        process.execPath,
        [...args, server, '--read-only', '--confine-roots', '--', repo],
        expect.objectContaining({ cwd: path.dirname(server), env: allowed }),
      );
    },
  );

  it('uses the installed PnP loaders to run a package in the external installation', async () => {
    process.versions.pnp = '3';
    const alias = path.join(temp, 'alias');
    fs.symlinkSync(repo, alias, 'junction');
    fs.writeFileSync(pnp, 'globalThis.preloaded = __filename;');
    fs.writeFileSync(
      esm,
      `
      export function resolve(name, context, next) {
        return next(name === 'virtual' ? 'node:process' : name, context);
      }
    `,
    );
    fs.writeFileSync(
      server,
      `
      import process from 'virtual';
      console.log(JSON.stringify([globalThis.preloaded, process.cwd(), ...process.argv]));
    `,
    );
    const { spawn } =
      await vi.importActual<typeof import('node:child_process')>('node:child_process');
    mocks.spawn.mockImplementationOnce((...args: Parameters<typeof spawn>) => {
      fs.unlinkSync(path.join(temp, 'installed'));
      return spawn(...args);
    });
    const child = filesystem.startFilesystemMcpServer(alias);
    const [output, [code]] = await Promise.all([text(child.stdout!), once(child, 'close')]);
    expect(code).toBe(0);
    expect(mocks.spawn.mock.calls[0][2].env).toEqual(allowed);
    expect(JSON.parse(output)).toEqual([
      pnp,
      tools,
      process.execPath,
      server,
      '--read-only',
      '--confine-roots',
      '--',
      repo,
    ]);
  });

  const cases = ['server', 'pnp', 'esm', 'repo'];
  it.each(cases)('refuses a symlink that puts executable code in the checkout (%s)', (name) => {
    if (name === 'repo') {
      fs.rmdirSync(repo);
      fs.symlinkSync(tools, repo, 'junction');
    } else {
      const file = name === 'server' ? server : name === 'pnp' ? pnp : esm;
      if (name !== 'server') {
        process.versions.pnp = '3';
      }
      fs.mkdirSync(path.join(repo, '..tools'));
      const inside = path.join(repo, '..tools', path.basename(file));
      fs.renameSync(file, inside);
      fs.symlinkSync(inside, file, 'file');
    }
    const expectedError = 'installed outside the scanned repository';
    expect(() => filesystem.startFilesystemMcpServer(repo)).toThrow(expectedError);
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it('checks the server installation against the original checkout while serving a snapshot', () => {
    const snapshot = path.join(temp, 'snapshot');
    fs.mkdirSync(snapshot);
    const inside = path.join(repo, 'server.mjs');
    fs.writeFileSync(inside, '');
    mocks.resolve.mockReturnValue(inside);
    const expectedError = 'installed outside the scanned repository';
    expect(() => filesystem.startFilesystemMcpServer(snapshot, repo)).toThrow(expectedError);
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it('explains how to install the missing server package', () => {
    mocks.resolve.mockImplementation(() => {
      throw new Error('not installed');
    });
    const action = () => filesystem.startFilesystemMcpServer(repo);
    expect(action).toThrow(/@modelcontextprotocol\/server-filesystem.*Node\.js 24.*--diffs-only/s);
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it('explains how to enable the missing Yarn ESM loader', () => {
    process.versions.pnp = '3';
    fs.unlinkSync(esm);
    expect(() => filesystem.startFilesystemMcpServer(repo)).toThrow('Enable pnpEnableEsmLoader');
    expect(mocks.spawn).not.toHaveBeenCalled();
  });
});
