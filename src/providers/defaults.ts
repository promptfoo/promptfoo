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
import { MistralEmbeddingProvider } from './mistral';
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

function getDefaultCredentials(env?: EnvOverrides) {
  const hasKey = (...keys: string[]) => Boolean(resolveProviderApiKey(undefined, env, keys));
  const hasAzure =
    hasKey('AZURE_API_KEY', 'AZURE_OPENAI_API_KEY') ||
    ((env?.AZURE_CLIENT_ID ?? getEnvString('AZURE_CLIENT_ID')) &&
      (env?.AZURE_CLIENT_SECRET ?? getEnvString('AZURE_CLIENT_SECRET')) &&
      (env?.AZURE_TENANT_ID ?? getEnvString('AZURE_TENANT_ID')));
  return {
    openAi: hasKey('OPENAI_API_KEY'),
    azureText:
      hasAzure &&
      (env?.AZURE_DEPLOYMENT_NAME ?? getEnvString('AZURE_DEPLOYMENT_NAME')) &&
      (env?.AZURE_OPENAI_DEPLOYMENT_NAME ?? getEnvString('AZURE_OPENAI_DEPLOYMENT_NAME')),
    azureEmbedding:
      hasAzure &&
      (env?.AZURE_OPENAI_EMBEDDING_DEPLOYMENT_NAME ??
        getEnvString('AZURE_OPENAI_EMBEDDING_DEPLOYMENT_NAME')),
    anthropic: hasKey('ANTHROPIC_API_KEY'),
    aiStudio: hasKey(...AI_STUDIO_API_KEYS),
    vertexExpress: hasKey('VERTEX_API_KEY'),
    mistral: hasKey('MISTRAL_API_KEY'),
    xAI: hasKey('XAI_API_KEY'),
    voyage: hasKey('VOYAGE_API_KEY'),
  };
}

/** Pick an alternative when the text provider has no native embedding deployment. */
async function getEmbeddingFallback(
  env: EnvOverrides | undefined,
  credentials: ReturnType<typeof getDefaultCredentials>,
  needsEmbeddings: boolean,
) {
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
  // Azure has historically used ADC as a last resort. Elsewhere, probe only
  // for embedding consumers. GoogleAuthManager reuses the text probe if any.
  if ((needsEmbeddings || credentials.azureText) && (await hasGoogleDefaultCredentials())) {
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

export async function getDefaultProviders(
  env?: EnvOverrides,
  { needsEmbeddings = false }: { needsEmbeddings?: boolean } = {},
): Promise<DefaultProviders> {
  const credentials = getDefaultCredentials(env);
  const openAi = getOpenAiProviders(env);
  const openAiDefaults = { ...openAi, synthesizeProvider: openAi.gradingJsonProvider };
  let providers: Omit<DefaultProviders, 'moderationProvider' | 'embeddingProvider'> & {
    embeddingProvider?: ApiProvider;
  };
  if (credentials.openAi) {
    providers = openAiDefaults;
  } else if (credentials.azureText) {
    const deploymentName = credentials.azureText;

    const azureProvider = new AzureChatCompletionProvider(deploymentName, { env });

    providers = {
      gradingJsonProvider: azureProvider,
      gradingProvider: azureProvider,
      suggestionsProvider: azureProvider,
      synthesizeProvider: azureProvider,
    };
  } else if (credentials.anthropic) {
    providers = getAnthropicProviders(env);
  } else if (credentials.aiStudio) {
    providers = getGoogleAiStudioProviders(env);
  } else if (credentials.vertexExpress || (await hasGoogleDefaultCredentials())) {
    providers = getGoogleVertexProviders(env);
    // Vertex embeddings require OAuth even when text uses an Express key.
    if (credentials.vertexExpress) {
      providers.embeddingProvider = undefined;
    }
  } else if (credentials.mistral) {
    providers = getMistralProviders(env);
  } else if (credentials.xAI) {
    providers = getXAIProviders(env);
  } else if (hasCodexDefaultCredentials(env)) {
    providers = getCodexDefaultProviders(env);
  } else {
    providers = { ...openAiDefaults, embeddingProvider: undefined };
  }
  logger.debug(`Using ${providers.gradingProvider.id()} for default grading`);

  const embeddingProvider =
    defaultEmbeddingProvider ??
    providers.embeddingProvider ??
    (await getEmbeddingFallback(env, credentials, needsEmbeddings)) ??
    openAi.embeddingProvider;
  const moderationProvider =
    (env?.AZURE_CONTENT_SAFETY_ENDPOINT ?? getEnvString('AZURE_CONTENT_SAFETY_ENDPOINT'))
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
