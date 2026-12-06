import { randomUUID } from 'node:crypto';

import { withCacheEnabled, withCacheNamespace } from '../../../src/cache';

export function withoutCache(run: () => Promise<void>) {
  return withCacheEnabled(false, run);
}

export function withCompletedCache(run: () => Promise<void>) {
  return withCacheNamespace(randomUUID(), () => withCacheEnabled(true, run));
}

export function getOpenAiMissingApiKeyMessage(envVar = 'OPENAI_API_KEY'): string {
  return `API key is not set. Set the ${envVar} environment variable or add \`apiKey\` to the provider config.`;
}

export function restoreEnvVar(name: string, value: string | undefined): void {
  if (value === undefined) {
    Reflect.deleteProperty(process.env, name);
    return;
  }

  Object.assign(process.env, { [name]: value });
}
