import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createTempDir, mockProcessEnv, removeTempDir } from '../util/utils';
import { createNoisyJournal, superviseNoisyOpenCode } from './opencodeNoisySupervisor';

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

function records(
  state = 'passed',
  test = 'uses the actual executable with noisy output',
  writeProof = true,
) {
  if (writeProof) {
    const journal = createNoisyJournal(directory);
    for (const phase of ['ready', 'body-end', 'close-end']) {
      journal(phase);
    }
    fs.writeFileSync(
      path.join(directory, 'scenario-complete.json'),
      JSON.stringify({ fixtureClosed: true }),
    );
  }
  root.stdout.write(
    JSON.stringify({
      opencodeLauncher: 'test-result',
      module: 'test/providers/opencodeLauncher.test.ts',
      test,
      state,
    }) + '\n',
  );
}

function startScenario(report: (summary: string) => Promise<unknown> = async () => {}) {
  const pending = superviseNoisyOpenCode(directory, 123, report);
  // Emulate child-created receipts only after the supervisor starts this fresh attempt.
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
  return pending;
}

beforeEach(() => {
  // All native process boundaries are mocked; individual Windows cases opt in below.
  Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
  vi.useFakeTimers();
  restoreEnv = mockProcessEnv({ SystemRoot: 'C:\\Windows' });
  directory = createTempDir('opencode supervisor unit ');
  root = child(ROOT_PID);
  alive = new Set([ROOT_PID, ROOT_PID + 1, ROOT_PID + 2, ROOT_PID + 3]);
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
  const pending = startScenario(report);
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
    fixtureClosed: true,
    remaining: [],
    exitCode: 0,
  });
});

it.each(['no result', 'wrong case', 'failed result'])('rejects exit zero with %s', async (mode) => {
  const pending = startScenario();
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
  const pending = startScenario(report);
  const rejection = expect(pending).rejects.toThrow('completed=false');
  createNoisyJournal(directory)('ready');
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
  const pending = startScenario(report);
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
  const pending = startScenario();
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
  const pending = startScenario();
  const rejection = expect(pending).rejects.toThrow('OpenCode noisy scenario failed');
  fs.writeFileSync(
    path.join(directory, 'probe.json'),
    JSON.stringify({ stdout: 4194304, stderr: 65536 }),
  );
  records();
  alive.clear();
  end(root);
  await rejection;
});

it.each([
  ['missing', undefined],
  ['false', '{"fixtureClosed":false}'],
  ['truthy string', '{"fixtureClosed":"true"}'],
  ['array', '[{"fixtureClosed":true}]'],
  ['null', 'null'],
  ['malformed', '{'],
])('rejects a %s post-close completion receipt', async (_name, receipt) => {
  const report = vi.fn(async (_summary: string) => {});
  const pending = startScenario(report);
  const rejection = expect(pending).rejects.toThrow('OpenCode noisy scenario failed');
  const journal = createNoisyJournal(directory);
  journal('body-end');
  journal('close-end');
  if (receipt !== undefined) {
    fs.writeFileSync(path.join(directory, 'scenario-complete.json'), receipt);
  }
  records('passed', undefined, false);
  alive.clear();
  end(root);
  await rejection;
  expect(JSON.parse(report.mock.calls[0][0])).toMatchObject({
    completed: true,
    cleanupConfirmed: true,
    selectedPassed: true,
    fixtureClosed: false,
    stdoutBytes: 4194304,
    stderrBytes: 4194304,
  });
});

it.each([
  'worker.pid',
  'launcher.pid',
  'fixture.pid',
  'probe.json',
  'scenario-complete.json',
  'worker-phases.jsonl',
  'supervisor.json',
])('rejects a prior attempt %s before spawning another child', async (file) => {
  fs.writeFileSync(path.join(directory, file), '{"fixtureClosed":true}');
  await expect(superviseNoisyOpenCode(directory, 123, async () => {})).rejects.toThrow(
    'fresh attempt directory',
  );
  expect(spawn).not.toHaveBeenCalled();
});

it.each(['missing', 'invalid'])(
  'rejects a %s journal despite successful stdout phase events and completion receipt',
  async (mode) => {
    const report = vi.fn(async (_summary: string) => {});
    const pending = startScenario(report);
    const rejection = expect(pending).rejects.toThrow('OpenCode noisy scenario failed');
    fs.writeFileSync(
      path.join(directory, 'scenario-complete.json'),
      JSON.stringify({ fixtureClosed: true }),
    );
    if (mode === 'invalid') {
      fs.writeFileSync(
        path.join(directory, 'worker-phases.jsonl'),
        JSON.stringify({ stage: 'PRIVATE_PAYLOAD', elapsedMs: 1 }),
      );
    }
    for (const phase of ['body-end', 'close-end']) {
      root.stdout.write(
        JSON.stringify({
          opencodeLauncher: phase,
          module: 'test/providers/opencodeLauncher.test.ts',
          test: 'uses the actual executable with noisy output',
        }) + '\n',
      );
    }
    records('passed', undefined, false);
    alive.clear();
    end(root);
    await rejection;
    expect(JSON.parse(report.mock.calls[0][0])).toMatchObject({
      selectedPassed: true,
      fixtureClosed: true,
      cleanupConfirmed: true,
      phases: [],
      exitCode: 0,
    });
  },
);

