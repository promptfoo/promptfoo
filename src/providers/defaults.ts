import { type EnvVarKey, getEnvString, getProviderEnvString } from '../envars';
import logger from '../logger';
import { getAnthropicProviders } from './anthropic/defaults';
import { AzureEmbeddingProvider } from './azure/embedding';
import { AzureModerationProvider } from './azure/moderation';
import { createAzureDefaultTextProvider } from './azure/textDefaults';
import { resolveProviderApiKey } from './credentials';
import { getGoogleAiStudioEmbeddingProvider, getGoogleAiStudioProviders } from './google/ai.studio';
import { AI_STUDIO_API_KEYS } from './google/auth';
import { hasGoogleDefaultCredentials } from './google/util';
import { getGoogleVertexEmbeddingProvider, getGoogleVertexProviders } from './google/vertex';
import { MistralEmbeddingProvider } from './mistral';
import { getMistralProviders } from './mistral/defaults';
import { getCodexDefaultProviders, hasCodexDefaultCredentials } from './openai/codexDefaults';
import { getOpenAiProviders } from './openai/defaults';
import { PerplexityProvider } from './perplexity';
import { VoyageEmbeddingProvider } from './voyage';
import { hasWebSearchCapability } from './webSearchUtils';
import { getXAIProviders } from './xai/defaults';

import type { EnvOverrides } from '../types/env';
import type { ApiProvider, DefaultProviders } from '../types/index';

const COMPLETION_PROVIDERS = [
  'gradingJsonProvider',
  'gradingProvider',
  'llmRubricProvider',
  'suggestionsProvider',
  'synthesizeProvider',
] as const;

let defaultCompletionProvider: ApiProvider;
let defaultEmbeddingProvider: ApiProvider;

const missingEmbedding = async () => ({
  error:
    'No embedding provider is configured. Set an embedding provider on the assertion or configure supported embedding credentials.',
});

const missingEmbeddingProvider: ApiProvider = {
  id: () => 'embedding:unconfigured',
  callApi: missingEmbedding,
  callEmbeddingApi: missingEmbedding,
};

function getAzureEmbeddingDeployment(env: EnvOverrides | undefined, hasApiKey: boolean) {
  const setting = (key: EnvVarKey) => (getProviderEnvString(env, key) ?? getEnvString(key))?.trim();
  const deployment = setting('AZURE_OPENAI_EMBEDDING_DEPLOYMENT_NAME');
  if (!deployment || hasApiKey) {
    return deployment;
  }

  // A deployment alone can use Azure CLI, but not after a credential was
  // deliberately cleared. API-key authentication does not require Entra.
  const credentials = [
    'AZURE_API_KEY',
    'AZURE_OPENAI_API_KEY',
    'AZURE_CLIENT_ID',
    'AZURE_CLIENT_SECRET',
    'AZURE_TENANT_ID',
  ] as const;
  return credentials.some((key) => setting(key) === '') ? undefined : deployment;
}

function getDefaultCredentials(env?: EnvOverrides) {
  const hasKey = (...keys: string[]) => Boolean(resolveProviderApiKey(undefined, env, keys));
  const setting = (key: EnvVarKey) => env?.[key] ?? getEnvString(key);
  const hasAzureKey = Boolean(
    resolveProviderApiKey(undefined, env, ['AZURE_API_KEY', 'AZURE_OPENAI_API_KEY'])?.trim(),
  );
  const hasAzure =
    hasAzureKey ||
    (setting('AZURE_CLIENT_ID') && setting('AZURE_CLIENT_SECRET') && setting('AZURE_TENANT_ID'));
  let adc: Promise<boolean> | undefined;
  return {
    hasAdc: () => (adc ??= hasGoogleDefaultCredentials(env)),
    openAi: hasKey('OPENAI_API_KEY'),
    azureText:
      hasAzure && setting('AZURE_DEPLOYMENT_NAME') && setting('AZURE_OPENAI_DEPLOYMENT_NAME'),
    azureEmbedding: getAzureEmbeddingDeployment(env, hasAzureKey),
    azureModeration: setting('AZURE_CONTENT_SAFETY_ENDPOINT'),
    anthropic: hasKey('ANTHROPIC_API_KEY'),
    aiStudio: hasKey(...AI_STUDIO_API_KEYS),
    vertexExpress: hasKey('VERTEX_API_KEY'),
    mistral: hasKey('MISTRAL_API_KEY'),
    xAI: hasKey('XAI_API_KEY'),
    perplexity: hasKey('PERPLEXITY_API_KEY'),
    voyage: hasKey('VOYAGE_API_KEY'),
  };
}

