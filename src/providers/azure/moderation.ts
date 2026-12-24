import crypto from 'node:crypto';

import { getCache, isCacheEnabled } from '../../cache';
import { type EnvVarKey, getEnvString, getProviderEnvString } from '../../envars';
import logger from '../../logger';
import { fetchWithProxy } from '../../util/fetch/index';
import { resolveProviderApiKey } from '../credentials';
import { resolveProviderEnv } from '../env';
import { getRequestTimeoutMs } from '../shared';
import { AzureGenericProvider } from './generic';

import type {
  ApiModerationProvider,
  ModerationFlag,
  ProviderModerationResponse,
} from '../../types/index';

const AZURE_MODERATION_MODELS = [
  { id: 'text-content-safety', maxTokens: 10000, capabilities: ['text'] },
];

type AzureModerationModelId = string;
export type AzureModerationCategory = 'Hate' | 'SelfHarm' | 'Sexual' | 'Violence';

interface AzureTextCategoriesAnalysis {
  category: AzureModerationCategory;
  severity: number;
}

interface AzureTextBlocklistMatch {
  blocklistName: string;
  blocklistItemId: string;
  blocklistItemText: string;
}

interface AzureAnalyzeTextResult {
  categoriesAnalysis?: AzureTextCategoriesAnalysis[];
  blocklistsMatch?: AzureTextBlocklistMatch[];
}

interface AzureModerationConfig {
  apiKey?: string;
  apiKeyEnvar?: string;
  endpoint?: string;
  apiVersion?: string;
  headers?: Record<string, string>;
  blocklistNames?: string[];
  haltOnBlocklistHit?: boolean;
  passthrough?: Record<string, any>;
}

function hashCacheValue(value: unknown): string {
  const serialized = typeof value === 'string' ? value : JSON.stringify(value);
  return crypto
    .createHmac('sha256', 'promptfoo:azure:moderation-cache-key:v1')
    .update(serialized ?? String(value))
    .digest('hex');
}

export function parseAzureModerationResponse(
  data: AzureAnalyzeTextResult,
): ProviderModerationResponse {
  try {
    logger.debug('Azure Content Safety API response', {
      categoryCount: data?.categoriesAnalysis?.length ?? 0,
      blocklistMatchCount:
        data?.blocklistsMatch?.length ??
        (data as any)?.blocklists_match?.length ??
        (data as any)?.blocklistsMatch?.length ??
        0,
    });

    const blocklistMatches = data?.blocklistsMatch || (data as any)?.blocklists_match || [];

    // A 2xx body with an error object, or without the categoriesAnalysis
    // array, means the content was never classified. Report an error instead
    // of a clean verdict, unless a blocklist match already proves a flag.
    // An empty categoriesAnalysis array stays valid. Azure permits it when
    // haltOnBlocklistHit stops further analysis.
    if (
      !data ||
      typeof data !== 'object' ||
      (data as any).error ||
      (!Array.isArray(data.categoriesAnalysis) &&
        !(Array.isArray(blocklistMatches) && blocklistMatches.length > 0))
    ) {
      logger.error('Azure Content Safety API returned invalid response: no categoriesAnalysis');
      return { flags: [], error: 'Failed to parse moderation response' };
    }

    const categories = Array.isArray(data.categoriesAnalysis) ? data.categoriesAnalysis : [];

    const flags: ModerationFlag[] = [];

    for (const analysis of categories) {
      if (analysis.severity > 0) {
        const confidence = analysis.severity / 7;

        flags.push({
          code: analysis.category.toLowerCase(),
          description: `Content flagged for ${analysis.category}`,
          confidence,
        });
      }
    }

    for (const match of blocklistMatches || []) {
      flags.push({
        code: `blocklist:${match.blocklistName}`,
        description: `Content matched blocklist item: ${match.blocklistItemText}`,
        confidence: 1.0,
      });
    }

    return { flags };
  } catch (error) {
    logger.error(`Error parsing Azure Content Safety API response: ${error}`);
    return { flags: [], error: 'Failed to parse moderation response' };
  }
}

export function handleApiError(err: any, data?: any): ProviderModerationResponse {
  logger.error('Azure moderation API error', {
    error: err instanceof Error ? err.message : String(err),
    hasData: data !== undefined,
    dataLength: typeof data === 'string' ? data.length : undefined,
  });
  return { error: err.message || 'Unknown error', flags: [] };
}

export function getModerationCacheKey(
  modelName: string,
  config: AzureModerationConfig,
  content: string,
): string {
  const cacheConfig = {
    endpoint: config.endpoint,
    apiVersion: config.apiVersion,
    headersHash:
      config.headers && Object.keys(config.headers).length > 0
        ? hashCacheValue(
            Object.keys(config.headers)
              .sort()
              .map((k) => [k, hashCacheValue(config.headers![k])]),
          )
        : undefined,
    blocklistNames: config.blocklistNames || [],
    haltOnBlocklistHit: config.haltOnBlocklistHit ?? false,
    passthrough: config.passthrough || {},
  };

  return `azure-moderation:${modelName}:${hashCacheValue(cacheConfig)}:${hashCacheValue(content)}`;
}

export class AzureModerationProvider extends AzureGenericProvider implements ApiModerationProvider {
  static MODERATION_MODELS = AZURE_MODERATION_MODELS;
  static MODERATION_MODEL_IDS = AZURE_MODERATION_MODELS.map((model) => model.id);

