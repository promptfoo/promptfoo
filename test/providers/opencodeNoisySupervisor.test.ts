import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createTempDir, mockProcessEnv, removeTempDir } from '../util/utils';
import { superviseNoisyOpenCode } from './opencodeNoisySupervisor';

const { spawn } = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('node:child_process', () => ({ spawn }));

interface FixtureChild extends EventEmitter {
  pid: number;
  stdout: PassThrough;
  stderr: PassThrough;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  kill: ReturnType<typeof vi.fn>;
}

let directory: string;
let root: FixtureChild;
let alive: Set<number>;
let restoreEnv: () => void;
const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
const ROOT_PID = process.pid + 100_000;

function child(pid: number): FixtureChild {
  return Object.assign(new EventEmitter(), {
    pid,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null,
    signalCode: null,
    kill: vi.fn(),
  });
}

function end(process: FixtureChild, code: number | null = 0, signal: NodeJS.Signals | null = null) {
  process.exitCode = code;
  process.signalCode = signal;
  alive.delete(process.pid);
  process.emit('exit', code, signal);
  process.emit('close', code, signal);
}

function records(state = 'passed', test = 'uses the actual executable with noisy output') {
  for (const phase of ['ready', 'body-end', 'close-end', 'test-result']) {
    root.stdout.write(
      JSON.stringify({
        opencodeLauncher: phase,
        module: 'test/providers/opencodeLauncher.test.ts',
        test,
        state,
      }) + '\n',
    );
  }
}

beforeEach(() => {
  // All native process boundaries are mocked; individual Windows cases opt in below.
  Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
  vi.useFakeTimers();
  restoreEnv = mockProcessEnv({ SystemRoot: 'C:\\Windows' });
  directory = createTempDir('opencode supervisor unit ');
  root = child(ROOT_PID);
  alive = new Set([ROOT_PID, ROOT_PID + 1, ROOT_PID + 2, ROOT_PID + 3]);
  for (const [name, pid] of [
    ['worker', ROOT_PID + 1],
    ['launcher', ROOT_PID + 2],
    ['fixture', ROOT_PID + 3],
  ]) {
    fs.writeFileSync(path.join(directory, `${name}.pid`), String(pid));
  }
  fs.writeFileSync(
    path.join(directory, 'probe.json'),
    JSON.stringify({ stdout: 4194304, stderr: 4194304 }),
  );
  spawn.mockReset().mockReturnValue(root as unknown as ChildProcess);
  vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
    if (pid < 0) {
      if (signal === 'SIGKILL') {
        alive.clear();
        end(root, null, 'SIGKILL');
        return true;
      }
      if (alive.size > 0) {
        return true;
      }
    } else if (alive.has(pid)) {
      return true;
    }
    throw Object.assign(new Error('not running'), { code: 'ESRCH' });
  });
});

afterEach(() => {
  Object.defineProperty(process, 'platform', platform);
  restoreEnv();
  vi.restoreAllMocks();
  vi.useRealTimers();
  removeTempDir(directory);
});

it('requires the exact case, completed body/cleanup and no remaining owned identities', async () => {
  const report = vi.fn(async (_summary: string) => {});
  const pending = superviseNoisyOpenCode(directory, 123, report);
  records();
  alive.clear();
  end(root);
  await pending;
  expect(spawn).toHaveBeenCalledWith(
    process.execPath,
    expect.arrayContaining([
      '--maxWorkers=1',
      '--sequence.seed=123',
      '--testNamePattern',
      '^uses the actual executable with noisy output$',
    ]),
    expect.objectContaining({
      env: expect.objectContaining({
        OPENCODE_LAUNCHER_CHILD: '1',
        OPENCODE_LAUNCHER_RECORD: directory,
      }),
    }),
  );
  expect(JSON.parse(report.mock.calls[0][0])).toMatchObject({
    completed: true,
    cleanupConfirmed: true,
    selectedPassed: true,
    remaining: [],
    exitCode: 0,
  });
});

it.each(['no result', 'wrong case', 'failed result'])('rejects exit zero with %s', async (mode) => {
  const pending = superviseNoisyOpenCode(directory, 123, async () => {});
  const rejection = expect(pending).rejects.toThrow('selectedPassed=false');
  if (mode === 'wrong case') {
    records('passed', 'unrelated');
  }
  if (mode === 'failed result') {
    records('failed');
  }
  alive.clear();
  end(root);
  await rejection;
});

it('fails a deadline even when POSIX group cleanup succeeds, without signalling receipt PIDs', async () => {
  Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
  const report = vi.fn(async (_summary: string) => {});
  const pending = superviseNoisyOpenCode(directory, 123, report);
  const rejection = expect(pending).rejects.toThrow('completed=false');
  root.stdout.write(
    JSON.stringify({
      opencodeLauncher: 'ready',
      module: 'test/providers/opencodeLauncher.test.ts',
      test: 'uses the actual executable with noisy output',
    }) + '\n',
  );
  await vi.advanceTimersByTimeAsync(24_000);
  await rejection;
  expect(process.kill).toHaveBeenCalledWith(-ROOT_PID, 'SIGKILL');
  expect(vi.mocked(process.kill).mock.calls.filter(([, signal]) => signal === 'SIGKILL')).toEqual([
    [-ROOT_PID, 'SIGKILL'],
  ]);
  expect(JSON.parse(report.mock.calls[0][0])).toMatchObject({
    completed: false,
    cleanupConfirmed: true,
    phases: ['ready'],
  });
});

