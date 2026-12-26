import { getVertexResponsesModel, vertexResponsesModelError } from '@promptfoo/contracts';
import {
  GEMINI_ROBOTICS_STANDARD_MODEL,
  getAzureChatTokenRoute,
  getGoogleProviderRoute,
  getOpenAiChatTokenRoute,
  getOpenAiTokenLimitField,
  isOpenRouterEndpointConfig,
} from '@promptfoo/providers/constants';
import { DEFAULT_OPENAI_TARGET_ID, VERTEX_RESPONSES_PREFIX } from '../constants';

import type { ProviderOptions } from '../../types';

type VertexCap = number | string | null | undefined;

// Convert nonblank safe-integer strings for cap transfers; leave templates unchanged.
// Callers decide which migrations require normalization.
export function normalizeTokenLimitForTransfer(value: VertexCap): VertexCap {
  return typeof value === 'string' && value.trim() !== '' && Number.isSafeInteger(Number(value))
    ? Number(value)
    : value;
}

export function usesResponsesTokenLimit(id = '') {
  return isVertexResponsesId(id) || getOpenAiTokenLimitField(id) === 'max_output_tokens';
}

function getNativeModelId(id: string) {
  return id.replace(/^(?:vertex|google|palm):(?:chat:)?/, '');
}

export function isNativeModelIdPrefix(id = '', prefix = '') {
  const model = getNativeModelId(id);
  const modelPrefix = getNativeModelId(prefix);
  return (
    id.startsWith(prefix) ||
    (model !== id &&
      modelPrefix !== prefix &&
      (model.startsWith(modelPrefix) || `chat:${model}`.startsWith(modelPrefix)))
  );
}

export function getVertexTokenRoute(id = '', config?: VertexConfig) {
  const model = getNativeModelId(id);
  if (usesResponsesTokenLimit(id)) {
    return 'responses';
  }
  const google = getGoogleProviderRoute(id);
  if (google) {
    switch (google.api) {
      case 'interactions':
      case 'live':
        return google.api;
      case 'generate-content':
      case 'gemini-image':
        return 'gemini';
      case 'generate-message':
        return 'google-legacy';
      default:
        return undefined;
    }
  }
  if (id.startsWith('vertex:interactions:')) {
    return 'interactions';
  }
  if (id.startsWith('vertex:live:')) {
    return 'live';
  }
  if (!isVertexTextTarget(id)) {
    if (isOpenAiChatProviderId(id) || /^openai:(?:gpt-\d|o[134])/.test(id)) {
      const configuredModel =
        typeof config?.model === 'string' && config.model.trim() ? config.model : undefined;
      // Bare Chat IDs use the same default OpenAI model as the provider registry.
      const modelId =
        (id === 'openai:chat' ? '' : id.replace(/^openai:(?:chat:)?/, '')) ||
        configuredModel ||
        DEFAULT_OPENAI_TARGET_ID.slice('openai:'.length);
      const chatModel =
        typeof config?.passthrough?.model === 'string' ? config.passthrough.model : modelId;
      return getOpenAiChatTokenRoute(chatModel);
    }
    const [family, api, ...deployment] = id.split(':');
    if ((family === 'azure' || family === 'azureopenai') && api === 'chat') {
      const modelName =
        typeof config?.passthrough?.model === 'string'
          ? config.passthrough.model
          : (config?.modelName ?? deployment.join(':'));
      return getAzureChatTokenRoute(modelName);
    }
    return undefined;
  }
  // The Vertex factory also routes these bare and chat-prefixed IDs to Interactions.
  if (['gemini-omni-flash-preview', 'gemini-omni-1.1-flash-preview'].includes(model)) {
    return 'interactions';
  }
  if (model.includes('claude')) {
    return 'claude';
  }
  if (model.includes('gemini')) {
    return 'gemini';
  }
  return model.includes('llama') ? 'llama' : 'other';
}

