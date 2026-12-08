import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { interceptors } from 'undici';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HttpProvider } from '../../../src/providers/http';
import { createDecompressionInterceptor } from '../../../src/util/fetch/decompress';
import { clearAgentCache } from '../../../src/util/fetch/index';
import { mockProcessEnv, PROXY_ENV_KEYS } from '../utils';

const notice = 'DecompressInterceptor is experimental and subject to change';
const factory = interceptors.decompress;

describe('decompression warnings', () => {
  beforeEach(() => {
    vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
    vi.spyOn(interceptors, 'decompress');
    return mockProcessEnv({}, { clearPrefixes: PROXY_ENV_KEYS });
  });

  afterEach(() => {
    clearAgentCache();
    vi.restoreAllMocks();
  });

  it.each([
    ['direct', {}, {}],
    ['proxy', { HTTPS_PROXY: 'http://proxy.invalid' }, {}],
    ['provider TLS', {}, { tls: {} }],
  ] as const)('silences the decoder notice on a %s request', async (mode, env, config) => {
    mockProcessEnv(env);
    const { emitWarning } = process;
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ready'));
    vi.mocked(interceptors.decompress).mockImplementation((options) => {
      process.emitWarning(notice, 'ExperimentalWarning');
      return factory(options);
    });
    const provider = new HttpProvider('https://decoder.invalid/' + mode, {
      config: { method: 'GET', maxRetries: 0, ...config },
    });
    expect((await provider.callApi('hello')).output).toBe('ready');
    expect(interceptors.decompress).toHaveBeenCalledWith({
      skipErrorResponses: false,
      maxSize: 64 * 1024 * 1024,
    });
    expect(emitWarning).not.toHaveBeenCalledWith(notice, 'ExperimentalWarning');
    expect(process.emitWarning).toBe(emitWarning);
  });

  it('forwards unrelated warnings with their receiver and restores the handler on failure', () => {
    const emitWarning = vi.mocked(process.emitWarning);
    function warningOrigin() {}
    const error = Object.assign(new Error(notice), { name: 'ExperimentalWarning' });
    const options = { type: 'ExperimentalWarning', code: 'ANOTHER_NOTICE', detail: 'details' };
    vi.mocked(interceptors.decompress).mockImplementation(() => {
      process.emitWarning('another notice', 'ExperimentalWarning', 'ANOTHER_NOTICE', warningOrigin);
      process.emitWarning(notice, 'DeprecationWarning');
      process.emitWarning(notice);
      process.emitWarning(error);
      process.emitWarning(notice, options);
      throw error;
    });
    expect(createDecompressionInterceptor).toThrow(error);
    expect(process.emitWarning).toBe(emitWarning);
    expect(emitWarning.mock.calls).toEqual([
      ['another notice', 'ExperimentalWarning', 'ANOTHER_NOTICE', warningOrigin],
      [notice, 'DeprecationWarning'],
      [notice],
      [error],
      [notice, options],
    ]);
    expect(emitWarning.mock.contexts[0]).toBe(process);
  });

  it('preserves a newer warning handler installed during initialization', () => {
    const emitWarning = vi.mocked(process.emitWarning);
    const replacementEmitWarning = vi.fn();
    emitWarning.mockImplementation(() => {
      process.emitWarning = replacementEmitWarning;
    });
    vi.mocked(interceptors.decompress).mockImplementation(() => {
      const decoder = factory();
      process.emitWarning('another notice');
      return decoder;
    });

    createDecompressionInterceptor();
    process.emitWarning('warning after initialization');

    expect(emitWarning).toHaveBeenCalledExactlyOnceWith('another notice');
    expect(process.emitWarning).toBe(replacementEmitWarning);
    expect(replacementEmitWarning).toHaveBeenCalledExactlyOnceWith('warning after initialization');
  });

  it('suppresses the real dependency notice without disabling other Node warnings', () => {
    // A fresh process ensures undici has not already emitted its once-per-process notice.
    const script = `
      import { createDecompressionInterceptor } from './src/util/fetch/decompress.ts';
      createDecompressionInterceptor();
      process.emitWarning('Unrelated runtime notice', 'ExperimentalWarning');
    `;
    const result = spawnSync(
      process.execPath,
      ['--import', 'tsx', '--input-type=module', '-e', script],
      {
        cwd: fileURLToPath(new URL('../../../', import.meta.url)),
        encoding: 'utf8',
        env: { ...process.env, NODE_OPTIONS: '', NODE_NO_WARNINGS: '' },
        timeout: 10000,
      },
    );
    expect(result.status, result.error?.message ?? result.stderr).toBe(0);
    expect(result.stderr).not.toContain(notice);
    expect(result.stderr).toContain('ExperimentalWarning: Unrelated runtime notice');
  });
});
