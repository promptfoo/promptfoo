import childProcess from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDevServerStdio, resolveTsxCliPath, runDevServer } from '../../scripts/devServer';

const originalStdinIsTTY = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');

function setStdinIsTTY(value: boolean | undefined) {
  Object.defineProperty(process.stdin, 'isTTY', {
    configurable: true,
    value,
  });
}

function restoreStdinIsTTY() {
  if (originalStdinIsTTY) {
    Object.defineProperty(process.stdin, 'isTTY', originalStdinIsTTY);
  } else {
    delete (process.stdin as { isTTY?: boolean }).isTTY;
  }
}

afterEach(() => {
  restoreStdinIsTTY();
  vi.restoreAllMocks();
});

describe('getDevServerStdio', () => {
  it('inherits stdin when running in an interactive TTY', () => {
    expect(getDevServerStdio(true)).toEqual(['inherit', 'inherit', 'inherit']);
  });

  it('ignores stdin when explicitly non-TTY', () => {
    expect(getDevServerStdio(false)).toEqual(['ignore', 'inherit', 'inherit']);
  });

  it('ignores stdin when isTTY is explicitly undefined even if process.stdin is a TTY', () => {
    setStdinIsTTY(true);
    expect(getDevServerStdio(undefined)).toEqual(['ignore', 'inherit', 'inherit']);
  });

  it.each([
    [true, ['inherit', 'inherit', 'inherit']],
    [false, ['ignore', 'inherit', 'inherit']],
    [undefined, ['ignore', 'inherit', 'inherit']],
  ] as const)('defaults to process.stdin.isTTY when omitted (%s)', (isTTY, expected) => {
    setStdinIsTTY(isTTY);
    expect(getDevServerStdio()).toEqual(expected);
  });
});

describe('resolveTsxCliPath', () => {
  it('resolves the installed tsx CLI entrypoint', () => {
    const cliPath = resolveTsxCliPath();
    expect(path.basename(cliPath)).toBe('cli.mjs');
    expect(fs.existsSync(cliPath)).toBe(true);
  });
});

describe('runDevServer', () => {
  let child: childProcess.ChildProcess;
  let spawnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    child = new childProcess.ChildProcess();
    Object.defineProperty(child, 'pid', { configurable: true, value: 4321 });
    vi.spyOn(child, 'kill').mockReturnValue(true);
    spawnSpy = vi.spyOn(childProcess, 'spawn').mockReturnValue(child);
  });

  it('spawns the local tsx CLI with ignored stdin when non-TTY and forwards extra args', async () => {
    const pending = runDevServer(['--clear-screen=false'], {
      execPath: '/custom/node',
      isTTY: false,
      tsxCliPath: '/repo/node_modules/tsx/dist/cli.mjs',
    });

    expect(spawnSpy).toHaveBeenCalledExactlyOnceWith(
      '/custom/node',
      [
        '/repo/node_modules/tsx/dist/cli.mjs',
        'watch',
        'src/server/index.ts',
        '--clear-screen=false',
      ],
      { stdio: ['ignore', 'inherit', 'inherit'] },
    );

    child.emit('exit', 0, null);
    await expect(pending).resolves.toBe(0);
  });

  it('inherits stdin when isTTY is true', async () => {
    const pending = runDevServer([], {
      isTTY: true,
      tsxCliPath: '/repo/node_modules/tsx/dist/cli.mjs',
    });

    expect(spawnSpy).toHaveBeenCalledExactlyOnceWith(
      process.execPath,
      ['/repo/node_modules/tsx/dist/cli.mjs', 'watch', 'src/server/index.ts'],
      { stdio: ['inherit', 'inherit', 'inherit'] },
    );

    child.emit('exit', 0, null);
    await expect(pending).resolves.toBe(0);
  });

  it('uses process.stdin.isTTY when options.isTTY is omitted', async () => {
    setStdinIsTTY(undefined);
    const pending = runDevServer([], {
      tsxCliPath: '/repo/node_modules/tsx/dist/cli.mjs',
    });

    expect(spawnSpy).toHaveBeenCalledExactlyOnceWith(
      process.execPath,
      ['/repo/node_modules/tsx/dist/cli.mjs', 'watch', 'src/server/index.ts'],
      { stdio: ['ignore', 'inherit', 'inherit'] },
    );

    child.emit('exit', 0, null);
    await expect(pending).resolves.toBe(0);
  });

  it.each([0, 1, 42])('propagates child exit code %s', async (code) => {
    const pending = runDevServer([], {
      isTTY: false,
      tsxCliPath: '/repo/node_modules/tsx/dist/cli.mjs',
    });

    child.emit('exit', code, null);
    await expect(pending).resolves.toBe(code);
  });

  it.each(['SIGINT', 'SIGTERM'] as const)(
    'forwards %s to the child process and cleans up listeners on exit',
    async (signal) => {
      const existingListeners = process.listeners(signal);
      const pending = runDevServer([], {
        isTTY: false,
        tsxCliPath: '/repo/node_modules/tsx/dist/cli.mjs',
      });

      const handler = process
        .listeners(signal)
        .find((listener) => !existingListeners.includes(listener));
      expect(handler).toBeDefined();

      handler!.call(process, signal);
      expect(child.kill).toHaveBeenCalledExactlyOnceWith(signal);

      child.emit('exit', null, signal);
      await expect(pending).resolves.toBe(128 + os.constants.signals[signal]);
      expect(process.listeners(signal)).toEqual(existingListeners);
    },
  );

  it('ignores ESRCH when forwarding a signal to an already-exited child', async () => {
    vi.mocked(child.kill).mockImplementation(() => {
      throw Object.assign(new Error('no such process'), { code: 'ESRCH' });
    });

    const existingListeners = process.listeners('SIGTERM');
    const pending = runDevServer([], {
      isTTY: false,
      tsxCliPath: '/repo/node_modules/tsx/dist/cli.mjs',
    });

    const handler = process
      .listeners('SIGTERM')
      .find((listener) => !existingListeners.includes(listener));
    expect(handler).toBeDefined();
    expect(() => handler!.call(process, 'SIGTERM')).not.toThrow();

    child.emit('exit', 0, null);
    await expect(pending).resolves.toBe(0);
  });

  it('rejects and removes signal listeners on spawn error', async () => {
    const existingSigint = process.listeners('SIGINT');
    const existingSigterm = process.listeners('SIGTERM');

    const pending = runDevServer([], {
      isTTY: false,
      tsxCliPath: '/repo/node_modules/tsx/dist/cli.mjs',
    });

    const spawnError = Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' });
    child.emit('error', spawnError);

    await expect(pending).rejects.toThrow('spawn ENOENT');
    expect(process.listeners('SIGINT')).toEqual(existingSigint);
    expect(process.listeners('SIGTERM')).toEqual(existingSigterm);
  });
});
