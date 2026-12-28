import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockProcessEnv } from './util/utils';

type ConsoleTransportWithStderrLevels = {
  stderrLevels?: Partial<Record<'error' | 'warn' | 'info' | 'debug', boolean>>;
};

// These tests exercise the real winston Console transport, so they live in a
// separate file from logger.test.ts (which mocks winston wholesale).
describe('PROMPTFOO_LOG_TO_STDERR', () => {
  afterEach(() => {
    vi.resetModules();
  });

  it('routes Console transport output to stderr when set', async () => {
    const restore = mockProcessEnv({ LOG_LEVEL: undefined, PROMPTFOO_LOG_TO_STDERR: 'true' });
    try {
      vi.resetModules();
      const { winstonLogger } = await import('../src/logger');
      // winston routes a level to stderr when it is present in stderrLevels;
      // all four levels means nothing the logger emits can reach stdout.
      const consoleTransport = winstonLogger.transports[0] as ConsoleTransportWithStderrLevels;
      expect(consoleTransport.stderrLevels).toMatchObject({
        error: true,
        warn: true,
        info: true,
        debug: true,
      });
    } finally {
      restore();
    }
  });

  it('keeps Console transport output on stdout by default', async () => {
    const restore = mockProcessEnv({ LOG_LEVEL: undefined, PROMPTFOO_LOG_TO_STDERR: undefined });
    try {
      vi.resetModules();
      const { winstonLogger } = await import('../src/logger');
      const consoleTransport = winstonLogger.transports[0] as ConsoleTransportWithStderrLevels;
      expect(consoleTransport.stderrLevels).toEqual({});
    } finally {
      restore();
    }
  });
});

describe('CLI console configuration after env-file loading', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('PROMPTFOO_DISABLE_DEBUG_LOG', 'true');
    vi.stubEnv('PROMPTFOO_DISABLE_ERROR_LOG', 'true');
    vi.stubEnv('LOG_LEVEL', 'debug');
    vi.stubEnv('PROMPTFOO_LOG_TO_STDERR', 'false');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it.each(['', 'off', 'constructor'])('defaults invalid log level %j to info', async (level) => {
    const { getLogLevel, initializeRunLogging } = await import('../src/logger');
    vi.stubEnv('LOG_LEVEL', level);
    initializeRunLogging();
    expect(getLogLevel()).toBe('info');
  });

  it.each([false, true])(
    'protects startup routing with structured output %s',
    async (structuredOutput) => {
      const { getLogLevel, initializeRunLogging, winstonLogger } = await import('../src/logger');
      const cliState = (await import('../src/cliState')).default;
      vi.stubEnv('LOG_LEVEL', 'warn');
      vi.stubEnv('PROMPTFOO_LOG_TO_STDERR', String(!structuredOutput));
      initializeRunLogging({ structuredOutput });
      const expected = structuredOutput ? 'error' : 'warn';
      expect(getLogLevel()).toBe(expected);
      expect(
        (winstonLogger.transports[0] as ConsoleTransportWithStderrLevels).stderrLevels,
      ).toEqual({ error: true, warn: true, info: true, debug: true });
      await cliState.withEnv({ LOG_LEVEL: 'debug', PROMPTFOO_LOG_TO_STDERR: 'false' }, async () => {
        expect(getLogLevel()).toBe(expected);
      });
    },
  );
});
