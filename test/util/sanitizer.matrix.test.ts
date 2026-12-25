import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sanitizeRuntimeOptionsForPersistence } from '../../src/util/sanitizer';

let consoleErrorSpy: ReturnType<typeof vi.spyOn>;
let consoleWarnSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
  consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  consoleErrorSpy.mockRestore();
  consoleWarnSpy.mockRestore();
});
describe('sanitizeRuntimeOptions', () => {
  it('retains the config base path only for local persistence', () => {
    expect(
      sanitizeRuntimeOptionsForPersistence({
        providerFilter: 'selected-target',
        configBasePath: '/workspace/configs',
        testFilter: {
          firstN: 3,
        },
      }),
    ).toEqual({
      providerFilter: 'selected-target',
      configBasePath: '/workspace/configs',
      testFilter: {
        firstN: 3,
      },
    });
  });
});
