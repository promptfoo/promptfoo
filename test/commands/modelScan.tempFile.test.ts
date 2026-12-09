import { rmdirSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { expect, it } from 'vitest';
import { createTempOutputPath, supportsCliUiWithOutput } from '../../src/commands/modelScan';

it('falls back for unknown versions and accepts partial versions from the scanner', () => {
  expect(supportsCliUiWithOutput('unknown')).toBe(false);
  expect(supportsCliUiWithOutput('1.2')).toBe(true);
});

it('reserves separate private temporary directories for concurrent reports', () => {
  const directories = new Set<string>();
  try {
    for (let i = 0; i < 2; i++) {
      const file = createTempOutputPath();
      const directory = path.dirname(file);
      directories.add(directory);
      expect(path.dirname(directory)).toBe(os.tmpdir());
      expect(path.extname(file)).toBe('.json');
      const stat = statSync(directory);
      expect(stat.isDirectory()).toBe(true);
      if (process.platform !== 'win32') {
        expect(stat.mode & 0o077).toBe(0);
      }
    }
    expect(directories.size).toBe(2);
  } finally {
    for (const directory of directories) {
      rmdirSync(directory);
    }
  }
});
