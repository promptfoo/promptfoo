import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { runInNewContext } from 'node:vm';

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { checkCodexCliCompatibility } from '../../../src/providers/openai/codexCliCompatibility';
import { mockProcessEnv } from '../../util/utils';

const mockSpawn = vi.hoisted(() => vi.fn());
const mockExecFile = vi.hoisted(() => vi.fn());

vi.mock('node:child_process', () => ({ spawn: mockSpawn, execFile: mockExecFile }));

describe('checkCodexCliCompatibility', () => {
  let sdkRoot: string;
  let sdkEntryPoint: string;
  const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;

  beforeEach(() => {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    vi.useFakeTimers();
    sdkRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-codex-sdk-'));
    sdkEntryPoint = path.join(sdkRoot, 'dist', 'index.js');
    fs.mkdirSync(path.dirname(sdkEntryPoint));
    fs.writeFileSync(sdkEntryPoint, '');
    fs.writeFileSync(
      path.join(sdkRoot, 'package.json'),
      JSON.stringify({
        name: '@openai/codex-sdk',
        dependencies: { '@openai/codex': '0.130.0' },
      }),
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    Object.defineProperty(process, 'platform', originalPlatform);
    vi.resetAllMocks();
    fs.rmSync(sdkRoot, { recursive: true, force: true });
  });

  function check(options: Partial<Parameters<typeof checkCodexCliCompatibility>[0]> = {}) {
    return checkCodexCliCompatibility({
      sdkEntryPoint,
      codexPathOverride: '/custom/codex',
      env: {},
      ...options,
    });
  }

  function startPendingGuardian(signal?: AbortSignal, env: Record<string, string> = {}) {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const status = new PassThrough();
    const child = Object.assign(new EventEmitter(), {
      stdin,
      stdout,
      stderr,
      stdio: [stdin, stdout, stderr, status],
      pid: undefined,
      kill: vi.fn(),
    });

    mockSpawn.mockReturnValue(child);
    const result = check({ signal, env });
    void result.catch(() => {});
    return {
      child,
      stdout,
      stderr,
      result,
      async close(frame = '{"code":0,"signal":null}') {
        stdout.end();
        stderr.end();
        status.end(frame);
        await vi.advanceTimersByTimeAsync(0);
        child.emit('close', null, 'SIGKILL');
      },
    };
  }

  describe('POSIX guardian capture deadline', () => {
    it('requests deadline cleanup without replacing a completed command with a timeout', async () => {
      const probe = startPendingGuardian();
      probe.stdout.write('codex-cli 0.130.0');
      await vi.advanceTimersByTimeAsync(9_999);
      expect(probe.child.kill).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(probe.child.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM');
      await probe.close();
      await expect(probe.result).resolves.toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
    });

    it.each([
      { name: 'nonzero exit', frame: '{"code":7,"signal":null}', reason: 'exited with 7' },
      {
        name: 'signaled exit',
        frame: '{"code":null,"signal":"SIGTERM"}',
        reason: 'exited with SIGTERM',
      },
      {
        name: 'guardian timeout',
        frame: '{"error":"Codex CLI version check timed out after 10000ms"}',
        reason: 'timed out after 10000ms',
      },
      { name: 'missing status', frame: '', reason: 'timed out after 10000ms' },
    ])('preserves $name at the capture deadline', async ({ frame, reason }) => {
      const probe = startPendingGuardian();
      probe.stdout.write('codex-cli 0.130.0');
      await vi.advanceTimersByTimeAsync(10_000);
      await probe.close(frame);
      await expect(probe.result).rejects.toThrow(reason);
    });

    it('does not let a deadline result replace a caller abort', async () => {
      const controller = new AbortController();
      const probe = startPendingGuardian(controller.signal);
      probe.stdout.write('codex-cli 0.130.0');
      await vi.advanceTimersByTimeAsync(10_000);
      controller.abort();
      await probe.close();
      await expect(probe.result).rejects.toMatchObject({ name: 'AbortError' });
    });

    it.each(['stdout', 'stderr'] as const)(
      'does not let a deadline result replace %s overflow',
      async (stream) => {
        const probe = startPendingGuardian();
        await vi.advanceTimersByTimeAsync(10_000);
        probe[stream].write('x'.repeat(1024 * 1024 + 1));
        await probe.close();
        await expect(probe.result).rejects.toThrow(`${stream} exceeded`);
      },
    );
  });

  const windowsEnv = {
    SystemRoot: 'C:\\caller-selected',
    PATH: 'C:\\caller-bin',
    OPENAI_API_KEY: 'SYNTHETIC_CLI_TOKEN',
  };

  // Model the separation between process exit and inherited pipe closure.
  function startWindowsProbe(signal?: AbortSignal, pid: number | null = 1234) {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let exited = false;
    let closedPipes = 0;
    const child = Object.assign(new EventEmitter(), {
      stdin: null,
      stdout,
      stderr,
      pid: pid ?? undefined,
      exitCode: null as number | null,
      signalCode: null as NodeJS.Signals | null,
      kill: vi.fn((signal: NodeJS.Signals) => {
        exit(null, signal);
        return true;
      }),
    });
    const closeWhenReady = () => {
      if (exited && closedPipes === 2) {
        child.emit('close', child.exitCode, child.signalCode);
      }
    };
    function exit(code: number | null, signal: NodeJS.Signals | null = null) {
      if (exited) {
        return;
      }
      exited = true;
      child.exitCode = code;
      child.signalCode = signal;
      child.emit('exit', code, signal);
      closeWhenReady();
    }
    for (const stream of [stdout, stderr]) {
      stream.once('close', () => {
        closedPipes++;
        closeWhenReady();
      });
    }
    mockSpawn.mockReturnValueOnce(child);
    const result = checkCodexCliCompatibility({
      sdkEntryPoint,
      codexPathOverride: 'C:\\custom\\codex.exe',
      env: { ...windowsEnv },
      signal,
    });
    void result.catch(() => {});

    return {
      child,
      stdout,
      stderr,
      result,
      exit,
      dispose: () => {
        exit(null, 'SIGKILL');
        stdout.destroy();
        stderr.destroy();
      },
    };
  }

  describe('Windows command exit with inherited capture pipes', () => {
    beforeEach(() => {
      onTestFinished(mockProcessEnv({ SystemRoot: 'C:\\Windows' }));
      mockExecFile.mockImplementation((_command, _args, _options, callback) => callback(null));
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    });

    it.each(['stdout', 'stderr'] as const)(
      'retains zero exit and late %s until the original capture deadline',
      async (stream) => {
        const probe = startWindowsProbe();
        const settled = vi.fn();
        void probe.result.then(settled, settled);
        probe.exit(0);
        setTimeout(() => probe[stream].write('codex-cli 0.130.0'), 5_000);

        await vi.advanceTimersByTimeAsync(9_999);
        expect(settled).not.toHaveBeenCalled();
        expect(probe[stream].destroyed).toBe(false);
        await vi.advanceTimersByTimeAsync(1);

        await expect(probe.result).resolves.toBeUndefined();
      },
    );

    it('retries after a Windows spawn error and drains late output before the deadline', async () => {
      const failed = startWindowsProbe(undefined, null);
      failed.child.emit('error', new Error('spawn ENOENT'));
      failed.child.emit('close', -2, null);
      await expect(failed.result).rejects.toThrow('spawn ENOENT');
      expect(mockExecFile).not.toHaveBeenCalled();

      const probe = startWindowsProbe();
      probe.exit(0);
      expect(mockSpawn).toHaveBeenCalledWith(
        'C:\\custom\\codex.exe',
        ['exec', '--experimental-json', '--version'],
        expect.objectContaining({
          windowsHide: true,
          env: windowsEnv,
        }),
      );
      await vi.advanceTimersByTimeAsync(50);
      probe.stdout.end('codex-cli 0.130.0');
      probe.stderr.end();

      await expect(probe.result).resolves.toBeUndefined();
      expect(mockExecFile).not.toHaveBeenCalled();
      expect(probe.child.kill).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    });

    it.each([
      { code: 7, signal: null, reason: '7' },
      { code: null, signal: 'SIGTERM' as const, reason: 'SIGTERM' },
    ])(
      'preserves unsuccessful exit $reason with inherited pipes',
      async ({ code, signal, reason }) => {
        const probe = startWindowsProbe();
        probe.stdout.write('codex-cli 0.130.0');
        probe.exit(code, signal);
        await vi.advanceTimersByTimeAsync(10_000);
        expect(mockExecFile).not.toHaveBeenCalled();

        await expect(probe.result).rejects.toThrow(`exited with ${reason}`);
      },
    );

    it('still validates the captured version after a zero exit', async () => {
      const probe = startWindowsProbe();
      probe.stdout.write('codex-cli 0.131.0');
      probe.exit(0);
      await vi.advanceTimersByTimeAsync(10_000);

      await expect(probe.result).rejects.toThrow('reports 0.131.0');
    });

    it.each(['abort', 'stdout', 'stderr'] as const)(
      'reports unverified tree cleanup for %s after the direct child exits without targeting its PID',
      async (trigger) => {
        const controller = new AbortController();
        const probe = startWindowsProbe(controller.signal);
        probe.stdout.write('codex-cli 0.130.0');
        probe.exit(0);
        if (trigger === 'abort') {
          controller.abort();
        } else {
          probe[trigger].write('x'.repeat(1024 * 1024 + 1));
        }

        await expect(probe.result).rejects.toMatchObject({
          name: trigger === 'abort' ? 'AbortError' : 'CodexCliCompatibilityError',
          cause: {
            name: 'CodexCliCleanupError',
            cleanup: {
              phase: 'preflight',
              code: 'DIRECT_CHILD_EXITED',
              directChildExitedAtStart: true,
              directChildExitedAtFailure: true,
            },
            cause: {
              message: expect.stringContaining(
                trigger === 'abort' ? 'aborted' : `${trigger} exceeded`,
              ),
            },
          },
        });
        if (trigger !== 'abort') {
          await expect(probe.result).rejects.toThrow(trigger + ' exceeded');
        }
        expect(mockExecFile).not.toHaveBeenCalled();
        expect(probe.child.kill).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
      },
    );

    it('keeps a process error after zero exit authoritative', async () => {
      const probe = startWindowsProbe();
      probe.stdout.write('codex-cli 0.130.0');
      probe.exit(0);
      probe.child.emit('error', new Error('version transport failed'));

      await expect(probe.result).rejects.toThrow('version transport failed');
    });
  });

  describe('POSIX guardian direct-child reaping', () => {
    let program: string;
    const streams: PassThrough[] = [];

    beforeEach(async () => {
      await report('codex-cli 0.130.0');
      const argv = mockSpawn.mock.calls[0][1];
      const evalFlag = argv.findIndex((arg: string) => arg === '--eval' || arg === '-e');
      program = argv[evalFlag + 1];
    });

    afterEach(() => {
      vi.clearAllTimers();
      for (const stream of streams.splice(0)) {
        stream.destroy();
      }
    });

    function createGuardian(
      options: { noPid?: boolean; brokenStatus?: boolean; deferInit?: boolean } = {},
    ) {
      const pipe = () => {
        const stream = new PassThrough();
        streams.push(stream);
        return stream;
      };
      const child = Object.assign(new EventEmitter(), {
        pid: options.noPid ? undefined : 1234,
        stdout: pipe(),
        stderr: pipe(),
        kill: vi.fn(() => true),
      });
      const guardian = Object.assign(new EventEmitter(), {
        pid: 5678,
        stdin: pipe(),
        stdout: pipe(),
        stderr: pipe(),
        kill: vi.fn(),
      });
      guardian.stdout.resume();
      guardian.stderr.resume();
      const input = new EventEmitter();
      const frames: unknown[] = [];
      const writeStatus = vi.fn((fd: number, value: string) => {
        expect(fd).toBe(3);
        if (options.brokenStatus) {
          throw new Error('SYNTHETIC_CLOSED_STATUS');
        }
        frames.push(JSON.parse(value));
      });
      const spawn = vi.fn(() => child);
      runInNewContext(program, {
        process: guardian,
        Date,
        setTimeout,
        clearTimeout,
        require(name: string) {
          if (name === 'node:fs') {
            return { writeSync: writeStatus };
          }
          if (name === 'node:child_process') {
            return { spawn };
          }
          if (name === 'node:readline') {
            return { createInterface: () => input };
          }
          throw new Error('Unexpected guardian dependency');
        },
      });
      const initialize = () =>
        input.emit(
          'line',
          JSON.stringify({
            command: '/synthetic/codex',
            env: {},
            ownerPid: 42,
            deadlineAt: Date.now() + 10_000,
          }),
        );
      if (!options.deferInit) {
        initialize();
      }
      return {
        child,
        guardian,
        spawn,
        initialize,
        frames,
        writeStatus,
        groupKills: () => guardian.kill.mock.calls.filter(([, signal]) => signal === 'SIGKILL'),
      };
    }

    it.each([
      { event: 'deadline', reason: 'timed out after 10000ms' },
      { event: 'parent deadline signal', reason: 'timed out after 10000ms' },
      { event: 'owner EOF', reason: 'owner disconnected' },
      { event: 'owner pipe error', reason: 'owner channel failed' },
      { event: 'stdout error', reason: 'Could not capture Codex CLI version output' },
      { event: 'stderr error', reason: 'Could not capture Codex CLI version output' },
    ])('keeps the direct child reaper alive after $event', async ({ event, reason }) => {
      const probe = createGuardian();
      if (event === 'deadline') {
        await vi.advanceTimersByTimeAsync(10_000);
      } else if (event === 'parent deadline signal') {
        probe.guardian.emit('SIGTERM');
      } else if (event === 'owner EOF') {
        probe.guardian.stdin.emit('end');
      } else if (event === 'owner pipe error') {
        probe.guardian.stdin.emit('error', new Error('SYNTHETIC_PIPE_ERROR'));
      } else {
        probe.guardian[event === 'stdout error' ? 'stdout' : 'stderr'].emit(
          'error',
          new Error('SYNTHETIC_OUTPUT_ERROR'),
        );
      }

      expect(probe.child.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
      expect(probe.frames).toEqual([]);
      expect(probe.groupKills()).toEqual([]);
      // Direct exit means waitpid has completed. Captured pipes deliberately
      // stay open; their close event is not a condition for forced cleanup.
      probe.child.emit('exit', null, 'SIGKILL');
      expect(probe.frames).toEqual([{ error: expect.stringContaining(reason) }]);
      expect(probe.groupKills()).toEqual([[-5678, 'SIGKILL']]);
    });

    it.each(['returned false', 'ESRCH event', 'ESRCH throw'] as const)(
      'waits for actual exit when termination %s reports an already-exiting process',
      async (mode) => {
        const probe = createGuardian();
        probe.child.kill.mockImplementation(() => {
          if (mode === 'ESRCH throw') {
            throw Object.assign(new Error('already exiting'), { code: 'ESRCH' });
          }
          if (mode === 'ESRCH event') {
            probe.child.emit(
              'error',
              Object.assign(new Error('already exiting'), { code: 'ESRCH' }),
            );
          }
          return false;
        });
        await vi.advanceTimersByTimeAsync(10_000);
        expect(probe.frames).toEqual([]);
        expect(probe.groupKills()).toEqual([]);
        probe.child.emit('exit', null, 'SIGKILL');
        expect(probe.frames).toEqual([
          { error: 'Codex CLI version check timed out after 10000ms' },
        ]);
        expect(probe.groupKills()).toEqual([[-5678, 'SIGKILL']]);
      },
    );

    it.each(['throws', 'emits error'] as const)(
      'reports bounded cleanup failure if the termination signal %s',
      async (mode) => {
        const probe = createGuardian();
        probe.child.kill.mockImplementation(() => {
          const error = Object.assign(new Error('SYNTHETIC_PRIVATE_KILL_ERROR'), { code: 'EPERM' });
          if (mode === 'throws') {
            throw error;
          }
          probe.child.emit('error', error);
          return false;
        });
        await vi.advanceTimersByTimeAsync(10_000);
        expect(probe.frames).toEqual([
          {
            error:
              'Codex CLI version check timed out after 10000ms; could not terminate the direct CLI process',
          },
        ]);
        expect(probe.groupKills()).toEqual([[-5678, 'SIGKILL']]);
        expect(JSON.stringify(probe.frames)).not.toContain('SYNTHETIC_PRIVATE_KILL_ERROR');
      },
    );

    it('observes a direct exit delivered synchronously by kill', () => {
      const probe = createGuardian();
      probe.child.kill.mockImplementation(() => {
        probe.child.emit('exit', null, 'SIGKILL');
        return true;
      });
      probe.guardian.stdin.emit('end');
      expect(probe.frames).toEqual([{ error: 'Codex CLI version check owner disconnected' }]);
      expect(probe.groupKills()).toEqual([[-5678, 'SIGKILL']]);
    });

    it.each([
      ['owner EOF', 'owner disconnected'],
      ['owner exit', 'owner exited before initialization'],
    ])('does not start queued initialization after %s', (event, reason) => {
      const probe = createGuardian({ deferInit: true });
      if (event === 'owner EOF') {
        probe.guardian.stdin.emit('end');
      } else {
        // Buffered initialization can arrive before EOF, after PID 42 has already exited.
        probe.guardian.kill.mockImplementation((pid, signal) => {
          if (pid === 42 && signal === 0) {
            throw new Error('ESRCH');
          }
        });
      }
      probe.initialize();
      expect(probe.spawn).not.toHaveBeenCalled();
      expect(probe.frames).toEqual([{ error: 'Codex CLI version check ' + reason }]);
      expect(probe.groupKills()).toEqual([[-5678, 'SIGKILL']]);
    });

    it('preserves the first terminal reason while direct reaping is pending', async () => {
      const probe = createGuardian();
      await vi.advanceTimersByTimeAsync(10_000);
      probe.guardian.stdin.emit('end');
      probe.guardian.emit('SIGTERM');
      for (const pipe of [probe.guardian.stdout, probe.guardian.stderr]) {
        pipe.emit('error', new Error('write EPIPE'));
        pipe.emit('error', new Error('write EPIPE'));
      }
      expect(probe.frames).toEqual([]);
      expect(probe.child.kill).toHaveBeenCalledTimes(1);
      probe.child.emit('exit', null, 'SIGKILL');
      probe.child.emit('close', null, 'SIGKILL');
      await vi.advanceTimersByTimeAsync(0);
      expect(probe.frames).toEqual([{ error: 'Codex CLI version check timed out after 10000ms' }]);
      expect(probe.groupKills()).toEqual([[-5678, 'SIGKILL']]);
    });

    it('still reaps before group cleanup when the parent status pipe is closed', () => {
      const probe = createGuardian({ brokenStatus: true });
      probe.guardian.stdin.emit('end');
      expect(probe.writeStatus).not.toHaveBeenCalled();
      expect(probe.groupKills()).toEqual([]);
      probe.child.emit('exit', null, 'SIGKILL');
      expect(probe.writeStatus).toHaveBeenCalledTimes(1);
      expect(probe.groupKills()).toEqual([[-5678, 'SIGKILL']]);
    });

    it('does not wait for a nonexistent process after spawn failure', () => {
      const probe = createGuardian({ noPid: true });
      probe.child.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }));
      expect(probe.child.kill).not.toHaveBeenCalled();
      expect(probe.frames).toEqual([{ error: 'Could not start Codex CLI version command' }]);
      expect(probe.groupKills()).toEqual([[-5678, 'SIGKILL']]);
    });

    it('retains a reaped successful exit while inherited pipes wait for the deadline', async () => {
      const probe = createGuardian();
      probe.child.emit('exit', 0, null);
      await vi.advanceTimersByTimeAsync(9_999);
      expect(probe.frames).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(probe.child.kill).not.toHaveBeenCalled();
      expect(probe.frames).toEqual([{ code: 0, signal: null }]);
      expect(probe.groupKills()).toEqual([[-5678, 'SIGKILL']]);
    });

    it('publishes a reaped exit promptly after ordinary pipe drain', async () => {
      const probe = createGuardian();

      expect(probe.spawn).toHaveBeenCalledWith(
        '/synthetic/codex',
        ['exec', '--experimental-json', '--version'],
        expect.objectContaining({ env: {} }),
      );
      probe.child.emit('exit', 0, null);
      probe.child.stdout.end('codex-cli 0.130.0\n');
      probe.child.stderr.end();
      probe.child.emit('close', 0, null);
      await vi.advanceTimersByTimeAsync(0);
      expect(probe.child.kill).not.toHaveBeenCalled();
      expect(probe.frames).toEqual([{ code: 0, signal: null }]);
      expect(probe.groupKills()).toEqual([[-5678, 'SIGKILL']]);
    });
  });

  describe('Windows system cleanup utility', () => {
    let restoreEnv: () => void;
    const cleanupCallbacks: Array<(error: Error | null) => void> = [];
    const probes: Array<{ dispose: () => void; result: Promise<unknown> }> = [];

    beforeEach(() => {
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      cleanupCallbacks.length = 0;
      probes.length = 0;
      restoreEnv = mockProcessEnv({
        SystemRoot: 'C:\\Windows',
        WINDIR: 'C:\\checkout',
        PATH: 'C:\\checkout',
        OPENAI_API_KEY: 'SYNTHETIC_HOST_TOKEN',
        NODE_OPTIONS: '--require synthetic-preload',
      });
      mockExecFile.mockImplementation((_command, _args, _options, callback) => {
        cleanupCallbacks.push(callback);
      });
    });

    afterEach(async () => {
      for (const callback of cleanupCallbacks) {
        callback(null);
      }
      for (const probe of probes) {
        probe.dispose();
      }
      await Promise.allSettled(probes.map(({ result }) => result));
      restoreEnv();
    });

    function startProbe(signal?: AbortSignal, pid = 1234) {
      const probe = startWindowsProbe(signal, pid);
      probes.push(probe);
      return probe;
    }

    it.each(['abort', 'timeout', 'stdout', 'stderr'] as const)(
      'uses only the host system utility and restricted environment for %s',
      async (trigger) => {
        mockProcessEnv({ SystemRoot: 'D:\\Windows NT\\' });
        const controller = new AbortController();
        const probe = startProbe(controller.signal);
        probe.stdout.write('codex-cli 0.130.0');
        if (trigger === 'abort') {
          controller.abort();
        } else if (trigger === 'timeout') {
          await vi.advanceTimersByTimeAsync(10_000);
        } else {
          probe[trigger].write('x'.repeat(1024 * 1024 + 1));
        }

        expect(mockExecFile).toHaveBeenCalledExactlyOnceWith(
          'D:\\Windows NT\\System32\\taskkill.exe',
          ['/pid', '1234', '/t', '/f'],
          {
            windowsHide: true,
            timeout: 1_000,
            killSignal: 'SIGKILL',
            cwd: 'D:\\Windows NT\\System32',
            env: {
              SystemRoot: 'D:\\Windows NT\\',
              WINDIR: 'D:\\Windows NT\\',
              PATH: 'D:\\Windows NT\\System32',
            },
          },
          expect.any(Function),
        );
        probe.exit(null, 'SIGKILL');
        cleanupCallbacks[0](null);
        if (trigger === 'abort') {
          await expect(probe.result).rejects.toMatchObject({ name: 'AbortError' });
        } else {
          await expect(probe.result).rejects.toThrow(
            trigger === 'timeout' ? 'timed out after 10000ms' : trigger + ' exceeded',
          );
        }
        expect(probe.child.kill).not.toHaveBeenCalled();
        expect(vi.getTimerCount()).toBe(0);
      },
    );

    it.each([
      { name: 'missing', value: undefined },
      { name: 'empty', value: '' },
      { name: 'relative', value: 'checkout' },
      { name: 'drive-relative', value: 'C:checkout' },
      { name: 'root-relative', value: '\\Windows' },
      { name: 'UNC', value: '\\\\server\\share' },
      { name: 'device', value: '\\\\?\\C:\\Windows' },
      { name: 'quoted', value: '"C:\\Windows\\SYNTHETIC_ROOT"' },
    ])('rejects a $name system root without a utility search', async ({ value }) => {
      mockProcessEnv({ SystemRoot: value });
      const probe = startProbe();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(mockExecFile).not.toHaveBeenCalled();
      expect(probe.child.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
      await expect(probe.result).rejects.toMatchObject({
        cause: {
          name: 'CodexCliCleanupError',
          cleanup: { phase: 'preflight', code: 'INVALID_SYSTEM_ROOT' },
          cause: { message: expect.stringContaining('timed out after 10000ms') },
        },
      });
      await expect(probe.result).rejects.toHaveProperty(
        'message',
        expect.not.stringContaining('SYNTHETIC_ROOT'),
      );
    });

    it('preserves caller abort when the system root is invalid', async () => {
      mockProcessEnv({ SystemRoot: 'relative' });
      const controller = new AbortController();
      const probe = startProbe(controller.signal);
      controller.abort();
      expect(mockExecFile).not.toHaveBeenCalled();
      expect(probe.child.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
      await expect(probe.result).rejects.toMatchObject({
        name: 'AbortError',
        cause: {
          name: 'CodexCliCleanupError',
          cleanup: { phase: 'preflight', code: 'INVALID_SYSTEM_ROOT' },
          cause: { name: 'AbortError' },
        },
      });
      await expect(probe.result).rejects.toHaveProperty(
        'cause.message',
        expect.not.stringContaining('relative'),
      );
    });

    it.each(['callback', 'synchronous'] as const)(
      'falls back only to the owned child after a %s utility startup error',
      async (mode) => {
        const error = Object.assign(new Error('taskkill ENOENT'), { code: 'ENOENT' });
        if (mode === 'synchronous') {
          mockExecFile.mockImplementation(() => {
            throw error;
          });
        }
        const probe = startProbe();
        await vi.advanceTimersByTimeAsync(10_000);
        if (mode === 'callback') {
          cleanupCallbacks[0](error);
        }
        await vi.advanceTimersByTimeAsync(0);

        expect(mockExecFile).toHaveBeenCalledTimes(1);
        expect(mockExecFile.mock.calls[0][0]).toBe('C:\\Windows\\System32\\taskkill.exe');
        expect(probe.child.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
        await expect(probe.result).rejects.toMatchObject({
          cause: {
            cleanup: { code: 'ENOENT', phase: mode === 'synchronous' ? 'spawn' : 'callback' },
          },
        });
      },
    );

    it.each([
      { code: 5, killed: false, signal: null, exitedFirst: false, exitsAfterCallback: false },
      { code: 5, killed: false, signal: null, exitedFirst: false, exitsAfterCallback: true },
      { code: 5, killed: false, signal: null, exitedFirst: true },
      { code: null, killed: true, signal: 'SIGKILL', exitedFirst: false },
      { code: null, killed: true, signal: 'SIGKILL', exitedFirst: true },
    ])(
      'preserves failed tree cleanup evidence ($code, $signal, exited first: $exitedFirst)',
      async ({ code, killed, signal, exitedFirst, exitsAfterCallback }) => {
        const probe = startProbe();
        const settled = vi.fn();
        void probe.result.then(settled, settled);
        probe.stdout.write('x'.repeat(1024 * 1024 + 1));
        if (exitedFirst) {
          probe.exit(null, 'SIGKILL');
          probe.stdout.destroy();
          probe.stderr.destroy();
          await vi.advanceTimersByTimeAsync(0);
          expect(settled).not.toHaveBeenCalled();
        }
        await vi.advanceTimersByTimeAsync(325);
        cleanupCallbacks[0](
          Object.assign(new Error('SYNTHETIC_PRIVATE_UTILITY_OUTPUT'), {
            code,
            killed,
            signal,
            stdout: 'SYNTHETIC_PRIVATE_UTILITY_OUTPUT',
            stderr: 'SYNTHETIC_PRIVATE_UTILITY_OUTPUT',
          }),
        );
        if (exitsAfterCallback) {
          probe.exit(null, 'SIGKILL');
        }
        await vi.advanceTimersByTimeAsync(0);

        await expect(probe.result).rejects.toMatchObject({
          name: 'CodexCliCompatibilityError',
          cause: {
            name: 'CodexCliCleanupError',
            cleanup: {
              phase: 'callback',
              code,
              killed,
              signal,
              elapsedMs: 325,
              directChildExitedAtStart: false,
              directChildExitedAtFailure: exitedFirst,
            },
            cause: { message: expect.stringContaining('stdout exceeded') },
          },
        });
        await expect(probe.result).rejects.toThrow(/stdout exceeded.*process-tree cleanup failed/);
        const error = await probe.result.catch((err: unknown) => err);
        expect(error).toBeInstanceOf(Error);
        const cause = Object.getOwnPropertyDescriptor(error, 'cause')?.value;
        expect(error).toHaveProperty(
          'message',
          expect.not.stringContaining('SYNTHETIC_PRIVATE_UTILITY_OUTPUT'),
        );
        expect(cause).toHaveProperty(
          'message',
          expect.not.stringContaining('SYNTHETIC_PRIVATE_UTILITY_OUTPUT'),
        );
        expect(Object.getOwnPropertyDescriptor(error, 'cause')).toMatchObject({
          enumerable: false,
          value: expect.any(Error),
        });
        expect(Object.getOwnPropertyDescriptor(cause, 'cause')).toMatchObject({
          enumerable: false,
          value: expect.objectContaining({ message: expect.stringContaining('stdout exceeded') }),
        });
        expect(probe.child.kill).toHaveBeenCalledTimes(exitedFirst || exitsAfterCallback ? 0 : 1);
        expect(mockExecFile).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
      },
    );

    it('waits for cleanup completion if the process exits before the utility callback', async () => {
      const controller = new AbortController();
      const probe = startProbe(controller.signal);
      const settled = vi.fn();
      void probe.result.then(settled, settled);
      controller.abort();
      probe.exit(null, 'SIGKILL');
      await vi.advanceTimersByTimeAsync(0);
      expect(settled).not.toHaveBeenCalled();
      cleanupCallbacks[0](Object.assign(new Error('process already exited'), { code: 5 }));

      await expect(probe.result).rejects.toMatchObject({
        name: 'AbortError',
        cause: {
          name: 'CodexCliCleanupError',
          cleanup: { code: 5, directChildExitedAtFailure: true },
        },
      });
      expect(probe.child.kill).not.toHaveBeenCalled();
    });

    it('targets only the cancelled probe while a concurrent probe succeeds', async () => {
      const controller = new AbortController();
      const cancelled = startProbe(controller.signal, 1234);
      const survivor = startProbe(undefined, 5678);
      controller.abort();
      expect(mockExecFile).toHaveBeenCalledTimes(1);
      expect(mockExecFile.mock.calls[0][1]).toEqual(['/pid', '1234', '/t', '/f']);
      cancelled.exit(null, 'SIGKILL');
      cleanupCallbacks[0](null);
      await expect(cancelled.result).rejects.toMatchObject({ name: 'AbortError' });
      survivor.stdout.end('codex-cli 0.130.0');
      survivor.stderr.end();
      survivor.exit(0);

      await expect(survivor.result).resolves.toBeUndefined();
      expect(survivor.child.kill).not.toHaveBeenCalled();
      expect(mockExecFile).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  it('keeps caller credentials and runtime hooks on the private pipe to the POSIX guardian', async () => {
    const env = {
      PATH: '/caller/bin',
      NODE_OPTIONS: '--require from-caller',
      API_KEY: 'SYNTHETIC_CREDENTIAL',
    };
    const failed = startPendingGuardian(undefined, env);
    await failed.close('{"error":"Could not start Codex CLI version command"}');
    await expect(failed.result).rejects.toThrow('Could not start Codex CLI version command');
    const probe = startPendingGuardian(undefined, env);
    expect(mockSpawn).toHaveBeenCalledWith(
      process.execPath,
      expect.any(Array),
      expect.objectContaining({ env: {}, detached: true, stdio: ['pipe', 'pipe', 'pipe', 'pipe'] }),
    );
    expect(mockSpawn.mock.calls[0][1].join(' ')).not.toContain(env.API_KEY);
    expect(JSON.parse(probe.child.stdin.read().toString())).toMatchObject({
      command: '/custom/codex',
      env,
      ownerPid: process.pid,
      deadlineAt: Date.now() + 10_000,
    });
    probe.stdout.write('codex-cli 0.130.0');
    await probe.close();
    await expect(probe.result).resolves.toBeUndefined();
  });

  async function report(stdout: string, status?: string) {
    const probe = startPendingGuardian();
    probe.stdout.write(stdout);
    await probe.close(status);
    return probe.result;
  }

  it.each([
    '',
    '{"error":"SYNTHETIC_PRIVATE_VALUE',
    '{}',
    '{"code":"0","signal":null}',
    '{"code":0,"signal":1}',
    '{"code":0,"signal":null,"error":""}',
  ])('fails closed on a missing or invalid private status frame (%s)', async (status) => {
    const result = report('codex-cli 0.130.0', status);
    await expect(result).rejects.toThrow('supervisor exited without a valid command status');
    await expect(result).rejects.toHaveProperty(
      'message',
      expect.not.stringContaining('SYNTHETIC_PRIVATE_VALUE'),
    );
  });

  it('bounds the private status frame independently of command output', async () => {
    await expect(report('codex-cli 0.130.0', 'x'.repeat(8193))).rejects.toThrow(
      'status exceeded the maximum buffer length',
    );
  });

  it('does not spawn a pre-aborted probe', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(check({ signal: controller.signal })).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it.each([
    ['0.130.0+fork', '0.130.0+fork'],
    ['unknown', 'an unknown version'],
    ['0.130.0-rc. built today', '0.130.0-rc.'],
  ])('rejects incompatible CLI version %s', async (reported, expected) => {
    await expect(report('codex-cli ' + reported)).rejects.toThrow(
      '/custom/codex reports ' + expected,
    );
  });

  it('fails closed when the SDK manifest does not pin an exact CLI version', async () => {
    fs.writeFileSync(
      path.join(sdkRoot, 'package.json'),
      JSON.stringify({
        name: '@openai/codex-sdk',
        dependencies: { '@openai/codex': '^0.130.0' },
      }),
    );

    await expect(check()).rejects.toThrow('does not declare an exact @openai/codex version');
  });

  it('fails with compatibility context when the SDK manifest is missing', async () => {
    fs.rmSync(path.join(sdkRoot, 'package.json'));

    await expect(check()).rejects.toThrow('Could not find @openai/codex-sdk/package.json');
  });
});
