import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startOpenCodeServer } from '../../src/providers/opencodeLauncher';
import { mockProcessEnv } from '../util/utils';
import type { Mock } from 'vitest';

const mockSpawn = vi.hoisted(() => vi.fn());
vi.mock('cross-spawn', () => ({ spawn: mockSpawn }));

type ExecCallback = (error: Error | null) => void;
interface FixtureChild extends EventEmitter {
  pid: number;
  stdin: PassThrough;
  stdout: PassThrough;
  stderr: PassThrough;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  exit(code?: number | null, signal?: NodeJS.Signals | null): void;
  kill: Mock<(signal?: NodeJS.Signals) => boolean>;
}
const mockExecFile = vi.fn();
const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
let restoreEnvironment: () => void;
let children: FixtureChild[];
let pendingServers: ReturnType<typeof startOpenCodeServer>[];
let deferredCallbacks: ExecCallback[];

function childFixture(): FixtureChild {
  const child: FixtureChild = Object.assign(new EventEmitter(), {
    pid: 1234 + children.length,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    exit(code: number | null = 0, signal: NodeJS.Signals | null = null) {
      child.exitCode = code;
      child.signalCode = signal;
      child.emit('exit', code, signal);
      child.emit('close', code, signal);
    },
    kill: vi.fn((signal: NodeJS.Signals = 'SIGTERM'): boolean => {
      if (child.exitCode !== null || child.signalCode !== null) {
        return false;
      }
      child.signalCode = signal;
      queueMicrotask(() => child.exit(null, signal));
      return true;
    }),
  });
  children.push(child);
  return child;
}

function parserEntries() {
  return Object.entries(process.env)
    .filter(([key]) => ['COMSPEC', 'PATHEXT'].includes(key.toUpperCase()))
    .sort(([left], [right]) => left.localeCompare(right));
}

function start(options: Partial<Parameters<typeof startOpenCodeServer>[0]> = {}) {
  const pending = startOpenCodeServer({
    hostname: '127.0.0.1',
    port: 0,
    timeout: 1000,
    env: {},
    ...options,
  });
  pendingServers.push(pending);
  return pending;
}

async function readyServer(options: Partial<Parameters<typeof startOpenCodeServer>[0]> = {}) {
  const pending = start(options);
  const child = children[children.length - 1];
  child.stdout.write(`opencode server listening on http://127.0.0.1:${45000 + child.pid}\n`);
  return { child, server: await pending };
}

