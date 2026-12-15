import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import cliState from '../../src/cliState';
import { maybeLoadFromExternalFile } from '../../src/util/file';
import { setupTempFiles } from './tempFiles';

const hiddenFsPaths = vi.hoisted(() => new Set<string>());

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    existsSync: (candidate: Parameters<typeof actual.existsSync>[0]) =>
      !hiddenFsPaths.has(String(candidate)) && actual.existsSync(candidate),
  };
});

const files = setupTempFiles('module-extension-');
const originalBasePath = cliState.basePath;

beforeEach(() => {
  cliState.basePath = files.directory;
});

afterEach(() => {
  cliState.basePath = originalBasePath;
  hiddenFsPaths.clear();
});

describe('maybeLoadFromExternalFile module extensions', () => {
  it('recognizes an existing module whose extension normalization changes its case', () => {
    files.write('checks[prod].mjs', 'export default () => true;');
    hiddenFsPaths.add(path.join(files.directory, 'checks[prod].MJS'));

    expect(maybeLoadFromExternalFile('file://checks[prod].MJS', 'assertion')).toBe(
      'file://checks[prod].MJS',
    );
    expect(maybeLoadFromExternalFile('file://checks[prod].MJS')).toBe(
      'export default () => true;',
    );
  });
});
