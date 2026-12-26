import { expect, it, vi } from 'vitest';
import { loadApiProviders } from '../../src/providers/index';
import { PythonProvider } from '../../src/providers/pythonCompletion';

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  const nodePath = await import('node:path');
  return {
    ...actual,
    existsSync: vi.fn((candidate: Parameters<typeof actual.existsSync>[0]) => {
      if (
        process.platform === 'win32' &&
        String(candidate) === nodePath.resolve('C:/scripts/provider#1.py')
      ) {
        return true;
      }
      return actual.existsSync(candidate);
    }),
  };
});

it('loads a canonical Windows Python provider URL whose name contains #', async () => {
  const originalPlatform = process.platform;
  Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
  try {
    const [provider] = await loadApiProviders(['file:///C:/scripts/provider#1.py'], {
      basePath: '',
    });
    expect(provider).toBeInstanceOf(PythonProvider);
    expect(provider.id()).toContain('provider#1.py');
  } finally {
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
  }
});
