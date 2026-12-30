import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runCapture } from '../../../src/commands/online/capture';
import { onlineCommand } from '../../../src/commands/online/index';
import { runOnlineWorker } from '../../../src/commands/online/worker';
import logger from '../../../src/logger';
import telemetry from '../../../src/telemetry';

vi.mock('../../../src/commands/online/capture', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/commands/online/capture')>()),
  runCapture: vi.fn(),
}));
vi.mock('../../../src/commands/online/worker', () => ({ runOnlineWorker: vi.fn() }));
vi.mock('../../../src/logger');
vi.mock('../../../src/telemetry');

let originalExitCode: typeof process.exitCode;
beforeEach(() => {
  vi.resetAllMocks();
  originalExitCode = process.exitCode;
  process.exitCode = undefined;
  vi.stubEnv('PROMPTFOO_ONLINE_GRADING', undefined);
  vi.mocked(runOnlineWorker).mockResolvedValue(0);
});
afterEach(() => {
  process.exitCode = originalExitCode;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
async function run(args: string[]) {
  const program = new Command().exitOverride();
  onlineCommand(program);
  await program.parseAsync(['online', ...args], { from: 'user' });
}

describe('online commands', () => {
  it.each([undefined, '{"type":"agent-turn-complete"}'])(
    'forwards capture arguments %s',
    async (payload) => {
      const args = ['capture', '--agent', 'codex', '--dir', '/private/queue'];
      await run([...args, ...(payload === undefined ? [] : [payload])]);
      expect(runCapture).toHaveBeenCalledWith({ agent: 'codex', dir: '/private/queue', payload });
    },
  );

  it('forwards watch options, marks its judges and removes signal listeners after shutdown', async () => {
    const before = process.listeners('SIGINT');
    const termBefore = process.listeners('SIGTERM');
    vi.mocked(runOnlineWorker).mockImplementation(async ({ signal }) => {
      // Capture ignores the turns of a judge that inherits this.
      expect(process.env.PROMPTFOO_ONLINE_GRADING).toBe('true');
      expect(signal?.aborted).toBe(false);
      const stop = process.listeners('SIGINT').find((listener) => !before.includes(listener));
      expect(stop).toBeDefined();
      stop!('SIGINT');
      expect(signal?.aborted).toBe(true);
      return 0;
    });
    await run([
      'watch',
      '-c',
      'grading.yaml',
      '--dir',
      'queue',
      '--once',
      '--retry-errors',
      '--interval',
      '250',
    ]);
    expect(runOnlineWorker).toHaveBeenCalledWith(
      expect.objectContaining({
        directory: 'queue',
        configPath: 'grading.yaml',
        once: true,
        retryErrors: true,
        interval: 250,
      }),
    );
    expect(telemetry.record).toHaveBeenCalledWith('command_used', { name: 'online watch' });
    expect(process.exitCode).toBeUndefined();
    expect(process.listeners('SIGINT')).toEqual(before);
    expect(process.listeners('SIGTERM')).toEqual(termBefore);
  });

  it.each(['5', '0', '60001', '1.5', 'soon', ''])(
    'explains an unusable --interval %j in one sentence',
    async (interval) => {
      await run(['watch', '-c', 'grading.yaml', '--interval', interval]);
      expect(logger.error).toHaveBeenCalledExactlyOnceWith(
        '--interval must be a whole number of milliseconds from 100 to 60000',
      );
      expect(process.exitCode).toBe(1);
      expect(runOnlineWorker).not.toHaveBeenCalled();
    },
  );

  it('reports a worker failure in one sentence and cleans up signal handlers', async () => {
    const before = process.listeners('SIGINT');
    vi.mocked(runOnlineWorker).mockRejectedValue(new Error('grading.yaml has no assertions'));
    await run(['watch', '-c', 'grading.yaml']);
    expect(logger.error).toHaveBeenCalledExactlyOnceWith(
      'Online eval worker failed: grading.yaml has no assertions',
    );
    expect(process.exitCode).toBe(1);
    expect(process.listeners('SIGINT')).toEqual(before);
  });

  it.each([
    [['--once'], 2, 1],
    [['--once'], 0, undefined],
    [[], 2, undefined],
  ] as const)(
    'with %j and %i ungraded turns the exit code is %s',
    async (flags, failures, code) => {
      vi.mocked(runOnlineWorker).mockResolvedValue(failures);
      await run(['watch', '-c', 'grading.yaml', ...flags]);
      expect(process.exitCode).toBe(code);
      expect(logger.error).not.toHaveBeenCalled();
    },
  );
});
