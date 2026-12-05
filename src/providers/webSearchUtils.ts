import logger from '../logger';
import { loadApiProvider } from '../providers/index';
import { DEFAULT_AI_STUDIO_MODEL } from './google/ai.studio';
import { hasGoogleSearchTool } from './google/util';
import { DEFAULT_VERTEX_MODEL } from './google/vertex';
import {
  hasAnthropicSearchTool,
  hasResponsesSearchTool,
  isChatSearchModel,
  isCodexSearchEnabled,
} from './searchCapabilities';

import type { ApiProvider } from '../types/index';

function getProviderId(provider: ApiProvider): string | null {
  if (typeof provider.id !== 'function') {
    return null;
  }

  try {
    return provider.id();
  } catch (err) {
    logger.debug(`Failed to read provider id: ${err}`);
    return null;
  }
}

export function hasWebSearchCapability(provider: ApiProvider | null | undefined): boolean {
  if (!provider) {
    return false;
  }
  if (provider.hasWebSearchCapability) {
    return provider.hasWebSearchCapability();
  }

  // Custom providers may identify the underlying API by its route.
  const id = getProviderId(provider);
  if (!id) {
    return false;
  }
  const config = provider.config;
  if (id.includes('perplexity')) {
    return true;
  }
  if (id.includes('anthropic') && hasAnthropicSearchTool(config)) {
    return true;
  }
  const isGoogle =
    id.includes('google') ||
    id.includes('gemini') ||
    id.includes('vertex') ||
    id.startsWith('palm:');
  if (isGoogle && hasGoogleSearchTool(config)) {
    return true;
  }
  if (id.includes('xai') && config?.search_parameters?.mode === 'on') {
    return true;
  }
  if (id.includes('xai:responses') && hasResponsesSearchTool(config, 'xai')) {
    return true;
  }
  if (id.includes('openai:responses') && hasResponsesSearchTool(config)) {
    return true;
  }
  if (id.startsWith('openai:chat:')) {
    const model =
      'modelName' in provider && typeof provider.modelName === 'string' ? provider.modelName : id;
    return isChatSearchModel(model, config?.passthrough);
  }
  return id.startsWith('openai:codex') && isCodexSearchEnabled(config);
}

export async function loadWebSearchProvider(preferAnthropic = false): Promise<ApiProvider | null> {
  const anthropic = {
    id: 'anthropic:messages:claude-opus-5-5',
    tool: { type: 'web_search_20260209', name: 'web_search', max_uses: 5 },
  };
  const openai = { id: 'openai:responses:gpt-6-sol', tool: { type: 'web_search' } };
  const candidates = [
    ...(preferAnthropic ? [anthropic, openai] : [openai, anthropic]),
    { id: 'perplexity:sonar-pro' },
    { id: `google:${DEFAULT_AI_STUDIO_MODEL}`, tool: { googleSearch: {} } },
    { id: `vertex:${DEFAULT_VERTEX_MODEL}`, tool: { googleSearch: {} } },
    { id: 'xai:responses:grok-4.3', tool: { type: 'web_search' } },
  ];

  for (const { id, tool } of candidates) {
    try {
      const provider = tool
        ? await loadApiProvider(id, { options: { config: { tools: [tool] } } })
        : await loadApiProvider(id);
      if (hasWebSearchCapability(provider)) {
        logger.info(`Using ${getProviderId(provider) ?? id} as web search provider`);
        return provider;
      }
      logger.debug(`Loaded provider ${id} does not support web search`);
    } catch (err) {
      logger.debug(`Failed to load ${id} provider: ${err}`);
    }
  }
  return null;
}
