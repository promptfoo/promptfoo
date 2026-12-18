import fs from 'fs';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import logger from '../../../src/logger';
import { printErrorInformation } from '../../../src/util/errors';

const errorLog = '/logs/error.log';
const debugLog = '/logs/debug.log';
beforeEach(() => {
  vi.spyOn(logger, 'info').mockReturnValue(undefined);
  vi.spyOn(logger, 'debug').mockReturnValue(undefined);
});
afterEach(() => vi.restoreAllMocks());

it('ignores a debug log without an error log', () => {
  printErrorInformation(undefined, debugLog);
  expect(logger.info).not.toHaveBeenCalled();
});

it.each([
  ['empty file', true, 0],
  ['directory', false, 1024],
] as const)('does not announce errors for a %s', (_, file, size) => {
  vi.spyOn(fs, 'statSync').mockReturnValue({ isFile: () => file, size } as fs.Stats);
  printErrorInformation(errorLog, debugLog);
  expect(logger.info).not.toHaveBeenCalled();
});

it('stays quiet for a missing log', () => {
  vi.spyOn(fs, 'statSync').mockImplementation(() => {
    throw Object.assign(new Error('Missing log'), { code: 'ENOENT' });
  });
  printErrorInformation(errorLog);
  expect(logger.info).not.toHaveBeenCalled();
  expect(logger.debug).not.toHaveBeenCalled();
});

it('reports an unreadable log for debugging', () => {
  const error = Object.assign(new Error('Access denied'), { code: 'EACCES' });
  vi.spyOn(fs, 'statSync').mockImplementation(() => {
    throw error;
  });
  printErrorInformation(errorLog);
  expect(logger.info).not.toHaveBeenCalled();
  expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining(errorLog), { error });
});

it('reports the error log without a missing debug path', () => {
  vi.spyOn(fs, 'statSync').mockReturnValue({ isFile: () => true, size: 1 } as fs.Stats);
  printErrorInformation(errorLog);
  expect(logger.info).toHaveBeenCalledWith(expect.stringContaining(errorLog));
  expect(logger.info).not.toHaveBeenCalledWith(expect.stringContaining('Debug log:'));
});

it('reports both paths for a nonempty error log', () => {
  vi.spyOn(fs, 'statSync').mockReturnValue({ isFile: () => true, size: 1 } as fs.Stats);
  printErrorInformation(errorLog, debugLog);
  expect(logger.info).toHaveBeenCalledWith(
    expect.stringMatching(/Error log: .*\/logs\/error\.log/),
  );
  expect(logger.info).toHaveBeenCalledWith(
    expect.stringMatching(/Debug log: .*\/logs\/debug\.log/),
  );
});

it('preserves backslashes in both log paths', () => {
  vi.spyOn(fs, 'statSync').mockReturnValue({ isFile: () => true, size: 1 } as fs.Stats);
  const errorPath = String.raw`C:\new\temp\error.log`;
  const debugPath = String.raw`C:\new\temp\debug.log`;

  printErrorInformation(errorPath, debugPath);

  expect(logger.info).toHaveBeenCalledWith(expect.stringContaining(errorPath));
  expect(logger.info).toHaveBeenCalledWith(expect.stringContaining(debugPath));
});
