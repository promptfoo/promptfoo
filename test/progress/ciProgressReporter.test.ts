import { afterEach, expect, it, vi } from 'vitest';
import { evaluate } from '../../src/evaluator';
import logger from '../../src/logger';
import Eval from '../../src/models/eval';
import { CIProgressReporter } from '../../src/progress/ciProgressReporter';
import { createMockProvider } from '../factories/provider';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function capture(actions = false) {
  vi.stubEnv('GITHUB_ACTIONS', actions ? 'true' : undefined);
  const info = vi.spyOn(logger, 'info');
  const workflow = vi.spyOn(console, 'log').mockImplementation(() => {});
  return { info, workflow };
}

it('reports evaluated and comparison rows to GitHub Actions', async () => {
  const { info, workflow } = capture(true);
  await evaluate(
    {
      providers: [createMockProvider()],
      prompts: [
        { raw: 'a', label: 'a' },
        { raw: 'b', label: 'b' },
      ],
      tests: [{ assert: [{ type: 'contains', value: 'output' }, { type: 'max-score' }] }],
    },
    new Eval({}),
    {},
  );
  expect(info).toHaveBeenCalledWith(expect.stringContaining('Starting 2 test cases'));
  expect(workflow).toHaveBeenCalledWith(
    expect.stringContaining('::notice::Evaluation completed: 3/3'),
  );
});

it('reports milestones once as evaluations progress, even after delayed and repeated updates', () => {
  const { workflow } = capture(true);
  const reporter = new CIProgressReporter(100);
  reporter.update(25);
  reporter.update(25);
  reporter.updateTotalTests(200);
  for (const count of [50, 100, 52, 150, 200]) {
    reporter.update(count);
  }
  expect(workflow.mock.calls.map(([s]) => s)).toEqual([
    '::notice::Evaluation 25% complete',
    '::notice::Evaluation 50% complete',
    '::notice::Evaluation 75% complete',
  ]);
});

it.each([
  { total: 7, expected: [28, 57, 85] },
  { total: 30, expected: [26, 50, 76] },
  { total: 100, expected: [25, 50, 75] },
])(
  'reports each milestone when $total tests step over the exact percentage',
  ({ total, expected }) => {
    const { workflow } = capture(true);
    const reporter = new CIProgressReporter(total);
    for (let completed = 1; completed <= total; completed++) {
      reporter.update(completed);
    }
    expect(workflow.mock.calls.map(([s]) => s)).toEqual(
      expected.map((percentage) => `::notice::Evaluation ${percentage}% complete`),
    );
  },
);

it('reports one milestone when concurrent tests finish together and none at 100%', () => {
  const { workflow } = capture(true);
  const reporter = new CIProgressReporter(100);
  reporter.update(60);
  reporter.update(61);
  reporter.update(100);
  expect(workflow.mock.calls.map(([s]) => s)).toEqual(['::notice::Evaluation 60% complete']);
});

it('ignores a delayed lower milestone after a higher update', () => {
  const { info, workflow } = capture();
  const reporter = new CIProgressReporter(100);
  reporter.update(50);
  reporter.update(25);
  expect(info).toHaveBeenCalledWith(expect.stringContaining('50% complete (50/100)'));
  expect(info).not.toHaveBeenCalledWith(expect.stringContaining('25% complete'));
  expect(workflow).not.toHaveBeenCalled();
});

it('reports progress periodically while work remains and releases the timer after a restart', () => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  const { info } = capture();
  const reporter = new CIProgressReporter(20);
  reporter.start();
  reporter.start();
  const periodic = () =>
    info.mock.calls.map(([s]) => String(s)).filter((s) => s.includes('Completed'));
  vi.advanceTimersByTime(30_000);
  expect(periodic()).toEqual([]);
  reporter.update(4);
  vi.advanceTimersByTime(30_000);
  expect(periodic()).toEqual([expect.stringContaining('Completed 4/20 tests (20%)')]);
  expect(info).toHaveBeenCalledWith(expect.stringContaining('~4 tests/minute, ETA: 4 minutes'));
  reporter.update(20);
  vi.advanceTimersByTime(30_000);
  expect(periodic()).toHaveLength(1);
  reporter.finish();
  expect(info).toHaveBeenCalledWith(expect.stringContaining('20/20 tests in 1m 30s'));
  expect(vi.getTimerCount()).toBe(0);
});

it.each([
  [100, 2, '~60 tests/minute, ETA: 0 minutes'],
  [60_000, 2000, 'ETA: >24 hours'],
  [660_000, 2, 'ETA: calculating...'],
])('bounds the reported rate and ETA at %d ms for %d tests', (ms, total, display) => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  const { info } = capture();
  const reporter = new CIProgressReporter(total, ms);
  reporter.start();
  reporter.update(1);
  vi.advanceTimersByTime(ms);
  expect(info).toHaveBeenCalledWith(expect.stringContaining(display));
  reporter.finish();
});

it('emits safe workflow annotations for failures and throttles both channels for five seconds', () => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  const { workflow } = capture(true);
  const errors = vi.spyOn(logger, 'error');
  const reporter = new CIProgressReporter(1);
  reporter.error('offline\r\n::warning::oops');
  vi.advanceTimersByTime(4999);
  reporter.error('repeat');
  vi.advanceTimersByTime(1);
  reporter.error('later');
  expect(errors.mock.calls.map(([s]) => s)).toEqual([
    expect.stringContaining('offline\r\n::warning::oops'),
    expect.stringContaining('later'),
  ]);
  expect(workflow.mock.calls).toEqual([['::error::offline  warning oops'], ['::error::later']]);
});