type TokenKey = 'max_tokens' | 'max_completion_tokens' | 'max_output_tokens' | 'maxOutputTokens';
type VertexConfig = ProviderOptions['config'];

export function isVertexTextTarget(id = '') {
  return id.startsWith('vertex:') && !/^vertex:(?:embeddings?|video)(?::|$)/.test(id);
}

/** Choose the endpoint field from the current ID, including in-place provider changes. */
export function getVertexEndpointField(
  id = '',
  config?: VertexConfig,
  editingHostId?: string,
): 'host' | 'baseUrl' | 'fixed' {
  if (!id.startsWith('vertex:')) {
    return 'baseUrl';
  }
  if (/^vertex:(?:live|video)(?::|$)/.test(id)) {
    return 'fixed';
  }
  const route = getVertexTokenRoute(id, config);
  if (route === 'responses') {
    // A Responses base URL already includes the publisher path. A bare host does not.
    // Keep the host input mounted while the user clears and retypes its value.
    return (config?.apiHost || editingHostId === id) && !config?.apiBaseUrl ? 'host' : 'baseUrl';
  }
  return route === 'interactions' || getNativeModelId(id) === GEMINI_ROBOTICS_STANDARD_MODEL
    ? 'baseUrl'
    : 'host';
}

/** Only an HTTPS origin can be moved to apiHost without changing its meaning. */
export function getVertexHostFromBaseUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^https:\/\/[^/?#@\\\s{}]+\/?$/i.test(value)) {
    return undefined;
  }
  return URL.canParse(value) ? new URL(value).host : undefined;
}

export function usesNativeGoogleTokenLimit(id = '') {
  if (!getGoogleProviderRoute(id)) {
    return false;
  }
  const route = getVertexTokenRoute(id);
  return (
    route === 'gemini' || route === 'interactions' || route === 'live' || route === 'google-legacy'
  );
}

export function isAzureChatProviderId(id = '') {
  const [family, api] = id.split(':');
  return (family === 'azure' || family === 'azureopenai') && api === 'chat';
}

/** Normal field displayed by Foundation for OpenAI and Azure. */
export function getFoundationOpenAiTokenLimitField(route: ReturnType<typeof getVertexTokenRoute>) {
  switch (route) {
    case 'responses':
      return 'max_output_tokens';
    case 'gpt6-chat':
    case 'max_completion_tokens':
    case 'azure-gpt6-chat':
    case 'azure-generated-chat':
      return 'max_completion_tokens';
  }
}

function tokenField(container: VertexConfig, key: TokenKey, fallback?: VertexCap) {
  const value: VertexCap = container[key] === undefined ? fallback : container[key];
  return { container, key, value };
}

type TokenField = ReturnType<typeof tokenField>;

// A spread over the provider's generated field retains its insertion position.
// Keep the original field's location so editing it preserves prompt override precedence.
function generationTokenField(
  layer: VertexConfig | undefined,
  fallback: TokenField,
  generatedKey?: TokenKey,
) {
  let result = fallback;
  const keys = new Set([generatedKey, ...Object.keys(layer ?? {})]);
  for (const key of keys) {
    if ((key === 'maxOutputTokens' || key === 'max_output_tokens') && layer?.[key] !== undefined) {
      result = tokenField(layer, key);
    }
  }
  return result;
}

function geminiPassthroughKey(passthrough?: VertexConfig) {
  if (Object.prototype.hasOwnProperty.call(passthrough ?? {}, 'generation_config')) {
    return 'generation_config';
  }
  return Object.prototype.hasOwnProperty.call(passthrough ?? {}, 'generationConfig')
    ? 'generationConfig'
    : undefined;
}

