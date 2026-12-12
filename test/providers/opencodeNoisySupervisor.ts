import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { ChildProcess } from 'node:child_process';

const CASE = 'uses the actual executable with noisy output';
const MODULE = 'test/providers/opencodeLauncher.test.ts';
const DEADLINE_MS = 20_000;
const CLEANUP_MS = 4_000;
const MAX_OUTPUT = 1024 * 1024;
const PHASES = new Set([
  'setup-start',
  'setup-end',
  'launch-call',
  'launch-return',
  'ready',
  'fetch-start',
  'headers',
  'body-start',
  'body-end',
  'close-start',
  'close-end',
]);

function exists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

function terminal(child: ChildProcess): Promise<void> {
  return new Promise((resolve) => {
    child.once('close', () => resolve());
    child.once('error', () => {
      if (!child.pid) {
        resolve();
      }
    });
  });
}

async function bounded(promise: Promise<unknown>, milliseconds: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then(() => true),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), milliseconds);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function cleanOwnedTree(
  child: ChildProcess,
  closed: Promise<void>,
  completed: boolean,
  identities: number[],
): Promise<{ confirmed: boolean; unconfirmedUtility?: number }> {
  let diagnostic: ChildProcess | undefined;
  let diagnosticTerminal = true;
  let cleanupConfirmed = completed;
  const groupPresent = () => process.platform !== 'win32' && child.pid && exists(-child.pid);
  if (!completed || identities.some(exists) || groupPresent()) {
    const cleanupStarted = Date.now();
    cleanupConfirmed = false;
    try {
      if (process.platform === 'win32') {
        // A recorded leaf PID may have been reused. Only the still-owned root
        // handle authorizes tree termination; receipt PIDs are absence checks.
        if (child.exitCode === null && child.signalCode === null && child.pid) {
          const root = process.env.SystemRoot;
          if (root && /^[a-z]:[\\/]/i.test(root) && !root.includes('\0')) {
            const system = path.win32.join(root, 'System32');
            const utility = spawn(
              path.win32.join(system, 'taskkill.exe'),
              ['/PID', String(child.pid), '/T', '/F'],
              {
                cwd: system,
                env: { SystemRoot: root, WINDIR: root, PATH: system },
                windowsHide: true,
                stdio: 'ignore',
              },
            );
            diagnostic = utility;
            diagnosticTerminal = false;
            const utilityClosed = terminal(utility);
            utility.on('error', () => {});
            if (await bounded(utilityClosed, 1000)) {
              diagnosticTerminal = true;
              cleanupConfirmed = utility.exitCode === 0;
            } else {
              utility.kill('SIGKILL');
              diagnosticTerminal = await bounded(utilityClosed, 500);
              // Terminating taskkill is not proof that it terminated the tree.
            }
          } else {
            child.kill('SIGKILL');
          }
        }
      } else if (child.pid) {
        // An extant isolated process group retains its identity even after its
        // leader exits; never signal an arbitrary recorded descendant PID.
        try {
          process.kill(-child.pid, 'SIGKILL');
          cleanupConfirmed = true;
        } catch (error) {
          cleanupConfirmed = (error as NodeJS.ErrnoException).code === 'ESRCH';
        }
      }
    } catch {
      cleanupConfirmed = false;
      // A failed cleanup must still produce a bounded diagnostic receipt.
    }
    const rootClosed = await bounded(
      closed,
      Math.max(1, CLEANUP_MS - (Date.now() - cleanupStarted)),
    );
    while (
      Date.now() - cleanupStarted < CLEANUP_MS &&
      (identities.some(exists) || groupPresent())
    ) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    cleanupConfirmed &&= rootClosed && !groupPresent();
  }
  return {
    confirmed: cleanupConfirmed,
    unconfirmedUtility: diagnosticTerminal ? undefined : diagnostic?.pid,
  };
}

/**
 * Supplemental snapshot of current ancestry, not an exhaustive history across
 * exited unknown intermediates. Receipt PIDs never authorize signals.
 */
