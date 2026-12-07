import fs from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runPython } from '../../src/python/pythonUtils';
import { loadFileReference, processConfigFileReferences } from '../../src/util/fileReference';
import { createTempDir, removeTempDir } from './utils';

vi.mock('../../src/python/pythonUtils', () => ({ runPython: vi.fn() }));

describe('config file references', () => {
  let base: string;
  beforeEach(() => {
    base = createTempDir();
  });
  afterEach(() => {
    removeTempDir(base);
    vi.resetAllMocks();
  });

  it('resolves a literal __proto__ key as data without changing the object prototype', async () => {
    fs.writeFileSync(path.join(base, 'value.json'), '{"answer":"preserved"}');
    const config = JSON.parse('{"payload":[{"__proto__":"file://value.json"}]}');
    const { payload } = await processConfigFileReferences(config, base);
    expect(Object.getPrototypeOf(payload[0])).toBe(Object.prototype);
    expect(Object.hasOwn(payload[0], '__proto__')).toBe(true);
    expect(payload[0].__proto__).toEqual({ answer: 'preserved' });
  });

  it('loads data relative to the config throughout objects and lists', async () => {
    fs.writeFileSync(path.join(base, 'settings.json'), '{"limit":0}');
    fs.writeFileSync(path.join(base, 'extra.yaml'), 'retries: 2');
    const text = path.join(base, 'doc.txt');
    fs.writeFileSync(text, 'topic: café\n');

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
        base,
      ),
    ).resolves.toEqual({
      enabled: false,
      presets: [null, { nested: { settings: { limit: 0 } } }, { retries: 2 }, 'extra.yaml'],
      doc: 'topic: café\n',
    });
  });

  it('loads a JS config value or calls the selected export', async () => {
    fs.writeFileSync(path.join(base, 'value.cjs'), 'module.exports = { limit: 5 };');
    fs.writeFileSync(
      path.join(base, 'config.mjs'),
      'export async function custom() { return { limit: 9 }; }',
    );
    await expect(loadFileReference('file://value.cjs', base)).resolves.toEqual({ limit: 5 });
    await expect(loadFileReference('file://config.mjs:custom', base)).resolves.toEqual({
      limit: 9,
    });
  });

  it.each([
    ['', 'get_config'],
    [':custom', 'custom'],
  ])('calls the Python config function for settings.py%s', async (suffix, name) => {
    vi.mocked(runPython).mockResolvedValue({ limit: 3 });
    await expect(loadFileReference(`file://settings.py${suffix}`, base)).resolves.toEqual({
      limit: 3,
    });
    expect(runPython).toHaveBeenCalledWith(path.join(base, 'settings.py'), name, []);
  });

  it('rejects unsupported formats', async () => {
    await expect(loadFileReference('file://file.xyz', base)).rejects.toThrow(
      'Unsupported file extension: .xyz',
    );
  });

  it('propagates the missing file from a nested config', async () => {
    await expect(
      processConfigFileReferences({ nested: ['file://missing.json'] }, base),
    ).rejects.toThrow('missing.json');
  });
});