function getVertexTokenField(
  route: ReturnType<typeof getVertexTokenRoute>,
  config: VertexConfig,
  env?: ProviderOptions['env'],
) {
  const { generationConfig, passthrough, max_tokens, maxOutputTokens } = config;
  // Older drafts used max_tokens. Editing a legacy-only draft writes a supported field.
  const top = tokenField(config, 'maxOutputTokens', max_tokens);
  switch (route) {
    case 'azure-generated-chat': {
      // Azure's legacy Astra and unknown GPT-6 models use a generated completion
      // cap. Only a completion passthrough overrides it; typed null falls back.
      if (Object.prototype.hasOwnProperty.call(passthrough ?? {}, 'max_completion_tokens')) {
        return tokenField(passthrough, 'max_completion_tokens');
      }
      return config.max_completion_tokens == null && max_tokens != null
        ? tokenField(config, 'max_tokens')
        : tokenField(config, 'max_completion_tokens');
    }
    case 'gpt6-chat':
    case 'azure-gpt6-chat': {
      // resolveGpt6ChatOutputCap selects a field before applying null suppression.
      const normal = tokenField(config, 'max_completion_tokens');
      const raw = tokenField(passthrough ?? {}, 'max_tokens');
      const openRouter = route === 'gpt6-chat' && isOpenRouterEndpointConfig(config, env);
      return (
        [
          tokenField(passthrough ?? {}, 'max_completion_tokens'),
          // Display the native raw fallback, but edit the normal field so the
          // saved cap is also visible when reopening in the foundation editor.
          ...(openRouter
            ? [raw, normal]
            : [tokenField(config, 'max_completion_tokens', raw.value)]),
          tokenField(config, 'max_tokens'),
        ].find((field) => field.value !== undefined) ?? normal
      );
    }
    case 'max_tokens':
    case 'max_completion_tokens':
      return tokenField(passthrough?.[route] === undefined ? config : passthrough, route);
    case 'responses':
      return tokenField(
        Object.prototype.hasOwnProperty.call(passthrough ?? {}, 'max_output_tokens')
          ? passthrough
          : config,
        'max_output_tokens',
      );
    case 'google-legacy':
      return tokenField(config, 'maxOutputTokens');
    case 'claude':
      // Vertex Claude reads the nested value first and treats zero as unset.
      if (generationConfig?.maxOutputTokens) {
        return tokenField(generationConfig, 'maxOutputTokens');
      }
      return max_tokens || maxOutputTokens === undefined ? tokenField(config, 'max_tokens') : top;
    case 'llama':
      return generationConfig?.maxOutputTokens == null
        ? top
        : tokenField(generationConfig, 'maxOutputTokens');
    case 'interactions': {
      const native = generationTokenField(
        generationConfig,
        top,
        maxOutputTokens === undefined ? undefined : 'max_output_tokens',
      );
      const camel = generationTokenField(passthrough?.generationConfig, native);
      return generationTokenField(passthrough?.generation_config, camel);
    }
    case 'gemini': {
      // A camel-case passthrough generationConfig replaces the generated object.
      // A raw generation_config can also supply the active token field.
      const key = geminiPassthroughKey(passthrough);
      if (key) {
        const layer = passthrough[key] ?? {};
        return generationTokenField(layer, tokenField(layer, 'maxOutputTokens', max_tokens));
      }
      return generationTokenField(generationConfig, top, 'maxOutputTokens');
    }
    case 'live':
      return generationTokenField(generationConfig, top, 'maxOutputTokens');
    default:
      return top;
  }
}

export function getVertexTokenLimit({ id, config, env }: ProviderOptions): VertexCap {
  const route = getVertexTokenRoute(id, config);
  return route && getVertexTokenField(route, config ?? {}, env).value;
}

// A prompt can replace the selected native layer and expose this top-level fallback.
export function hasNativeTokenLimitFallback({ id, config, env }: ProviderOptions) {
  if (config?.maxOutputTokens === undefined) {
    return false;
  }
  const field = getVertexTokenField(getVertexTokenRoute(id, config), config, env);
  return field.container !== config || field.key !== 'maxOutputTokens';
}

