import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import type { ChildProcess } from 'node:child_process';

import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { startOpenCodeServer } from '../../src/providers/opencodeLauncher';
import { createTempDir, removeTempDir } from '../util/utils';
import { createOpenCodeExecutable } from './opencodeExecutable';
import { createNoisyJournal, superviseNoisyOpenCode } from './opencodeNoisySupervisor';

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function childFixture() {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    kill: vi.fn((signal: NodeJS.Signals = 'SIGTERM') => {
      child.signalCode = signal;
      queueMicrotask(() => {
        child.emit('exit', null, signal);
        child.emit('close', null, signal);
      });
      return true;
    }),
  });
  vi.spyOn(childProcess, 'spawn').mockReturnValue(child as unknown as ChildProcess);
  return child;
}

const options = { hostname: '127.0.0.1', port: 0, timeout: 1000, env: { ...process.env } };

it('waits for a complete stdout readiness line and drains both pipes after readiness', async () => {
  const child = childFixture();
  const pending = startOpenCodeServer(options);
  child.stderr.write('opencode server listening on http://incorrect.example/\n');
  child.stdout.write('opencode server listening on http://127.0.0.1:12');
  let resolved = false;
  void pending.then(() => {
    resolved = true;
  });
  await Promise.resolve();
  expect(resolved).toBe(false);
  child.stdout.write('345\n');
  const server = await pending;
  expect(server.url).toBe('http://127.0.0.1:12345');
  child.stdout.write('x'.repeat(100_000));
  child.stderr.write('y'.repeat(100_000));
  expect(child.stdout.readableLength).toBe(0);
  await vi.waitFor(() => expect(child.stderr.readableLength).toBe(0));
  await server.close();
  await server.close();
  expect(child.kill).toHaveBeenCalledOnce();
});

it('consumes full stderr read buffers without backpressure before and after readiness', async () => {
  const child = childFixture();
  // Match Windows pipe highWaterMark and a full native 64KiB read buffer.
  child.stderr = new PassThrough({ highWaterMark: 16 * 1024 });
  const flowing = new Promise<void>((resolve) => child.stderr.once('resume', resolve));
  const pending = startOpenCodeServer(options);
  const readiness = 'opencode server listening on http://127.0.0.1:12345\n';
  try {
    await flowing;
    expect(child.stderr.push(Buffer.alloc(64 * 1024))).toBe(true);
    expect(child.stderr.readableLength).toBe(0);
    child.stdout.write(readiness);
    await pending;
    expect(child.stderr.push(Buffer.alloc(64 * 1024))).toBe(true);
    expect(child.stderr.readableLength).toBe(0);
  } finally {
    child.stdout.write(readiness);
    const server = await pending;
    await server.close();
  }
});

it.each([
  ['malformed readiness', 'opencode server listening without a URL\n', 'Failed to parse'],
  ['unbounded line', 'x'.repeat(70 * 1024), 'maximum length'],
  ['oversized complete line', 'x'.repeat(70 * 1024) + '\n', 'maximum length'],
])('reaps the owned child before rejecting %s', async (_name, output, message) => {
  const child = childFixture();
  const pending = startOpenCodeServer(options);
  const rejection = expect(pending).rejects.toThrow(message);
  child.stdout.write(output);
  await rejection;
  expect(child.signalCode).not.toBeNull();
  expect(child.stdout.destroyed).toBe(true);
});

it('reaps an unready child on the startup deadline', async () => {
  // This suite also opens real sockets: keep their timers on the real clock.
  const child = childFixture();
  await expect(startOpenCodeServer({ ...options, timeout: 10 })).rejects.toThrow('Timeout waiting');
  expect(child.kill).toHaveBeenCalledOnce();
});

