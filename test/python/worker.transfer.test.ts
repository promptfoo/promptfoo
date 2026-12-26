import fs from 'node:fs/promises';
import path from 'node:path';

import { expect, it, vi } from 'vitest';
import { PythonWorker } from '../../src/python/worker';
import { createTempDir, mockProcessEnv, removeTempDir } from '../util/utils';

const provider = `
import sys

calls = 0

def render(value):
    global calls
    calls += 1
    if value is None:
        return {1, 2}
    return {'value': value, 'calls': calls, 'encoding': sys.stdout.encoding}
`;

it('recovers from serialization and transient read errors with special characters in the temp path', async () => {
  const name = process.platform === 'win32' ? 'temp-café' : 'temp-café|line\nbreak';
  const root = createTempDir();
  const dir = path.join(root, name);
  const script = path.join(root, 'provider.py');
  const worker = new PythonWorker(script, 'render', undefined, 5000);
  const restoreEnv = mockProcessEnv({
    TMPDIR: dir,
    TEMP: dir,
    TMP: dir,
    PYTHONIOENCODING: 'ascii',
    LC_ALL: 'C',
    PYTHONUTF8: '0',
    PYTHONCOERCECLOCALE: '0',
    PYTHONLEGACYWINDOWSFSENCODING: '1',
  });
  try {
    await fs.mkdir(dir);
    await fs.writeFile(script, provider);
    await worker.initialize();
    await expect(worker.call('render', [null])).rejects.toThrow('not JSON serializable');
    expect(await fs.readdir(dir)).toEqual([]);

    const message = 'Response file is temporarily unavailable';
    using _read = vi
      .spyOn(fs, 'readFile')
      .mockRejectedValueOnce(Object.assign(new Error(message), { code: 'ENOENT' }));
    const value = 'Renée | 東京\nnext line';
    const pending = worker.call('render', [value]);
    await expect(pending).resolves.toEqual({ value, calls: 2, encoding: 'ascii' });
    expect(await fs.readdir(dir)).toEqual([]);
  } finally {
    restoreEnv();
    await worker.shutdown();
    removeTempDir(root);
  }
});