export function withVertexTokenLimit(target: ProviderOptions, value: VertexCap) {
  const config = structuredClone(target.config ?? {});
  const { generationConfig, passthrough } = config;
  const route = getVertexTokenRoute(target.id, config);
  if (route === 'claude') {
    // An imported null permits Claude's configured fallback. Only a user edit
    // or an explicit clear should remove it.
    if (value !== null) {
      delete generationConfig?.maxOutputTokens;
      delete config.maxOutputTokens;
    }
    if (value !== undefined) {
      config.max_tokens = value;
      return config;
    }
  }
  if (value !== undefined) {
    if (route === 'gemini') {
      const key = geminiPassthroughKey(passthrough);
      if (key) {
        // The adapter always creates generationConfig. Override that same wire key
        // so a lower cap and a raw snake-case override cannot both be transmitted.
        if (key === 'generation_config') {
          const {
            maxOutputTokens: _camel,
            max_output_tokens: _snake,
            ...siblings
          } = passthrough.generationConfig ?? {};
          passthrough.generationConfig = { ...siblings, ...passthrough[key] };
          delete passthrough[key];
        } else if (!isRecord(passthrough[key])) {
          passthrough[key] = {};
        }
      }
    }
    const field = getVertexTokenField(route, config, target.env);
    if ((route === 'gemini' || route === 'live') && field.container !== config) {
      delete field.container.max_output_tokens;
      field.container.maxOutputTokens = value;
    } else {
      field.container[field.key] = value;
    }
    // Older native drafts can be reopened as Claude, where this spelling takes priority.
    if (
      isVertexTextTarget(target.id) &&
      route !== 'responses' &&
      route !== 'claude' &&
      config.max_tokens !== undefined
    ) {
      config.max_tokens = value;
    }
    return config;
  }

  // An explicit clear must not leave a dormant top-level alias that a later
  // model/API switch can revive. Keep each route's raw and nested field rules.
  delete config.max_tokens;
  delete config.max_completion_tokens;
  delete config.max_output_tokens;
  delete config.maxOutputTokens;
  if (route === 'gpt6-chat' || route === 'azure-gpt6-chat' || route === 'azure-generated-chat') {
    delete passthrough?.max_tokens;
    delete passthrough?.max_completion_tokens;
    return config;
  }
  if (route === 'responses' || route === 'max_tokens' || route === 'max_completion_tokens') {
    const key = route === 'responses' ? 'max_output_tokens' : route;
    delete passthrough?.[key];
    return config;
  }
  if (route === 'llama') {
    delete generationConfig?.maxOutputTokens;
  }
  if (route === 'interactions' || route === 'gemini' || route === 'live') {
    const layers =
      route === 'live'
        ? [generationConfig]
        : [generationConfig, passthrough?.generationConfig, passthrough?.generation_config];
    for (const layer of layers) {
      delete layer?.maxOutputTokens;
      delete layer?.max_output_tokens;
    }
  }
  return config;
}

// A provider switch writes the destination's normal field. Explicit passthrough
// overrides retain their request precedence in the active editor.
export function transferVertexTokenLimit(source: ProviderOptions, id: string, value: VertexCap) {
  // Changing the ID of an uncapped source leaves existing destination settings alone.
  if (value == null) {
    return source.config;
  }
  const target = { ...source, id };
  const route = getVertexTokenRoute(id, source.config);
  if (route === 'google-legacy' && getVertexTokenLimit(target) !== undefined) {
    return source.config;
  }
  if (
    route === 'gemini' ||
    route === 'interactions' ||
    route === 'live' ||
    route === 'google-legacy'
  ) {
    return getVertexTokenLimit(target) === value
      ? source.config
      : withVertexTokenLimit(target, value);
  }
  const key =
    route === 'responses'
      ? 'max_output_tokens'
      : route === 'max_completion_tokens' ||
          route === 'gpt6-chat' ||
          route === 'azure-gpt6-chat' ||
          route === 'azure-generated-chat'
        ? 'max_completion_tokens'
        : 'max_tokens';
  const config = { ...source.config };
  // Known routes and Azure's ordinary Chat fallback migrate the normal cap.
  // Unclassified destinations may still use another alias, so retain those settings.
  if (route !== undefined || isAzureChatProviderId(id)) {
    delete config.max_tokens;
    delete config.max_completion_tokens;
    delete config.max_output_tokens;
  }
  return { ...config, [key]: value };
}

