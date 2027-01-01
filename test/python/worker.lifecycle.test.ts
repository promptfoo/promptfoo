import { once } from 'node:events';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { PythonWorkerPool } from '../../src/python/workerPool';
import { createTempDir, removeTempDir } from '../util/utils';
import type { PythonShell } from 'python-shell';

let directory: string;
let pool: PythonWorkerPool;
beforeEach(() => {
  directory = createTempDir();
});
function helperPids(): number[] {
  const file = path.join(directory, 'helpers');
  return existsSync(file) ? readFileSync(file, 'utf8').trim().split(/\s+/).map(Number) : [];
}
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  try {
    for (const pid of helperPids()) {
      if (pid > 0) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {
          /* already stopped */
        }
      }
    }
    await pool?.shutdown();
  } finally {
    removeTempDir(directory);
  }
});

async function start(source: string, count = 1, timeout = 10000) {
  const file = path.join(directory, 'provider.py');
  writeFileSync(file, source);
  pool = new PythonWorkerPool(file, 'call_api', count, undefined, timeout);
  await pool.initialize();
}
const call = (value: string) => pool.execute('call_api', [value]);
const exhausted = /crashed and could not be restarted/;

it('rejects a zero-worker pool before accepting work', async () => {
  await expect(start('', 0)).rejects.toThrow(/invalid worker count/i);
  await expect(call('test')).rejects.toThrow(/not initialized/);
});

it('drains more queued requests than workers, preserving FIFO arguments and function names', async () => {
  await start(`history = []
def call_api(item):
    history.append(item)
    return len(history)
def recent():
    return history
`);
  expect(
    await Promise.all([
      call('A'),
      call('B'),
      pool.execute('recent', []),
      call('C'),
      pool.execute('recent', []),
    ]),
  ).toEqual([1, 2, ['A', 'B'], 3, ['A', 'B', 'C']]);
});

it('executes overlapping calls in distinct Python processes and drains the remaining work', async () => {
  await start(
    `import os, time
from pathlib import Path
def call_api(item):
    directory = Path(__file__).parent
    (directory / (item + ".started")).touch()
    deadline = time.monotonic() + 5
    while not (directory / "b.started").exists() or not (directory / "a.started").exists():
        if time.monotonic() > deadline:
            return [item, os.getpid(), False]
        time.sleep(0.01)
    return [item, os.getpid(), True]
`,
    2,
  );
  const values = ['a', 'b', 'c', 'd', 'e'];
  const results = await Promise.all(values.map(call));
  expect(results.map(([value]) => value)).toEqual(values);
  expect(results[0][2] && results[1][2], 'both requests crossed the barrier').toBe(true);
  expect(results[0][1]).not.toBe(results[1][1]);
  expect(new Set(results.map(([, pid]) => pid)).size).toBe(2);
});

const crash = `import os
def call_api(value):
    if value == "crash":
        os._exit(1)
    return value
`;
it('resets the crash budget after each successful replacement reply', async () => {
  await start(crash);
  for (const value of ['first', 'second', 'third', 'fourth']) {
    const rejected = expect(call('crash')).rejects.toThrow(/crashed.*exit code 1/);
    const recovered = expect(call(value)).resolves.toBe(value);
    await Promise.all([rejected, recovered]);
  }
});

it('rejects queued and subsequent calls after the crashed provider becomes unimportable', async () => {
  await start(`import os
def call_api(value):
    with open(__file__,"w") as file:
        file.write('raise RuntimeError("broken on restart")')
    os._exit(1)
`);
  await Promise.all([
    expect(call('crash')).rejects.toThrow(/crashed.*exit code 1/),
    expect(call('queued')).rejects.toThrow(exhausted),
  ]);
  await expect(call('later')).rejects.toThrow(exhausted);
});

it('serves queued work after three consecutive timeouts in distinct processes', async () => {
  const requests = path.join(directory, 'requests');
  mkdirSync(requests);
  vi.spyOn(os, 'tmpdir').mockReturnValue(requests);
  await start(
    `import os, signal, time
from pathlib import Path
def call_api(marker):
    if marker:
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        pending = Path(marker + ".pending")
        pending.write_text(str(os.getpid()))
        pending.replace(marker)
        time.sleep(60)
    return os.getpid()
`,
    1,
    1000,
  );
  const markers = ['first', 'second', 'third'].map((name) => path.join(directory, name));
  const sleep = delay;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const failures = markers.map((marker) => call(marker).catch((error) => error));
  const recovery = call('').catch((error) => error);
  const pids = new Set<number>();
  for (const [i, marker] of markers.entries()) {
    // Arm each deadline after the corresponding process has entered the call.
    const limit = Date.now() + 10_000;
    while (!existsSync(marker) && Date.now() < limit) {
      await sleep(10);
    }
    const pid = Number(readFileSync(marker, 'utf8'));
    expect(pid).toBeGreaterThan(0);
    pids.add(pid);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await failures[i]).toEqual(new Error('Python worker timed out after 1000ms'));
    expect(() => process.kill(pid, 0)).toThrow();
  }
  const next = await recovery;
  expect(next).toBeGreaterThan(0);
  expect(pids.add(next).size).toBe(4);
  expect(readdirSync(requests)).toEqual([]);
});

