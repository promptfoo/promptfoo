import { afterEach, beforeEach, vi } from 'vitest';
import { withCacheEnabled } from '../../src/cache';
import { wrapProviderWithRateLimiting } from '../../src/scheduler/providerWrapper';
import { RateLimitRegistry } from '../../src/scheduler/rateLimitRegistry';

import type { ApiProvider } from '../../src/types/providers';

export const responseSuccess = {
  id: 'resp_fixture',
  status: 'completed',
  output: [
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'recovered' }] },
  ],
};

export function scheduledCalls() {
  let registry: RateLimitRegistry | undefined;
  function getRegistry() {
    registry ??= new RateLimitRegistry({ maxConcurrency: 4 });
    return registry;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubEnv('PROMPTFOO_DISABLE_ADAPTIVE_SCHEDULER', 'false');
  });
  afterEach(() => {
    registry?.dispose();
    registry = undefined;
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  async function invoke(provider: ApiProvider, { prompt = 'hello', cached = false } = {}) {
    const pending = withCacheEnabled(cached, () =>
      wrapProviderWithRateLimiting(provider, getRegistry()).callApi(prompt, {
        vars: {},
        prompt: { raw: prompt, label: 'fixture' },
      }),
    );
    const result = Promise.allSettled([pending]);
    await vi.dynamicImportSettled();
    // SDKs can keep recurring maintenance timers after a request completes.
    await vi.advanceTimersByTimeAsync(600000);
    const [outcome] = await result;
    if (outcome.status === 'rejected') {
      throw outcome.reason;
    }
    return outcome.value;
  }

  return { invoke, getRegistry };
}