export function isVertexResponsesId(id?: string): boolean {
  return getVertexResponsesModel(id) !== undefined;
}

export function getVertexResponsesTarget(target?: ProviderOptions | null) {
  const model = getVertexResponsesModel(target?.id, target?.config?.model);
  return model === undefined
    ? undefined
    : { model, error: vertexResponsesModelError(model, target?.config) };
}

export function parseVertexResponsesInput(input: string) {
  const value = input.trim();
  const model = getVertexResponsesModel(value, value) ?? value;
  return { model, id: model === value ? VERTEX_RESPONSES_PREFIX + model : value };
}

type LocalOpenAiProviderType = 'llamafile' | 'vllm' | 'text-generation-webui';

export function isOpenAiChatProviderId(providerId?: string): boolean {
  return providerId === 'openai:chat' || providerId?.startsWith('openai:chat:') === true;
}

export function isBedrockAgentProviderId(providerId?: string): boolean {
  return (
    providerId === 'bedrock:agents' ||
    providerId?.startsWith('bedrock:agents:') === true ||
    providerId?.startsWith('bedrock-agent:') === true
  );
}

export function isLocalOpenAiProviderType(type: unknown): type is LocalOpenAiProviderType {
  return type === 'llamafile' || type === 'vllm' || type === 'text-generation-webui';
}

export function getLocalProviderConfig(providerType: string): Record<string, unknown> | undefined {
  const apiBaseUrl =
    providerType === 'llamafile'
      ? 'http://localhost:8080/v1'
      : providerType === 'vllm'
        ? 'http://localhost:8000/v1'
        : providerType === 'text-generation-webui'
          ? 'http://localhost:5000/v1'
          : undefined;
  return apiBaseUrl
    ? { type: providerType, apiBaseUrl, apiKeyRequired: false, useDefaultApiKey: false }
    : undefined;
}

export function hasCustomOpenAiBaseUrl(config?: Record<string, unknown>): boolean {
  const baseUrl = config?.apiHost ? `https://${config.apiHost}/v1` : config?.apiBaseUrl;
  return (
    typeof baseUrl === 'string' &&
    baseUrl.trim().length > 0 &&
    baseUrl.trim().replace(/\/+$/, '') !== 'https://api.openai.com/v1'
  );
}

export function withLocalProviderType(
  providerId: string | undefined,
  config: Record<string, unknown>,
  providerType?: string,
): Record<string, unknown> {
  // The runtime ID identifies the protocol; retain the local editor choice in
  // the config, as we already do for WebSocket targets. It is not a model option.
  return isOpenAiChatProviderId(providerId) && isLocalOpenAiProviderType(providerType)
    ? {
        apiKeyRequired: false,
        ...config,
        useDefaultApiKey:
          typeof config.useDefaultApiKey === 'boolean' ||
          typeof config.useDefaultApiKey === 'string'
            ? config.useDefaultApiKey
            : false,
        type: providerType,
        // A complete JSON replacement must not fall back to OpenAI's ambient endpoint.
        apiBaseUrl:
          typeof config.apiBaseUrl === 'string' && config.apiBaseUrl.trim()
            ? config.apiBaseUrl
            : getLocalProviderConfig(providerType)?.apiBaseUrl,
      }
    : config;
}

