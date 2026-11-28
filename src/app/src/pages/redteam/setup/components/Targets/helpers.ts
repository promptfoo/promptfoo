import { VERTEX_RESPONSES_PREFIX } from '../constants';

import type { ProviderOptions } from '../../types';

type VertexCap = number | string | null | undefined;

function getVertexTokenRoute(id = '') {
  const model = id.replace(/^vertex:(?:chat:)?/, '');
  if (id.startsWith(VERTEX_RESPONSES_PREFIX)) {
    return 'responses';
  }
  if (id.startsWith('vertex:live:')) {
    return 'live';
  }
  // The Vertex factory also routes these bare and chat-prefixed IDs to Interactions.
  if (
    id.startsWith('vertex:interactions:') ||
    [
      'gemini-omni-flash-preview',
      'gemini-omni-1.1-flash-preview',
      'gemini-robotics-er-2-preview',
    ].includes(model)
  ) {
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

// Google generation configs accept both ProtoJSON field spellings. Interactions
// normalizes each layer in insertion order, then overlays the next layer.
function getGenerationTokenLimit(
  fallback: VertexCap,
  ...layers: (Record<string, VertexCap> | undefined)[]
): VertexCap {
  let limit = fallback;
  for (const layer of layers) {
    for (const [key, value] of Object.entries(layer ?? {})) {
      if ((key === 'max_output_tokens' || key === 'maxOutputTokens') && value !== undefined) {
        limit = value;
      }
    }
  }
  return limit;
}

export function getVertexTokenLimit({ id, config = {} }: ProviderOptions): VertexCap {
  const route = getVertexTokenRoute(id);
  const { maxOutputTokens, max_tokens, generationConfig, passthrough } = config;
  if (route === 'responses') {
    return Object.prototype.hasOwnProperty.call(passthrough ?? {}, 'max_output_tokens')
      ? passthrough.max_output_tokens
      : config.max_output_tokens;
  }
  if (route === 'claude') {
    return (max_tokens || maxOutputTokens) ?? max_tokens;
  }
  // Preserve caps entered in older drafts when there is no native cap.
  if (route === 'interactions') {
    return getGenerationTokenLimit(
      max_tokens,
      {
        ...(maxOutputTokens !== undefined && { max_output_tokens: maxOutputTokens }),
        ...generationConfig,
      },
      passthrough?.generationConfig,
      passthrough?.generation_config,
    );
  }
  if (
    route === 'gemini' &&
    Object.prototype.hasOwnProperty.call(passthrough ?? {}, 'generationConfig')
  ) {
    // generateContent spreads passthrough over the request, replacing the entire object.
    return getGenerationTokenLimit(undefined, passthrough.generationConfig);
  }
  if (route === 'gemini' || route === 'live') {
    return getGenerationTokenLimit(max_tokens, { maxOutputTokens, ...generationConfig });
  }
  const topLevel = maxOutputTokens === undefined ? max_tokens : maxOutputTokens;
  return route === 'llama' ? (generationConfig?.maxOutputTokens ?? topLevel) : topLevel;
}

export function withVertexTokenLimit(target: ProviderOptions, value: number | undefined) {
  const config = structuredClone(target.config ?? {});
  const { generationConfig, passthrough } = config;
  const route = getVertexTokenRoute(target.id);
  if (route === 'responses') {
    delete passthrough?.max_output_tokens;
    return { ...config, max_output_tokens: value };
  }

  delete config.max_tokens;
  if (route === 'llama') {
    delete generationConfig?.maxOutputTokens;
  }
  if (route === 'interactions' || route === 'gemini' || route === 'live') {
    const layers = [generationConfig];
    if (route !== 'live') {
      layers.push(passthrough?.generationConfig);
    }
    if (route === 'interactions') {
      layers.push(passthrough?.generation_config);
    }
    for (const layer of layers) {
      delete layer?.maxOutputTokens;
      delete layer?.max_output_tokens;
    }
    if (
      route === 'gemini' &&
      Object.prototype.hasOwnProperty.call(passthrough ?? {}, 'generationConfig')
    ) {
      delete config.maxOutputTokens;
      passthrough.generationConfig = { ...passthrough.generationConfig, maxOutputTokens: value };
      return config;
    }
  }
  return { ...config, maxOutputTokens: value };
}

export function getVertexResponsesModelIdError(providerId?: string): string | null {
  if (!providerId?.startsWith(VERTEX_RESPONSES_PREFIX)) {
    return null;
  }
  const model = providerId.slice(VERTEX_RESPONSES_PREFIX.length);
  if (!model.trim()) {
    return 'Model ID is required';
  }
  return /[:\s]/.test(model)
    ? 'Enter a bare OpenAI model ID or a vertex:responses:<model> provider ID.'
    : null;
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

export function getProviderType(
  providerId?: string,
  config?: Record<string, unknown>,
): string | undefined {
  if (!providerId) {
    return undefined;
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
