import { afterEach, expect, it, vi } from 'vitest';
import { loadAiSdk } from '../../src/providers/vercelSdk';

afterEach(() => {
  vi.resetAllMocks();
});

it.each([
  {
    name: 'a missing SDK',
    error: Object.assign(new Error("Cannot find package 'ai'"), {
      code: 'ERR_MODULE_NOT_FOUND',
    }),
    message: /requires the optional ai package.*npm install promptfoo "ai@\^6\.0\.286"/,
  },
  {
    name: 'an SDK with unexported metadata',
    error: Object.assign(new Error('Package subpath is not defined by "exports"'), {
      code: 'ERR_PACKAGE_PATH_NOT_EXPORTED',
    }),
    message: /does not expose version metadata.*npm install promptfoo "ai@\^6\.0\.286"/,
  },
  {
    name: 'an unexpected metadata loading error',
    error: new Error('Malformed SDK metadata'),
  },
  {
    name: 'an unrelated module resolution error',
    error: Object.assign(new Error("Cannot find package 'unrelated'"), {
      code: 'ERR_MODULE_NOT_FOUND',
    }),
  },
  {
    name: 'a non-Error rejection',
    error: 'Unable to resolve SDK metadata',
  },
])('handles $name', async ({ error, message }) => {
  const pending = loadAiSdk('ai', vi.fn().mockRejectedValue(error));
  if (message) {
    await expect(pending).rejects.toThrow(message);
  } else {
    await expect(pending).rejects.toBe(error);
  }
});
