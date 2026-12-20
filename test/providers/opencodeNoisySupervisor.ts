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

const JOURNAL_LIMIT = 8192;
const JOURNAL_STAGES = new Set([
  ...PHASES,
  ...['fetch', 'body', 'close'].flatMap((phase) => [
    `${phase}:call-enter`,
    `${phase}:call-return`,
    `${phase}:resolved`,
  ]),
]);

export function createNoisyJournal(directory?: string): (stage: string) => void {
  const started = performance.now();
  let entries = 0;
  return (stage) => {
    if (!directory) {
      return;
    }
    if (!JOURNAL_STAGES.has(stage) || entries >= 64) {
      throw new Error('Invalid or excessive OpenCode worker journal entries');
    }
    entries++;
    fs.appendFileSync(
      path.join(directory, 'worker-phases.jsonl'),
      JSON.stringify({
        stage,
        elapsedMs: Math.floor(performance.now() - started),
      }) + '\n',
    );
  };
}

function readNoisyJournal(directory: string): {
  status: 'available' | 'invalid' | 'oversized' | 'unavailable';
  entries: { stage: string; elapsedMs: number }[];
} {
  let fd: number | undefined;
  try {
    fd = fs.openSync(path.join(directory, 'worker-phases.jsonl'), 'r');
    const buffer = Buffer.alloc(JOURNAL_LIMIT + 1);
    const bytes = fs.readSync(fd, buffer);
    if (bytes > JOURNAL_LIMIT) {
      return { status: 'oversized', entries: [] };
    }
    const records = buffer.subarray(0, bytes).toString('utf8').split('\n').filter(Boolean);
    if (records.length > 64) {
      return { status: 'oversized', entries: [] };
    }
    const entries = records.map((line) => JSON.parse(line));
    if (
      !entries.every(
        (entry) =>
          entry &&
          typeof entry.stage === 'string' &&
          JOURNAL_STAGES.has(entry.stage) &&
          Number.isSafeInteger(entry.elapsedMs) &&
          entry.elapsedMs >= 0,
      )
    ) {
      return { status: 'invalid', entries: [] };
    }
    return {
      status: 'available',
      entries: entries.map(({ stage, elapsedMs }) => ({ stage, elapsedMs })),
    };
  } catch {
    return { status: 'unavailable', entries: [] };
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
  }
}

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
function validSnapshotRows(
  rows: unknown,
): rows is Array<{ pid: number; parent: number; created: string | null }> {
  return (
    Array.isArray(rows) &&
    rows.every(
      (row) =>
        row &&
        Number.isSafeInteger(row.pid) &&
        row.pid >= 0 &&
        Number.isSafeInteger(row.parent) &&
        row.parent >= 0 &&
        (row.created === null ||
          (typeof row.created === 'string' && Number.isFinite(Date.parse(row.created)))),
    )
  );
}

type WindowsSnapshotStatus =
  | 'invalid-system-root'
  | 'spawn-error'
  | 'command-error'
  | 'output-limit'
  | 'invalid-output'
  | 'incomplete-output'
  | 'timeout'
  | 'stop-error'
  | 'operation-error'
  | 'observed-processes'
  | 'observed-absence';

function stopWindowsSnapshot(utility: ChildProcess): boolean {
  try {
    return utility.kill('SIGKILL');
  } finally {
    // Cancelled output is discarded. Release our pipe handles so they cannot
    // delay child close after exit; pipe disposal alone never proves exit.
    utility.stdout?.destroy();
    utility.stderr?.destroy();
  }
}

async function reconcileWindowsTree(owned: number[]) {
  const started = Date.now();
  let utility: ChildProcess | undefined;
  let closed: Promise<void> | undefined;
  let utilityTerminal = true;
  let stopAccepted: boolean | null = null;
  let exitAtMs: number | null = null;
  let closeAtMs: number | null = null;
  const outcome = (status: WindowsSnapshotStatus, remaining: number[] = []) => ({
    status,
    elapsedMs: Date.now() - started,
    exitCode: utility?.exitCode ?? null,
    signalCode: utility?.signalCode ?? null,
    stopAccepted,
    exitAtMs,
    closeAtMs,
    stdoutClosed: utility?.stdout?.closed ?? null,
    stderrClosed: utility?.stderr?.closed ?? null,
    utilityPid: utility?.pid,
    utilityTerminal,
    remaining: [...remaining, ...(!utilityTerminal && utility?.pid ? [utility.pid] : [])],
  });
  const root = process.env.SystemRoot;
  if (!root || !/^[a-z]:[\\/]/i.test(root) || root.includes('\0')) {
    return outcome('invalid-system-root');
  }
  const system = path.win32.join(root, 'System32');
  const script =
    "$ErrorActionPreference='Stop'; @(Get-CimInstance Win32_Process -ErrorAction Stop | ForEach-Object { [pscustomobject]@{ pid=[int]$_.ProcessId; parent=[int]$_.ParentProcessId; created=$(if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString('o') } else { $null }) } }) | ConvertTo-Json -Compress";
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
    utilityTerminal = false;
    closed = terminal(utility);
    utility.once('exit', () => {
      exitAtMs = Date.now() - started;
    });
    utility.once('close', () => {
      closeAtMs = Date.now() - started;
    });
    let spawnFailed = false;
    utility.on('error', () => {
      spawnFailed = true;
    });
    let output = '';
    let bytes = 0;
    utility.stdout?.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes <= MAX_OUTPUT) {
        output += chunk.toString('utf8');
      }
    });
    utility.stderr?.resume();
    utilityTerminal = await bounded(closed, 2000);
    if (!utilityTerminal) {
      let stopFailed = false;
      try {
        stopAccepted = stopWindowsSnapshot(utility);
      } catch {
        stopFailed = true;
      }
      utilityTerminal = await bounded(closed, 250);
      return outcome(stopFailed ? 'stop-error' : 'timeout');
    }
    if (spawnFailed) {
      return outcome('spawn-error');
    }
    if (utility.exitCode !== 0) {
      return outcome('command-error');
    }
    if (bytes > MAX_OUTPUT) {
      return outcome('output-limit');
    }
    let rows: unknown;
    try {
      rows = JSON.parse(output.replace(/^\uFEFF/, ''));
    } catch {
      return outcome('invalid-output');
    }
    if (!validSnapshotRows(rows)) {
      return outcome('invalid-output');
    }
    if (!rows.some((row) => row.pid === process.pid)) {
      return outcome('incomplete-output');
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
    return outcome(remaining.length ? 'observed-processes' : 'observed-absence', remaining);
  } catch {
    if (utility && !utilityTerminal) {
      try {
        stopAccepted = stopWindowsSnapshot(utility);
      } catch {
        /* Retain terminal uncertainty. */
      }
      utilityTerminal = closed ? await bounded(closed, 250) : false;
    }
    return outcome('operation-error');
  }
}

