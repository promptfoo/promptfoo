import path from 'node:path';

import { expect, it, onTestFinished } from 'vitest';
import { setConfigDirectoryPath } from '../../src/util/config/manage';
import {
  findLogFile,
  formatFileSize,
  getLogDirectory,
  getLogFiles,
  getLogFilesSync,
} from '../../src/util/logs';
import { createTempDir, mockProcessEnv, removeTempDir } from './utils';

it('uses logs under the configured directory before the first log exists', async () => {
  const dir = createTempDir();
  onTestFinished(() => {
    setConfigDirectoryPath(undefined);
    removeTempDir(dir);
  });
  onTestFinished(mockProcessEnv({ PROMPTFOO_LOG_DIR: undefined }));
  setConfigDirectoryPath(dir);
  expect(getLogDirectory()).toBe(path.join(dir, 'logs'));
  expect(await getLogFiles()).toEqual([]);
  expect(getLogFilesSync()).toEqual([]);
  expect(findLogFile('partial')).toBeNull();
});

it('formats binary sizes with fractional units and caps large sizes at TB', () => {
  expect(formatFileSize(0)).toBe('0 B');
  expect(formatFileSize(1024)).toBe('1.0 KB');
  expect(formatFileSize(1.5 * 1024 ** 2)).toBe('1.5 MB');
  expect(formatFileSize(1024 ** 3)).toBe('1.0 GB');
  expect(formatFileSize(10 * 1024 ** 5)).toBe('10240.0 TB');
});
