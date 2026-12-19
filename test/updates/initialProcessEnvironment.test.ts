import { afterEach, expect, it, vi } from 'vitest';
import { mockProcessEnv } from '../util/utils';

let restoreEnvironment: (() => void) | undefined;

afterEach(() => {
  vi.restoreAllMocks();
  restoreEnvironment?.();
  vi.doUnmock('../../src/util/envFile');
  vi.resetModules();
});

it('captures launch settings before importing environment-file configuration', async () => {
  vi.resetModules();
  vi.spyOn(process, 'argv', 'get').mockReturnValue(['node', 'promptfoo', 'update']);
  restoreEnvironment = mockProcessEnv({ PROMPTFOO_DISABLE_UPDATE: 'true' });
  vi.doMock('../../src/util/envFile', () => ({
    loadEnvFiles: () => mockProcessEnv({ PROMPTFOO_DISABLE_UPDATE: 'false' }),
  }));
  await import('../../src/envars');
  const { getInitialProcessEnvironment } = await import(
    '../../src/updates/initialProcessEnvironment'
  );
  expect(process.env.PROMPTFOO_DISABLE_UPDATE).toBe('false');
  expect(getInitialProcessEnvironment().PROMPTFOO_DISABLE_UPDATE).toBe('true');
  const snapshot = getInitialProcessEnvironment();
  snapshot.PROMPTFOO_DISABLE_UPDATE = 'false';
  expect(getInitialProcessEnvironment().PROMPTFOO_DISABLE_UPDATE).toBe('true');
});

it.each([
  ['--env-file', 'update', 'eval'],
  ['eval', '--filter-pattern', 'update'],
])('does not keep a launch snapshot when update is an argument: %j', async (...argv) => {
  vi.resetModules();
  vi.spyOn(process, 'argv', 'get').mockReturnValue(['node', 'promptfoo', ...argv]);
  restoreEnvironment = mockProcessEnv({ PROMPTFOO_DISABLE_UPDATE: 'true' });
  const { getInitialProcessEnvironment } = await import(
    '../../src/updates/initialProcessEnvironment'
  );
  expect(Object.keys(getInitialProcessEnvironment())).toEqual([]);
});