const inheritedPipes = (atImport = false) => `import os, subprocess, sys, time
from pathlib import Path
helpers = Path(__file__).with_name("helpers")

def spawn():
    child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(60)"])
    with helpers.open("a") as file:
        print(child.pid, file=file)
    return child

if ${atImport ? 'True' : 'False'} and not helpers.exists():
    spawn()

def call_api(value):
    if value == "pid":
        return os.getpid()
    if value in ("crash", "spawn", "cleanup"):
        child = spawn()
    if value == "crash":
        os._exit(1)
    if value in ("timeout", "cleanup"):
        try:
            helpers.with_name("waiting").touch()
            time.sleep(60)
        finally:
            if value == "cleanup":
                child.terminate()
                child.wait()
    return value
`;

it.each(['shutdown', 'timeout', 'cleanup'] as const)(
  'finishes %s when a descendant retains the worker pipes',
  async (mode) => {
    const timeout = 10_000;
    await start(inheritedPipes(mode !== 'cleanup'), 1, timeout);
    const pid = await call('pid');
    expect(pid).toBeGreaterThan(0);
    if (mode !== 'cleanup') {
      expect(helperPids()).toHaveLength(1);
    }
    let operation: Promise<unknown>;
    if (mode === 'shutdown') {
      operation = pool.shutdown();
    } else {
      const waiting = path.join(directory, 'waiting');
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        operation = call(mode).catch((error) => error);
        // Vitest's polling helpers advance fake timers between attempts.
        const startup = AbortSignal.timeout(timeout);
        while (!existsSync(waiting)) {
          await delay(10, undefined, { signal: startup });
        }
        // Trigger only the request deadline. Cleanup schedules timers after restoration.
        vi.advanceTimersByTime(timeout);
      } finally {
        vi.useRealTimers();
      }
    }
    const deadline = new AbortController();
    onTestFinished(() => deadline.abort());
    const outcome = await Promise.race([
      operation,
      delay(3000, 'still waiting for descendant pipes', { signal: deadline.signal }),
    ]);
    expect(outcome).toEqual(
      mode === 'shutdown' ? undefined : new Error(`Python worker timed out after ${timeout}ms`),
    );
    expect(() => process.kill(pid, 0)).toThrow();
    const [child] = helperPids();
    expect(child).toBeGreaterThan(0);
    // SIGINT permits the provider's finally block to run. Windows kills the tree on timeout.
    if (mode === 'cleanup' || (mode === 'timeout' && process.platform === 'win32')) {
      expect(() => process.kill(child, 0)).toThrow();
    } else {
      expect(() => process.kill(child, 0)).not.toThrow();
    }
    if (mode !== 'shutdown') {
      const replacement = await call('pid');
      expect(replacement).toBeGreaterThan(0);
      expect(replacement).not.toBe(pid);
    }
  },
);

// 800 ms fires before the inherited pipe drain. 10 s lets exit detection win.
it.each([800, 10000])(
  'counts exits as crashes while descendants retain stdout (%i ms deadline)',
  async (timeout) => {
    await start(inheritedPipes(), 1, timeout);
    const failed = Array.from({ length: 3 }, () =>
      expect(call('crash')).rejects.toThrow(/crashed.*exit code 1/),
    );
    await Promise.all([...failed, expect(call('queued')).rejects.toThrow(exhausted)]);
    await expect(call('later')).rejects.toThrow(exhausted);
  },
);

it('queues an incoming request after the process exits while its pipes still drain', async () => {
  await start(inheritedPipes());
  const { workers } = pool as unknown as { workers: { process: PythonShell }[] };
  const child = workers[0].process.childProcess;
  await expect(call('spawn')).resolves.toBe('spawn');
  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  await exited;
  await expect(call('after exit')).resolves.toBe('after exit');
});