async function reconcileWindowsTree(
  owned: number[],
): Promise<{ confirmed: boolean; remaining: number[] }> {
  const root = process.env.SystemRoot;
  if (!root || !/^[a-z]:[\\/]/i.test(root) || root.includes('\0')) {
    return { confirmed: false, remaining: [] };
  }
  const system = path.win32.join(root, 'System32');
  const script =
    "$ErrorActionPreference='Stop'; @(Get-CimInstance Win32_Process -ErrorAction Stop | ForEach-Object { [pscustomobject]@{ pid=[int]$_.ProcessId; parent=[int]$_.ParentProcessId; created=$(if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString('o') } else { $null }) } }) | ConvertTo-Json -Compress";
  let utility: ChildProcess | undefined;
  try {
    utility = spawn(
      path.win32.join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script],
      {
        cwd: system,
        env: { SystemRoot: root, WINDIR: root, PATH: system },
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    const closed = terminal(utility);
    utility.on('error', () => {});
    let output = '';
    let bytes = 0;
    utility.stdout!.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes <= MAX_OUTPUT) {
        output += chunk.toString('utf8');
      }
    });
    utility.stderr!.resume();
    if (!(await bounded(closed, 2000))) {
      utility.kill('SIGKILL');
      const stopped = await bounded(closed, 250);
      return { confirmed: false, remaining: !stopped && utility.pid ? [utility.pid] : [] };
    }
    if (utility.exitCode !== 0 || bytes > MAX_OUTPUT) {
      return { confirmed: false, remaining: [] };
    }
    const rows: unknown = JSON.parse(output.replace(/^\uFEFF/, ''));
    if (
      !Array.isArray(rows) ||
      !rows.every(
        (row) =>
          row &&
          Number.isSafeInteger(row.pid) &&
          row.pid >= 0 &&
          Number.isSafeInteger(row.parent) &&
          row.parent >= 0 &&
          (row.created === null ||
            (typeof row.created === 'string' && Number.isFinite(Date.parse(row.created)))),
      )
    ) {
      return { confirmed: false, remaining: [] };
    }
    // The querying process must appear; empty/partial/error output cannot prove absence.
    if (!rows.some((row) => row.pid === process.pid)) {
      return { confirmed: false, remaining: [] };
    }
    const descendants = new Set(owned);
    let changed = true;
    while (changed) {
      changed = false;
      for (const row of rows) {
        if (descendants.has(row.parent) && !descendants.has(row.pid)) {
          descendants.add(row.pid);
          changed = true;
        }
      }
    }
    const remaining = rows.filter((row) => descendants.has(row.pid)).map((row) => row.pid);
    return { confirmed: remaining.length === 0, remaining };
  } catch {
    try {
      utility?.kill('SIGKILL');
    } catch {
      /* Keep cleanup uncertain. */
    }
    return {
      confirmed: false,
      remaining: utility?.pid && exists(utility.pid) ? [utility.pid] : [],
    };
  }
}

