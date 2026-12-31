import { win32 } from 'node:path';

import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.doUnmock('node:path');
  vi.doUnmock('node:fs/promises');
  vi.resetModules();
});

it.each([
  'D:/',
  '//server/share/',
  '//?/C:/',
  '//?/UNC/server/share/',
  '//?/unc/server/share/',
  '//?/UnC/server\\share/',
])('creates only the missing directory beneath Windows root %s', async (root) => {
  // A drive or share root is searchable, but trying to create it can fail.
  const nested = root + 'nested';
  const output = nested + '/out.jsonl';
  const missing = () =>
    Promise.reject(Object.assign(new Error('missing directory'), { code: 'ENOENT' }));
  const mkdir = vi.fn();
  vi.doMock('node:path', () => win32);
  vi.doMock('node:fs/promises', () => ({
    stat: async (file: string) => {
      if (file === nested) {
        return missing();
      }
      expect(win32.normalize(file + '/')).toBe(win32.normalize(root));
      return { isDirectory: () => true };
    },
    lstat: missing,
    mkdir,
  }));
  const { prepareJsonlOutputPath } = await import(
    '../../src/util/exportToFile/resolveJsonlOutputPath'
  );

  await prepareJsonlOutputPath(root + 'out.jsonl');
  expect(mkdir).not.toHaveBeenCalled();
  await expect(prepareJsonlOutputPath(output)).resolves.toBe(output);
  expect(mkdir.mock.calls).toEqual([[nested, { recursive: true }]]);
});
