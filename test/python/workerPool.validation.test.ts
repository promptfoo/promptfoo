import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { setImmediate } from 'node:timers/promises';

import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import cliState from '../../src/cliState';
import logger from '../../src/logger';
import { loadApiProvider } from '../../src/providers';
import { providerRegistry } from '../../src/providers/providerRegistry';
import { PythonProvider } from '../../src/providers/pythonCompletion';
import { PythonWorker } from '../../src/python/worker';
import { PythonWorkerPool } from '../../src/python/workerPool';
import * as files from '../../src/util/secureTempFiles';
import { createDeferred, createTempDir, removeTempDir } from '../util/utils';

const { probe, taskkill } = vi.hoisted(() => ({ probe: vi.fn(), taskkill: vi.fn() }));
vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFile: Object.assign(taskkill, { [Symbol.for('nodejs.util.promisify.custom')]: probe }),
}));
vi.mock('../../src/logger', () => ({
  default: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const children: Child[] = [];
const pools: PythonWorkerPool[] = [];
let autoReady: boolean;
let directory: string;
const stopSignal = process.platform === 'win32' ? 'SIGKILL' : 'SIGINT';
const exhausted = /crashed and could not be restarted/;
const python = 'fixture-python';
const version = { stdout: 'Python 3.12.0', stderr: '' };

function readCall(command: string) {
  const [type, id, request, response] = command.split('|');
  if (type === 'CALL_FILE') {
    const file = Buffer.from(id, 'base64').toString('utf8');
    const { functionName, args } = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { method: functionName, value: args[0], request: file, response: file, replyToken: id };
  }
  if (type === 'CALL') {
    const [value] = JSON.parse(fs.readFileSync(request, 'utf8'));
    return { method: id, value, request, response, replyToken: response };
  }
  throw new Error('Unexpected child command');
}

// Let python-shell frame commands, decode stdout and wait for both pipes after exit.
// The child echoes the first argument from the actual request file unless we hold the reply.
class Child extends EventEmitter {
  pid = 4242 + children.length;
  exitCode: number | null = null;
  signalCode: string | null = null;
  stdin = new PassThrough();
  stdout = new PassThrough();
  stderr = new PassThrough();
  commands: string[] = [];
  received = createDeferred<{ request: string; reply: (ending?: string) => void }>();
  autoReply = true;
  shutdown = () => this.exit(0);
  kill = vi.fn((signal: string) => {
    this.exit(null, signal);
    return true;
  });

  constructor() {
    super();
    this.stdin.on('data', (data) => {
      const command = String(data).trimEnd();
      this.commands.push(command);
      if (command === 'SHUTDOWN') {
        this.shutdown();
        return;
      }
      const { method, value, request, response, replyToken } = readCall(command);
      const result = method === 'generate' ? { output: value } : value;
      const reply = (ending = os.EOL) => {
        fs.writeFileSync(response, JSON.stringify({ type: 'result', data: result }));
        this.stdout.write(`DONE|${replyToken}${ending}`);
      };
      this.received.resolve({ request, reply });
      if (this.autoReply) {
        reply();
      }
    });
  }

  ready() {
    this.stdout.write(`READY${os.EOL}`);
  }

  exit(code: number | null = 1, signal: string | null = null) {
    if (this.exitCode !== null || this.signalCode) {
      return;
    }
    this.exitCode = code;
    this.signalCode = signal;
    this.emit('exit', code, signal);
    this.stdin.end();
    this.stdout.end();
    this.stderr.end();
    void setImmediate().then(() => this.emit('close', code, signal));
  }
}

beforeEach(() => {
  vi.stubEnv('PROMPTFOO_PYTHON_WORKERS', undefined);
  vi.stubEnv('PROMPTFOO_PYTHON', undefined);
  vi.mocked(logger.warn).mockClear();
  probe.mockReset().mockResolvedValue(version);
  taskkill
    .mockReset()
    .mockImplementation((_bin, _args, _opts, done) => done(new Error('taskkill failed')));
  autoReady = true;
  vi.spyOn(childProcess, 'spawn').mockImplementation(() => {
    const child = new Child();
    children.push(child);
    if (autoReady) {
      queueMicrotask(() => child.ready());
    }
    return child as unknown as childProcess.ChildProcess;
  });
  directory = createTempDir();
  vi.spyOn(os, 'tmpdir').mockReturnValue(directory);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});

afterEach(async () => {
  const stopping = pools.splice(0).map((pool) => pool.shutdown());
  stopping.push(providerRegistry.shutdownAll());
  for (const child of children.splice(0)) {
    child.exit();
  }
  try {
    await Promise.all(stopping);
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.useRealTimers();
    removeTempDir(directory);
  }
});

function pool(count = 1, timeout = 10_000) {
  const workers = new PythonWorkerPool('fixture.py', 'call_api', count, python, timeout);
  pools.push(workers);
  return workers;
}

async function startPool(count = 1, timeout?: number) {
  const workers = pool(count, timeout);
  await workers.initialize();
  return workers;
}

function pauseProbe() {
  const pending = createDeferred<typeof version>();
  probe.mockReturnValueOnce(pending.promise);
  return () => pending.resolve(version);
}

async function expectPending(operation: Promise<unknown>) {
  const pending = Symbol('pending');
  expect(await Promise.race([operation, setImmediate(pending)])).toBe(pending);
}

const settings = (workers: string, python?: string) => ({
  PROMPTFOO_PYTHON_WORKERS: workers,
  PROMPTFOO_PYTHON: python,
});

async function loadProvider(config: Record<string, unknown>, env?: ReturnType<typeof settings>) {
  fs.writeFileSync(path.join(directory, 'fixture.py'), '');
  return (await loadApiProvider('python:fixture.py:generate', {
    basePath: directory,
    options: { id: 'custom-provider', config, env },
  })) as PythonProvider;
}

const launches = () => vi.mocked(childProcess.spawn).mock.calls.map(([bin]) => bin);

it('validates once per pool and launches each worker with the scoped executable environment', async () => {
  const start = (file: string) => new PythonProvider(file).initialize();
  const file = settings('3', python);
  // The same command can resolve differently on two PATHs.
  await cliState.withEnvFileOverrides({ ...file, PATH: 'first' }, () =>
    Promise.all([
      start('file.py'),
      cliState.withEnv(settings('5', 'suite-python'), () => start('suite.py')),
      cliState.withEnvFileOverrides({ ...file, PATH: 'second' }, () => start('other.py')),
    ]),
  );
  expect(probe.mock.calls.map((call) => call[2].env.PATH).sort()).toEqual([
    'first',
    'first',
    'second',
  ]);
  await start('later.py');
  const workers = vi
    .mocked(childProcess.spawn)
    .mock.calls.map(([bin, args, options]) => [path.basename(args![1]), bin, options?.env?.PATH]);
  expect(workers.sort()).toEqual([
    ...Array(3).fill(['file.py', python, 'first']),
    ['later.py', 'python', process.env.PATH],
    ...Array(3).fill(['other.py', python, 'second']),
    ...Array(5).fill(['suite.py', 'suite-python', 'first']),
  ]);
});

it('waits for disposal before replacing a pool and skips cancelled waiters', async () => {
  const provider = await loadProvider(
    { workers: 4, pythonExecutable: python },
    settings('2', 'provider-python'),
  );
  expect(provider.id()).toBe('custom-provider');
  vi.stubEnv('PROMPTFOO_PYTHON_WORKERS', '3');
  vi.stubEnv('PROMPTFOO_PYTHON', 'env-python');
  const first = await cliState.withMaxConcurrency(8, () => provider.callApi('old'));
  expect(first.output).toBe('old');
  expect(launches()).toEqual(Array(4).fill(python));

  const old = children[0];
  old.shutdown = () => {};
  const cleanup = provider.cleanup();
  await expectPending(cleanup);
  expect(old.commands.at(-1)).toBe('SHUTDOWN');
  const controller = new AbortController();
  const cancelled = provider.callApi('stale', undefined, { abortSignal: controller.signal });
  controller.abort();
  await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
  const next = provider.callApi('fresh');
  await expectPending(next);
  expect(launches()).toHaveLength(4);
  old.exit();
  await cleanup;
  await expect(next).resolves.toMatchObject({ output: 'fresh' });
  expect(launches()).toEqual(Array(8).fill(python));
  expect(providerRegistry.has(provider)).toBe(true);
  await providerRegistry.shutdownAll();
  await provider.cleanup();
  expect(providerRegistry.has(provider)).toBe(false);
  for (const child of children) {
    expect(child.commands.filter((c) => c === 'SHUTDOWN')).toHaveLength(1);
  }
});

it.each([
  ['2', 'provider-python', 2, 'provider-python'],
  ['0', '', 1, 'fallback.exe'],
  ['', undefined, 7, 'suite-python'],
  ['invalid', undefined, 7, 'suite-python'],
] as const)(
  'honors retained provider settings (%j workers, %j executable) in a different suite',
  async (workers, executable, count, selected) => {
    probe.mockImplementation(async (bin, args) => {
      if (bin === 'python') {
        throw new Error('missing python');
      }
      return args[0] === '--version' ? version : { stdout: 'fallback.exe' };
    });
    const provider = await loadProvider({}, settings(workers, executable));
    await cliState.withMaxConcurrency(7, () =>
      cliState.withEnv(settings('5', 'suite-python'), () => provider.initialize()),
    );
    expect(launches()).toEqual(Array(count).fill(selected));
  },
);

it.each([
  [undefined, undefined, 8, 8],
  [undefined, '3', 8, 3],
  [0, '3', 8, 1, '0 in config'],
  [-1, undefined, 8, 1, '-1 in config'],
  [undefined, '0', 8, 1, '0 in PROMPTFOO_PYTHON_WORKERS'],
  [undefined, undefined, 0, 1, '0 from -j flag'],
  [undefined, undefined, -5, 1, '-5 from -j flag'],
] as const)(
  'resolves config %s, environment %s and -j %s to a worker count of %i',
  async (workers, env, cli, count, warning?: string) => {
    const previous = cliState.maxConcurrency;
    onTestFinished(() => {
      cliState.maxConcurrency = previous;
    });
    cliState.maxConcurrency = cli;
    vi.stubEnv('PROMPTFOO_PYTHON_WORKERS', env);
    const provider = new PythonProvider('script.py', { config: { workers } });
    await provider.initialize();
    expect(children).toHaveLength(count);
    if (warning) {
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining(`Invalid worker count ${warning}`),
      );
    }
  },
);

it('retries a missing executable without starting workers before validation succeeds', async () => {
  const workers = pool(2);
  probe.mockRejectedValueOnce(new Error('missing'));
  await expect(workers.initialize()).rejects.toThrow('Python 3 not found');
  expect(children).toHaveLength(0);
  await workers.initialize();
  expect(children).toHaveLength(2);
  expect(probe).toHaveBeenCalledTimes(2);
});

it.each(['EPIPE', 'ERR_STREAM_DESTROYED'])(
  'rolls back starting and ready peers after %s on stdin before retrying initialization',
  async (code) => {
    const workers = pool(4);
    autoReady = false;
    const failed = expect(workers.initialize()).rejects.toThrow(
      /before becoming ready.*exit code 1/,
    );
    await setImmediate();
    const [bad, starting, ready, broken] = children;
    ready.ready();
    broken.ready();
    broken.shutdown = () => {
      broken.stdin.destroy(Object.assign(new Error('write ' + code), { code }));
    };
    starting.kill.mockReturnValue(true);
    bad.exit();
    await expectPending(failed);
    expect(starting.commands).toEqual([]);
    expect(starting.kill).toHaveBeenCalledWith(stopSignal);
    expect(ready.commands).toEqual(['SHUTDOWN']);
    expect(broken.commands).toEqual(['SHUTDOWN']);
    expect(broken.kill).toHaveBeenCalledWith(stopSignal);
    starting.exit();
    await failed;
    expect(broken.stdin.listenerCount('error')).toBe(0);
    expect(workers.getWorkerCount()).toBe(0);
    autoReady = true;
    await workers.initialize();
    expect(workers.getWorkerCount()).toBe(4);
    expect(children).toHaveLength(8);
    expect(probe).toHaveBeenCalledTimes(2);
  },
);

it('queues work for the last recovering peer and rejects further calls once it also fails', async () => {
  const workers = await startPool(2);
  probe.mockRejectedValue(new Error('interpreter removed'));
  children[0].exit();
  await setImmediate();
  expect(children).toHaveLength(2);
  // Fail both restart probes on the first worker, then restore the executable.
  expect(probe).toHaveBeenCalledTimes(3);
  probe.mockResolvedValueOnce(version);
  autoReady = false;
  children[1].exit();
  const queued = workers.execute('call_api', ['queued']);
  await expectPending(queued);
  children[2].ready();
  await expect(queued).resolves.toBe('queued');

  children[2].exit();
  await expect(workers.execute('call_api', [])).rejects.toThrow(
    /All 2 Python worker.*fixture\.py.*could not be restarted.*stderr/,
  );
  await expect(workers.execute('call_api', [])).rejects.toThrow(exhausted);
  expect(children).toHaveLength(3);
});

it.each(['exit', 'timeout'])(
  'exhausts the crash budget after repeated replacement startup %s',
  async (cause) => {
    const workers = await startPool();
    autoReady = false;
    children[0].exit();
    const failed = expect(workers.execute('call_api', [])).rejects.toThrow(exhausted);
    for (let i = 1; i <= 2; i++) {
      await expectPending(failed);
      if (cause === 'exit') {
        children[i].exit();
      } else {
        await vi.advanceTimersByTimeAsync(30_000);
      }
    }
    await failed;
    expect(children).toHaveLength(3);
    expect(vi.getTimerCount()).toBe(0);
  },
);

it.each(['error', 'timeout'])(
  'waits for exit after startup %s and ignores late readiness',
  async (cause) => {
    autoReady = false;
    const worker = new PythonWorker('fixture.py', 'call_api', python);
    const failed = expect(worker.initialize(python)).rejects.toThrow(
      cause === 'error' ? 'first failure' : 'within timeout',
    );
    const child = children[0];
    child.kill.mockReturnValue(true);
    if (cause === 'error') {
      child.emit('error', new Error('first failure'));
      child.emit('error', new Error('duplicate failure'));
    } else {
      await vi.advanceTimersByTimeAsync(30_000);
    }
    child.ready();
    await expectPending(failed);
    expect(child.kill).toHaveBeenCalledExactlyOnceWith(stopSignal);
    expect(worker.isReady()).toBe(false);
    child.exit();
    await failed;
    expect(vi.getTimerCount()).toBe(0);
    autoReady = true;
    await worker.initialize(python);
    await expect(worker.call('call_api', ['retry'])).resolves.toBe('retry');
    await worker.shutdown();
  },
);

it('retries a failed replacement after exit without dispatching work on its late READY', async () => {
  const workers = await startPool();
  autoReady = false;
  children[0].exit();
  const queued = workers.execute('call_api', ['queued']);
  await setImmediate();
  const child = children[1];
  child.kill.mockReturnValue(true);
  child.emit('error', new Error('startup failed'));
  child.ready();
  await expectPending(queued);
  expect(child.kill).toHaveBeenCalledExactlyOnceWith(stopSignal);
  expect(children).toHaveLength(2);
  autoReady = true;
  child.exit();
  await expect(queued).resolves.toBe('queued');
  expect(child.commands).toEqual([]);
  expect(children).toHaveLength(3);
});

it('continues serving after an error on a ready worker and replaces it when it exits', async () => {
  const workers = await startPool();
  const child = children[0];
  child.emit('error', new Error('failed signal'));
  await expect(workers.execute('call_api', ['before'])).resolves.toBe('before');
  expect(child.kill).not.toHaveBeenCalled();
  expect(children).toHaveLength(1);
  child.exit();
  await expect(workers.execute('call_api', ['after'])).resolves.toBe('after');
  expect(children).toHaveLength(2);
});

it('waits for exit when a ready worker ignores graceful shutdown', async () => {
  const workers = await startPool();
  const child = children[0];
  child.shutdown = () => {};
  child.kill.mockReturnValue(true);
  const stopping = workers.shutdown();
  expect(child.commands).toEqual(['SHUTDOWN']);
  expect(child.kill).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(5_000);
  await expectPending(stopping);
  expect(child.kill).toHaveBeenCalledWith(stopSignal);
  child.exit();
  await stopping;
  expect(vi.getTimerCount()).toBe(0);
});

it('keeps queued work for a healthy busy peer when another worker exhausts its retries', async () => {
  const workers = await startPool(2);
  const [bad, peer] = children;
  peer.autoReply = false;
  probe.mockRejectedValue(new Error('removed'));
  bad.exit();
  const active = workers.execute('call_api', ['active']);
  const queued = workers.execute('call_api', ['queued']);
  const { reply } = await peer.received.promise;
  await expectPending(queued);
  expect(peer.commands).toHaveLength(1);
  peer.autoReply = true;
  reply();
  expect(await Promise.all([active, queued])).toEqual(['active', 'queued']);
  await expect(workers.execute('call_api', ['later'])).resolves.toBe('later');
  expect(children).toHaveLength(2);
});

function barrier() {
  const started = createDeferred<string>();
  const release = createDeferred<void>();
  onTestFinished(() => release.resolve());
  return {
    started: started.promise,
    release: () => release.resolve(),
    hold(value: string) {
      started.resolve(value);
      return release.promise;
    },
  };
}

function pausePreparation(stage: 'directory' | 'response file') {
  const pause = barrier();
  const { createSecureTempDirectory, writeSecureTempFile } = files;
  if (stage === 'directory') {
    vi.spyOn(files, 'createSecureTempDirectory').mockImplementationOnce(async (prefix) => {
      const dir = await createSecureTempDirectory(prefix);
      await pause.hold(dir);
      return dir;
    });
  } else {
    const write = vi
      .spyOn(files, 'writeSecureTempFile')
      .mockImplementation(async (dir, name, contents) => {
        const file = await writeSecureTempFile(dir, name, contents);
        if (name === 'response.json' || name === 'call.json') {
          write.mockRestore();
          await pause.hold(dir);
        }
        return file;
      });
  }
  return pause;
}

it.each(['revalidating', 'starting', 'ready', 'shutdown'])(
  'discards a prepared request if the worker changed before dispatch (%s)',
  async (phase) => {
    const workers = await startPool();
    const pause = pausePreparation('response file');
    const failed = expect(workers.execute('call_api', ['stale'])).rejects.toThrow(
      phase === 'shutdown' ? /shutting down/ : /crashed.*exit code 1/,
    );
    await pause.started;
    const resumeProbe = phase === 'revalidating' ? pauseProbe() : undefined;
    if (phase === 'shutdown') {
      await workers.shutdown();
    } else {
      autoReady = phase !== 'starting';
      children[0].exit();
      await setImmediate();
      expect(children).toHaveLength(phase === 'revalidating' ? 1 : 2);
    }
    pause.release();
    await failed;
    expect(children.flatMap((child) => child.commands)).toEqual([]);
    expect(fs.readdirSync(directory)).toEqual([]);
    if (phase === 'starting') {
      children[1].ready();
    }
    resumeProbe?.();
    if (phase !== 'shutdown') {
      await expect(workers.execute('call_api', ['current'])).resolves.toBe('current');
    }
  },
);

it('waits for process exit and request cleanup after a dispatched timeout before serving the queue', async () => {
  const workers = await startPool(1, 25);
  const child = children[0];
  child.autoReply = false;
  child.kill.mockReturnValue(true);
  const cleanup = barrier();
  const remove = files.removeSecureTempDirectory;
  const removing = vi
    .spyOn(files, 'removeSecureTempDirectory')
    .mockImplementationOnce(async (dir) => {
      await cleanup.hold(dir);
      await remove(dir);
    });
  const expired = expect(workers.execute('call_api', ['stale'])).rejects.toThrow(
    'timed out after 25ms',
  );
  const { request, reply } = await child.received.promise;
  const queued = workers.execute('call_api', ['current']);
  await vi.advanceTimersByTimeAsync(25);
  expect(child.kill).toHaveBeenCalledExactlyOnceWith(stopSignal);
  reply(); // Late DONE while the original process can still write its files.
  await expectPending(expired);
  expect(removing).not.toHaveBeenCalled();
  expect(fs.existsSync(request)).toBe(true);
  expect(children).toHaveLength(1);

  child.exit();
  expect(await cleanup.started).toBe(path.dirname(request));
  await expectPending(expired);
  expect(children[1].commands).toEqual([]);
  cleanup.release();
  await expired;
  await expect(queued).resolves.toBe('current');
  expect(child.commands).toHaveLength(1);
  expect(children[1].commands).toHaveLength(1);
  expect(fs.readdirSync(directory)).toEqual([]);
});

it.each(['directory', 'response file'] as const)(
  'discards timed-out %s preparation without disturbing the next reply',
  async (stage) => {
    const provider = await loadProvider({ timeout: 5000 });
    await provider.initialize();
    const child = children[0];
    child.autoReply = false;
    const pause = pausePreparation(stage);
    const expired = expect(provider.callApi('stale')).rejects.toThrow('timed out after 5000ms');
    const stale = await pause.started;
    await vi.advanceTimersByTimeAsync(5000);
    await expired;
    expect(child.commands).toEqual([]);
    vi.useRealTimers();
    const current = provider.callApi('current');
    const { request, reply } = await child.received.promise;
    child.autoReply = true;
    pause.release();
    await vi.waitFor(() => expect(fs.existsSync(stale)).toBe(false));
    expect(child.commands).toHaveLength(1);
    expect(fs.existsSync(request)).toBe(true);
    reply('\r' + os.EOL);
    await expect(current).resolves.toMatchObject({ output: 'current' });
    expect(fs.readdirSync(directory)).toEqual(['fixture.py']);
  },
);

it('keeps the deadline while reading a completed response and reuses the worker after a read timeout', async () => {
  const workers = await startPool();
  const reading = barrier();
  const read = fs.promises.readFile;
  const reader = vi.spyOn(fs.promises, 'readFile').mockImplementationOnce(async (file, options) => {
    await reading.hold(String(file));
    return read(file, options);
  });
  const first = workers.execute('call_api', ['late']).catch((error) => error);
  const response = await reading.started;
  await vi.advanceTimersByTimeAsync(10_000);
  reading.release();
  expect(await first).toEqual(new Error('Python worker timed out after 10000ms'));
  vi.useRealTimers();
  // The OS can temporarily report a newly written reply missing after DONE.
  reader.mockRejectedValueOnce(Object.assign(new Error('not visible yet'), { code: 'ENOENT' }));
  await expect(workers.execute('call_api', ['next'])).resolves.toBe('next');
  expect(children).toHaveLength(1);
  expect(children[0].commands).toHaveLength(2);
  await vi.waitFor(() => expect(fs.existsSync(response)).toBe(false));
});

it('does not replace a crashed worker after shutdown interrupts its validation', async () => {
  const workers = await startPool();
  const resume = pauseProbe();
  children[0].exit();
  await setImmediate();
  expect(probe).toHaveBeenCalledTimes(2);
  await workers.shutdown();
  resume();
  await setImmediate();
  expect(children).toHaveLength(1);
  expect(workers.getWorkerCount()).toBe(0);
});

it.each(['active', 'timed out'])(
  'rejects queued and incoming work while overlapping shutdowns wait for the %s child',
  async (state) => {
    const workers = await startPool();
    const child = children[0];
    child.autoReply = false;
    child.kill.mockReturnValue(true);
    const active = expect(workers.execute('call_api', ['active'])).rejects.toThrow(
      state === 'timed out' ? /timed out/ : /shutting down/,
    );
    const { request } = await child.received.promise;
    const queued = expect(workers.execute('call_api', ['queued'])).rejects.toThrow(/shutting down/);
    if (state === 'timed out') {
      await vi.advanceTimersByTimeAsync(10_000);
    }
    const stopping = [workers.shutdown(), workers.shutdown()];
    await queued;
    await expect(workers.execute('call_api', [])).rejects.toThrow(/not initialized/);
    await Promise.all([...stopping, active].map(expectPending));
    expect(child.commands).toHaveLength(1);
    expect(child.kill).toHaveBeenCalledExactlyOnceWith(stopSignal);
    expect(fs.existsSync(request)).toBe(true);
    child.exit();
    await Promise.all([...stopping, active]);
    expect(children).toHaveLength(1);
    expect(fs.readdirSync(directory)).toEqual([]);
    expect(workers.getWorkerCount()).toBe(0);
  },
);

it.each(['succeeds', 'fails'])(
  'shuts down a starting Windows worker when taskkill %s',
  async (outcome) => {
    autoReady = false;
    const ready = vi.fn();
    const worker = new PythonWorker('fixture.py', 'call_api', python, 10_000, ready);
    const failed = expect(worker.initialize(python)).rejects.toThrow(/shutting down/);
    const child = children[0];
    child.kill.mockReturnValue(true);
    if (outcome === 'succeeds') {
      taskkill.mockImplementationOnce((_bin, _args, _opts, done) => done(null));
    }
    const platform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    try {
      const stopping = worker.shutdown();
      expect(taskkill).toHaveBeenCalledWith(
        'taskkill',
        ['/pid', String(child.pid), '/t', '/f'],
        { timeout: 2000 },
        expect.any(Function),
      );
      await expectPending(stopping);
      if (outcome === 'succeeds') {
        expect(child.kill).not.toHaveBeenCalled();
      } else {
        expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
      }
      child.ready();
      await expectPending(stopping);
      expect(worker.isReady()).toBe(false);
      expect(ready).not.toHaveBeenCalled();
      child.exit();
      await stopping;
      await failed;
    } finally {
      Object.defineProperty(process, 'platform', { value: platform, configurable: true });
    }
  },
);

it('does not launch workers when shutdown interrupts the initial pool validation', async () => {
  const workers = pool(2);
  const resume = pauseProbe();
  const failed = expect(workers.initialize()).rejects.toThrow(/shutting down/);
  await workers.shutdown();
  resume();
  await failed;
  expect(children).toHaveLength(0);
});

it('shares startup and retains a worker until a failed stop can be retried', async () => {
  const workers = pool();
  autoReady = false;
  const initializing = Promise.allSettled([workers.initialize(), workers.initialize()]);
  await setImmediate();
  expect(children).toHaveLength(1);
  const [child] = children;
  child.kill.mockImplementationOnce(() => {
    throw new Error('stop failed');
  });
  await expect(workers.shutdown()).rejects.toThrow('stop failed');
  expect(workers.getWorkerCount()).toBe(1);
  await workers.shutdown();
  expect((await initializing).map((result) => result.status)).toEqual(['rejected', 'rejected']);
  expect(child.kill).toHaveBeenCalledTimes(2);
  expect(workers.getWorkerCount()).toBe(0);
});
