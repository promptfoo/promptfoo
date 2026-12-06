import { afterEach, expect, it, vi } from 'vitest';

// Isolate the failing dynamic import from successful registry tests.
afterEach(() => {
  vi.doUnmock('../../src/redteam/providers/registry');
  vi.resetModules();
});

it('reports the requested path and preserves the cause of a lazy family load failure', async () => {
  const cause = new Error('simulated registry load failure');
  // A throwing getter preserves the cause through Vitest's module import.
  vi.doMock('../../src/redteam/providers/registry', () => ({
    get redteamProviderFactories() {
      throw cause;
    },
  }));
  vi.resetModules();
  const { loadApiProvider } = await import('../../src/providers');
  const error = await loadApiProvider('promptfoo:redteam:crescendo').catch((err: unknown) => err);
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toContain(
    "Failed to load provider family for 'promptfoo:redteam:crescendo'",
  );
  expect((error as Error).message).toContain(cause.message);
  expect((error as Error).cause).toBe(cause);
});
