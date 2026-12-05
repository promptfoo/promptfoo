import { getEnvString } from '../envars';
import logger from '../logger';
import { getAnthropicProviders } from './anthropic/defaults';
import { AzureChatCompletionProvider } from './azure/chat';
import { AzureEmbeddingProvider } from './azure/embedding';
import { AzureModerationProvider } from './azure/moderation';
import { resolveProviderApiKey } from './credentials';
import { getGoogleAiStudioEmbeddingProvider, getGoogleAiStudioProviders } from './google/ai.studio';
import { AI_STUDIO_API_KEYS } from './google/auth';
import { hasGoogleDefaultCredentials } from './google/util';
import { getGoogleVertexEmbeddingProvider, getGoogleVertexProviders } from './google/vertex';
import { MistralEmbeddingProvider as MistralEmbeddingApiProvider } from './mistral';
import { getMistralProviders } from './mistral/defaults';
import { getCodexDefaultProviders, hasCodexDefaultCredentials } from './openai/codexDefaults';
import { getOpenAiProviders } from './openai/defaults';
import { VoyageEmbeddingProvider } from './voyage';
import { getXAIProviders } from './xai/defaults';

import type { EnvOverrides } from '../types/env';
import type { ApiProvider, DefaultProviders } from '../types/index';

const COMPLETION_PROVIDERS: (keyof DefaultProviders)[] = [
  'gradingJsonProvider',
  'gradingProvider',
  'llmRubricProvider',
  'suggestionsProvider',
  'synthesizeProvider',
];

let defaultCompletionProvider: ApiProvider;
let defaultEmbeddingProvider: ApiProvider;

/** Pick a credential-backed alternative when the text provider has no embedding deployment. */
async function getEmbeddingFallback(
  env: EnvOverrides | undefined,
  preferences: DefaultProviderPreferences,
  needsEmbeddings: boolean,
): Promise<ApiProvider | undefined> {
  const embeddingDeploymentName =
    env?.AZURE_OPENAI_EMBEDDING_DEPLOYMENT_NAME ??
    getEnvString('AZURE_OPENAI_EMBEDDING_DEPLOYMENT_NAME');
  if (embeddingDeploymentName && preferences.hasAzureCredentials) {
    return new AzureEmbeddingProvider(embeddingDeploymentName, { env });
  }

  if (resolveProviderApiKey(undefined, env, AI_STUDIO_API_KEYS)) {
    return getGoogleAiStudioEmbeddingProvider(env);
  }
  if (resolveProviderApiKey(undefined, env, ['MISTRAL_API_KEY'])) {
    return new MistralEmbeddingApiProvider({ env });
  }
  if (resolveProviderApiKey(undefined, env, ['VOYAGE_API_KEY'])) {
    return new VoyageEmbeddingProvider('voyage-3.5', {}, env);
  }
  // Reuse the ADC result from text selection. Retain Azure's existing ADC fallback
  // and only initiate an additional probe for callers that need embeddings.
  if (
    (needsEmbeddings || preferences.preferAzure) &&
    (preferences.hasGoogleAdc ?? (await hasGoogleDefaultCredentials()))
  ) {
    return getGoogleVertexEmbeddingProvider(env);
  }
  return undefined;
}

interface DefaultProviderPreferences {
  hasAzureCredentials: boolean;
  hasGoogleAdc?: boolean;
  hasOpenAiCredentials: boolean;
  preferAnthropic: boolean;
  preferAzure: boolean;
  useCodexDefaults: boolean;
  useGoogleAiStudioDefaults: boolean;
  useGoogleVertexDefaults: boolean;
  useMistralDefaults: boolean;
  useXAIDefaults: boolean;
}

