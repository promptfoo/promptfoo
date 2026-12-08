import { randomUUID } from 'node:crypto';

import { withCacheEnabled, withCacheNamespace } from '../../../src/cache';
import { createDeferred } from '../../util/utils';

import type { mockHttp } from '../mockHttp';

export function withoutCache(run: () => Promise<void>) {
  return withCacheEnabled(false, run);
}

export function withCompletedCache(run: () => Promise<void>) {
  return withCacheNamespace(randomUUID(), () => withCacheEnabled(true, run));
}

export function getOpenAiMissingApiKeyMessage(envVar = 'OPENAI_API_KEY'): string {
  return `API key is not set. Set the ${envVar} environment variable or add \`apiKey\` to the provider config.`;
}

export function holdRequest(http: ReturnType<typeof mockHttp>) {
  const started = createDeferred<AbortSignal>();
  const response = createDeferred<Response>();
  http.mockImplementationOnce(async ({ signal }) => {
    started.resolve(signal);
    signal.throwIfAborted();
    signal.addEventListener('abort', () => response.reject(signal.reason), { once: true });
    return response.promise;
  });
  return {
    started: started.promise,
    reply: (data: unknown) => response.resolve(Response.json(data)),
  };
}
