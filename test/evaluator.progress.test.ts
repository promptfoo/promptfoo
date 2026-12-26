import { PassThrough } from 'node:stream';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as env from '../src/envars';
import { evaluate, ProgressBarManager } from '../src/evaluator';
import { globalLogCallback, setLogCallback } from '../src/logger';
import Eval from '../src/models/eval';
import { createPromptMetrics } from './factories/eval';
import { createMockProvider } from './factories/provider';

import type { RunEvalOptions } from '../src/types/index';

let terminal: PassThrough;
let manager: ProgressBarManager;
let original: typeof globalLogCallback;
const read = () => terminal.read(terminal.readableLength)?.toString() ?? '';

function row(label?: string): RunEvalOptions {
  return {
    testIdx: 0,
    promptIdx: 0,
    repeatIndex: 0,
    delay: 0,
    isRedteam: false,
    prompt: { label: 'first', raw: 'first\nline later' },
    provider: createMockProvider({ id: 'service', label }),
    test: { vars: { city: 'Paris' } },
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  terminal = new PassThrough();
  const stderr = Object.assign(terminal, { isTTY: true, columns: 200, fd: 2 });
  vi.spyOn(process, 'stderr', 'get').mockReturnValue(stderr as unknown as typeof process.stderr);
  original = globalLogCallback;
  manager = new ProgressBarManager(false);
});

afterEach(() => {
  manager.removeLogInterceptor();
  manager.stop();
  setLogCallback(original);
  terminal.destroy();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('renders evaluated and comparison counts, target, errors and truncated input on the terminal', async () => {
  const entry = row('named');
  await manager.initialize([entry, entry], 1, 1);
  const start = read();
  expect(start).toContain('0/3');
  expect(start).toContain('\x1b[?25l');
  manager.updateTotalCount(1);
  manager.updateTotalCount(-2);
  manager.updateProgress(0, entry, 'serial', createPromptMetrics({ testErrorCount: 2 }));
  vi.advanceTimersByTime(150);
  expect(read()).toMatch(/25% \| 1\/4 \(errors: 2\).*named "first line".*Paris/);
  manager.updateProgress(1, row());
  vi.advanceTimersByTime(150);
  expect(read()).toContain('2/4 | service');
  manager.updateComparisonProgress('first\nline later');
  vi.advanceTimersByTime(150);
  expect(read()).toContain('3/4 | Grading "first line"');
  manager.complete();
  manager.stop();
  const end = read();
  expect(end).toContain('100% | 4/4');
  expect(end).toContain('\x1b[?25h');
});

it('clears the line during a burst of logs and restores the updated bar after the logs', async () => {
  const listener = vi.fn();
  setLogCallback(listener);
  const entry = row();
  await manager.initialize([entry, entry], 1, 0);
  read();
  manager.installLogInterceptor();
  manager.installLogInterceptor();
  manager.updateProgress(0, entry);
  globalLogCallback?.('offline');
  globalLogCallback?.('retrying');
  expect(listener.mock.calls).toEqual([['offline'], ['retrying']]);
  expect(read()).toContain('\x1b[2K');
  vi.advanceTimersByTime(1);
  expect(read().match(/1\/2/g)).toEqual(['1/2']);
  manager.updateProgress(1, entry);
  globalLogCallback?.('done');
  manager.removeLogInterceptor();
  read();
  expect(globalLogCallback).toBe(listener);
  vi.advanceTimersByTime(1);
  expect(read()).toBe('');
});

it('leaves the log callback with its newer owner', async () => {
  await manager.initialize([row()], 1, 0);
  manager.installLogInterceptor();
  const listener = vi.fn();
  setLogCallback(listener);
  manager.removeLogInterceptor();
  expect(globalLogCallback).toBe(listener);
});

it('keeps the terminal and callbacks available to the web UI', async () => {
  manager = new ProgressBarManager(true);
  await manager.initialize([row()], 1, 0);
  manager.installLogInterceptor();
  manager.updateProgress(0, row());
  manager.stop();
  expect(read()).toBe('');
  expect(globalLogCallback).toBe(original);
});

it('restores the terminal log callback when a target stops the run', async () => {
  vi.useRealTimers();
  vi.spyOn(env, 'isCI').mockReturnValue(false);
  const listener = vi.fn();
  setLogCallback(listener);
  const provider = createMockProvider({
    callApi: async () => {
      expect(globalLogCallback).not.toBe(listener);
      return { output: 'denied', metadata: { http: { status: 403, statusText: 'Forbidden' } } };
    },
  });
  const suite = { providers: [provider], prompts: [row().prompt], tests: [{}, {}] };
  await evaluate(suite, new Eval({}), { showProgressBar: true, maxConcurrency: 1 });
  expect(provider.callApi).toHaveBeenCalledOnce();
  expect(globalLogCallback).toBe(listener);
});
