import type { ReportedHookContext, Reporter, TestCase, TestModule, Vitest } from 'vitest/node';

const LAUNCHER_MODULE = /^test\/providers\/opencodeLauncher(?:\.windows)?\.test\.ts$/;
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
const JOURNAL_STAGES = new Set([
  ...[...PHASES].flatMap((phase) => [`${phase}:annotation-enter`, `${phase}:annotation-return`]),
  ...['fetch', 'body', 'close'].flatMap((phase) => [
    `${phase}:call-enter`,
    `${phase}:call-return`,
    `${phase}:resolved`,
  ]),
]);
const SNAPSHOT_STATUSES = new Set([
  'invalid-system-root',
  'spawn-error',
  'command-error',
  'output-limit',
  'invalid-output',
  'incomplete-output',
  'timeout',
  'stop-error',
  'operation-error',
  'observed-processes',
  'observed-absence',
]);

function safeInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined;
}

function journalEvidence(value: unknown) {
  if (!value || typeof value !== 'object') {
    return undefined;
  }
  const journal = value as Record<string, unknown>;
  return {
    status:
      typeof journal.status === 'string' &&
      ['available', 'unavailable', 'invalid', 'oversized'].includes(journal.status)
        ? journal.status
        : undefined,
    entries: Array.isArray(journal.entries)
      ? journal.entries
          .slice(0, 64)
          .filter(
            (entry) =>
              entry &&
              typeof entry.stage === 'string' &&
              JOURNAL_STAGES.has(entry.stage) &&
              Number.isSafeInteger(entry.elapsedMs) &&
              entry.elapsedMs >= 0,
          )
          .map(({ stage, elapsedMs }) => ({ stage, elapsedMs }))
      : [],
  };
}

function snapshotEvidence(value: unknown) {
  if (!value || typeof value !== 'object') {
    return undefined;
  }
  const snapshot = value as Record<string, unknown>;
  return {
    status:
      typeof snapshot.status === 'string' && SNAPSHOT_STATUSES.has(snapshot.status)
        ? snapshot.status
        : undefined,
    elapsedMs: safeInteger(snapshot.elapsedMs),
    exitCode: safeInteger(snapshot.exitCode) ?? null,
    utilityPid: safeInteger(snapshot.utilityPid),
    utilityTerminal: snapshot.utilityTerminal === true,
  };
}

const HEARTBEAT_MS = 10_000;
const MAX_HEARTBEATS = 12;

/** Parent-side phase evidence for the incomplete Windows launcher-suite runs. */
export default class OpenCodeLauncherReporter implements Reporter {
  private pending = new Map<string, { phase: string; test?: string; since: number }>();
  private heartbeat?: ReturnType<typeof setInterval>;
  private heartbeats = 0;
  private ended = false;
  private write: (line: string) => void = () => {};

  onInit(vitest: Vitest): void {
    this.write = (line) => vitest.logger.log(line);
    vitest.onClose(() => this.finish());
    vitest.onCancel(() => this.finish());
  }

  onTestRunStart(): void {
    this.stop();
    this.heartbeats = 0;
    this.ended = false;
  }

  private stop(): void {
    clearInterval(this.heartbeat);
    this.heartbeat = undefined;
    this.pending.clear();
  }

  private finish(): void {
    this.ended = true;
    this.stop();
  }

  private record(module: TestModule, phase: string, test?: string, state?: string): void {
    const name = module.relativeModuleId.replaceAll('\\', '/');
    if (this.ended || !LAUNCHER_MODULE.test(name)) {
      return;
    }
    this.pending.set(name, { phase, test, since: Date.now() });
    this.write(
      JSON.stringify({ opencodeLauncher: phase, module: name, test, state, at: Date.now() }),
    );
    if (!this.heartbeat && this.heartbeats < MAX_HEARTBEATS) {
      this.heartbeat = setInterval(() => {
        this.heartbeats++;
        const at = Date.now();
        this.write(
          JSON.stringify({
            opencodeLauncher: 'heartbeat',
            at,
            pending: [...this.pending].map(([module, state]) => ({
              module,
              phase: state.phase,
              test: state.test,
              elapsedMs: at - state.since,
            })),
            capped: this.heartbeats === MAX_HEARTBEATS,
          }),
        );
        if (this.heartbeats === MAX_HEARTBEATS) {
          clearInterval(this.heartbeat);
          this.heartbeat = undefined;
        }
      }, HEARTBEAT_MS);
      this.heartbeat.unref();
    }
  }