// These are platform-independent tests of our Windows contracts. All process
// boundaries are mocked; the spawn-env suite separately exercises real Windows.
describe('mocked Windows launcher contracts', () => {
  beforeEach(() => {
    mockSpawn.mockReset();
    mockExecFile.mockReset();
    children = [];
    pendingServers = [];
    deferredCallbacks = [];
    const parserKeys = Object.fromEntries(parserEntries().map(([key]) => [key, undefined]));
    restoreEnvironment = mockProcessEnv({
      ...parserKeys,
      ComSpec: 'C:\\Windows\\System32\\cmd.exe',
      PATHEXT: '.HOST',
      SystemRoot: 'C:\\Windows',
      OPENAI_API_KEY: 'SYNTHETIC_HOST',
    });
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    mockSpawn.mockImplementation(() => childFixture());
    mockExecFile.mockImplementation(
      (_command: string, args: readonly string[], _options: unknown, callback: ExecCallback) => {
        callback(null);
        children.find((child) => child.pid === Number(args[1]))?.exit();
        return {} as ChildProcess;
      },
    );
    vi.spyOn(childProcess, 'execFile').mockImplementation(mockExecFile);
  });

  afterEach(async () => {
    try {
      for (const callback of deferredCallbacks) {
        callback(null);
      }
      for (const child of children) {
        if (child.exitCode === null && child.signalCode === null) {
          child.exit();
        }
      }
      await Promise.allSettled(
        pendingServers.map((pending) => pending.then((server) => server.close())),
      );
      for (const child of children) {
        child.stdin.destroy();
        child.stdout.destroy();
        child.stderr.destroy();
      }
    } finally {
      Object.defineProperty(process, 'platform', originalPlatform);
      restoreEnvironment();
      vi.restoreAllMocks();
      mockSpawn.mockReset();
      mockExecFile.mockReset();
      vi.useRealTimers();
    }
  });

  it('isolates parser overrides, credentials, child env and literal startup arguments', async () => {
    const original = parserEntries();
    mockSpawn.mockImplementationOnce((command, args, options) => {
      expect(command).toBe('opencode');
      expect(args).toEqual(['serve', '--hostname=127.0.0.1', '--port=0', '--log-level=debug']);
      expect(process.env.ComSpec).toBe('D:\\effective\\cmd.exe');
      expect(process.env.PATHEXT).toBe('');
      expect(process.env.OPENAI_API_KEY).toBe('SYNTHETIC_HOST');
      expect(options.env).toEqual({
        cOmSpEc: 'D:\\effective\\cmd.exe',
        pAtHeXt: '',
        PATH: 'D:\\bin',
        OPENAI_API_KEY: 'SYNTHETIC_CHILD',
        OPENCODE_CONFIG_CONTENT: '{"logLevel":"debug"}',
      });
      return childFixture();
    });
    const pending = start({
      config: { logLevel: 'debug' },
      env: {
        cOmSpEc: 'D:\\effective\\cmd.exe',
        pAtHeXt: '',
        PATH: 'D:\\bin',
        OPENAI_API_KEY: 'SYNTHETIC_CHILD',
        REMOVE_THIS: undefined,
      },
    });
    expect(parserEntries()).toEqual(original);
    expect(process.env.OPENAI_API_KEY).toBe('SYNTHETIC_HOST');
    children[0].stdout.write('opencode server listening on http://127.0.0.1:12345\n');
    await (await pending).close();
  });

  it.each([
    {
      name: 'absent',
      env: {},
      expected: { COMSPEC: 'C:\\Windows\\System32\\cmd.exe', PATHEXT: '.HOST' },
    },
    { name: 'undefined', env: { cOmSpEc: undefined, pAtHeXt: undefined }, expected: {} },
    { name: 'empty', env: { cOmSpEc: '', pAtHeXt: '' }, expected: { COMSPEC: '', PATHEXT: '' } },
  ])('preserves the meaning of $name parser inputs', async ({ env, expected }) => {
    const original = parserEntries();
    mockSpawn.mockImplementationOnce(() => {
      expect(
        Object.fromEntries(parserEntries().map(([key, value]) => [key.toUpperCase(), value])),
      ).toEqual(expected);
      return childFixture();
    });
    const { server } = await readyServer({ env });
    expect(parserEntries()).toEqual(original);
    await server.close();
  });

  it('restores originally absent parser keys even when spawn throws synchronously', async () => {
    mockProcessEnv(Object.fromEntries(parserEntries().map(([key]) => [key, undefined])));
    const spawnError = new Error('fixture spawn failed');
    mockSpawn.mockImplementationOnce(() => {
      expect(parserEntries()).toEqual([
        ['cOmSpEc', 'D:\\effective\\cmd.exe'],
        ['pAtHeXt', ''],
      ]);
      throw spawnError;
    });
    await expect(start({ env: { cOmSpEc: 'D:\\effective\\cmd.exe', pAtHeXt: '' } })).rejects.toBe(
      spawnError,
    );
    expect(parserEntries()).toEqual([]);
    expect(process.env.OPENAI_API_KEY).toBe('SYNTHETIC_HOST');
  });

  it.each(['callback-first', 'exit-first'])(
    'uses trusted taskkill and waits for both callback and owned exit (%s)',
    async (order) => {
      vi.useFakeTimers();
      mockProcessEnv({ SystemRoot: 'D:\\Windows NT\\' });
      mockExecFile.mockImplementation((_command, _args, _options, callback: ExecCallback) => {
        deferredCallbacks.push(callback);
        return {} as ChildProcess;
      });
      const { child, server } = await readyServer({
        env: {
          SystemRoot: 'Z:\\untrusted',
          PATH: 'Z:\\untrusted',
          COMSPEC: 'Z:\\untrusted\\cmd.exe',
          OPENAI_API_KEY: 'SYNTHETIC_CHILD',
          NODE_OPTIONS: '--require synthetic-preload',
        },
      });
      const closing = server.close();
      expect(server.close()).toBe(closing);
      await vi.advanceTimersByTimeAsync(0);
      expect(mockExecFile).toHaveBeenCalledOnce();
      expect(mockExecFile.mock.calls[0].slice(0, 3)).toEqual([
        'D:\\Windows NT\\System32\\taskkill.exe',
        ['/pid', String(child.pid), '/t', '/f'],
        {
          cwd: 'D:\\Windows NT\\System32',
          env: {
            SystemRoot: 'D:\\Windows NT\\',
            WINDIR: 'D:\\Windows NT\\',
            PATH: 'D:\\Windows NT\\System32',
          },
          windowsHide: true,
          timeout: 1000,
          killSignal: 'SIGKILL',
        },
      ]);
      const settled = vi.fn();
      void closing.then(settled, settled);
      if (order === 'callback-first') {
        deferredCallbacks[0](null);
      } else {
        child.exit();
      }
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).not.toHaveBeenCalled();
      if (order === 'callback-first') {
        child.exit();
      } else {
        deferredCallbacks[0](null);
      }
      await closing;
      expect(child.kill).not.toHaveBeenCalled();
      expect(child.stdout.destroyed).toBe(true);
      await server.close();
      expect(mockExecFile).toHaveBeenCalledOnce();
    },
  );

  it.each([undefined, 'relative\\Windows', '\\\\untrusted\\Windows'])(
    'does not search PATH for taskkill with invalid host root %s',
    async (root) => {
      mockProcessEnv({ SystemRoot: root });
      const { child, server } = await readyServer();
      await expect(server.close()).rejects.toMatchObject({
        message: 'Could not confirm OpenCode process-tree cleanup',
        cause: expect.objectContaining({
          message: 'Cannot locate the Windows system directory for OpenCode cleanup',
        }),
      });
      expect(mockExecFile).not.toHaveBeenCalled();
      expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
      expect(child.signalCode).toBe('SIGKILL');
    },
  );

  it.each(['callback', 'throw'])(
    'preserves taskkill %s failures after reaping the child',
    async (mode) => {
      const failure = new Error('fixture taskkill failed');
      mockExecFile.mockImplementation((_command, _args, _options, callback: ExecCallback) => {
        if (mode === 'throw') {
          throw failure;
        }
        callback(failure);
        return {} as ChildProcess;
      });
      const { child, server } = await readyServer();
      await expect(server.close()).rejects.toMatchObject({
        message: 'Could not confirm OpenCode process-tree cleanup',
        cause: failure,
      });
      expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
      expect(child.stderr.destroyed).toBe(true);
    },
  );

  it('retains tree-cleanup uncertainty if the parent exits before taskkill fails', async () => {
    const failure = new Error('fixture taskkill lost parent PID');
    mockExecFile.mockImplementation((_command, _args, _options, callback: ExecCallback) => {
      deferredCallbacks.push(callback);
      return {} as ChildProcess;
    });
    const { child, server } = await readyServer();
    const rejection = expect(server.close()).rejects.toMatchObject({ cause: failure });
    await vi.waitFor(() => expect(mockExecFile).toHaveBeenCalledOnce());
    child.exit();
    deferredCallbacks[0](failure);
    await rejection;
    expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
  });

  it('never terminates the other owned server when one closes', async () => {
    const first = await readyServer();
    const second = await readyServer();
    await first.server.close();
    expect(mockExecFile).toHaveBeenCalledOnce();
    expect(mockExecFile.mock.calls[0][1]).toEqual(['/pid', String(first.child.pid), '/t', '/f']);
    expect(second.child.exitCode).toBeNull();
    expect(second.child.signalCode).toBeNull();
    expect(second.child.stdout.destroyed).toBe(false);
    expect(second.child.kill).not.toHaveBeenCalled();
    await second.server.close();
    expect(mockExecFile).toHaveBeenCalledTimes(2);
  });

  it('bounds reaping after taskkill succeeds but the owned child never exits', async () => {
    vi.useFakeTimers();
    mockExecFile.mockImplementation((_command, _args, _options, callback: ExecCallback) => {
      callback(null);
      return {} as ChildProcess;
    });
    const { child, server } = await readyServer();
    child.kill.mockReturnValue(true);
    const rejection = expect(server.close()).rejects.toThrow(
      'OpenCode server did not exit after termination',
    );
    await vi.advanceTimersByTimeAsync(2000);
    await rejection;
    expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
    expect(mockExecFile).toHaveBeenCalledOnce();
  });
});