it('uses only the trusted Windows utility and never counts its forced termination as cleanup', async () => {
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  const utility = child(ROOT_PID + 9);
  utility.kill.mockImplementation(() => {
    alive.clear();
    end(root, null, 'SIGKILL');
    end(utility, null, 'SIGKILL');
    return true;
  });
  const query = child(ROOT_PID + 19);
  spawn
    .mockReturnValueOnce(root)
    .mockReturnValueOnce(utility)
    .mockImplementationOnce(() => {
      queueMicrotask(() => {
        query.stdout.write(JSON.stringify([{ pid: process.pid, parent: 1, created: null }]));
        end(query);
      });
      return query;
    });
  const report = vi.fn(async (_summary: string) => {});
  const pending = superviseNoisyOpenCode(directory, 123, report);
  const rejection = expect(pending).rejects.toThrow('cleanup=false');
  await vi.advanceTimersByTimeAsync(27_000);
  await rejection;
  expect(spawn).toHaveBeenNthCalledWith(
    2,
    'C:\\Windows\\System32\\taskkill.exe',
    ['/PID', String(ROOT_PID), '/T', '/F'],
    {
      cwd: 'C:\\Windows\\System32',
      env: { SystemRoot: 'C:\\Windows', WINDIR: 'C:\\Windows', PATH: 'C:\\Windows\\System32' },
      windowsHide: true,
      stdio: 'ignore',
    },
  );
  expect(utility.kill).toHaveBeenCalledWith('SIGKILL');
  expect(JSON.parse(report.mock.calls[0][0])).toMatchObject({
    completed: false,
    cleanupConfirmed: false,
    windowsSnapshotConfirmed: true,
    remaining: [],
  });
});

it('reports early Windows root exit with live receipt PIDs without signalling those PIDs', async () => {
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  const pending = superviseNoisyOpenCode(directory, 123, async () => {});
  const rejection = expect(pending).rejects.toThrow('cleanup=false');
  end(root, 1);
  await vi.advanceTimersByTimeAsync(7000);
  await rejection;
  expect(spawn.mock.calls.some(([command]) => String(command).endsWith('taskkill.exe'))).toBe(
    false,
  );
  expect(vi.mocked(process.kill).mock.calls.every(([, signal]) => signal === 0)).toBe(true);
});

it('rejects incomplete byte proof even after successful test completion', async () => {
  fs.writeFileSync(
    path.join(directory, 'probe.json'),
    JSON.stringify({ stdout: 4194304, stderr: 65536 }),
  );
  const pending = superviseNoisyOpenCode(directory, 123, async () => {});
  const rejection = expect(pending).rejects.toThrow('OpenCode noisy scenario failed');
  records();
  alive.clear();
  end(root);
  await rejection;
});

it('rejects excessive diagnostic output even when the case reports success', async () => {
  const pending = superviseNoisyOpenCode(directory, 123, async () => {});
  const rejection = expect(pending).rejects.toThrow('OpenCode noisy scenario failed');
  root.stderr.write('x'.repeat(1024 * 1024 + 1));
  records();
  alive.clear();
  end(root);
  await rejection;
});

it('retains POSIX cleanup uncertainty when signalling the owned group fails', async () => {
  Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
  vi.mocked(process.kill).mockImplementation((pid, signal) => {
    if (signal === 'SIGKILL') {
      throw Object.assign(new Error('not permitted'), { code: 'EPERM' });
    }
    if (pid < 0 || alive.has(pid)) {
      return true;
    }
    throw Object.assign(new Error('not running'), { code: 'ESRCH' });
  });
  const pending = superviseNoisyOpenCode(directory, 123, async () => {});
  const rejection = expect(pending).rejects.toThrow('cleanup=false');
  await vi.advanceTimersByTimeAsync(27_000);
  await rejection;
});

it.each(['absent', 'unrecorded descendant', 'incomplete snapshot'])(
  'requires a complete Windows ancestry snapshot: %s',
  async (mode) => {
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    const query = child(ROOT_PID + 19);
    spawn
      .mockImplementationOnce(() => root)
      .mockImplementationOnce(() => {
        queueMicrotask(() => {
          const rows =
            mode === 'incomplete snapshot' ? [] : [{ pid: process.pid, parent: 1, created: null }];
          if (mode === 'unrecorded descendant') {
            rows.push({ pid: ROOT_PID + 99, parent: ROOT_PID + 1, created: null });
            rows.push({ pid: ROOT_PID + 100, parent: ROOT_PID + 99, created: null });
          }
          query.stdout.write(JSON.stringify(rows));
          end(query);
        });
        return query;
      });
    const pending = superviseNoisyOpenCode(directory, 123, async () => {});
    const checked =
      mode === 'absent'
        ? expect(pending).resolves.toBeUndefined()
        : expect(pending).rejects.toThrow('cleanup=false');
    records();
    alive.clear();
    end(root);
    await checked;
    expect(spawn.mock.calls[1][0]).toBe(
      'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    );
  },
);

it('retains a no-PID/no-stdio startup error as a failed diagnostic receipt', async () => {
  for (const field of ['pid', 'stdout', 'stderr']) {
    Reflect.deleteProperty(root, field);
  }
  for (const name of ['worker', 'launcher', 'fixture']) {
    fs.unlinkSync(path.join(directory, `${name}.pid`));
  }
  alive.clear();
  const report = vi.fn(async (_summary: string) => {});
  const pending = superviseNoisyOpenCode(directory, 123, report);
  const rejection = expect(pending).rejects.toThrow('OpenCode noisy scenario failed');
  root.emit('error', Object.assign(new Error('fixture spawn error'), { code: 'EMFILE' }));
  await rejection;
  expect(JSON.parse(report.mock.calls[0][0])).toMatchObject({
    spawnFailed: true,
    completed: true,
    cleanupConfirmed: false,
    selectedPassed: false,
  });
});