async function getDefaultProviderPreferences(
  env?: EnvOverrides,
): Promise<DefaultProviderPreferences> {
  const hasAnthropicCredentials = Boolean(
    resolveProviderApiKey(undefined, env, ['ANTHROPIC_API_KEY']),
  );
  const hasOpenAiCredentials = Boolean(resolveProviderApiKey(undefined, env, ['OPENAI_API_KEY']));
  const hasGoogleAiStudioCredentials = Boolean(
    resolveProviderApiKey(undefined, env, AI_STUDIO_API_KEYS),
  );
  const hasAzureApiKey = resolveProviderApiKey(undefined, env, [
    'AZURE_API_KEY',
    'AZURE_OPENAI_API_KEY',
  ]);
  const hasAzureClientCreds =
    (env?.AZURE_CLIENT_ID ?? getEnvString('AZURE_CLIENT_ID')) &&
    (env?.AZURE_CLIENT_SECRET ?? getEnvString('AZURE_CLIENT_SECRET')) &&
    (env?.AZURE_TENANT_ID ?? getEnvString('AZURE_TENANT_ID'));
  const hasMistralCredentials = Boolean(resolveProviderApiKey(undefined, env, ['MISTRAL_API_KEY']));
  const hasXAICredentials = Boolean(resolveProviderApiKey(undefined, env, ['XAI_API_KEY']));

  const hasAzureCredentials = Boolean(hasAzureApiKey || hasAzureClientCreds);
  const preferAzure = Boolean(
    !hasOpenAiCredentials &&
      hasAzureCredentials &&
      (env?.AZURE_DEPLOYMENT_NAME ?? getEnvString('AZURE_DEPLOYMENT_NAME')) &&
      (env?.AZURE_OPENAI_DEPLOYMENT_NAME ?? getEnvString('AZURE_OPENAI_DEPLOYMENT_NAME')),
  );
  const preferAnthropic = !hasOpenAiCredentials && hasAnthropicCredentials;
  const shouldUseFallbackDefaults =
    !preferAzure &&
    !hasOpenAiCredentials &&
    !hasAnthropicCredentials &&
    !hasGoogleAiStudioCredentials;
  const useVertexExpress =
    shouldUseFallbackDefaults && Boolean(resolveProviderApiKey(undefined, env, ['VERTEX_API_KEY']));
  const hasGoogleAdc =
    shouldUseFallbackDefaults && !useVertexExpress
      ? await hasGoogleDefaultCredentials()
      : undefined;
  const useGoogleVertexDefaults = useVertexExpress || !!hasGoogleAdc;
  const useNonGoogleFallbackDefaults = shouldUseFallbackDefaults && !useGoogleVertexDefaults;
  const hasCodexCredentials =
    useNonGoogleFallbackDefaults &&
    !hasMistralCredentials &&
    !hasXAICredentials &&
    hasCodexDefaultCredentials(env);

  return {
    hasAzureCredentials,
    hasGoogleAdc,
    hasOpenAiCredentials,
    preferAnthropic,
    preferAzure,
    useCodexDefaults: hasCodexCredentials,
    useGoogleAiStudioDefaults:
      !hasOpenAiCredentials && !hasAnthropicCredentials && hasGoogleAiStudioCredentials,
    useGoogleVertexDefaults,
    useMistralDefaults: useNonGoogleFallbackDefaults && hasMistralCredentials,
    useXAIDefaults: useNonGoogleFallbackDefaults && !hasMistralCredentials && hasXAICredentials,
  };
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

export async function getDefaultProviders(
  env?: EnvOverrides,
  { needsEmbeddings = false }: { needsEmbeddings?: boolean } = {},
): Promise<DefaultProviders> {
  const preferences = await getDefaultProviderPreferences(env);
  const {
    preferAnthropic,
    preferAzure,
    useCodexDefaults,
    useGoogleAiStudioDefaults,
    useGoogleVertexDefaults,
    useMistralDefaults,
    useXAIDefaults,
  } = preferences;

  const openAiProviders = getOpenAiProviders(env);

  let providers: Omit<DefaultProviders, 'embeddingProvider'> & { embeddingProvider?: ApiProvider };

  if (preferAzure) {
    logger.debug('Using Azure OpenAI default providers');
    const deploymentName =
      env?.AZURE_OPENAI_DEPLOYMENT_NAME ?? getEnvString('AZURE_OPENAI_DEPLOYMENT_NAME');
    if (!deploymentName) {
      throw new Error('AZURE_OPENAI_DEPLOYMENT_NAME must be set when using Azure OpenAI');
    }

    const azureProvider = new AzureChatCompletionProvider(deploymentName, { env });

    providers = {
      gradingJsonProvider: azureProvider,
      gradingProvider: azureProvider,
      moderationProvider: openAiProviders.moderationProvider,
      suggestionsProvider: azureProvider,
      synthesizeProvider: azureProvider,
      // Azure doesn't have web search by default
    };
  } else if (preferAnthropic) {
    logger.debug('Using Anthropic default providers');
    const anthropicProviders = getAnthropicProviders(env);

    providers = {
      gradingJsonProvider: anthropicProviders.gradingJsonProvider,
      gradingProvider: anthropicProviders.gradingProvider,
      llmRubricProvider: anthropicProviders.llmRubricProvider,
      moderationProvider: openAiProviders.moderationProvider,
      suggestionsProvider: anthropicProviders.suggestionsProvider,
      synthesizeProvider: anthropicProviders.synthesizeProvider,
      webSearchProvider: anthropicProviders.webSearchProvider,
    };
  } else if (useGoogleAiStudioDefaults) {
    logger.debug('Using Google AI Studio default providers');
    providers = {
      moderationProvider: openAiProviders.moderationProvider,
      ...getGoogleAiStudioProviders(env),
    };
  } else if (useGoogleVertexDefaults) {
    logger.debug('Using Google Vertex default providers');
    const vertexProviders = getGoogleVertexProviders(env);
    providers = {
      moderationProvider: openAiProviders.moderationProvider,
      ...vertexProviders,
      // Vertex embeddings require OAuth even when text uses an Express API key.
      embeddingProvider: preferences.hasGoogleAdc ? vertexProviders.embeddingProvider : undefined,
    };
  } else if (useMistralDefaults) {
    logger.debug('Using Mistral default providers');
    const mistralProviders = getMistralProviders(env);
    providers = {
      embeddingProvider: mistralProviders.embeddingProvider,
      gradingJsonProvider: mistralProviders.gradingJsonProvider,
      gradingProvider: mistralProviders.gradingProvider,
      moderationProvider: openAiProviders.moderationProvider,
      suggestionsProvider: mistralProviders.suggestionsProvider,
      synthesizeProvider: mistralProviders.synthesizeProvider,
      // Mistral doesn't have web search
    };
  } else if (useXAIDefaults) {
    logger.debug('Using xAI default providers');
    providers = {
      moderationProvider: openAiProviders.moderationProvider, // xAI doesn't expose a moderation API
      ...getXAIProviders(env),
    };
  } else if (useCodexDefaults) {
    logger.debug('Using Codex SDK default providers from ChatGPT/Codex credentials');
    providers = {
      moderationProvider: openAiProviders.moderationProvider,
      ...getCodexDefaultProviders(env),
    };
  } else {
    logger.debug('Using OpenAI default providers');

    providers = {
      embeddingProvider: preferences.hasOpenAiCredentials
        ? openAiProviders.embeddingProvider
        : undefined,
      gradingJsonProvider: openAiProviders.gradingJsonProvider,
      gradingProvider: openAiProviders.gradingProvider,
      moderationProvider: openAiProviders.moderationProvider,
      suggestionsProvider: openAiProviders.suggestionsProvider,
      synthesizeProvider: openAiProviders.gradingJsonProvider,
      webSearchProvider: openAiProviders.webSearchProvider,
    };
  }

  // If Azure Content Safety endpoint is available, use it for moderation
  if (env?.AZURE_CONTENT_SAFETY_ENDPOINT ?? getEnvString('AZURE_CONTENT_SAFETY_ENDPOINT')) {
    providers.moderationProvider = new AzureModerationProvider('text-content-safety', { env });
  }

  if (defaultCompletionProvider) {
    logger.debug(`Overriding default completion provider: ${defaultCompletionProvider.id()}`);
    COMPLETION_PROVIDERS.forEach((provider) => {
      providers[provider] = defaultCompletionProvider;
    });
  }

  const embeddingProvider =
    defaultEmbeddingProvider ??
    providers.embeddingProvider ??
    (await getEmbeddingFallback(env, preferences, needsEmbeddings)) ??
    openAiProviders.embeddingProvider;
  return { ...providers, embeddingProvider };
}