it('rejects excessive diagnostic output even when the case reports success', async () => {
  const pending = startScenario();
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
  const pending = startScenario();
  const rejection = expect(pending).rejects.toThrow('cleanup=false');
  await vi.advanceTimersByTimeAsync(27_000);
  await rejection;
});

it.each([
  'absent',
  'unrecorded descendant',
  'incomplete snapshot',
  'command error',
  'invalid JSON',
])('separates supplemental Windows query status from controlled cleanup: %s', async (mode) => {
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
        query.stdout.write(mode === 'invalid JSON' ? '{' : JSON.stringify(rows));
        end(query, mode === 'command error' ? 1 : 0);
      });
      return query;
    });
  const pending = startScenario();
  const checked =
    mode === 'unrecorded descendant'
      ? expect(pending).rejects.toThrow('cleanup=false')
      : expect(pending).resolves.toBeUndefined();
  records();
  alive.clear();
  end(root);
  await checked;
  expect(spawn.mock.calls[1][0]).toBe(
    'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
  );
});

it('retains a no-PID/no-stdio startup error as a failed diagnostic receipt', async () => {
  for (const field of ['pid', 'stdout', 'stderr']) {
    Reflect.deleteProperty(root, field);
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

it('fails an unreaped supplemental diagnostic even after exact case success', async () => {
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  const query = child(ROOT_PID + 19);
  spawn.mockReturnValueOnce(root).mockReturnValueOnce(query);
  const report = vi.fn(async (_summary: string) => {});
  const pending = startScenario(report);
  const rejection = expect(pending).rejects.toThrow('cleanup=false');
  records();
  alive.clear();
  end(root);
  await vi.advanceTimersByTimeAsync(2251);
  await rejection;
  expect(JSON.parse(report.mock.calls[0][0])).toMatchObject({
    selectedPassed: true,
    cleanupConfirmed: false,
    windowsSnapshot: { status: 'timeout', utilityTerminal: false, utilityPid: query.pid },
    remaining: [query.pid],
  });
});

it('keeps a terminal supplemental timeout informational after all success oracles pass', async () => {
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  const query = child(ROOT_PID + 19);
  query.kill.mockImplementation(() => {
    end(query, null, 'SIGKILL');
    return true;
  });
  spawn.mockReturnValueOnce(root).mockReturnValueOnce(query);
  const report = vi.fn(async (_summary: string) => {});
  const pending = startScenario(report);
  records();
  alive.clear();
  end(root);
  await vi.advanceTimersByTimeAsync(2251);
  await pending;
  expect(JSON.parse(report.mock.calls[0][0])).toMatchObject({
    selectedPassed: true,
    cleanupConfirmed: true,
    windowsSnapshotConfirmed: false,
    windowsSnapshot: { status: 'timeout', utilityTerminal: true },
    remaining: [],
  });
});

it('closes abandoned diagnostic pipes after cancellation and still waits for child close', async () => {
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  const query = child(ROOT_PID + 19);
  query.kill.mockImplementation(() => {
    query.signalCode = 'SIGKILL';
    query.emit('exit', null, 'SIGKILL');
    return true;
  });
  const closedPipes = new Set<string>();
  for (const name of ['stdout', 'stderr'] as const) {
    query[name].once('close', () => {
      closedPipes.add(name);
      if (closedPipes.size === 2 && query.signalCode === 'SIGKILL') {
        query.emit('close', null, 'SIGKILL');
      }
    });
  }
  spawn.mockReturnValueOnce(root).mockReturnValueOnce(query);
  const report = vi.fn(async (_summary: string) => {});
  const checked = expect(startScenario(report)).resolves.toBeUndefined();
  records();
  alive.clear();
  end(root);
  await vi.advanceTimersByTimeAsync(2251);
  await checked;
  expect(query.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
  expect(query.stdout.destroyed).toBe(true);
  expect(query.stderr.destroyed).toBe(true);
  expect(JSON.parse(report.mock.calls[0][0])).toMatchObject({
    cleanupConfirmed: true,
    windowsSnapshot: { status: 'timeout', utilityTerminal: true, signalCode: 'SIGKILL' },
    remaining: [],
  });
});

it('does not substitute an exit event or disposed pipes for diagnostic child close', async () => {
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  const query = child(ROOT_PID + 19);
  query.kill.mockImplementation(() => {
    query.signalCode = 'SIGKILL';
    query.emit('exit', null, 'SIGKILL');
    return true;
  });
  spawn.mockReturnValueOnce(root).mockReturnValueOnce(query);
  const report = vi.fn(async (_summary: string) => {});
  const checked = expect(startScenario(report)).rejects.toThrow('cleanup=false');
  records();
  alive.clear();
  end(root);
  await vi.advanceTimersByTimeAsync(2251);
  await checked;
  expect(query.stdout.destroyed).toBe(true);
  expect(query.stderr.destroyed).toBe(true);
  expect(JSON.parse(report.mock.calls[0][0])).toMatchObject({
    selectedPassed: true,
    cleanupConfirmed: false,
    windowsSnapshot: { status: 'timeout', utilityTerminal: false, signalCode: 'SIGKILL' },
    remaining: [query.pid],
  });
});

it('retains worker progress while the actual HTTP response is pending', async () => {
  const report = vi.fn(async (_summary: string) => {});
  const pending = startScenario(report);
  const rejection = expect(pending).rejects.toThrow('completed=false');
  const journal = createNoisyJournal(directory);
  let respond!: () => void;
  const blocked = (async () => {
    journal('ready');
    journal('fetch:call-enter');
    journal('fetch:call-return');
    await new Promise<void>((resolve) => {
      respond = resolve;
    });
    journal('fetch:resolved');
  })();
  await vi.advanceTimersByTimeAsync(24_000);
  await rejection;
  expect(JSON.parse(report.mock.calls[0][0])).toMatchObject({
    atDeadline: { terminal: false, exitCode: null },
    workerJournal: {
      status: 'available',
      entries: [
        { stage: 'ready', elapsedMs: expect.any(Number) },
        { stage: 'fetch:call-enter', elapsedMs: expect.any(Number) },
        { stage: 'fetch:call-return', elapsedMs: expect.any(Number) },
      ],
    },
  });
  respond();
  await blocked;
});

it('bounds the journal and excludes arbitrary records from retained diagnostics', async () => {
  const report = vi.fn(async (_summary: string) => {});
  const pending = startScenario(report);
  const rejection = expect(pending).rejects.toThrow('OpenCode noisy scenario failed');
  const journal = createNoisyJournal(directory);
  expect(() => journal('PRIVATE_PAYLOAD')).toThrow('Invalid or excessive');
  for (let i = 0; i < 64; i++) {
    journal('ready');
  }
  expect(() => journal('ready')).toThrow('Invalid or excessive');
  fs.writeFileSync(
    path.join(directory, 'worker-phases.jsonl'),
    JSON.stringify({ stage: 'PRIVATE_PAYLOAD', elapsedMs: 1 }),
  );
  fs.writeFileSync(
    path.join(directory, 'scenario-complete.json'),
    JSON.stringify({ fixtureClosed: true }),
  );
  records('passed', undefined, false);
  alive.clear();
  end(root);
  await rejection;
  expect(report.mock.calls[0][0]).not.toContain('PRIVATE_PAYLOAD');
  expect(JSON.parse(report.mock.calls[0][0]).workerJournal).toEqual({
    status: 'invalid',
    entries: [],
  });
});

it('bounds observed descendants in the public summary while preserving the full disk receipt', async () => {
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  const query = child(ROOT_PID + 19);
  spawn.mockReturnValueOnce(root).mockImplementationOnce(() => {
    queueMicrotask(() => {
      query.stdout.write(
        JSON.stringify([
          { pid: process.pid, parent: 1, created: null },
          ...Array.from({ length: 100 }, (_, i) => ({
            pid: ROOT_PID + 100 + i,
            parent: ROOT_PID,
            created: null,
          })),
        ]),
      );
      end(query);
    });
    return query;
  });
  const report = vi.fn(async (_summary: string) => {});
  const pending = startScenario(report);
  const rejection = expect(pending).rejects.toThrow('cleanup=false');
  records();
  alive.clear();
  end(root);
  await rejection;
  const summary = JSON.parse(report.mock.calls[0][0]);
  expect(summary.remaining).toHaveLength(16);
  expect(summary.remainingCount).toBe(100);
  expect(summary.windowsSnapshot).not.toHaveProperty('remaining');
  expect(report.mock.calls[0][0].length).toBeLessThan(8192);
  expect(
    JSON.parse(fs.readFileSync(path.join(directory, 'supervisor.json'), 'utf8')).windowsSnapshot
      .remaining,
  ).toHaveLength(100);
});
