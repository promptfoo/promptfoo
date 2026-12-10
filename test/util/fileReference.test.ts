import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { runPython } from '../../src/python/pythonUtils';
import { loadFileReference, processConfigFileReferences } from '../../src/util/fileReference';
import { setupTempFiles } from './tempFiles';

vi.mock('../../src/python/pythonUtils', () => ({ runPython: vi.fn() }));

describe('config file references', () => {
  const files = setupTempFiles();
  afterEach(() => vi.resetAllMocks());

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
    expect(runPython).toHaveBeenCalledWith(path.join(files.directory, 'settings.py'), name, []);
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
