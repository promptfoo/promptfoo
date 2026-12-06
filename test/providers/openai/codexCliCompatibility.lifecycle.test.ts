import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { checkCodexCliCompatibility } from '../../../src/providers/openai/codexCliCompatibility';

// This executable runs directly under the probe or as the child of a Node wrapper.
const worker = `
import fs from 'node:fs';
import path from 'node:path';
const directory = process.env.CODEX_PREFLIGHT_TEST_DIR;
const mode = process.env.CODEX_PREFLIGHT_TEST_MODE;
// The worker publishes its complete PID record as its readiness signal.
const parents = process.env.CODEX_PREFLIGHT_PARENTS;
const pids = parents
  ? { ...JSON.parse(parents), child: process.pid }
  : { wrapper: process.pid, supervisor: process.ppid };
fs.writeFileSync(path.join(directory, 'pids.tmp'), JSON.stringify(pids));
fs.renameSync(path.join(directory, 'pids.tmp'), path.join(directory, 'pids.json'));
const version = 'codex-cli 0.130.0' + String.fromCharCode(10);
const timer = setInterval(() => {
  if (!fs.existsSync(path.join(directory, 'release'))) return;
  clearInterval(timer);
  if (mode.startsWith('direct-overflow-')) {
    process[mode.slice('direct-overflow-'.length)].write('x'.repeat(2 * 1024 * 1024));
    setInterval(() => {}, 1000);
  } else if (mode.startsWith('drain-')) {
    const output = 'x'.repeat(256 * 1024) + String.fromCharCode(10) + version;
    process[mode.slice('drain-'.length)].write(output, () => process.exit(0));
  } else {
    process.stdout.write(version, () => process.exit(0));
  }
}, 20);
await new Promise(() => {});
`;

const preload = `
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
const directory = process.env.CODEX_PREFLIGHT_TEST_DIR;
const mode = process.env.CODEX_PREFLIGHT_TEST_MODE;
const child = spawn(process.execPath, [path.join(directory, '..', 'worker.mjs')],
  {
    env: {
      ...process.env,
      NODE_OPTIONS: '',
      CODEX_PREFLIGHT_PARENTS: JSON.stringify({ wrapper: process.pid, supervisor: process.ppid }),
    },
    stdio: 'inherit',
  });
process.on('SIGTERM', () => child.kill('SIGTERM'));
child.on('exit', (code) => process.exit(code ?? 1));
if (mode === 'overflow' || mode === 'early-exit') {
  const timer = setInterval(() => {
    if (!fs.existsSync(path.join(directory, 'pids.json'))) return;
    clearInterval(timer);
    if (mode === 'overflow') {
      process.stdout.write('x'.repeat(2 * 1024 * 1024));
    } else {
      process.stdout.write('codex-cli 0.130.0' + String.fromCharCode(10), () => process.exit(0));
    }
  }, 10);
}
if (mode.startsWith('drain-') && process.platform !== 'win32') {
  setInterval(() => {
    if (fs.existsSync(path.join(directory, 'exit-release'))) process.exit(0);
  }, 10);
}
await new Promise(() => {});
`;

type OwnedPids = { wrapper: number; child?: number; supervisor: number };

