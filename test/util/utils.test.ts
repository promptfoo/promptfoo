import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockGlobal, mockProcessEnv } from './utils';

describe('mockProcessEnv', () => {
  beforeEach(() => mockProcessEnv({}, { clearPrefixes: ['PROMPTFOO_TEST_UTIL_'] }));

  it('restores overridden values and removes keys added after the override', () => {
    mockProcessEnv({ PROMPTFOO_TEST_UTIL_ORIGINAL: 'original' });
    const restore = mockProcessEnv({ PROMPTFOO_TEST_UTIL_ORIGINAL: 'override' });
    mockProcessEnv({ PROMPTFOO_TEST_UTIL_CREATED: 'created' });
    expect(process.env.PROMPTFOO_TEST_UTIL_ORIGINAL).toBe('override');
    expect(process.env.PROMPTFOO_TEST_UTIL_CREATED).toBe('created');
    restore();
    expect(process.env.PROMPTFOO_TEST_UTIL_ORIGINAL).toBe('original');
    expect(process.env.PROMPTFOO_TEST_UTIL_CREATED).toBeUndefined();
  });

  it('clears and restores the environment in place', () => {
    mockProcessEnv({ PROMPTFOO_TEST_UTIL_ORIGINAL: 'original' });
    const reference = process.env;
    const restore = mockProcessEnv({ PROMPTFOO_TEST_UTIL_OVERRIDE: 'only' }, { clear: true });
    expect(process.env).toBe(reference);
    expect(process.env.PROMPTFOO_TEST_UTIL_ORIGINAL).toBeUndefined();
    expect(process.env.PROMPTFOO_TEST_UTIL_OVERRIDE).toBe('only');
    restore();
    expect(process.env).toBe(reference);
    expect(process.env.PROMPTFOO_TEST_UTIL_ORIGINAL).toBe('original');
    expect(process.env.PROMPTFOO_TEST_UTIL_OVERRIDE).toBeUndefined();
  });

  it('clears only selected prefixes before overrides', () => {
    const selected = {
      OTEL_RESOURCE_ATTRIBUTES: 'developer',
      OTEL_TRACES_EXPORTER: 'console',
      CLAUDE_CODE_ENABLE_TELEMETRY: '1',
    };
    const preserved = {
      OTELISH_TEST_VALUE: 'outside prefix',
      PATH: '/test/bin',
      HTTPS_PROXY: 'http://proxy.example.test:8080',
      CI: 'true',
      VITEST_POOL_ID: 'test-pool',
    };
    mockProcessEnv({ ...selected, ...preserved });
    const reference = process.env;
    const restore = mockProcessEnv(
      { OTEL_TRACES_EXPORTER: 'none' },
      { clearPrefixes: ['OTEL_', 'CLAUDE_CODE_'] },
    );
    expect(process.env).toBe(reference);
    expect(process.env.OTEL_RESOURCE_ATTRIBUTES).toBeUndefined();
    expect(process.env.CLAUDE_CODE_ENABLE_TELEMETRY).toBeUndefined();
    expect(process.env.OTEL_TRACES_EXPORTER).toBe('none');
    expect(process.env).toMatchObject(preserved);
    restore();
    expect(process.env).toBe(reference);
    expect(process.env).toMatchObject({ ...selected, ...preserved });
  });
});

describe('mockGlobal', () => {
  const name = '__PROMPTFOO_TEST_UTIL_GLOBAL__';
  afterEach(() => {
    Reflect.deleteProperty(globalThis, name);
  });

  it('deletes a newly created global on restore', () => {
    const restore = mockGlobal(name, 'mocked');
    expect(Reflect.get(globalThis, name)).toBe('mocked');
    restore();
    expect(name in globalThis).toBe(false);
  });

  it('restores a previous getter', () => {
    const get = () => 'original';
    Object.defineProperty(globalThis, name, { configurable: true, get });
    const restore = mockGlobal(name, 'mocked');
    expect(Reflect.get(globalThis, name)).toBe('mocked');
    restore();
    expect(Object.getOwnPropertyDescriptor(globalThis, name)?.get).toBe(get);
  });
});

it('requests recursive cleanup with retries only for a supplied directory', async () => {
  // The test setup also imports utils, so reload it with the filesystem mock.
  vi.resetModules();
  const rmSync = vi.fn();
  vi.doMock('node:fs', () => ({ rmSync }));
  try {
    const { removeTempDir } = await import('./utils');
    removeTempDir(undefined);
    removeTempDir('fixture-dir');
    expect(rmSync).toHaveBeenCalledExactlyOnceWith('fixture-dir', {
      force: true,
      recursive: true,
      maxRetries: 3,
      retryDelay: 100,
    });
  } finally {
    vi.doUnmock('node:fs');
    vi.resetModules();
  }
});
