import { afterEach, beforeEach, vi } from 'vitest';
import { withCacheEnabled } from '../../../src/cache';
import { HttpProvider } from '../../../src/providers/http';

import type { CallApiContextParams } from '../../../src/types/providers';

const endpoint = 'http://example.com/api';

export function provider(config: Record<string, unknown>, url = endpoint) {
  return new HttpProvider(url, { config });
}

export function call(client: HttpProvider, prompt = 'input', context?: CallApiContextParams) {
  return withCacheEnabled(false, () => client.callApi(prompt, context));
}

beforeEach(() => {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('{}'));
});

afterEach(() => {
  vi.restoreAllMocks();
});
