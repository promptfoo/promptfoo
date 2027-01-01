import logger from '../logger';
import { hasGoogleSearchTool } from './google/util';
import {
  hasAnthropicSearchTool,
  hasResponsesSearchTool,
  isChatSearchModel,
  isCodexSearchEnabled,
} from './nativeSearch';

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
  if (typeof provider.hasWebSearchCapability === 'function') {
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
