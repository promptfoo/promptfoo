import fs from 'node:fs';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import * as esm from '../../src/esm';
import logger from '../../src/logger';
import { runPython } from '../../src/python/pythonUtils';
import { loadFileReference, processConfigFileReferences } from '../../src/util/fileReference';
import { createDeferred } from '../util/utils';
import { setupTempFiles } from './tempFiles';

vi.mock('../../src/python/pythonUtils', () => ({ runPython: vi.fn() }));

describe('config file references', () => {
  const files = setupTempFiles();
  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetAllMocks();
  });

  it('resolves a literal __proto__ key as data without changing the object prototype', async () => {
    files.write('value.json', '{"answer":"preserved"}');
    const config = JSON.parse('{"payload":[{"__proto__":"file://value.json"}]}');
    const { payload } = await processConfigFileReferences(config, files.directory);
    expect(Object.getPrototypeOf(payload[0])).toBe(Object.prototype);
    expect(Object.hasOwn(payload[0], '__proto__')).toBe(true);
    expect(payload[0].__proto__).toEqual({ answer: 'preserved' });
  });

  it('loads data relative to the config throughout objects and lists', async () => {
    files.write('settings.json', '{"limit":0}');
    files.write('extra.yaml', 'retries: 2');
    const text = files.write('doc.txt', 'topic: café\n');

    await expect(
      processConfigFileReferences(
        {
          enabled: false,
          presets: [
            null,
            { nested: { settings: 'file://settings.json' } },
            'file://extra.yaml',
            'extra.yaml',
          ],
          doc: `file://${text}`,
        },
        files.directory,
      ),
    ).resolves.toEqual({
      enabled: false,
      presets: [null, { nested: { settings: { limit: 0 } } }, { retries: 2 }, 'extra.yaml'],
      doc: 'topic: café\n',
    });
  });

  it('loads a JS config value or calls the selected export', async () => {
    files.write('value.cjs', 'module.exports = { limit: 5 };');
    files.write('config.mjs', 'export async function custom() { return { limit: 9 }; }');
    await expect(loadFileReference('file://value.cjs', files.directory)).resolves.toEqual({
      limit: 5,
    });
    await expect(loadFileReference('file://config.mjs:custom', files.directory)).resolves.toEqual({
      limit: 9,
    });
  });

  it.skipIf(process.platform === 'win32')(
    'prefers an existing literal data file over a JavaScript prefix',
    async () => {
      files.write('value.cjs', 'module.exports = { source: "javascript" };');
      files.write('value.cjs:backup:settings.json', '{"source":"json"}');
      await expect(
        loadFileReference('file://value.cjs:backup:settings.json', files.directory),
      ).resolves.toEqual({ source: 'json' });
    },
  );

  it.skipIf(process.platform === 'win32')(
    'loads a complete JavaScript module whose filename contains colons',
    async () => {
      files.write(
        'value.cjs:backup:settings.cjs',
        'module.exports = { source: "complete-script" };',
      );
      await expect(
        loadFileReference('file://value.cjs:backup:settings.cjs', files.directory),
      ).resolves.toEqual({ source: 'complete-script' });
    },
  );

  it.each([
    ['', 'get_config'],
    [':custom', 'custom'],
  ])('calls the Python config function for settings.py%s', async (suffix, name) => {
    vi.mocked(runPython).mockResolvedValue({ limit: 3 });
    await expect(
      loadFileReference(`file://settings.py${suffix}`, files.directory),
    ).resolves.toEqual({
      limit: 3,
    });
    expect(runPython).toHaveBeenCalledWith(path.join(files.directory, 'settings.py'), name, [], {
      abortSignal: undefined,
    });
  });

  it('calls the Python config function for an existing filename containing #', async () => {
    files.write('settings#1.py', 'def get_config():\n    return {"limit": 4}\n');
    vi.mocked(runPython).mockResolvedValue({ limit: 4 });
    await expect(
      loadFileReference('file://settings#1.py:get_config', files.directory),
    ).resolves.toEqual({ limit: 4 });
    expect(runPython).toHaveBeenCalledWith(
      path.join(files.directory, 'settings#1.py'),
      'get_config',
      [],
      { abortSignal: undefined },
    );
  });

  it('passes cancellation through nested Python references and skips later files', async () => {
    const controller = new AbortController();
    vi.mocked(runPython).mockImplementationOnce(async (_path, _method, _args, options) => {
      expect(options?.abortSignal).toBe(controller.signal);
      controller.abort(new Error('Stopped'));
      return {};
    });
    const config = { scripts: ['file://first.py', 'file://second.py'] };
    await expect(
      processConfigFileReferences(config, files.directory, controller.signal),
    ).rejects.toThrow('Stopped');
    expect(runPython).toHaveBeenCalledOnce();
  });

  it('propagates a canceled file read without logging it as a failure', async () => {
    const controller = new AbortController();
    const reason = new Error('Stopped');
    const error = new Error('Read aborted', { cause: reason });
    const log = vi.spyOn(logger, 'error');
    const read = vi.spyOn(fs.promises, 'readFile').mockImplementationOnce(async () => {
      controller.abort(reason);
      throw error;
    });
    await expect(
      loadFileReference('file://config.yaml', files.directory, controller.signal),
    ).rejects.toBe(error);
    expect(read).toHaveBeenCalledWith(path.join(files.directory, 'config.yaml'), {
      encoding: 'utf8',
      signal: controller.signal,
    });
    expect(log).not.toHaveBeenCalled();
  });

  it('releases a canceled JavaScript import without invoking the late factory', async () => {
    const controller = new AbortController();
    const loading = createDeferred<() => string>();
    const factory = vi.fn(() => 'late');
    vi.spyOn(esm, 'importModule').mockReturnValueOnce(loading.promise);
    const pending = loadFileReference('file://slow.js', files.directory, controller.signal);
    controller.abort(new Error('Stopped'));
    await expect(pending).rejects.toThrow('Stopped');
    loading.resolve(factory);
    await Promise.resolve();
    expect(factory).not.toHaveBeenCalled();
  });

  it('rejects unsupported formats', async () => {
    await expect(loadFileReference('file://file.xyz', files.directory)).rejects.toThrow(
      'Unsupported file extension: .xyz',
    );
  });

  it('propagates the missing file from a nested config', async () => {
    await expect(
      processConfigFileReferences({ nested: ['file://missing.json'] }, files.directory),
    ).rejects.toThrow('missing.json');
  });
});
