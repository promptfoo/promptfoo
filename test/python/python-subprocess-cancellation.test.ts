import childProcess from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import { expect, it, vi } from 'vitest';
import { runPython } from '../../src/python/pythonUtils';
import * as tempFiles from '../../src/util/secureTempFiles';
import { createTempDir, removeTempDir } from '../util/utils';

const script = `import time
from pathlib import Path

def hold(marker, release, value):
    Path(marker).touch()
    deadline = time.monotonic() + 60
    while not Path(release).exists() and time.monotonic() < deadline:
        time.sleep(0.01)
    return {"output": value}

def fail():
    raise ValueError("independent loader failure")
`;

// Record the actual subprocess events for Windows startup diagnostics (#11784).
function observe(child: childProcess.ChildProcess, start: number) {
  const elapsed = () => Date.now() - start;
  const lifecycle: Record<string, number> = {
    constructedAtMs: elapsed(),
    stdoutBytes: 0,
    stderrBytes: 0,
  };
  child.once('spawn', () => {
    lifecycle.spawnedAtMs = elapsed();
  });
  child.once('exit', () => {
    lifecycle.exitedAtMs = elapsed();
  });
  child.stdout?.on('data', (chunk) => {
    lifecycle.stdoutBytes += Buffer.byteLength(chunk);
  });
  child.stderr?.on('data', (chunk) => {
    lifecycle.stderrBytes += Buffer.byteLength(chunk);
  });
  const closed = new Promise<void>((resolve) =>
    child.once('close', () => {
      lifecycle.closedAtMs = elapsed();
      resolve();
    }),
  );
  const files = path.dirname(child.spawnargs.at(-1)!);
  return { child, lifecycle, closed, files };
}

it('closes only the canceled loader child and its streams before removing its files', async () => {
  const directory = createTempDir();
  const file = path.join(directory, 'loader.py');
  const release = path.join(directory, 'release');
  const start = Date.now();
  const children: ReturnType<typeof observe>[] = [];
  const calls: Promise<unknown>[] = [];
  const spawn = childProcess.spawn;
  vi.spyOn(childProcess, 'spawn').mockImplementation((...args) => {
    const child = spawn(...args);
    children.push(observe(child, start));
    return child;
  });

  async function hold(name: string, abortSignal: AbortSignal) {
    const marker = path.join(directory, name);
    const pending = runPython(file, 'hold', [marker, release, name], { abortSignal }).catch(
      (e: unknown) => e,
    );
    calls.push(pending);
    let earlyExit: Error | undefined;
    void pending.then((cause) => {
      earlyExit = new Error(`Loader exited before writing ${marker}`, { cause });
    });
    const until = Date.now() + 4000;
    // Filesystem notifications for the marker can be dropped (#11840).
    while (!fs.existsSync(marker)) {
      if (earlyExit) {
        throw earlyExit;
      }
      if (Date.now() >= until) {
        const startup = {
          elapsedMs: Date.now() - start,
          phase: children.length < calls.length ? 'before-child-creation' : 'child-created',
          children: children.map(({ child: { pid, exitCode, signalCode }, lifecycle }) => ({
            ...lifecycle,
            pid,
            exitCode,
            signalCode,
          })),
        };
        throw new Error(`Python loader did not write ${marker}: ${JSON.stringify(startup)}`);
      }
      await sleep(20);
    }
    expect(children).toHaveLength(calls.length);
    return { ...children.at(-1)!, pending };
  }

  const caller = new AbortController();
  const independent = new AbortController();
  const deadline = new AbortController();
  const reason = new Error('cancel only this loader');
  try {
    fs.writeFileSync(file, script);
    const owned = await hold('cancelled', caller.signal);
    const peer = await hold('independent', independent.signal);
    await expect(runPython(file, 'fail', [])).rejects.toThrow('independent loader failure');
    expect(fs.existsSync(owned.files)).toBe(true);
    const closed = vi.fn();
    owned.child.once('close', closed);
    const remove = vi.spyOn(tempFiles, 'removeSecureTempDirectory');
    caller.abort(reason);
    const timeout = sleep(1500, 'Python invocation still pending after abort', {
      signal: deadline.signal,
    });
    expect(await Promise.race([owned.pending, timeout])).toBe(reason);
    expect(remove).toHaveBeenCalledExactlyOnceWith(owned.files);
    expect(closed).toHaveBeenCalledBefore(remove);
    expect(owned.child.stdout?.destroyed).toBe(true);
    expect(owned.child.stderr?.destroyed).toBe(true);
    expect(fs.existsSync(owned.files)).toBe(false);

    expect(fs.existsSync(peer.files), 'Independent request files must survive cancellation').toBe(
      true,
    );
    fs.writeFileSync(release, '');
    expect(await peer.pending).toEqual({ output: 'independent' });
    expect(fs.existsSync(peer.files)).toBe(false);
  } finally {
    independent.abort();
    deadline.abort();
    caller.abort();
    fs.writeFileSync(release, '');
    for (const { child } of children) {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
    }
    await Promise.allSettled(calls);
    await Promise.all(children.map(({ closed }) => closed));
    vi.restoreAllMocks();
    removeTempDir(directory);
  }
});