/** This owns an entire targeted Vitest invocation, outside its potentially blocked worker. */
export async function superviseNoisyOpenCode(
  directory: string,
  seed: number,
  report: (summary: string) => Promise<unknown>,
): Promise<void> {
  const require = createRequire(import.meta.url);
  const cli = path.join(path.dirname(require.resolve('vitest/package.json')), 'vitest.mjs');
  const child = spawn(
    process.execPath,
    [
      cli,
      'run',
      MODULE,
      '--config',
      'vitest.config.ts',
      '--maxWorkers=1',
      `--sequence.seed=${seed}`,
      '--testNamePattern',
      `^${CASE}$`,
    ],
    {
      cwd: process.cwd(),
      detached: process.platform !== 'win32',
      env: {
        ...process.env,
        OPENCODE_LAUNCHER_CHILD: '1',
        OPENCODE_LAUNCHER_RECORD: directory,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  const closed = terminal(child);
  let spawnFailed = false;
  child.once('error', () => {
    spawnFailed = true;
  });
  let selectedPassed = false;
  let lastPhase = 'starting';
  let outputBytes = 0;
  let excessiveOutput = false;
  let line = '';
  const phases = new Set<string>();
  // Never retain arbitrary child output, which may contain environment diagnostics.
  child.stdout?.on('data', (chunk: Buffer) => {
    outputBytes += chunk.length;
    excessiveOutput ||= outputBytes > MAX_OUTPUT;
    line += chunk.toString('utf8');
    let newline: number;
    while ((newline = line.indexOf('\n')) !== -1) {
      const current = line.slice(0, newline);
      line = line.slice(newline + 1);
      if (current.length > 8192 || !current.startsWith('{')) {
        continue;
      }
      try {
        const event = JSON.parse(current);
        if (event.module !== MODULE || event.test !== CASE) {
          continue;
        }
        if (PHASES.has(event.opencodeLauncher)) {
          lastPhase = event.opencodeLauncher;
          phases.add(lastPhase);
        }
        if (event.opencodeLauncher === 'test-result' && event.state === 'passed') {
          selectedPassed = true;
        }
      } catch {
        // Only our small, exact protocol records are relevant.
      }
    }
    if (line.length > 8192) {
      line = '';
    }
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    outputBytes += chunk.length;
    excessiveOutput ||= outputBytes > MAX_OUTPUT;
  });

  const completed = await bounded(closed, DEADLINE_MS);
  const identities: number[] = [];
  for (const file of ['worker.pid', 'launcher.pid', 'fixture.pid']) {
    try {
      const pid = Number(fs.readFileSync(path.join(directory, file), 'utf8'));
      if (Number.isSafeInteger(pid) && pid > 0 && pid !== process.pid) {
        identities.push(pid);
      }
    } catch {
      // A missing identity never supplies successful execution/cleanup proof.
    }
  }
  const cleanup = await cleanOwnedTree(child, closed, completed, identities);
  let cleanupConfirmed = cleanup.confirmed && cleanup.unconfirmedUtility === undefined;
  const remaining = identities.filter(exists);
  if (cleanup.unconfirmedUtility) {
    remaining.push(cleanup.unconfirmedUtility);
  }
  const ancestry =
    process.platform === 'win32'
      ? await reconcileWindowsTree([...(child.pid ? [child.pid] : []), ...identities])
      : { confirmed: true, remaining: [] };
  remaining.push(...ancestry.remaining.filter((pid) => !remaining.includes(pid)));
  cleanupConfirmed &&= ancestry.confirmed && identities.length === 3 && remaining.length === 0;
  let stdoutBytes: number | undefined;
  let stderrBytes: number | undefined;
  try {
    const bytes = JSON.parse(fs.readFileSync(path.join(directory, 'probe.json'), 'utf8'));
    stdoutBytes = bytes.stdout;
    stderrBytes = bytes.stderr;
  } catch {
    // Missing or malformed byte proof cannot pass.
  }
  const summary = {
    runtime: process.version,
    platform: process.platform,
    seed,
    rootPid: child.pid,
    identities,
    completed,
    cleanupConfirmed,
    windowsSnapshotConfirmed: process.platform === 'win32' ? ancestry.confirmed : undefined,
    unconfirmedUtility: cleanup.unconfirmedUtility,
    remaining,
    selectedPassed,
    stdoutBytes,
    stderrBytes,
    phases: [...phases],
    lastPhase,
    exitCode: child.exitCode,
    signalCode: child.signalCode,
    outputBytes,
    excessiveOutput,
    spawnFailed,
  };
  fs.writeFileSync(path.join(directory, 'supervisor.json'), JSON.stringify(summary));
  await report(
    JSON.stringify({
      ...summary,
      remaining: remaining.slice(0, 16),
      remainingCount: remaining.length,
    }),
  );
  if (
    !completed ||
    !cleanupConfirmed ||
    spawnFailed ||
    excessiveOutput ||
    child.exitCode !== 0 ||
    !selectedPassed ||
    stdoutBytes !== 4194304 ||
    stderrBytes !== 4194304 ||
    !phases.has('body-end') ||
    !phases.has('close-end')
  ) {
    throw new Error(
      `OpenCode noisy scenario failed: completed=${completed}, cleanup=${cleanupConfirmed}, selectedPassed=${selectedPassed}, phase=${lastPhase}, exit=${child.exitCode}`,
    );
  }
}