  onTestModuleQueued(module: TestModule): void {
    this.record(module, 'queued');
  }

  onTestModuleCollected(module: TestModule): void {
    this.record(module, 'collected');
  }

  onTestModuleStart(module: TestModule): void {
    this.record(module, 'started');
  }

  onTestCaseReady(test: TestCase): void {
    this.record(test.module, 'test-ready', test.fullName);
  }

  onTestCaseResult(test: TestCase): void {
    this.record(test.module, 'test-result', test.fullName, test.result().state);
  }

  onTestCaseAnnotate(
    test: TestCase,
    annotation: Parameters<NonNullable<Reporter['onTestCaseAnnotate']>>[1],
  ): void {
    if (annotation.type === 'opencode-launcher-phase' && PHASES.has(annotation.message)) {
      this.record(test.module, annotation.message, test.fullName);
    }
    if (annotation.type === 'opencode-launcher-supervisor' && annotation.message.length < 8192) {
      const module = test.module.relativeModuleId.replaceAll('\\', '/');
      if (this.ended || !LAUNCHER_MODULE.test(module)) {
        return;
      }
      try {
        const summary = JSON.parse(annotation.message);
        this.write(
          JSON.stringify({
            opencodeLauncher: 'supervisor',
            module,
            test: test.fullName,
            at: Date.now(),
            completed: summary.completed === true,
            cleanupConfirmed: summary.cleanupConfirmed === true,
            windowsSnapshotConfirmed:
              typeof summary.windowsSnapshotConfirmed === 'boolean'
                ? summary.windowsSnapshotConfirmed
                : undefined,
            windowsSnapshot: snapshotEvidence(summary.windowsSnapshot),
            workerJournal: journalEvidence(summary.workerJournal),
            atDeadline: summary.atDeadline && {
              elapsedMs: safeInteger(summary.atDeadline.elapsedMs),
              terminal: summary.atDeadline.terminal === true,
              exitCode: safeInteger(summary.atDeadline.exitCode) ?? null,
            },
            stdoutBytes: safeInteger(summary.stdoutBytes),
            stderrBytes: safeInteger(summary.stderrBytes),
            unconfirmedUtility: safeInteger(summary.unconfirmedUtility),
            selectedPassed: summary.selectedPassed === true,
            phases: Array.isArray(summary.phases)
              ? summary.phases.filter(
                  (phase: unknown) => typeof phase === 'string' && PHASES.has(phase),
                )
              : [],
            rootPid: safeInteger(summary.rootPid),
            identities: Array.isArray(summary.identities)
              ? summary.identities.filter(Number.isSafeInteger).slice(0, 3)
              : [],
            remaining: Array.isArray(summary.remaining)
              ? summary.remaining.filter(Number.isSafeInteger).slice(0, 16)
              : [],
            remainingCount: Number.isSafeInteger(summary.remainingCount)
              ? summary.remainingCount
              : Array.isArray(summary.remaining)
                ? summary.remaining.length
                : 0,
            exitCode: safeInteger(summary.exitCode) ?? null,
            outputBytes: safeInteger(summary.outputBytes),
          }),
        );
      } catch {
        // Ignore malformed annotations rather than echo their contents.
      }
    }
  }

  onHookStart(hook: ReportedHookContext): void {
    const entity = hook.entity;
    this.record(
      entity.type === 'module' ? entity : entity.module,
      `${hook.name}-start`,
      entity.type === 'module' ? undefined : entity.fullName,
    );
  }

  onHookEnd(hook: ReportedHookContext): void {
    const entity = hook.entity;
    this.record(
      entity.type === 'module' ? entity : entity.module,
      `${hook.name}-end`,
      entity.type === 'module' ? undefined : entity.fullName,
    );
  }

  onTestModuleEnd(module: TestModule): void {
    this.record(module, 'finished');
    this.pending.delete(module.relativeModuleId.replaceAll('\\', '/'));
    if (!this.pending.size) {
      this.stop();
    }
  }

  onTestRunEnd(): void {
    this.finish();
  }
}
