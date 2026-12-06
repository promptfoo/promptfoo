import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { isCI } from '../../src/envars';
import { getLogLevel, setLogLevel } from '../../src/logger';
import {
  disableVerboseToggle,
  initVerboseToggle,
  isVerboseToggleActive,
} from '../../src/util/verboseToggle';
import { mockTerminal } from './terminal';

vi.mock('../../src/envars', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/envars')>()),
  isCI: vi.fn(),
}));

beforeEach(() => {
  vi.mocked(isCI).mockReturnValue(false);
  setLogLevel('info');
});

afterEach(() => {
  disableVerboseToggle();
  vi.restoreAllMocks();
});

it.each(['CI', 'stdin', 'stdout'] as const)(
  'avoids taking over the terminal with noninteractive %s',
  (piped) => {
    const tty = mockTerminal();
    if (piped === 'CI') {
      vi.mocked(isCI).mockReturnValue(true);
    } else {
      tty[piped].isTTY = false;
    }
    expect(initVerboseToggle({ onInterrupt: vi.fn() })).toBeNull();
    expect(tty.stdin.setRawMode).not.toHaveBeenCalled();
    expect(tty.stdin.listenerCount('data')).toBe(0);
  },
);

it('toggles the live log level once per key and releases both listeners on cleanup', () => {
  const { stdin, stderr } = mockTerminal();
  const exits = process.listeners('exit');
  const options = { onInterrupt: vi.fn() };
  const cleanup = initVerboseToggle(options);
  initVerboseToggle(options);
  expect(isVerboseToggleActive()).toBe(true);
  stdin.write('x');
  expect(getLogLevel()).toBe('info');
  stdin.write('v');
  expect(getLogLevel()).toBe('debug');
  expect(stderr.read(stderr.readableLength).toString()).toContain('DEBUG ON');
  stdin.write('V');
  expect(getLogLevel()).toBe('info');
  expect(stderr.read(stderr.readableLength).toString()).toContain('DEBUG OFF');
  cleanup!();
  expect(stdin.setRawMode.mock.calls).toEqual([[true], [false]]);
  expect(stdin.listenerCount('data')).toBe(0);
  expect(stdin.isPaused()).toBe(true);
  expect(process.listeners('exit')).toEqual(exits);
  expect(isVerboseToggleActive()).toBe(false);
});

it('restores the terminal on process exit', () => {
  const { stdin } = mockTerminal();
  const exits = process.listeners('exit');
  initVerboseToggle({ onInterrupt: vi.fn() });
  const cleanup = process.listeners('exit').find((listener) => !exits.includes(listener));
  cleanup!(0);
  expect(stdin.setRawMode.mock.calls).toEqual([[true], [false]]);
});

it.each([false, true])(
  'releases stdin before passing Ctrl+C to the caller (handler throws: %s)',
  (throws) => {
    const { stdin } = mockTerminal();
    const exit = vi.spyOn(process, 'exit').mockImplementation((() => {}) as never);
    let restored = false;
    const onInterrupt = vi.fn(() => {
      restored =
        stdin.isPaused() &&
        stdin.setRawMode.mock.lastCall?.[0] === false &&
        !isVerboseToggleActive();
      if (throws) {
        throw new Error('cannot interrupt');
      }
    });
    initVerboseToggle({ onInterrupt });
    stdin.write('\u0003');
    expect(onInterrupt).toHaveBeenCalledOnce();
    expect(restored).toBe(true);
    expect(exit.mock.calls).toEqual(throws ? [[130]] : []);
  },
);
