import { afterEach, beforeEach, onTestFinished, vi } from 'vitest';
import { withCacheEnabled } from '../../../src/cache';
import { HttpProvider } from '../../../src/providers/http';
import { mockProcessEnv, PROXY_ENV_KEYS } from '../../util/utils';

import type { CallApiContextParams } from '../../../src/types/providers';

export const endpoint = 'http://example.com/api';
export const rawGet = { request: 'GET /api HTTP/1.1\nHost: example.com' };
export const debug = { prompt: { raw: 'test', label: 'test' }, vars: {}, debug: true };

export function provider(config: Record<string, unknown>, url = endpoint) {
  return new HttpProvider(url, { config });
}

export function post(body: unknown, config: Record<string, unknown> = {}) {
  return provider({ method: 'POST', body, ...config });
}

export function call(client: HttpProvider, prompt = 'input', context?: CallApiContextParams) {
  return withCacheEnabled(false, () => client.callApi(prompt, context));
}

export function reply(body: string, init?: ResponseInit) {
  vi.mocked(fetch).mockResolvedValueOnce(new Response(body, init));
}

export function sent(index = 0) {
  const [url, options] = vi.mocked(fetch).mock.calls[index];
  return { url: String(url), ...options, headers: new Headers(options?.headers) };
}

export function sentJson(index = 0) {
  return JSON.parse(String(sent(index).body));
}

beforeEach(() => {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('{}'));
  onTestFinished(mockProcessEnv({}, { clearPrefixes: PROXY_ENV_KEYS }));
});

afterEach(() => {
  vi.restoreAllMocks();
});