/** This owns an entire targeted Vitest invocation, outside its potentially blocked worker. */
export async function superviseNoisyOpenCode(
  directory: string,
  seed: number,
  report: (summary: string) => Promise<unknown>,
): Promise<void> {
  // Reusing a completed or partially journaled attempt would make its evidence ambiguous.
  for (const file of [
    'worker.pid',
    'launcher.pid',
    'fixture.pid',
    'probe.json',
    'scenario-complete.json',
    'worker-phases.jsonl',
    'supervisor.json',
  ]) {
    if (fs.existsSync(path.join(directory, file))) {
      throw new Error('OpenCode noisy scenario requires a fresh attempt directory');
    }
  }
  const started = Date.now();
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
  let outputBytes = 0;
  let excessiveOutput = false;
  let line = '';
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
  const atDeadline = {
    elapsedMs: Date.now() - started,
    terminal: completed,
    exitCode: child.exitCode,
    signalCode: child.signalCode,
  };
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
      : undefined;
  remaining.push(...(ancestry?.remaining ?? []).filter((pid) => !remaining.includes(pid)));
  // Availability of a supplemental query is not part of the controlled success contract.
  // Its live descendants or an unterminated utility still invalidate cleanup.
  cleanupConfirmed &&=
    ancestry?.utilityTerminal !== false && identities.length === 3 && remaining.length === 0;
  let stdoutBytes: number | undefined;
  let stderrBytes: number | undefined;
  try {
    const bytes = JSON.parse(fs.readFileSync(path.join(directory, 'probe.json'), 'utf8'));
    stdoutBytes = bytes.stdout;
    stderrBytes = bytes.stderr;
  } catch {
    // Missing or malformed byte proof cannot pass.
  }
  let fixtureClosed = false;
  try {
    const completion = JSON.parse(
      fs.readFileSync(path.join(directory, 'scenario-complete.json'), 'utf8'),
    );
    fixtureClosed =
      completion !== null &&
      typeof completion === 'object' &&
      !Array.isArray(completion) &&
      completion.fixtureClosed === true;
  } catch {
    // This marker is written only after byte assertions and awaited fixture closure.
  }
  const workerJournal = readNoisyJournal(directory);
  const phases = workerJournal.entries
    .map(({ stage }) => stage)
    .filter((stage) => PHASES.has(stage));
  const lastPhase = workerJournal.entries.at(-1)?.stage ?? 'starting';
  const summary = {
    runtime: process.version,
    platform: process.platform,
    seed,
    rootPid: child.pid,
    identities,
    completed,
    cleanupConfirmed,
    windowsSnapshotConfirmed: ancestry ? ancestry.status === 'observed-absence' : undefined,
    windowsSnapshot: ancestry,
    atDeadline,
    workerJournal,
    unconfirmedUtility: cleanup.unconfirmedUtility,
    remaining,
    selectedPassed,
    fixtureClosed,
    stdoutBytes,
    stderrBytes,
    phases,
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
      windowsSnapshot: ancestry && {
        status: ancestry.status,
        elapsedMs: ancestry.elapsedMs,
        exitCode: ancestry.exitCode,
        signalCode: ancestry.signalCode,
        stopAccepted: ancestry.stopAccepted,
        exitAtMs: ancestry.exitAtMs,
        closeAtMs: ancestry.closeAtMs,
        stdoutClosed: ancestry.stdoutClosed,
        stderrClosed: ancestry.stderrClosed,
        utilityPid: ancestry.utilityPid,
        utilityTerminal: ancestry.utilityTerminal,
      },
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
    !fixtureClosed ||
    stdoutBytes !== 4194304 ||
    stderrBytes !== 4194304 ||
    workerJournal.status !== 'available' ||
    !phases.includes('body-end') ||
    !phases.includes('close-end')
  ) {
    throw new Error(
      `OpenCode noisy scenario failed: completed=${completed}, cleanup=${cleanupConfirmed}, selectedPassed=${selectedPassed}, phase=${lastPhase}, exit=${child.exitCode}`,
    );
  }
}