const PROVIDER_OPTION_KEYS = new Set([
  'id',
  'label',
  'config',
  'prompts',
  'transform',
  'delay',
  'env',
  'inputs',
]);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

export const isProviderOptionsMap = (value: unknown): value is Record<string, unknown> =>
  isRecord(value) &&
  Object.keys(value).some((key) => !PROVIDER_OPTION_KEYS.has(key)) &&
  Object.values(value).every(isRecord);

// Preserve editable selector strings so persistence can redact their references.
// Runtime requests accept only an explicit boolean opt-in to ambient credentials.
export function normalizeLocalProviders<T>(
  providers: T,
  { forRuntime = false }: { forRuntime?: boolean } = {},
): T {
  const normalizeOptions = (provider: unknown, id?: string): unknown => {
    if (!isRecord(provider) || !isRecord(provider.config)) {
      return provider;
    }
    const config = withLocalProviderType(
      id ?? (typeof provider.id === 'string' ? provider.id : undefined),
      provider.config,
      typeof provider.config.type === 'string' ? provider.config.type : undefined,
    );
    if (config === provider.config) {
      return provider;
    }
    return {
      ...provider,
      config: forRuntime
        ? { ...config, useDefaultApiKey: config.useDefaultApiKey === true }
        : config,
    };
  };
  const normalize = (provider: unknown): unknown =>
    isProviderOptionsMap(provider)
      ? Object.fromEntries(
          Object.entries(provider).map(([id, options]) => [id, normalizeOptions(options, id)]),
        )
      : normalizeOptions(provider);
  return (Array.isArray(providers) ? providers.map(normalize) : normalize(providers)) as T;
}

// Both SDK IDs are accepted by the runtime, with an optional model suffix.
export function isCodexSdkProviderId(providerId: string): boolean {
  return /^openai:codex(?:-sdk)?(?::|$)/.test(providerId);
}

export function getProviderType(
  providerId?: string,
  config?: Record<string, unknown>,
): string | undefined {
  if (!providerId) {
    return undefined;
  }

  if (isCodexSdkProviderId(providerId)) {
    return 'codex-sdk';
  }

  if (providerId === 'openai:codex-security' || providerId.startsWith('openai:codex-security:')) {
    return 'codex-security';
  }

  if (isBedrockAgentProviderId(providerId)) {
    return 'bedrock-agent';
  }

  if (isOpenAiChatProviderId(providerId)) {
    if (isLocalOpenAiProviderType(config?.type)) {
      return config.type;
    }
    // Older compatible-server configs have no UI type. Keep every server option
    // editable without guessing the server product from its hostname or port.
    if (hasCustomOpenAiBaseUrl(config)) {
      return 'custom';
    }
  }

  if (providerId.startsWith('file://')) {
    if (/\.(js|ts)(?::[^/\\]+)?$/i.test(providerId)) {
      return 'javascript';
    }
    if (/\.py(?::[^/\\]+)?$/i.test(providerId)) {
      return 'python';
    }
    if (/\.go(?::[^/\\]+)?$/i.test(providerId)) {
      return 'go';
    }
    if (/\.(sh|bat|cmd|ps1)(?::[^/\\]+)?$/i.test(providerId)) {
      return 'shell';
    }
    return 'file';
  }

  // Handle provider formats like 'openrouter:openai/gpt-6-sol' or 'azure:chat:'
  const providerType = providerId.includes(':') ? providerId.split(':')[0] : providerId;
  if (providerType === 'https') {
    return 'http';
  }
  if (providerType === 'ws' || providerType === 'wss') {
    return 'websocket';
  }

  // Runtime provider prefixes can differ from the target selector's UI types.
  if (providerType === 'azureopenai') {
    return 'azure';
  }
  if (providerType === 'togetherai') {
    return 'together';
  }
  if (providerType === 'llama') {
    return 'llama.cpp';
  }

  return providerType;
}