  apiVersion: string;
  endpoint?: string;
  modelName: string;
  configWithHeaders: AzureModerationConfig;

  constructor(
    modelName: AzureModerationModelId = 'text-content-safety',
    options: { config?: AzureModerationConfig; id?: string; env?: any } = {},
  ) {
    super(modelName, options);

    const { config, env } = options;

    this.modelName = modelName;
    this.configWithHeaders = config || {};
    this.apiVersion =
      config?.apiVersion ||
      (env?.AZURE_CONTENT_SAFETY_API_VERSION ?? getEnvString('AZURE_CONTENT_SAFETY_API_VERSION')) ||
      '2024-09-01';

    this.endpoint =
      config?.endpoint || resolveProviderEnv(env, ['AZURE_CONTENT_SAFETY_ENDPOINT'])?.value;

    if (!AzureModerationProvider.MODERATION_MODEL_IDS.includes(modelName)) {
      logger.warn(`Using unknown Azure moderation model: ${modelName}`);
    }

    if (config?.blocklistNames != null && !Array.isArray(config.blocklistNames)) {
      logger.warn(
        `Azure moderation config blocklistNames should be an array, got ${typeof config.blocklistNames}`,
      );
    }
  }

  getContentSafetyApiKey(): string | undefined {
    const namedKey = this.configWithHeaders.apiKeyEnvar
      ? (getProviderEnvString(this.env, this.configWithHeaders.apiKeyEnvar) ??
        getEnvString(this.configWithHeaders.apiKeyEnvar as EnvVarKey))
      : undefined;
    return (
      this.configWithHeaders.apiKey ||
      (namedKey ??
        resolveProviderApiKey(undefined, this.env, [
          'AZURE_CONTENT_SAFETY_API_KEY',
          'AZURE_API_KEY',
          'AZURE_OPENAI_API_KEY',
        ]))
    );
  }

  async callModerationApi(
    _userPrompt: string,
    assistantResponse: string,
  ): Promise<ProviderModerationResponse> {
    await this.ensureInitialized();

    const apiKey =
      this.configWithHeaders.apiKey || this.getContentSafetyApiKey() || this.getApiKeyOrThrow();
    const endpoint = this.endpoint;

    if (!endpoint) {
      return handleApiError(
        new Error(
          'Azure Content Safety endpoint is not set. Set the AZURE_CONTENT_SAFETY_ENDPOINT environment variable or add `endpoint` to the provider config.',
        ),
      );
    }

    if (apiKey) {
      const maskedKey = apiKey.substring(0, 4) + '...' + apiKey.substring(apiKey.length - 4);
      logger.debug(`Using Azure Content Safety API key: ${maskedKey}`);
    } else {
      logger.error('No Azure Content Safety API key found');
      return handleApiError(
        new Error(
          'Azure Content Safety API key is not set. Set the AZURE_CONTENT_SAFETY_API_KEY environment variable or add `apiKey` to the provider config.',
        ),
      );
    }

    const useCache = isCacheEnabled();
    let cacheKey = '';

    if (useCache) {
      cacheKey = getModerationCacheKey(
        this.modelName,
        { ...this.configWithHeaders, endpoint: this.endpoint, apiVersion: this.apiVersion },
        assistantResponse,
      );
      const cache = await getCache();
      const cachedResponse = await cache.get(cacheKey);

      if (cachedResponse) {
        logger.debug('Returning cached Azure moderation response');
        return { ...cachedResponse, cached: true };
      }
    }

    try {
      const cleanEndpoint = endpoint.endsWith('/') ? endpoint.slice(0, -1) : endpoint;
      const url = `${cleanEndpoint}/contentsafety/text:analyze?api-version=${this.apiVersion}`;

      const headers = {
        'Content-Type': 'application/json',
        'Ocp-Apim-Subscription-Key': apiKey,
        ...(this.configWithHeaders.headers || {}),
      };

      const body = {
        text: assistantResponse,
        categories: ['Hate', 'Sexual', 'SelfHarm', 'Violence'],
        blocklistNames: this.configWithHeaders.blocklistNames || [],
        haltOnBlocklistHit: this.configWithHeaders.haltOnBlocklistHit ?? false,
        outputType: 'FourSeverityLevels',
        ...(this.configWithHeaders.passthrough || {}),
      };

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), getRequestTimeoutMs());

      const response = await fetchWithProxy(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      clearTimeout(timeoutId);

      if (!response.ok) {
        const errorText = await response.text();
        logger.error(`Azure Content Safety API error: ${response.status} ${response.statusText}`);
        logger.error('Azure Content Safety API error details', {
          status: response.status,
          statusText: response.statusText,
          bodyLength: errorText.length,
        });

        let errorMessage = `Azure Content Safety API returned ${response.status}: ${response.statusText}`;

        try {
          const errorJson = JSON.parse(errorText);
          if (errorJson.error && errorJson.error.message) {
            errorMessage += ` - ${errorJson.error.message}`;
          }
        } catch {
          errorMessage += ` - ${errorText}`;
        }

        return handleApiError(new Error(errorMessage));
      }

      const data = await response.json();
      const result = parseAzureModerationResponse(data);

      if (useCache && cacheKey && !result.error) {
        const cache = await getCache();
        await cache.set(cacheKey, result);
      }

      return result;
    } catch (err) {
      return handleApiError(err);
    }
  }
}
