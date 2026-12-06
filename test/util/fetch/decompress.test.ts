import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { interceptors } from 'undici';
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest';
import { HttpProvider } from '../../../src/providers/http';
import {
  createDecompressionInterceptor,
  stripDecompressionHeaders,
} from '../../../src/util/fetch/decompress';
import { clearAgentCache } from '../../../src/util/fetch/index';
import { PROXY_ENV_KEYS } from '../utils';

const notice = 'DecompressInterceptor is experimental and subject to change';
const factory = interceptors.decompress;

describe('decompression warnings', () => {
  let emitWarning: MockInstance<typeof process.emitWarning>;

  beforeEach(() => {
    emitWarning = vi.spyOn(process, 'emitWarning').mockImplementation(() => {});
    vi.spyOn(interceptors, 'decompress');
  });

  afterEach(() => {
    clearAgentCache();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it.each(['direct', 'proxy', 'provider TLS'])(
    'silences the decoder notice on a %s request',
    async (mode) => {
      for (const key of PROXY_ENV_KEYS) {
        vi.stubEnv(key, undefined);
      }
      if (mode === 'proxy') {
        vi.stubEnv('HTTPS_PROXY', 'http://proxy.invalid');
      }
      vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('ready'));
      vi.mocked(interceptors.decompress).mockImplementation((options) => {
        process.emitWarning(notice, 'ExperimentalWarning');
        return factory(options);
      });
      const provider = new HttpProvider('https://decoder.invalid/' + mode, {
        config: { method: 'GET', tls: mode === 'provider TLS' ? {} : undefined, maxRetries: 0 },
      });
      expect((await provider.callApi('hello')).output).toBe('ready');
      expect(interceptors.decompress).toHaveBeenCalledWith({
        skipErrorResponses: false,
        maxSize: 64 * 1024 * 1024,
      });
      expect(emitWarning).not.toHaveBeenCalledWith(notice, 'ExperimentalWarning');
      expect(process.emitWarning).toBe(emitWarning);
    },
  );

  it('forwards unrelated warnings with their receiver and restores the handler on failure', () => {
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
    const replacementEmitWarning = vi.fn() as typeof process.emitWarning;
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
    const helperUrl = new URL('../../../src/util/fetch/decompress.ts', import.meta.url).href;
    const result = spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        '--input-type=module',
        '--eval',
        `import { createDecompressionInterceptor, stripDecompressionHeaders } from ${JSON.stringify(helperUrl)};
         createDecompressionInterceptor();
         process.emitWarning('Unrelated runtime notice', 'ExperimentalWarning');`,
      ],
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

it.each([true, false])(
  'forwards the legacy response callback and dispatch backpressure (%s)',
  (writable) => {
    const onResponseStarted = vi.fn();
    const dispatch = stripDecompressionHeaders()((_opts, handler) => {
      handler.onResponseStarted?.();
      return writable;
    });
    expect(dispatch({ path: '/', method: 'GET' }, { onResponseStarted })).toBe(writable);
    expect(onResponseStarted).toHaveBeenCalledOnce();
  },
);
