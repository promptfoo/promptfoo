import { resolveProviderEnv } from '../env';
import { AzureChatCompletionProvider } from './chat';
import { getAzureApiBaseUrl, resolveAzureEndpoint } from './generic';
import { AzureResponsesProvider } from './responses';

import type { AzureProviderOptions } from './types';

// Azure deployment names are customer-defined. Only recognize exact names and versions
// of text models listed by Microsoft. Availability also depends on the resource region.
// https://learn.microsoft.com/azure/foundry/openai/how-to/responses#supported-models
const textModelsByVersion = {
  '2026-11-17': ['gpt-6.2-astra', 'gpt-6.2-sol'],
  '2026-10-26': ['gpt-6.1-terra'],
  '2026-10-07': ['gpt-chat-latest'],
  '2026-09-29': ['gpt-6.1-sol'],
  '2026-09-22': ['gpt-6-sol', 'gpt-6-luna'],
  '2026-09-03': ['gpt-6-astra'],
  '2026-08-06': ['gpt-chat-latest'],
  '2026-07-09': ['gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna'],
  '2026-06-24': ['gpt-chat-latest'],
  '2026-05-28': ['gpt-chat-latest'],
  '2026-05-05': ['gpt-chat-latest'],
  '2026-04-24': ['gpt-5.5'],
  '2026-03-17': ['gpt-5.4-mini', 'gpt-5.4-nano'],
  '2026-03-05': ['gpt-5.4', 'gpt-5.4-pro'],
  '2026-03-03': ['gpt-5.3-chat'],
  '2026-02-24': ['gpt-5.3-codex'],
  '2026-02-10': ['gpt-5.2-chat'],
  '2026-01-14': ['gpt-5.2-codex'],
  '2025-12-11': ['gpt-5.2', 'gpt-5.2-chat'],
  '2025-12-04': ['gpt-5.1-codex-max'],
  '2025-11-13': ['gpt-5.1', 'gpt-5.1-chat', 'gpt-5.1-codex', 'gpt-5.1-codex-mini'],
  '2025-10-06': ['gpt-5-pro'],
  '2025-10-03': ['gpt-5-chat'],
  '2025-09-15': ['gpt-5-codex'],
  '2025-09-11': ['gpt-5-codex'],
  '2025-08-07': ['gpt-5', 'gpt-5-mini', 'gpt-5-nano', 'gpt-5-chat'],
  '2025-04-16': ['o3', 'o4-mini'],
  '2025-04-14': ['gpt-4.1', 'gpt-4.1-nano', 'gpt-4.1-mini'],
  '2025-01-31': ['o3-mini'],
  '2024-12-17': ['o1'],
  '2024-11-20': ['gpt-4o'],
  '2024-08-06': ['gpt-4o'],
  '2024-07-18': ['gpt-4o-mini'],
  '2024-05-13': ['gpt-4o'],
};
const responsesTextModels = new Set(
  Object.entries(textModelsByVersion).flatMap(([version, models]) =>
    models.flatMap((model) => [model, `${model}-${version}`]),
  ),
);

function isPublicAzureEndpoint(baseUrl?: string) {
  const url = URL.parse(baseUrl ?? '');
  return (
    url?.protocol === 'https:' &&
    /^[a-z0-9-]+\.(openai|services\.ai)\.azure\.com$/i.test(url.host) &&
    ['/', '/openai/v1'].includes(url.pathname) &&
    !url.search &&
    !url.hash &&
    !url.username &&
    !url.password
  );
}

function hasChatDefaults(env: AzureProviderOptions['env']) {
  return (
    Boolean(resolveProviderEnv(env, ['OPENAI_PRESENCE_PENALTY', 'OPENAI_FREQUENCY_PENALTY'])) ||
    ['OPENAI_MAX_TOKENS', 'OPENAI_MAX_COMPLETION_TOKENS'].some(
      (key) => Number(resolveProviderEnv(env, [key])?.value) < 16,
    )
  );
}

export function createAzureDefaultTextProvider(
  deploymentName: string,
  env?: AzureProviderOptions['env'],
) {
  const api = resolveProviderEnv(env, ['AZURE_OPENAI_DEFAULT_API'])?.value;
  if (api && api !== 'chat' && api !== 'responses') {
    throw new Error('AZURE_OPENAI_DEFAULT_API must be "chat" or "responses".');
  }
  const baseUrl = getAzureApiBaseUrl(resolveAzureEndpoint(env));
  // The SDK accepts a base URL ending with /openai/v1. Azure providers append their own path.
  const v1Config = baseUrl?.endsWith('/openai/v1')
    ? { apiBaseUrl: baseUrl.slice(0, -'/openai/v1'.length), apiVersion: 'v1' }
    : {};
  const knownModel = responsesTextModels.has(deploymentName);
  const useResponses =
    api === 'responses' ||
    (!api && knownModel && isPublicAzureEndpoint(baseUrl) && !hasChatDefaults(env));
  if (useResponses) {
    return new AzureResponsesProvider(deploymentName, {
      env,
      isDefaultTextProvider: true,
      config: { ...v1Config, apiVersion: 'v1', store: false, omitDefaults: !knownModel },
    });
  }
  return new AzureChatCompletionProvider(deploymentName, { env, config: v1Config });
}
