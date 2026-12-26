import { type EnvVarKey, getEnvString } from '../envars';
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
import {
  getCodexDefaultProviders,
  hasCodexDefaultCredentials,
  inspectCodexDefaultProviders,
} from './openai/codexDefaults';
import { getOpenAiProviders } from './openai/defaults';
import { PerplexityProvider } from './perplexity';
import { VoyageEmbeddingProvider } from './voyage';
import { hasWebSearchCapability } from './webSearchUtils';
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
  const setting = (key: EnvVarKey) => env?.[key] ?? getEnvString(key);
  const hasAzure =
    hasKey('AZURE_API_KEY', 'AZURE_OPENAI_API_KEY') ||
    (setting('AZURE_CLIENT_ID') && setting('AZURE_CLIENT_SECRET') && setting('AZURE_TENANT_ID'));
  let adc: Promise<boolean> | undefined;
  return {
    hasAdc: () => (adc ??= hasGoogleDefaultCredentials(env)),
    openAi: hasKey('OPENAI_API_KEY'),
    azureText:
      hasAzure && setting('AZURE_DEPLOYMENT_NAME') && setting('AZURE_OPENAI_DEPLOYMENT_NAME'),
    azureEmbedding: hasAzure && setting('AZURE_OPENAI_EMBEDDING_DEPLOYMENT_NAME'),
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

type Assignments<T> = { [K in keyof DefaultProviders]: ApiProvider | T };
type TextProviders<T = never> = Omit<Assignments<T>, 'moderationProvider' | 'embeddingProvider'> & {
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

type ProviderId = Pick<ApiProvider, 'id'>;

function selection<T extends ProviderId>(
  env: EnvOverrides | undefined,
  codex: (env?: EnvOverrides) => TextProviders<T>,
) {
  return {
    env,
    credentials: getDefaultCredentials(env),
    codexFallback: () => (hasCodexDefaultCredentials(env) ? codex(env) : undefined),
  };
}

export async function getDefaultWebSearchProvider(
  env?: EnvOverrides,
): Promise<ApiProvider | undefined> {
  return selectWebSearchProvider(selection<ApiProvider>(env, getCodexDefaultProviders));
}

async function selectWebSearchProvider<T extends ProviderId>({
  env,
  credentials,
  codexFallback,
}: ReturnType<typeof selection<T>>) {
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
  return codexFallback()?.webSearchProvider ?? override;
}

export async function getDefaultProviders(
  env?: EnvOverrides,
  { needsEmbeddings = false }: { needsEmbeddings?: boolean } = {},
): Promise<DefaultProviders> {
  return selectDefaultProviders(
    selection<ApiProvider>(env, getCodexDefaultProviders),
    needsEmbeddings,
  );
}

/** Inspect assignments without creating a Codex workspace or registering SDK clients. */
export async function inspectDefaultProviders(
  env?: EnvOverrides,
): Promise<Assignments<ProviderId>> {
  const context = selection<ProviderId>(env, inspectCodexDefaultProviders);
  const defaults = await selectDefaultProviders(context, true);
  // Search can use a different service when the primary grader doesn't support it.
  return { ...defaults, webSearchProvider: await selectWebSearchProvider(context) };
}

async function selectDefaultProviders<T extends ProviderId>(
  { env, credentials, codexFallback }: ReturnType<typeof selection<T>>,
  needsEmbeddings: boolean,
): Promise<Assignments<T>> {
  const openAi = getOpenAiProviders(env);
  const openAiDefaults = { ...openAi, synthesizeProvider: openAi.gradingJsonProvider };
  const providers: TextProviders<T> = credentials.openAi
    ? openAiDefaults
    : ((await getAlternativeTextProviders(env, credentials)) ??
      codexFallback() ?? { ...openAiDefaults, embeddingProvider: undefined });
  logger.debug(`Using ${providers.gradingProvider.id()} for default grading`);

  const embeddingProvider =
    defaultEmbeddingProvider ??
    providers.embeddingProvider ??
    (await getEmbeddingFallback(env, credentials, needsEmbeddings)) ??
    openAi.embeddingProvider;
  const moderationProvider = credentials.azureModeration
    ? new AzureModerationProvider('text-content-safety', { env })
    : openAi.moderationProvider;
  const defaults: Assignments<T> = { ...providers, embeddingProvider, moderationProvider };

  if (defaultCompletionProvider) {
    logger.debug(`Overriding default completion provider: ${defaultCompletionProvider.id()}`);
    COMPLETION_PROVIDERS.forEach((provider) => {
      defaults[provider] = defaultCompletionProvider;
    });
  }

  return defaults;
}
