import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { describe, expect, it, type TestContext, vi } from 'vitest';
import { checkCodexCliCompatibility } from '../../../src/providers/openai/codexCliCompatibility';

// Repeat the native Windows overflow checks without changing their deadline.
const cleanupAttempts = Array.from(
  { length: process.platform === 'win32' ? 5 : 1 },
  (_, i) => i + 1,
);
const heapOptions =
  process.env.NODE_OPTIONS?.split(/\s+/)
    .filter((option) => /^--max[-_](old|semi)[-_]space[-_]size=\d+$/.test(option))
    .join(' ') ?? '';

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
      NODE_OPTIONS: process.env.CODEX_PREFLIGHT_TEST_NODE_OPTIONS || '',
      CODEX_PREFLIGHT_PARENTS: JSON.stringify({ wrapper: process.pid, supervisor: process.ppid }),
    },
    stdio: 'inherit',
  });
process.on('SIGTERM', () => child.kill('SIGTERM'));
child.on('exit', (code) => process.exit(code ?? 1));
if (mode === 'overflow' || mode.startsWith('early-')) {
  const timer = setInterval(() => {
    if (!fs.existsSync(path.join(directory, 'pids.json'))) return;
    clearInterval(timer);
    if (mode === 'overflow') {
      process.stdout.write('x'.repeat(2 * 1024 * 1024));
    } else if (mode === 'early-failure') {
      process.stderr.write('CLI unavailable', () => process.exit(2));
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
  function signal(pid: number, sig: 0 | 'SIGKILL') {
    try {
      return process.kill(pid, sig);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
        return false;
      }
      throw error;
    }
  }

  // A zombie still has a PID. Only absence proves that it was reaped.
  const isPresent = (pid: number | undefined) => pid !== undefined && signal(pid, 0);

  function waitUntil(condition: () => boolean, timeout = 5_000) {
    return vi.waitUntil(condition, { timeout, interval: 20 });
  }

  async function expectGone({ expect }: TestContext, pids: OwnedPids, direct = false) {
    if (direct) {
      expect(pids.child).toBeUndefined();
      // A directly spawned CLI must already have been reaped at settlement.
      expect(isPresent(pids.wrapper)).toBe(false);
      return;
    }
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

  async function ready(caseDirectory: string) {
    await waitUntil(() => fs.existsSync(path.join(caseDirectory, 'pids.json')));
    return pids(caseDirectory);
  }

  function probes({ onTestFinished }: TestContext) {
    const pending = new Set<AbortController>();
    const cases: string[] = [];
    const owners: ChildProcess[] = [];
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-preflight-'));
    function killRecordedProcesses() {
      const protectedPids = [process.pid, ...owners.map((owner) => owner.pid)];
      for (const caseDirectory of cases) {
        if (!fs.existsSync(path.join(caseDirectory, 'pids.json'))) {
          continue;
        }
        const { child, wrapper, supervisor } = pids(caseDirectory);
        for (const pid of [child, wrapper, supervisor]) {
          if (pid && pid > 1 && !protectedPids.includes(pid) && isPresent(pid)) {
            signal(pid, 'SIGKILL');
          }
        }
      }
    }

    onTestFinished(async ({ task }) => {
      // Even an early readiness failure must stop only this test's probes.
      for (const controller of pending) {
        controller.abort();
      }
      for (const owner of owners) {
        if (owner.exitCode === null && owner.signalCode === null) {
          owner.kill('SIGKILL');
        }
        owner.stdout?.destroy();
        owner.stderr?.destroy();
      }
      try {
        await waitUntil(
          () =>
            pending.size === 0 &&
            owners.every((owner) => owner.exitCode !== null || owner.signalCode !== null),
        );
      } finally {
        // After a passing check the recorded PIDs are stale and may be reused.
        if (task.result?.state !== 'pass') {
          killRecordedProcesses();
        }
        fs.rmSync(directory, { recursive: true, force: true });
      }
    });

    fs.mkdirSync(path.join(directory, 'sdk', 'dist'), { recursive: true });
    const sdkEntryPoint = path.join(directory, 'sdk', 'dist', 'index.js');
    fs.writeFileSync(sdkEntryPoint, '');
    fs.writeFileSync(
      path.join(directory, 'sdk', 'package.json'),
      JSON.stringify({ name: '@openai/codex-sdk', dependencies: { '@openai/codex': '0.130.0' } }),
    );
    const preloadPath = path.join(directory, 'preload.mjs');
    fs.writeFileSync(preloadPath, preload);
    const workerPath = path.join(directory, 'worker.mjs');
    fs.writeFileSync(workerPath, worker);

    function createCase(mode: string) {
      const caseDirectory = fs.mkdtempSync(path.join(directory, mode + '-'));
      cases.push(caseDirectory);
      const env = Object.fromEntries(
        Object.entries({
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          NODE_OPTIONS: [
            heapOptions,
            `--import=${pathToFileURL(mode.startsWith('direct-') ? workerPath : preloadPath).href}`,
          ]
            .filter(Boolean)
            .join(' '),
          CODEX_PREFLIGHT_TEST_NODE_OPTIONS: heapOptions,
          CODEX_PREFLIGHT_TEST_DIR: caseDirectory,
          CODEX_PREFLIGHT_TEST_MODE: mode,
        }).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
      );
      return { caseDirectory, env };
    }

    function start(mode: string) {
      const { caseDirectory, env } = createCase(mode);
      const controller = new AbortController();
      const result = checkCodexCliCompatibility({
        sdkEntryPoint,
        codexPathOverride: process.execPath,
        env,
        signal: controller.signal,
      });
      pending.add(controller);
      const done = () => pending.delete(controller);
      void result.then(done, done);
      return { caseDirectory, result, controller, settled: () => !pending.has(controller) };
    }
    return { start, createCase, owners, sdkEntryPoint, workerPath };
  }

  it.for([
    ['absolute path', process.execPath],
    ['PATH command', path.basename(process.execPath)],
  ])('rechecks %s after errors and version changes', async ([, codexPathOverride], ctx) => {
    const { createCase, sdkEntryPoint, workerPath } = probes(ctx);
    const { env, caseDirectory } = createCase('direct-version');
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

  it.for(['direct-stall', 'stall'])('aborts one %s without stopping another', async (mode, ctx) => {
    const { start } = probes(ctx);
    const direct = mode === 'direct-stall';
    const aborted = start(mode);
    const survivor = start(mode);
    const [stopped, active] = await Promise.all([
      ready(aborted.caseDirectory),
      ready(survivor.caseDirectory),
    ]);
    aborted.controller.abort();
    if (!direct) {
      await waitUntil(aborted.settled);
    }
    await expect(aborted.result).rejects.toMatchObject({ name: 'AbortError' });
    await expect(aborted.result).rejects.not.toHaveProperty('cause.cleanup');
    await expectGone(ctx, stopped, direct);
    expect(isPresent(active.wrapper)).toBe(true);
    if (!direct) {
      expect(isPresent(active.child)).toBe(true);
    }
    fs.writeFileSync(path.join(survivor.caseDirectory, 'release'), 'release');
    await expect(survivor.result).resolves.toBeUndefined();
    await expectGone(ctx, active, direct);
  });

  it.for(
    cleanupAttempts.flatMap((attempt) =>
      ['stdout', 'stderr'].map((stream) => ({ stream, attempt })),
    ),
  )('reaps a direct CLI on $stream overflow (attempt $attempt)', async ({ stream }, ctx) => {
    const probe = probes(ctx).start('direct-overflow-' + stream);
    const owned = await ready(probe.caseDirectory);
    fs.writeFileSync(path.join(probe.caseDirectory, 'release'), 'overflow');
    await expect(probe.result).rejects.toThrow(`${stream} exceeded`);
    await expect(probe.result).rejects.not.toHaveProperty('cause.cleanup');
    await expectGone(ctx, owned, true);
  });

  it('stops the owned tree when the root probe process dies before reporting a version', async (ctx) => {
    const probe = probes(ctx).start('stall');
    const owned = await ready(probe.caseDirectory);
    expect(isPresent(owned.wrapper)).toBe(true);
    expect(isPresent(owned.child)).toBe(true);
    // POSIX loses the guardian and its private status pipe. Windows owns a direct wrapper.
    const rootPid = process.platform === 'win32' ? owned.wrapper : owned.supervisor;
    expect(rootPid).toBeGreaterThan(1);
    expect(rootPid).not.toBe(process.pid);
    process.kill(rootPid, 'SIGKILL');

    await expect(probe.result).rejects.toThrow();
    await expectGone(ctx, owned);
  });

  it.for(['stdout', 'stderr'] as const)(
    "drains the child's complete %s and accepts its trailing version at EOF",
    async (stream, ctx) => {
      const probe = probes(ctx).start(`drain-${stream}`);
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
      await waitUntil(probe.settled);
      await expect(probe.result).resolves.toBeUndefined();
      await expectGone(ctx, owned);
    },
  );

  it('stops the probe when its owning process is terminated', async (ctx) => {
    const { createCase, sdkEntryPoint, owners } = probes(ctx);
    const { caseDirectory, env } = createCase('stall');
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
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        NODE_OPTIONS: heapOptions,
      },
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
    await expectGone(ctx, owned);
  });

  it.for(cleanupAttempts)(
    'terminates the owned tree on output overflow (attempt %i)',
    async (_, ctx) => {
      const probe = probes(ctx).start('overflow');
      const owned = await ready(probe.caseDirectory);
      await expect(probe.result).rejects.toThrow('stdout exceeded');
      await expect(probe.result).rejects.not.toHaveProperty('cause.cleanup');
      await expectGone(ctx, owned);
    },
  );

  // Each probe owns its directory and process tree. Keep the real ten-second
  // capture window, including when a wrapper exits but a child retains its pipes.
  describe.concurrent('capture deadline', () => {
    it.for([
      ['direct-stall', 'timed out after 10000ms'],
      ['stall', 'timed out after 10000ms'],
      ['early-exit', undefined],
      ['early-failure', 'exited with 2: CLI unavailable'],
    ] as const)('preserves the %s outcome and reaps its processes', async ([mode, error], ctx) => {
      const probe = probes(ctx).start(mode);
      const owned = await ready(probe.caseDirectory);
      if (error) {
        await ctx.expect(probe.result).rejects.toThrow(error);
        await ctx.expect(probe.result).rejects.not.toHaveProperty('cause.cleanup');
      } else {
        await ctx.expect(probe.result).resolves.toBeUndefined();
      }
      await expectGone(ctx, owned, mode === 'direct-stall');
    });
  });
});