it('handles a late process error without leaving an unhandled EventEmitter error', async () => {
  const child = childFixture();
  const pending = startOpenCodeServer(options);
  child.stdout.write('opencode server listening on http://127.0.0.1:12345\n');
  const server = await pending;
  expect(() => child.emit('error', new Error('late fixture error'))).not.toThrow();
  await server.close();
  expect(child.kill).toHaveBeenCalledOnce();
});

it('does not signal a ready server that has already exited naturally', async () => {
  const child = childFixture();
  const pending = startOpenCodeServer(options);
  child.stdout.write('opencode server listening on http://127.0.0.1:12345\n');
  const server = await pending;
  child.exitCode = 0;
  child.emit('exit', 0, null);
  child.emit('close', 0, null);
  await server.close();
  await server.close();
  expect(child.kill).not.toHaveBeenCalled();
  expect(child.stdin.destroyed).toBe(true);
  expect(child.stdout.destroyed).toBe(true);
  expect(child.stderr.destroyed).toBe(true);
});

it.for(['split', 'noisy'])('uses the actual executable with %s output', async (mode, context) => {
  if (mode === 'noisy' && process.env.OPENCODE_LAUNCHER_CHILD !== '1') {
    const record = process.env.OPENCODE_LAUNCHER_EVIDENCE ?? createTempDir('opencode supervised ');
    if (!process.env.OPENCODE_LAUNCHER_EVIDENCE) {
      onTestFinished(() => removeTempDir(record));
    }
    await superviseNoisyOpenCode(record, 1797102270052, (summary) =>
      context.annotate(summary, 'opencode-launcher-supervisor'),
    );
    return;
  }
  const record = mode === 'noisy' ? process.env.OPENCODE_LAUNCHER_RECORD : undefined;
  const journal = createNoisyJournal(record);
  // Informational reporter RPCs must not gate this real process/HTTP scenario.
  journal('setup-start');
  const bin = createTempDir('opencode real ');
  onTestFinished(() => removeTempDir(bin));
  createOpenCodeExecutable(bin);
  if (record) {
    fs.writeFileSync(path.join(record, 'worker.pid'), String(process.pid));
    const actualSpawn = childProcess.spawn;
    vi.spyOn(childProcess, 'spawn').mockImplementation((...args) => {
      const child = actualSpawn(...args);
      fs.writeFileSync(path.join(record, 'launcher.pid'), String(child.pid));
      return child;
    });
  }
  journal('setup-end');
  journal('launch-call');
  const pending = startOpenCodeServer({
    ...options,
    timeout: 15000,
    env: {
      ...process.env,
      PATH: bin,
      OPENCODE_FIXTURE_MODE: mode,
      ...(record ? { OPENCODE_FIXTURE_PID: path.join(record, 'fixture.pid') } : {}),
    },
  });
  journal('launch-return');
  const server = await pending;
  onTestFinished(() => server.close());
  journal('ready');
  journal('fetch-start');
  journal('fetch:call-enter');
  const responsePending = fetch(`${server.url}/probe`);
  journal('fetch:call-return');
  const response = await responsePending;
  journal('fetch:resolved');
  journal('headers');
  expect(response.ok).toBe(true);
  journal('body-start');
  journal('body:call-enter');
  const bodyPending = response.json();
  journal('body:call-return');
  const body = await bodyPending;
  journal('body:resolved');
  if (mode === 'noisy') {
    expect(body.outputBytes).toEqual({ stdout: 4194304, stderr: 4194304 });
    if (record) {
      fs.writeFileSync(path.join(record, 'probe.json'), JSON.stringify(body.outputBytes));
    }
  }
  journal('body-end');
  journal('close-start');
  journal('close:call-enter');
  const closing = server.close();
  journal('close:call-return');
  await closing;
  journal('close:resolved');
  journal('close-end');
  if (record) {
    fs.writeFileSync(
      path.join(record, 'scenario-complete.json'),
      JSON.stringify({ fixtureClosed: true }),
    );
  }
});