/** Select a vector space independently of the text grader. */
async function getEmbeddingProvider(
  openAiEmbedding: ApiProvider,
  env: EnvOverrides | undefined,
  credentials: ReturnType<typeof getDefaultCredentials>,
  needsEmbeddings: boolean,
) {
  if (credentials.openAi) {
    return openAiEmbedding;
  }
  if (credentials.azureEmbedding) {
    return new AzureEmbeddingProvider(credentials.azureEmbedding, { env });
  }
  if (credentials.aiStudio) {
    return getGoogleAiStudioEmbeddingProvider(env);
  }
  if (credentials.mistral) {
    return new MistralEmbeddingProvider({ env });
  }
  if (credentials.voyage) {
    return new VoyageEmbeddingProvider('voyage-3.5', {}, env);
  }
  // Preserve Azure's ADC fallback. Other text-only consumers can skip the probe.
  if ((needsEmbeddings || credentials.azureText) && (await credentials.hasAdc())) {
    return getGoogleVertexEmbeddingProvider(env);
  }
  return undefined;
}

/**
 * This will override all of the completion type providers defined in the constant COMPLETION_PROVIDERS
 * @param provider - The provider to set as the default completion provider.
 */
export async function setDefaultCompletionProviders(provider: ApiProvider) {
  defaultCompletionProvider = provider;
}

export async function setDefaultEmbeddingProviders(provider: ApiProvider) {
  defaultEmbeddingProvider = provider;
}

type TextProviders = Omit<DefaultProviders, 'moderationProvider' | 'embeddingProvider'> & {
  embeddingProvider?: ApiProvider;
};

async function getAlternativeTextProviders(
  env: EnvOverrides | undefined,
  credentials: ReturnType<typeof getDefaultCredentials>,
  { needsWebSearch = false } = {},
): Promise<TextProviders | undefined> {
  if (!needsWebSearch && credentials.azureText) {
    const deploymentName = credentials.azureText;

    const azureProvider = createAzureDefaultTextProvider(deploymentName, env);

    return {
      gradingJsonProvider: azureProvider,
      gradingProvider: azureProvider,
      suggestionsProvider: azureProvider,
      synthesizeProvider: azureProvider,
    };
  }
  if (credentials.anthropic) {
    return getAnthropicProviders(env);
  }
  if (credentials.aiStudio) {
    return getGoogleAiStudioProviders(env);
  }
  if (credentials.vertexExpress || (await credentials.hasAdc())) {
    const vertex = getGoogleVertexProviders(env);
    // Vertex embeddings require OAuth even when text uses an Express key.
    return credentials.vertexExpress ? { ...vertex, embeddingProvider: undefined } : vertex;
  }
  if (!needsWebSearch && credentials.mistral) {
    return getMistralProviders(env);
  }
  if (credentials.xAI) {
    return getXAIProviders(env);
  }
  return undefined;
}

function getCodexFallback(env?: EnvOverrides) {
  return hasCodexDefaultCredentials(env) ? getCodexDefaultProviders(env) : undefined;
}

export async function getDefaultWebSearchProvider(
  env?: EnvOverrides,
): Promise<ApiProvider | undefined> {
  const credentials = getDefaultCredentials(env);
  if (credentials.openAi) {
    return getOpenAiProviders(env).webSearchProvider;
  }
  const override = hasWebSearchCapability(defaultCompletionProvider)
    ? defaultCompletionProvider
    : undefined;
  // A searchable completion override supplies search for an Azure or Mistral bundle.
  const providers = await getAlternativeTextProviders(env, credentials, {
    needsWebSearch: !override,
  });
  if (providers) {
    return providers.webSearchProvider ?? override;
  }
  if (credentials.perplexity) {
    return new PerplexityProvider('sonar-pro', { env });
  }
  return getCodexFallback(env)?.webSearchProvider ?? override;
}

export async function getDefaultProviders(
  env?: EnvOverrides,
  { needsEmbeddings = false }: { needsEmbeddings?: boolean } = {},
): Promise<DefaultProviders> {
  const credentials = getDefaultCredentials(env);
  const openAi = getOpenAiProviders(env);
  const openAiDefaults = { ...openAi, synthesizeProvider: openAi.gradingJsonProvider };
  const providers: TextProviders = credentials.openAi
    ? openAiDefaults
    : ((await getAlternativeTextProviders(env, credentials)) ??
      getCodexFallback(env) ?? { ...openAiDefaults, embeddingProvider: undefined });
  logger.debug(`Using ${providers.gradingProvider.id()} for default grading`);

  const embeddingProvider =
    defaultEmbeddingProvider ??
    (await getEmbeddingProvider(openAi.embeddingProvider, env, credentials, needsEmbeddings)) ??
    providers.embeddingProvider ??
    missingEmbeddingProvider;
  const moderationProvider = credentials.azureModeration
    ? new AzureModerationProvider('text-content-safety', { env })
    : openAi.moderationProvider;
  const defaults: DefaultProviders = { ...providers, embeddingProvider, moderationProvider };

  if (defaultCompletionProvider) {
    logger.debug(`Overriding default completion provider: ${defaultCompletionProvider.id()}`);
    COMPLETION_PROVIDERS.forEach((provider) => {
      defaults[provider] = defaultCompletionProvider;
    });
  }

  return defaults;
}
