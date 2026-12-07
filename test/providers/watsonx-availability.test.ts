import fs from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getDirectory } from '../../src/esm';
import { loadWatsonXDependency } from '../../src/providers/watsonx-availability';
import { createTempDir, removeTempDir } from '../util/utils';

vi.mock('../../src/esm', async (original) => ({
  ...(await original<typeof import('../../src/esm')>()),
  getDirectory: vi.fn(),
}));

const sdk = '@ibm-cloud/watsonx-ai';
const core = 'ibm-cloud-sdk-core';
let directory: string;
function install(base: string, name: string, version: string) {
  const pkg = path.join(base, 'node_modules', name);
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(
    path.join(pkg, 'package.json'),
    JSON.stringify({ name, version, main: 'index.cjs' }),
  );
  fs.writeFileSync(path.join(pkg, 'index.cjs'), 'module.exports = {};');
  return pkg;
}
beforeEach(() => {
  directory = createTempDir();
  vi.mocked(getDirectory).mockReset().mockReturnValue(path.join(directory, 'dist/src'));
  install(directory, core, '5.6.2');
});
afterEach(() => {
  vi.resetAllMocks();
  removeTempDir(directory);
});

it.each(['5.6.2', '5.6.3'])(
  'checks the nested core SDK actually resolved by WatsonX: %s',
  async (version) => {
    const pkg = install(directory, sdk, '1.7.123');
    install(pkg, core, version);
    const load = vi.fn(async () => 'loaded');
    if (version === '5.6.2') {
      await expect(loadWatsonXDependency(sdk, load)).resolves.toBe('loaded');
    } else {
      await expect(loadWatsonXDependency(sdk, load)).rejects.toThrow(
        'requires ibm-cloud-sdk-core@5.6.2 (found 5.6.3)',
      );
      expect(load).not.toHaveBeenCalled();
    }
  },
);

it('preserves a missing transitive dependency error from a compatible WatsonX SDK', async () => {
  install(directory, sdk, '1.7.123');
  const error = Object.assign(new Error("Cannot find package 'sdk-child' imported from WatsonX"), {
    code: 'ERR_MODULE_NOT_FOUND',
  });
  await expect(
    loadWatsonXDependency(sdk, async () => {
      throw error;
    }),
  ).rejects.toBe(error);
});
