import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { configDefaults } from 'vitest/config';
import OpenCodeLauncherReporter from '../../scripts/opencodeLauncherReporter';
import config from '../../vitest.config';
import type { TestCase, TestModule, Vitest } from 'vitest/node';

let lines: string[];
let close: () => void;
let cancel: () => void;
let reporter: OpenCodeLauncherReporter;

const moduleFixture = (relativeModuleId = 'test/providers/opencodeLauncher.test.ts'): TestModule =>
  ({ type: 'module', relativeModuleId }) as TestModule;

const caseFixture = (module: TestModule, fullName = 'fixture case'): TestCase =>
  ({ type: 'test', module, fullName, result: () => ({ state: 'passed' }) }) as TestCase;

beforeEach(() => {
  vi.useFakeTimers();
  lines = [];
  reporter = new OpenCodeLauncherReporter();
  reporter.onInit({
    logger: { log: (line: string) => lines.push(line) },
    onClose: (callback: () => void) => {
      close = callback;
    },
    onCancel: (callback: () => void) => {
      cancel = callback;
    },
  } as unknown as Vitest);
  reporter.onTestRunStart();
});

afterEach(() => {
  reporter.onTestRunEnd();
  vi.restoreAllMocks().useRealTimers();
});

describe('OpenCode launcher phase diagnostics', () => {
  it('retains every environment-selected default reporter', () => {
    const reporters = config.test?.reporters;
    expect(Array.isArray(reporters)).toBe(true);
    expect(
      Array.isArray(reporters) ? reporters.slice(0, configDefaults.reporters.length) : reporters,
    ).toEqual(configDefaults.reporters);
  });

  it('ignores unrelated modules without adding a timer or output', () => {
    const module = moduleFixture('test/providers/other.test.ts');
    reporter.onTestModuleQueued(module);
    reporter.onTestCaseReady(caseFixture(module));
    reporter.onHookStart({ name: 'beforeAll', entity: module });
    reporter.onTestModuleEnd(module);
    expect(lines).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('records import, test and hook phases with escaped names and no task payload', () => {
    const module = moduleFixture('test\\providers\\opencodeLauncher.test.ts');
    const details = { meta: 'PRIVATE_PAYLOAD' };
    const test = Object.assign(caseFixture(module, 'case\nforged line'), details);
    reporter.onTestModuleQueued(module);
    reporter.onTestModuleCollected(module);
    reporter.onTestModuleStart(module);
    reporter.onTestCaseReady(test);
    reporter.onHookStart({ name: 'beforeEach', entity: test });
    reporter.onHookEnd({ name: 'beforeEach', entity: test });
    reporter.onTestCaseResult(test);
    reporter.onTestModuleEnd(module);
    expect(lines.map((line) => JSON.parse(line).opencodeLauncher)).toEqual(
      [
        ['queued', 'collected'],
        ['started', 'test-ready'],
        ['beforeEach-start', 'beforeEach-end'],
        ['test-result', 'finished'],
      ].flat(),
    );
    expect(lines.every((line) => !line.includes('\n'))).toBe(true);
    expect(lines.join('')).not.toContain('PRIVATE_PAYLOAD');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ignores phase annotations and records the actual case result', () => {
    const test = caseFixture(moduleFixture());
    reporter.onTestCaseAnnotate(test, { type: 'notice', message: 'ready' });
    const type = 'opencode-launcher-phase';
    reporter.onTestCaseAnnotate(test, { type, message: 'PRIVATE_PAYLOAD' });
    expect(lines).toEqual([]);
    reporter.onTestCaseAnnotate(test, { type: 'opencode-launcher-phase', message: 'ready' });
    reporter.onTestCaseResult(test);
    const properties = { opencodeLauncher: 'test-result', state: 'passed' };
    expect(lines.map((line) => JSON.parse(line))).toEqual([expect.objectContaining(properties)]);
    expect(lines.join('')).not.toContain('PRIVATE_PAYLOAD');
  });

  it('retains sanitized supervisor terminal evidence without arbitrary payloads', () => {
    const test = caseFixture(moduleFixture());
    reporter.onTestCaseAnnotate(test, {
      type: 'opencode-launcher-supervisor',
      message: JSON.stringify({
        completed: false,
        cleanupConfirmed: false,
        selectedPassed: false,
        phases: ['ready', 'PRIVATE_PAYLOAD'],
        rootPid: 123,
        identities: [1, 2, 3, 'PRIVATE_PAYLOAD'],
        remaining: [1, 2, 3, 4, 5],
        remainingCount: 25,
        exitCode: null,
        outputBytes: 4096,
        secret: 'PRIVATE_PAYLOAD',
      }),
    });
    expect(JSON.parse(lines[0])).toMatchObject({
      opencodeLauncher: 'supervisor',
      completed: false,
      cleanupConfirmed: false,
      phases: ['ready'],
      identities: [1, 2, 3],
      remaining: [1, 2, 3, 4, 5],
      remainingCount: 25,
      outputBytes: 4096,
    });
    expect(lines[0]).not.toContain('PRIVATE_PAYLOAD');
  });

  it('reports bounded worker journals and query reasons without arbitrary content', () => {
    const firstEntry = { stage: 'ready', elapsedMs: 12, secret: 'PRIVATE_PAYLOAD' };
    const entries = [firstEntry, { stage: 'PRIVATE_PAYLOAD', elapsedMs: 13 }];
    reporter.onTestCaseAnnotate(caseFixture(moduleFixture()), {
      type: 'opencode-launcher-supervisor',
      message: JSON.stringify({
        completed: true,
        cleanupConfirmed: true,
        selectedPassed: true,
        workerJournal: { status: 'available', entries },
        windowsSnapshot: {
          status: 'timeout',
          elapsedMs: 2001,
          utilityPid: 123,
          utilityTerminal: true,
          error: 'PRIVATE_PAYLOAD',
        },
        atDeadline: { elapsedMs: 100, terminal: true, exitCode: 0, secret: 'PRIVATE_PAYLOAD' },
        stdoutBytes: 4194304,
        stderrBytes: 4194304,
        fixtureClosed: true,
      }),
    });
    expect(JSON.parse(lines[0])).toMatchObject({
      workerJournal: { entries: [{ stage: 'ready', elapsedMs: 12 }] },
      windowsSnapshot: { status: 'timeout', utilityTerminal: true, elapsedMs: 2001 },
      atDeadline: { elapsedMs: 100, terminal: true, exitCode: 0 },
      stdoutBytes: 4194304,
      stderrBytes: 4194304,
      fixtureClosed: true,
    });
    expect(lines[0]).not.toContain('PRIVATE_PAYLOAD');
  });

  it('keeps an unreferenced heartbeat for the remaining module and never resets its budget', async () => {
    const interval = vi.spyOn(globalThis, 'setInterval');
    const first = moduleFixture();
    const second = moduleFixture('test/providers/opencodeLauncher.windows.test.ts');
    reporter.onTestModuleQueued(first);
    reporter.onTestModuleQueued(second);
    expect(interval.mock.results[0].value.hasRef()).toBe(false);
    reporter.onTestModuleEnd(first);
    await vi.advanceTimersByTimeAsync(60_000);
    reporter.onTestCaseReady(caseFixture(second));
    await vi.advanceTimersByTimeAsync(70_000);
    const values = lines.map((line) => JSON.parse(line));
    const beats = values.filter((line) => line.opencodeLauncher === 'heartbeat');
    expect(beats).toHaveLength(12);
    expect(beats[0].pending).toEqual([
      expect.objectContaining({ module: second.relativeModuleId, phase: 'queued' }),
    ]);
    const received = beats.at(-1);
    const phase = 'test-ready';
    expect(received).toMatchObject({ capped: true, pending: [expect.objectContaining({ phase })] });
    reporter.onHookStart({ name: 'afterEach', entity: caseFixture(second) });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(vi.getTimerCount()).toBe(0);
    const actual = lines.filter((line) => JSON.parse(line).opencodeLauncher === 'heartbeat');
    expect(actual).toHaveLength(12);
  });

  const modeCases = ['run-end', 'close', 'cancel'];
  it.each(modeCases)('clears diagnostics after %s, including late events', async (mode) => {
    const module = moduleFixture();
    reporter.onTestModuleQueued(module);
    if (mode === 'close') {
      close();
    } else if (mode === 'cancel') {
      cancel();
    } else {
      reporter.onTestRunEnd();
    }
    const count = lines.length;
    reporter.onTestCaseReady(caseFixture(module));
    await vi.advanceTimersByTimeAsync(20_000);
    expect(lines).toHaveLength(count);
    expect(vi.getTimerCount()).toBe(0);
  });
});