describe('Codex compatibility probe process ownership', () => {
  let directory: string;
  let sdkEntryPoint: string;
  let preloadPath: string;
  let workerPath: string;
  const calls: Promise<unknown>[] = [];
  const cases: string[] = [];
  const owners: ChildProcess[] = [];

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-preflight-'));
    fs.mkdirSync(path.join(directory, 'sdk', 'dist'), { recursive: true });
    sdkEntryPoint = path.join(directory, 'sdk', 'dist', 'index.js');
    fs.writeFileSync(sdkEntryPoint, '');
    fs.writeFileSync(
      path.join(directory, 'sdk', 'package.json'),
      JSON.stringify({ name: '@openai/codex-sdk', dependencies: { '@openai/codex': '0.130.0' } }),
    );
    preloadPath = path.join(directory, 'preload.mjs');
    fs.writeFileSync(preloadPath, preload);
    workerPath = path.join(directory, 'worker.mjs');
    fs.writeFileSync(workerPath, worker);
  });

  function isPresent(pid: number | undefined) {
    if (pid === undefined) {
      return false;
    }
    try {
      process.kill(pid, 0);
      // A zombie still has a PID. Only absence proves that it was reaped.
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
        return false;
      }
      throw error;
    }
  }

  function waitUntil(condition: () => boolean, timeout = 5_000) {
    return vi.waitUntil(condition, { timeout, interval: 20 });
  }

  async function expectPromptSettlement(result: Promise<void>) {
    // Natural EOF and abort should finish before the full ten-second deadline.
    const settled = vi.fn();
    void result.then(settled, settled);
    await waitUntil(() => settled.mock.calls.length > 0);
  }

  async function expectTreeGone(pids: OwnedPids) {
    expect(pids.child).toBeGreaterThan(1);
    await expect
      .poll(() => ({ wrapper: isPresent(pids.wrapper), child: isPresent(pids.child) }), {
        timeout: 5_000,
        interval: 20,
      })
      .toEqual({ wrapper: false, child: false });
  }

  function pids(caseDirectory: string): OwnedPids {
    return JSON.parse(fs.readFileSync(path.join(caseDirectory, 'pids.json'), 'utf8'));
  }

  function createCase(name: string, mode: string) {
    const caseDirectory = path.join(directory, name);
    fs.mkdirSync(caseDirectory);
    cases.push(caseDirectory);
    const env = Object.fromEntries(
      Object.entries({
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        NODE_OPTIONS: `--import=${pathToFileURL(mode.startsWith('direct-') ? workerPath : preloadPath).href}`,
        CODEX_PREFLIGHT_TEST_DIR: caseDirectory,
        CODEX_PREFLIGHT_TEST_MODE: mode,
      }).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
    );
    return { caseDirectory, env };
  }

  function start(name: string, mode = 'stall', signal?: AbortSignal) {
    const { caseDirectory, env } = createCase(name, mode);
    const result = checkCodexCliCompatibility({
      sdkEntryPoint,
      codexPathOverride: process.execPath,
      env,
      signal,
    });
    void result.catch(() => {});
    calls.push(result);
    return { caseDirectory, result };
  }

  async function ready(caseDirectory: string) {
    await waitUntil(() => fs.existsSync(path.join(caseDirectory, 'pids.json')));
    return pids(caseDirectory);
  }

  afterEach(async () => {
    // Only PIDs emitted by this test's owned launchers are eligible for cleanup.
    for (const caseDirectory of cases.splice(0)) {
      if (!fs.existsSync(path.join(caseDirectory, 'pids.json'))) {
        continue;
      }
      const owned = pids(caseDirectory);
      const processes = [owned.wrapper];
      if (owned.child !== undefined) {
        processes.push(owned.child);
      }
      if (
        owned.supervisor !== process.pid &&
        !owners.some((owner) => owner.pid === owned.supervisor)
      ) {
        processes.push(owned.supervisor);
      }
      for (const pid of processes) {
        if (isPresent(pid)) {
          try {
            process.kill(pid, 'SIGKILL');
          } catch {
            // The process may exit between inspection and the owned-PID kill.
          }
        }
      }
    }
    for (const owner of owners.splice(0)) {
      if (owner.exitCode === null && owner.signalCode === null) {
        const exited = once(owner, 'exit');
        owner.kill('SIGKILL');
        await exited;
      }
      owner.stdout?.destroy();
      owner.stderr?.destroy();
    }
    await Promise.allSettled(calls.splice(0));
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it.each([
    ['absolute path', process.execPath],
    ['PATH command', path.basename(process.execPath)],
  ])('rechecks the custom %s after errors and version changes', async (_, codexPathOverride) => {
    const { env, caseDirectory } = createCase('version', 'direct-version');
    env.PATH = path.dirname(process.execPath);
    const record = path.join(caseDirectory, 'received.json');
    env.CODEX_HOME = caseDirectory;
    const launch = (version: string, diagnostic = '') => {
      fs.writeFileSync(
        workerPath,
        `
import fs from 'node:fs';
import path from 'node:path';
const args = [path.basename(process.argv[1]), ...process.argv.slice(2)];
fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify({ args, home: process.env.CODEX_HOME }));
fs.writeSync(1, 'codex-cli-exec ' + ${JSON.stringify(version)});
fs.writeSync(2, ${JSON.stringify(diagnostic)});
process.exit(${diagnostic ? 2 : 0});
`,
      );
      return checkCodexCliCompatibility({ sdkEntryPoint, codexPathOverride, env });
    };
    await expect(launch('0.130.0', 'JSON mode unavailable')).rejects.toThrow(
      'exited with 2: JSON mode unavailable',
    );
    expect(JSON.parse(fs.readFileSync(record, 'utf8'))).toEqual({
      args: ['exec', '--experimental-json', '--version'],
      home: caseDirectory,
    });
    await expect(launch('0.130.0')).resolves.toBeUndefined();
    await expect(launch('0.142.3')).rejects.toThrow(
      '@openai/codex-sdk supports Codex CLI/event schema 0.130.0, but ' +
        codexPathOverride +
        ' reports 0.142.3',
    );
  });

  it('reaps a direct CLI before an aborted call settles without stopping another probe', async () => {
    const controller = new AbortController();
    const aborted = start('direct-abort', 'direct-stall', controller.signal);
    const survivor = start('direct-survivor', 'direct-success');
    const [abortedPids, survivorPids] = await Promise.all([
      ready(aborted.caseDirectory),
      ready(survivor.caseDirectory),
    ]);
    expect(survivorPids.child).toBeUndefined();
    controller.abort();
    await expect(aborted.result).rejects.toMatchObject({ name: 'AbortError' });
    expect(isPresent(abortedPids.wrapper)).toBe(false);
    expect(isPresent(survivorPids.wrapper)).toBe(true);
    fs.writeFileSync(path.join(survivor.caseDirectory, 'release'), 'release');
    await expect(survivor.result).resolves.toBeUndefined();
    expect(isPresent(survivorPids.wrapper)).toBe(false);
  });

  it('reaps a direct CLI before the ten-second deadline error settles', async () => {
    const probe = start('direct-timeout', 'direct-stall');
    const owned = await ready(probe.caseDirectory);
    await expect(probe.result).rejects.toThrow('timed out after 10000ms');
    expect(isPresent(owned.wrapper)).toBe(false);
  });

  it.each(['stdout', 'stderr'] as const)(
    'reaps a direct CLI before the %s limit error settles',
    async (stream) => {
      const probe = start(`direct-overflow-${stream}`, `direct-overflow-${stream}`);
      const owned = await ready(probe.caseDirectory);
      fs.writeFileSync(path.join(probe.caseDirectory, 'release'), 'overflow');
      await expect(probe.result).rejects.toThrow(`${stream} exceeded`);
      expect(isPresent(owned.wrapper)).toBe(false);
    },
  );

  it('stops the owned tree when the root probe process dies before reporting a version', async () => {
    const probe = start('root-exit');
    const owned = await ready(probe.caseDirectory);
    expect(isPresent(owned.wrapper)).toBe(true);
    expect(isPresent(owned.child)).toBe(true);
    // POSIX loses the guardian and its private status pipe. Windows owns a direct wrapper.
    const rootPid = process.platform === 'win32' ? owned.wrapper : owned.supervisor;
    expect(rootPid).toBeGreaterThan(1);
    expect(rootPid).not.toBe(process.pid);
    process.kill(rootPid, 'SIGKILL');

    await expect(probe.result).rejects.toThrow();
    await expectTreeGone(owned);
  });

  it('closes inherited pipes when a successful Node wrapper exits before its child', async () => {
    const probe = start('early-exit', 'early-exit');
    const owned = await ready(probe.caseDirectory);
    await expect(probe.result).resolves.toBeUndefined();
    await expectTreeGone(owned);
  });

  it.each(['stdout', 'stderr'] as const)(
    "drains the child's complete %s and accepts its trailing version at EOF",
    async (stream) => {
      const probe = start(`drain-${stream}`, `drain-${stream}`);
      const owned = await ready(probe.caseDirectory);
      if (process.platform === 'win32') {
        // A Windows Node wrapper owns its child through a kill-on-close job.
        // Keep it alive while exercising the same complete-output EOF contract.
        expect(isPresent(owned.wrapper)).toBe(true);
      } else {
        // The only version writer is released after the POSIX launcher exits.
        fs.writeFileSync(path.join(probe.caseDirectory, 'exit-release'), 'exit');
        await waitUntil(() => !isPresent(owned.wrapper));
      }
      expect(isPresent(owned.child)).toBe(true);
      fs.writeFileSync(path.join(probe.caseDirectory, 'release'), 'write');
      await expectPromptSettlement(probe.result);
      await expect(probe.result).resolves.toBeUndefined();
      await expectTreeGone(owned);
    },
  );

  it('stops the probe when its owning process is terminated', async () => {
    const { caseDirectory, env } = createCase('owner-exit', 'stall');
    const helper = new URL(
      '../../../src/providers/openai/codexCliCompatibility.ts',
      import.meta.url,
    );
    const imported = path.join(caseDirectory, 'owner-ready');
    const ownerScript = `
      import { writeFileSync } from 'node:fs';
      const { checkCodexCliCompatibility } = await import(${JSON.stringify(helper.href)});
      writeFileSync(${JSON.stringify(imported)}, '');
      await checkCodexCliCompatibility(${JSON.stringify({
        sdkEntryPoint,
        codexPathOverride: process.execPath,
        env,
      })});
    `;
    const owner = spawn(process.execPath, ['--input-type=module', '-e', ownerScript], {
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
    });
    owners.push(owner);
    owner.stdout?.resume();
    let stderr = '';
    owner.stderr?.on('data', (chunk) => {
      stderr += chunk;
    });
    // Start the usual probe readiness check after the extra Node process has loaded the helper.
    await waitUntil(() => {
      if (owner.exitCode !== null || owner.signalCode !== null) {
        throw new Error(
          `Probe owner exited (${owner.signalCode ?? owner.exitCode}) before startup: ${stderr}`,
        );
      }
      return fs.existsSync(imported);
    }, 10_000);
    const owned = await ready(caseDirectory);
    const exited = once(owner, 'exit');
    if (process.platform === 'win32') {
      owner.kill('SIGKILL');
    } else {
      process.kill(-owner.pid!, 'SIGKILL');
    }
    await exited;
    await expectTreeGone(owned);
  });

  it('terminates the wrapper and its descendant at the ten-second deadline', async () => {
    const probe = start('timeout');
    const owned = await ready(probe.caseDirectory);
    await expect(probe.result).rejects.toThrow('timed out after 10000ms');
    await expectTreeGone(owned);
  });

  it('aborts one probe without stopping a concurrent successful probe', async () => {
    const controller = new AbortController();
    const aborted = start('aborted', 'stall', controller.signal);
    const successful = start('successful');
    const [abortedPids, successfulPids] = await Promise.all([
      ready(aborted.caseDirectory),
      ready(successful.caseDirectory),
    ]);
    controller.abort();
    await expectPromptSettlement(aborted.result);
    await expect(aborted.result).rejects.toMatchObject({ name: 'AbortError' });
    await expectTreeGone(abortedPids);
    expect(isPresent(successfulPids.wrapper)).toBe(true);
    expect(isPresent(successfulPids.child)).toBe(true);
    fs.writeFileSync(path.join(successful.caseDirectory, 'release'), 'release');
    await expect(successful.result).resolves.toBeUndefined();
    await expectTreeGone(successfulPids);
  });

  it('terminates the owned tree when captured output exceeds the limit', async () => {
    const probe = start('overflow', 'overflow');
    const owned = await ready(probe.caseDirectory);
    await expect(probe.result).rejects.toThrow('stdout exceeded');
    await expectTreeGone(owned);
  });
});
