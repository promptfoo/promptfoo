import { GEMINI_DECISION_MODELS } from './google/modelCatalog';
import { GEMINI_FILE_TRANSCRIPTION_MODELS } from './google/transcription';
import { getGpt6Variant, isGpt6Model } from './openai/gpt6';
import {
  isOpenAiReasoningModel,
  isOpenAiResponsesOnlyModel,
  shouldDefaultToOpenAiResponses,
} from './openai/routing';
import { isOpenRouterEndpoint } from './openrouterBilling';

export { getGeminiTargetModels, LEGACY_GEMINI_FLASH_MODELS } from './google/modelCatalog';

export const GEMINI_ROBOTICS_STANDARD_MODEL = 'gemini-robotics-er-2-preview';

// Bare google:<model> IDs for these models default to the native Interactions API.
export const NATIVE_GOOGLE_INTERACTIONS_MODELS = new Set([
  'gemini-omni-1.2-flash',
  'gemini-omni-flash-preview',
  'gemini-omni-1.1-flash',
  ...GEMINI_FILE_TRANSCRIPTION_MODELS,
  GEMINI_ROBOTICS_STANDARD_MODEL,
]);

const GENERATE_CONTENT_MODEL_PREFIXES = ['gemini', 'gemma', 'codegemma', 'paligemma', 'lyria-'];

export function usesGenerateContentApi(modelName: string): boolean {
  return GENERATE_CONTENT_MODEL_PREFIXES.some((prefix) => modelName.startsWith(prefix));
}

// Nano Banana IDs omit the "-image" suffix used by other Gemini image models.
export const GEMINI_NANO_BANANA_MODELS = new Set([
  'gemini-nano-banana-2.1',
  'gemini-nano-banana-3',
]);

/** Dispatch metadata only; the Google factory still validates model availability. */
export function getGoogleProviderRoute(providerPath: string) {
  const [family, service, ...rest] = providerPath.split(':');
  if ((family !== 'google' && family !== 'palm') || service === undefined) {
    return undefined;
  }
  if (service === 'decisions' || (rest.length === 0 && GEMINI_DECISION_MODELS.has(service))) {
    return {
      api: 'decisions' as const,
      modelName: service === 'decisions' ? rest.join(':') : service,
      explicitService: service === 'decisions',
    };
  }
  if (rest.length > 0) {
    const modelName = rest.join(':');
    switch (service) {
      case 'chat':
        return {
          api: usesGenerateContentApi(modelName) ? 'generate-content' : 'generate-message',
          modelName,
          explicitService: true,
        } as const;
      case 'interactions':
      case 'live':
      case 'image':
      case 'video':
        return { api: service, modelName, explicitService: true };
      case 'embedding':
      case 'embeddings':
        return { api: 'embedding' as const, modelName, explicitService: true };
    }
  }
  // Unrecognized service prefixes use the raw second segment.
  const modelName = service;
  const api = NATIVE_GOOGLE_INTERACTIONS_MODELS.has(modelName)
    ? 'interactions'
    : modelName.includes('-image') || GEMINI_NANO_BANANA_MODELS.has(modelName)
      ? 'gemini-image'
      : usesGenerateContentApi(modelName)
        ? 'generate-content'
        : 'generate-message';
  return { api, modelName, explicitService: false } as const;
}

export { OPENAI_SHORTHAND_TOKEN_LIMIT_FIELDS } from './openai/outputLimit';

const NON_BASE_MODEL_PROVIDERS = ['http', 'ws', 'mcp', 'n8n', 'https', 'webhook', 'file', 'exec'];

export const isFoundationModelProvider = (providerId: string) => {
  return !NON_BASE_MODEL_PROVIDERS.some((provider) => providerId.startsWith(provider));
};

export function vertexResponsesId(model: string): string {
  return `vertex:responses:${model}`;
}

/** Token-limit field for native OpenAI and Azure targets in the configuration editor. */
export function getOpenAiTokenLimitField(
  providerId: string,
  config?: Record<string, unknown>,
): 'max_output_tokens' | 'max_completion_tokens' | undefined {
  const [family, subtype = '', deployment] = providerId.split(':', 3);
  const isAzure = family === 'azure' || family === 'azureopenai';
  if (
    (family === 'openai' &&
      (subtype === 'responses' ||
        shouldDefaultToOpenAiResponses(subtype) ||
        isOpenAiResponsesOnlyModel(subtype))) ||
    (isAzure && subtype === 'responses')
  ) {
    return 'max_output_tokens';
  }
  if (
    subtype === 'chat' &&
    ((family === 'openai' && isGpt6Model(deployment ?? config?.model)) ||
      (isAzure && isGpt6Model(config?.modelName ?? deployment)))
  ) {
    return 'max_completion_tokens';
  }
  return undefined;
}

/** Browser-safe token metadata backed by the provider's model-family predicates. */
export function getOpenAiChatTokenRoute(
  modelName: unknown,
): 'gpt6-chat' | 'max_completion_tokens' | 'max_tokens' {
  if (isGpt6Model(modelName)) {
    return 'gpt6-chat';
  }
  return typeof modelName === 'string' && isOpenAiReasoningModel(modelName)
    ? 'max_completion_tokens'
    : 'max_tokens';
}

/** Match Azure's generated completion cap versus its shared GPT-6 cap resolver. */
export function getAzureChatTokenRoute(
  modelName: unknown,
): 'azure-gpt6-chat' | 'azure-generated-chat' | undefined {
  const model = typeof modelName === 'string' ? modelName.toLowerCase() : '';
  if (!isGpt6Model(model)) {
    return undefined;
  }
  const variant = getGpt6Variant(model);
  return variant !== undefined && variant !== 'astra' ? 'azure-gpt6-chat' : 'azure-generated-chat';
}

/** Classify explicit endpoint options without reading server environment state. */
export function isOpenRouterEndpointConfig(
  config: Record<string, unknown> & { apiHost?: string; apiBaseUrl?: string },
  env?: {
    OPENAI_API_HOST?: string;
    OPENAI_API_BASE_URL?: string;
    OPENAI_BASE_URL?: string;
  },
): boolean {
  const apiHost = config.apiHost || (!config.apiBaseUrl && env?.OPENAI_API_HOST);
  return isOpenRouterEndpoint(
    apiHost
      ? `https://${apiHost}/v1`
      : config.apiBaseUrl || env?.OPENAI_API_BASE_URL || env?.OPENAI_BASE_URL || '',
  );
}

export const FILE_METADATA_KEY = '_promptfooFileMetadata';

/**
 * Identifier for manual user ratings in componentResults.
 * Used to distinguish human ratings from automated assertions.
 */
export const HUMAN_ASSERTION_TYPE = 'human' as const;
