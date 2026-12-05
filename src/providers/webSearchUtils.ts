import logger from '../logger';
import { loadApiProvider } from '../providers/index';
import { hasAnthropicSearchTool, hasXaiSearchTool } from './declaredSearchTools';
import { DEFAULT_AI_STUDIO_MODEL } from './google/ai.studio';
import { hasGoogleSearchTool } from './google/util';
import { DEFAULT_VERTEX_MODEL } from './google/vertex';
import { hasResponsesSearchTool, isChatSearchModel, isCodexSearchEnabled } from './openai/search';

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
  if (id.includes('xai:responses') && hasXaiSearchTool(config)) {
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

/**
 * Load a provider with web search capabilities.
 * Tries multiple providers in order of preference until one succeeds.
 * Uses the latest and most capable models from each provider with specific checkpoint IDs.
 *
 * @param preferAnthropic Whether to try Anthropic first (true) or OpenAI first (false)
 * @returns A provider with web search capabilities or null
 */
export async function loadWebSearchProvider(
  preferAnthropic: boolean = false,
): Promise<ApiProvider | null> {
  const providerLoader =
    (name: string, ...args: Parameters<typeof loadApiProvider>) =>
    async () => {
      try {
        return await loadApiProvider(...args);
      } catch (err) {
        logger.debug(`Failed to load ${name} provider: ${err}`);
        return null;
      }
    };

  const loadAnthropicWebSearch = providerLoader(
    'Anthropic web search',
    'anthropic:messages:claude-opus-5-5',
    {
      options: {
        config: {
          tools: [
            {
              type: 'web_search_20260209',
              name: 'web_search',
              max_uses: 5,
            },
          ],
        },
      },
    },
  );

  const loadOpenAIWebSearch = providerLoader('OpenAI web search', 'openai:responses:gpt-6-sol', {
    options: {
      config: { tools: [{ type: 'web_search' }] },
    },
  });

  // Perplexity Sonar Pro (built-in web search)
  const loadPerplexity = providerLoader('Perplexity', 'perplexity:sonar-pro');

  // Google Gemini with googleSearch tool
  const loadGoogleWebSearch = providerLoader(
    'Google web search',
    `google:${DEFAULT_AI_STUDIO_MODEL}`,
    {
      options: {
        config: { tools: [{ googleSearch: {} }] },
      },
    },
  );

  // Vertex AI Gemini with googleSearch tool
  const loadVertexWebSearch = providerLoader(
    'Vertex web search',
    `vertex:${DEFAULT_VERTEX_MODEL}`,
    {
      options: {
        config: { tools: [{ googleSearch: {} }] },
      },
    },
  );

  // xAI Grok 4.3 with Responses API web search (available to US and EU accounts)
  const loadXaiWebSearch = providerLoader('xAI web search', 'xai:responses:grok-4.3', {
    options: {
      config: { tools: [{ type: 'web_search' }] },
    },
  });

  // Order providers based on preference
  const providers = [
    preferAnthropic ? loadAnthropicWebSearch : loadOpenAIWebSearch,
    preferAnthropic ? loadOpenAIWebSearch : loadAnthropicWebSearch,
    loadPerplexity,
    loadGoogleWebSearch,
    loadVertexWebSearch,
    loadXaiWebSearch,
  ];

  for (const getProvider of providers) {
    const provider = await getProvider();
    if (provider && hasWebSearchCapability(provider)) {
      logger.info(`Using ${getProviderId(provider) ?? 'loaded provider'} as web search provider`);
      return provider;
    }
    if (provider) {
      logger.debug(
        `Loaded provider ${getProviderId(provider) ?? 'unknown'} does not support web search`,
      );
    }
  }

  return null;
}