it.each(['never-ready', 'ignore-term'])(
  'awaits actual child exit after %s startup failure',
  async (mode) => {
    const bin = createTempDir('opencode deadline ');
    onTestFinished(() => removeTempDir(bin));
    createOpenCodeExecutable(bin);
    const actualSpawn = childProcess.spawn;
    let child: ChildProcess | undefined;
    vi.spyOn(childProcess, 'spawn').mockImplementation((...args) => {
      child = actualSpawn(...args);
      return child;
    });
    await expect(
      startOpenCodeServer({
        ...options,
        timeout: 1000,
        env: { ...process.env, PATH: bin, OPENCODE_FIXTURE_MODE: mode },
      }),
    ).rejects.toThrow('Timeout waiting');
    expect(child?.pid).toBeDefined();
    expect(() => process.kill(child!.pid!, 0)).toThrow();
  },
);

it('distinguishes an actual exit 1 from a missing executable', async ({ onTestFinished }) => {
  const bin = createTempDir('opencode exit ');
  onTestFinished(() => removeTempDir(bin));
  createOpenCodeExecutable(bin);
  await expect(
    startOpenCodeServer({
      ...options,
      timeout: 15000,
      env: { ...process.env, PATH: bin, OPENCODE_FIXTURE_MODE: 'exit-one' },
    }),
  ).rejects.toThrow('exited with code 1');
  fs.rmSync(path.join(bin, 'opencode'));
  fs.rmSync(path.join(bin, 'opencode.cmd'));
  await expect(
    startOpenCodeServer({ ...options, env: { ...process.env, PATH: bin } }),
  ).rejects.toMatchObject({ code: 'ENOENT' });
});

it('keeps close idempotent when kill synchronously emits a process error', async () => {
  const child = childFixture();
  const pending = startOpenCodeServer(options);
  child.stdout.write('opencode server listening on http://127.0.0.1:12345\n');
  const server = await pending;
  child.kill.mockImplementationOnce((signal: NodeJS.Signals = 'SIGTERM') => {
    child.emit('error', new Error('synchronous kill error'));
    child.signalCode = signal;
    queueMicrotask(() => child.emit('exit', null, signal));
    return true;
  });
  await server.close();
  expect(child.kill).toHaveBeenCalledOnce();
});

it('preserves startup and cleanup errors without requiring newer Error constructors', async () => {
  const child = childFixture();
  const startupError = new Error('fixture startup failed');
  const cleanupError = new Error('fixture cleanup failed');
  child.kill.mockImplementation(() => {
    throw cleanupError;
  });
  const pending = startOpenCodeServer(options);
  const failure = pending.catch((error: Error) => error);
  child.emit('error', startupError);
  const error = await failure;
  expect(error).toBeInstanceOf(Error);
  expect(error).toMatchObject({
    message: 'fixture startup failed; OpenCode cleanup failed',
    cause: startupError,
    errors: [startupError, cleanupError],
  });
  expect(Object.keys(error)).toEqual([]);
  expect(child.kill).toHaveBeenCalledOnce();
});

it.each(['throws', 'rejects'])('handles a cleanup diagnostic callback that %s', async (mode) => {
  const child = childFixture();
  const cleanupError = new Error('fixture cleanup failed');
  const observerError = new Error('fixture diagnostic failed');
  const onCleanupError = vi.fn(() => {
    if (mode === 'throws') {
      throw observerError;
    }
    return Promise.reject(observerError);
  });
  const pending = startOpenCodeServer({ ...options, onCleanupError });
  child.stdout.write('opencode server listening on http://127.0.0.1:12345\n');
  const server = await pending;
  child.kill.mockImplementation(() => {
    throw cleanupError;
  });
  child.emit('error', new Error('late fixture process error'));
  await expect(server.close()).rejects.toBe(cleanupError);
  await vi.waitFor(() => expect(onCleanupError).toHaveBeenCalledWith(cleanupError));
  await Promise.resolve();
  expect(child.kill).toHaveBeenCalledOnce();
});
