import crypto from 'crypto';

import { z } from 'zod';
import { getCache, isCacheEnabled } from '../cache';
import { getEnvString, getProviderEnvString } from '../envars';
import logger from '../logger';
import { getProviderCallExecutionContext } from '../scheduler/providerCallExecutionContext';
import { extractGenAIResponse, type GenAISpanContext, withGenAISpan } from '../tracing/genaiTracer';
import { isCallerAbortError } from '../util/fetch/requestSignal';
import invariant from '../util/invariant';
import { createEmptyTokenUsage } from '../util/tokenUsageUtils';
import { getRequestTimeoutMs, parseChatPrompt } from './shared';
import { loadWatsonXDependency } from './watsonx-availability';
import type { WatsonXAI as WatsonXAIClient } from '@ibm-cloud/watsonx-ai';
import type { BearerTokenAuthenticator, IamAuthenticator } from 'ibm-cloud-sdk-core';

import type { EnvVarKey } from '../envars';
import type { EnvOverrides } from '../types/env';
import type {
  ApiProvider,
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderResponse,
  TokenUsage,
} from '../types/index';
import type { ProviderOptions } from '../types/providers';

interface TextGenRequestParametersModel {
  max_new_tokens?: number;
  min_new_tokens?: number;
  decoding_method?: 'greedy' | 'sample';
  length_penalty?: {
    decay_factor?: number;
    start_index?: number;
  };
  random_seed?: number;
  stop_sequences?: string[];
  temperature?: number;
  time_limit?: number;
  top_k?: number;
  top_p?: number;
  repetition_penalty?: number;
  truncate_input_tokens?: number;
  include_stop_sequence?: boolean;
}

interface TextGenRequestParams {
  input: string;
  modelId: string;
  projectId: string;
  parameters: TextGenRequestParametersModel;
  signal?: AbortSignal;
}

const ConfigSchema = z.object({
  // Authentication options
  apiKey: z.string().optional(),
  apiKeyEnvar: z.string().optional(),
  apiBearerToken: z.string().optional(),
  apiBearerTokenEnvar: z.string().optional(),

  // Service configuration
  serviceUrl: z.string().optional(),
  version: z.string().optional(),
  projectId: z.string().optional(),
  modelId: z.string().optional(),

  // Optional per-token prices for deployments with account-specific pricing.
  cost: z.number().nonnegative().optional(),
  inputCost: z.number().nonnegative().optional(),
  outputCost: z.number().nonnegative().optional(),

  // Text generation parameters
  maxNewTokens: z.number().optional(),
  minNewTokens: z.number().optional(),
  decodingMethod: z.enum(['greedy', 'sample']).optional(),
  lengthPenalty: z
    .object({
      decayFactor: z.number().optional(),
      startIndex: z.number().optional(),
    })
    .optional(),
  randomSeed: z.number().optional(),
  stopSequences: z.array(z.string()).optional(),
  temperature: z.number().min(0).max(2).optional(),
  timeLimit: z.number().optional(),
  topK: z.number().optional(),
  topP: z.number().min(0).max(1).optional(),
  repetitionPenalty: z.number().optional(),
  truncateInputTokens: z.number().optional(),
  includeStopSequence: z.boolean().optional(),
});

const TextGenResponseSchema = z.object({
  model_id: z.string(),
  model_version: z.string(),
  created_at: z.string(),
  results: z.array(
    z.object({
      generated_text: z.string(),
      generated_token_count: z.number().optional(),
      input_token_count: z.number().optional(),
      stop_reason: z.string().optional(),
    }),
  ),
});

const TIER_PRICING = {
  class_1: 0.636,
  class_2: 1.908,
  class_3: 5.3,
  class_c1: 0.106,
  class_5: 0.265,
  class_7: 16.96,
  class_8: 0.159,
  class_9: 0.371,
  class_10: 2.12,
  class_11: 0.0053,
  class_12: 0.212,
  class_13: 0.7526,
  class_16: 1.484,
  class_17: 0.318,
  class_18: 0.0636,
  class_19: 1.272,
  mistral_large_input: 3.37,
  mistral_large: 10.07,
};

function convertResponse(response: z.infer<typeof TextGenResponseSchema>): ProviderResponse {
  const firstResult = response.results && response.results[0];

  if (!firstResult) {
    throw new Error('No results returned from text generation API.');
  }

  // watsonx reports input (prompt) and generated (completion) token counts
  // separately; the total is their sum. See IBM docs:
  // https://www.ibm.com/docs/en/watsonx/saas?topic=solutions-tokens
  const promptTokens = firstResult.input_token_count ?? 0;
  const completionTokens = firstResult.generated_token_count ?? 0;

  const tokenUsage: Partial<TokenUsage> = {
    total: promptTokens + completionTokens,
    prompt: promptTokens,
    completion: completionTokens,
  };

  const providerResponse: ProviderResponse = {
    error: undefined,
    output: firstResult.generated_text || '',
    tokenUsage,
    cost: undefined,
    cached: undefined,
    logProbs: undefined,
  };

  return providerResponse;
}

function sortObject(obj: any): any {
  if (obj === null || typeof obj !== 'object') {
    return obj;
  }
  if (Array.isArray(obj)) {
    return obj.map(sortObject);
  }
  const sortedKeys = Object.keys(obj)
    .filter((key) => obj[key] !== undefined)
    .sort();
  const result: any = {};
  sortedKeys.forEach((key) => {
    result[key] = sortObject(obj[key]);
  });
  return result;
}

const WATSONX_SECRET_FIELD_NAMES = new Set(['apiKey', 'apiBearerToken']);
const WATSONX_CACHE_HASH_KEY = 'promptfoo:watsonx:cache-key:v1';
// Older responses may contain a cost from another region or an unknown tier priced as zero.
const WATSONX_RESPONSE_CACHE_VERSION = 'v3';

function hashWatsonXCacheValue(value: unknown): string {
  return crypto
    .createHmac('sha256', WATSONX_CACHE_HASH_KEY)
    .update(JSON.stringify(value) ?? '')
    .digest('hex');
}

function omitWatsonXSecretConfigFields(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(omitWatsonXSecretConfigFields);
  }
  if (!value || typeof value !== 'object') {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !WATSONX_SECRET_FIELD_NAMES.has(key))
      .map(([key, fieldValue]) => [key, omitWatsonXSecretConfigFields(fieldValue)]),
  );
}

export function generateConfigHash(config: any): string {
  const sortedConfig = sortObject(omitWatsonXSecretConfigFields(config));
  return hashWatsonXCacheValue(sortedConfig);
}

function generatePromptHash(prompt: string): string {
  return hashWatsonXCacheValue(['prompt', prompt]);
}

function getWatsonXCredentialFingerprint(type: string, credential: string): string {
  return crypto
    .createHmac('sha256', credential)
    .update(`${WATSONX_CACHE_HASH_KEY}:${type}`)
    .digest('hex');
}

interface WatsonXModelCost {
  input?: number;
  output?: number;
}

type WatsonXAuthSelection =
  | { type: 'iam'; apiKey: string; forcedByAuthType: boolean }
  | { type: 'bearertoken'; bearerToken: string; forcedByAuthType: boolean }
  | { type: 'none' };

function createWatsonXAuthCacheHash(authSelection: WatsonXAuthSelection): string {
  if (authSelection.type === 'none') {
    return hashWatsonXCacheValue({ type: 'none' });
  }

  const credential =
    authSelection.type === 'iam' ? authSelection.apiKey : authSelection.bearerToken;

  return hashWatsonXCacheValue({
    type: authSelection.type,
    forcedByAuthType: authSelection.forcedByAuthType,
    credentialFingerprint: getWatsonXCredentialFingerprint(authSelection.type, credential),
  });
}

function createAbortError(signal: AbortSignal): Error {
  const error = Object.assign(new Error('Request aborted'), { cause: signal.reason });
  error.name = 'AbortError';
  return error;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw createAbortError(signal);
  }
}

async function waitWithAbort<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
  onFulfilled?: (value: T) => void,
): Promise<T> {
  let observing = true;
  const observed = onFulfilled
    ? promise.then((value) => {
        if (observing) {
          onFulfilled(value);
        }
        return value;
      })
    : promise;
  let onAbort: (() => void) | undefined;
  try {
    if (!signal) {
      return await observed;
    }
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(createAbortError(signal));
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) {
        onAbort();
      }
    });
    return await Promise.race([observed, aborted]);
  } finally {
    observing = false;
    if (signal && onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

type RetainCompletedResponse = (snapshot: () => ProviderResponse) => void;

function normalizeTextResponse(result: unknown) {
  const parsedResponse = TextGenResponseSchema.safeParse(result);
  if (!parsedResponse.success) {
    const resultKeys = result && typeof result === 'object' ? Object.keys(result) : undefined;
    logger.error('Watsonx: Invalid response structure from API', {
      issues: parsedResponse.error.issues,
      resultKeys,
    });
    throw new Error(
      `Invalid API response structure: ${parsedResponse.error.issues.map((i) => i.message).join(', ')}`,
    );
  }
  const response = convertResponse(parsedResponse.data);
  const first = parsedResponse.data.results[0];
  return {
    response,
    promptTokens: first.input_token_count,
    completionTokens: first.generated_token_count,
  };
}

// A client binds the service URL, API version and authenticator. Keep metadata
// in memory per client so different regions/accounts never share model prices.
type ModelSpecsCacheEntry =
  | { expiresAt: number; cost: WatsonXModelCost }
  | { pending: Promise<WatsonXModelCost | undefined> };
let modelSpecsCache = new WeakMap<WatsonXAIClient, Map<string, ModelSpecsCacheEntry>>();
const MODEL_SPECS_CACHE_TTL_MS = 5 * 60 * 1000;

function getPricingTierCost(tier: unknown): number | undefined {
  if (typeof tier !== 'string') {
    return undefined;
  }
  const key = tier.trim().toLowerCase().replace(/\s+/g, '_');
  const price = TIER_PRICING[key as keyof typeof TIER_PRICING];
  return typeof price === 'number' ? price / 1e6 : undefined;
}

export function clearModelSpecsCache() {
  modelSpecsCache = new WeakMap();
}

async function getModelCost(
  client: WatsonXAIClient,
  modelId: string,
): Promise<WatsonXModelCost | undefined> {
  let clientCache = modelSpecsCache.get(client);
  if (!clientCache) {
    clientCache = new Map();
    modelSpecsCache.set(client, clientCache);
  }
  const cached = clientCache.get(modelId);
  if (cached) {
    if ('pending' in cached) {
      return cached.pending;
    }
    if (cached.expiresAt > Date.now()) {
      return cached.cost;
    }
  }

  const pending = fetchModelCost(client, modelId)
    .then((cost) => {
      if (cost) {
        clientCache.set(modelId, { expiresAt: Date.now() + MODEL_SPECS_CACHE_TTL_MS, cost });
      }
      return cost;
    })
    .finally(() => {
      if (clientCache.get(modelId) === entry) {
        clientCache.delete(modelId);
      }
    });
  const entry = { pending };
  clientCache.set(modelId, entry);
  return pending;
}

async function fetchModelCost(
  client: WatsonXAIClient,
  modelId: string,
): Promise<WatsonXModelCost | undefined> {
  const controller = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timeout = setTimeout(() => {
      // Cancel transport as well as bounding SDK auth/retry waits that may ignore the signal.
      controller.abort();
      reject(new Error('WatsonX model pricing metadata request timed out'));
    }, getRequestTimeoutMs());
  });
  try {
    const response = await Promise.race([
      client.listFoundationModelSpecs({
        filters: `modelid_${modelId}`,
        signal: controller.signal,
      }),
      deadline,
    ]);
    const resources = response.result?.resources;
    if (!Array.isArray(resources)) {
      return undefined;
    }
    const spec = resources.find((resource) => resource.model_id === modelId);
    if (!spec) {
      return undefined;
    }
    return {
      input: getPricingTierCost(spec.input_tier),
      output: getPricingTierCost(spec.output_tier),
    };
  } catch (error) {
    logger.debug('[WatsonX] Model pricing metadata is unavailable', { error });
    // Do not cache failures: a later uncached response can retry after recovery.
    return undefined;
  } finally {
    clearTimeout(timeout);
  }
}

function validCostValue(value: number | undefined): value is number {
  return value != null && Number.isFinite(value) && value >= 0;
}

function costFromPrices(
  config: z.infer<typeof ConfigSchema>,
  promptTokens?: number,
  completionTokens?: number,
  modelCost?: WatsonXModelCost,
): number | undefined {
  if (!validCostValue(promptTokens) || !validCostValue(completionTokens)) {
    return undefined;
  }
  const inputOverride = config.inputCost ?? config.cost;
  const outputOverride = config.outputCost ?? config.cost;
  const inputCost = promptTokens === 0 ? 0 : (inputOverride ?? modelCost?.input);
  const outputCost = completionTokens === 0 ? 0 : (outputOverride ?? modelCost?.output);
  if (!validCostValue(inputCost) || !validCostValue(outputCost)) {
    return undefined;
  }
  return inputCost * promptTokens + outputCost * completionTokens;
}

async function calculateWatsonXCost(
  client: WatsonXAIClient,
  modelId: string,
  config: z.infer<typeof ConfigSchema>,
  promptTokens?: number,
  completionTokens?: number,
  signal?: AbortSignal,
): Promise<number | undefined> {
  if (!validCostValue(promptTokens) || !validCostValue(completionTokens)) {
    return undefined;
  }
  const inputOverride = config.inputCost ?? config.cost;
  const outputOverride = config.outputCost ?? config.cost;
  const modelCost =
    (promptTokens > 0 && inputOverride == null) || (completionTokens > 0 && outputOverride == null)
      ? await waitWithAbort(getModelCost(client, modelId), signal)
      : undefined;
  return costFromPrices(config, promptTokens, completionTokens, modelCost);
}

function retainWatsonXCompletion(
  retain: RetainCompletedResponse | undefined,
  client: WatsonXAIClient,
  modelId: string,
  config: z.infer<typeof ConfigSchema>,
  response: ProviderResponse,
  promptTokens?: number,
  completionTokens?: number,
) {
  retain?.(() => {
    const cached = modelSpecsCache.get(client)?.get(modelId);
    const modelCost =
      cached && 'cost' in cached && cached.expiresAt > Date.now() ? cached.cost : undefined;
    // Metadata may still be pending. Preserve known prices without starting a
    // new lookup or turning missing token counts/prices into a zero charge.
    return {
      ...response,
      cost: response.cost ?? costFromPrices(config, promptTokens, completionTokens, modelCost),
    };
  });
}

export class WatsonXProvider implements ApiProvider {
  modelName: string;
  options: ProviderOptions;
  env?: EnvOverrides;
  client?: WatsonXAIClient;
  config: z.infer<typeof ConfigSchema>;
  private authCacheHash?: string;
  private clientPromise?: Promise<WatsonXAIClient>;

  constructor(modelName: string, options: ProviderOptions) {
    const validationResult = ConfigSchema.safeParse(options.config);
    if (!validationResult.success) {
      const errors = validationResult.error.issues.map((e) => e.message).join(', ');
      throw new Error(`WatsonXProvider requires a valid config. Issues: ${errors}`);
    }

    const validatedConfig = validationResult.data;

    const { env } = options;
    this.modelName = modelName;
    this.options = options;
    this.env = env;
    this.config = validatedConfig;
  }

  id(): string {
    return `watsonx:${this.modelName}`;
  }

  toString(): string {
    return `[Watsonx Provider ${this.modelName}]`;
  }

  requiresApiKey(): boolean {
    // Bearer authentication is already resolved by the same precedence used by getAuth().
    return this.getAuthSelection().type !== 'bearertoken';
  }

  private getApiKey(): string | undefined {
    const namedKey = this.config.apiKeyEnvar
      ? (getProviderEnvString(this.env, this.config.apiKeyEnvar) ??
        getEnvString(this.config.apiKeyEnvar as EnvVarKey))
      : undefined;
    return (
      this.config.apiKey ||
      (namedKey ??
        getProviderEnvString(this.env, 'WATSONX_AI_APIKEY') ??
        getEnvString('WATSONX_AI_APIKEY'))
    );
  }

  private getBearerToken(): string | undefined {
    const namedToken = this.config.apiBearerTokenEnvar
      ? (getProviderEnvString(this.env, this.config.apiBearerTokenEnvar) ??
        getEnvString(this.config.apiBearerTokenEnvar as EnvVarKey))
      : undefined;
    return (
      this.config.apiBearerToken ||
      (namedToken ??
        getProviderEnvString(this.env, 'WATSONX_AI_BEARER_TOKEN') ??
        getEnvString('WATSONX_AI_BEARER_TOKEN'))
    );
  }

  private getAuthType(): string | undefined {
    return (
      getProviderEnvString(this.env, 'WATSONX_AI_AUTH_TYPE') ?? getEnvString('WATSONX_AI_AUTH_TYPE')
    );
  }

  private getAuthSelection(): WatsonXAuthSelection {
    const apiKey = this.getApiKey();
    const bearerToken = this.getBearerToken();
    const authType = this.getAuthType();

    if (authType === 'iam' && apiKey) {
      return { type: 'iam', apiKey, forcedByAuthType: true };
    } else if (authType === 'bearertoken' && bearerToken) {
      return { type: 'bearertoken', bearerToken, forcedByAuthType: true };
    }

    if (apiKey) {
      return { type: 'iam', apiKey, forcedByAuthType: false };
    } else if (bearerToken) {
      return { type: 'bearertoken', bearerToken, forcedByAuthType: false };
    }
    return { type: 'none' };
  }

  protected getAuthCacheHash(): string {
    invariant(
      this.authCacheHash,
      'WatsonX auth cache hash is unavailable before authentication is initialized.',
    );
    return this.authCacheHash;
  }

  async getAuth(): Promise<IamAuthenticator | BearerTokenAuthenticator> {
    const { IamAuthenticator, BearerTokenAuthenticator } = await loadWatsonXDependency(
      'ibm-cloud-sdk-core',
      () => import('ibm-cloud-sdk-core'),
    );

    const authSelection = this.getAuthSelection();
    if (!this.client) {
      this.authCacheHash = createWatsonXAuthCacheHash(authSelection);
    }

    if (authSelection.type === 'iam' && authSelection.forcedByAuthType) {
      logger.info('Using IAM Authentication based on WATSONX_AI_AUTH_TYPE.');
      return new IamAuthenticator({ apikey: authSelection.apiKey });
    } else if (authSelection.type === 'bearertoken' && authSelection.forcedByAuthType) {
      logger.info('Using Bearer Token Authentication based on WATSONX_AI_AUTH_TYPE.');
      return new BearerTokenAuthenticator({ bearerToken: authSelection.bearerToken });
    }

    if (authSelection.type === 'iam') {
      logger.info('Using IAM Authentication.');
      return new IamAuthenticator({ apikey: authSelection.apiKey });
    } else if (authSelection.type === 'bearertoken') {
      logger.info('Using Bearer Token Authentication.');
      return new BearerTokenAuthenticator({ bearerToken: authSelection.bearerToken });
    } else {
      throw new Error(
        'Authentication credentials not provided. Please set either `WATSONX_AI_APIKEY` for IAM Authentication or `WATSONX_AI_BEARER_TOKEN` for Bearer Token Authentication.',
      );
    }
  }

  getProjectId(): string {
    const namedProject = this.options.config.projectIdEnvar
      ? (getProviderEnvString(this.env, this.options.config.projectIdEnvar) ??
        getEnvString(this.options.config.projectIdEnvar))
      : undefined;
    const projectId =
      this.options.config.projectId ||
      (namedProject ??
        getProviderEnvString(this.env, 'WATSONX_AI_PROJECT_ID') ??
        getEnvString('WATSONX_AI_PROJECT_ID'));
    invariant(
      projectId && projectId.trim() !== '',
      'WatsonX project ID is not set. Set the WATSONX_AI_PROJECT_ID environment variable or add `projectId` to the provider config.',
    );
    return projectId;
  }

  getModelId(): string {
    if (!this.modelName) {
      throw new Error('Model name must be specified.');
    }
    if (this.modelName.includes(':')) {
      const parts = this.modelName.split(':');
      if (parts.length < 2 || !parts[1]) {
        throw new Error(`Unable to extract modelId from modelName: ${this.modelName}`);
      }
      return parts[1];
    }
    const modelId = this.options.config.modelId || this.modelName;
    invariant(modelId, 'Model ID is required for WatsonX API call.');
    return modelId;
  }

  async getClient(): Promise<WatsonXAIClient> {
    if (this.client) {
      return this.client;
    }

    if (!this.clientPromise) {
      this.clientPromise = this.initializeClient().finally(() => {
        this.clientPromise = undefined;
      });
    }
    return this.clientPromise;
  }

  private async initializeClient(): Promise<WatsonXAIClient> {
    const authenticator = await this.getAuth();
    const { WatsonXAI } = await loadWatsonXDependency(
      '@ibm-cloud/watsonx-ai',
      () => import('@ibm-cloud/watsonx-ai'),
    );
    this.client = WatsonXAI.newInstance({
      version: this.options.config.version || '2023-05-29',
      serviceUrl: this.options.config.serviceUrl || 'https://us-south.ml.cloud.ibm.com',
      authenticator,
    });
    return this.client!;
  }

  async callApi(
    prompt: string,
    context?: CallApiContextParams,
    options?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    const config = {
      ...this.config,
      ...context?.prompt?.config,
    };

    // Set up tracing context
    const spanContext: GenAISpanContext = {
      system: 'watsonx',
      operationName: 'chat',
      model: this.modelName,
      providerId: this.id(),
      maxTokens: config.maxNewTokens,
      testIndex: context?.testIdx ?? (context?.test?.vars?.__testIdx as number | undefined),
      promptLabel: context?.prompt?.label,
      // W3C Trace Context for linking to evaluation trace
      traceparent: context?.traceparent,
    };

    const executionContext = getProviderCallExecutionContext();
    const onCompletedTarget =
      executionContext?.targetProvider === this ? executionContext.onTargetResponse : undefined;
    let completed: (() => ProviderResponse) | undefined;
    const retain = onCompletedTarget
      ? (snapshot: () => ProviderResponse) => {
          completed = snapshot;
        }
      : undefined;

    return withGenAISpan(
      spanContext,
      async () => {
        try {
          return await this.callApiInternal(prompt, context, options, retain);
        } catch (error) {
          if (
            onCompletedTarget &&
            completed &&
            isCallerAbortError(error, options?.abortSignal, { requireReasonMatch: true })
          ) {
            const response = completed();
            if (!response.error) {
              onCompletedTarget(prompt, structuredClone(response));
            }
          }
          throw error;
        } finally {
          completed = undefined;
        }
      },
      extractGenAIResponse,
    );
  }

  protected async callApiInternal(
    prompt: string,
    context?: CallApiContextParams,
    options?: CallApiOptionsParams,
    retain?: RetainCompletedResponse,
  ): Promise<ProviderResponse> {
    const signal = options?.abortSignal;
    throwIfAborted(signal);
    const client = await waitWithAbort(this.getClient(), signal);
    throwIfAborted(signal);

    // Merge configs: provider config -> prompt-level config
    const config = {
      ...this.config,
      ...context?.prompt?.config,
    };

    const modelId = this.getModelId();
    const projectId = this.getProjectId();

    const cache = getCache();
    const configHash = generateConfigHash(config);
    const authHash = this.getAuthCacheHash();
    const cacheKey = `watsonx:${WATSONX_RESPONSE_CACHE_VERSION}:${this.modelName}:${configHash}:${authHash}:${generatePromptHash(prompt)}`;
    const cacheEnabled = isCacheEnabled();
    if (cacheEnabled) {
      const cachedResponse = await waitWithAbort(
        cache.get(cacheKey),
        signal,
        retain
          ? (value) => {
              if (value) {
                const response = {
                  ...(JSON.parse(value as string) as ProviderResponse),
                  cached: true,
                };
                retain(() => response);
              }
            }
          : undefined,
      );
      throwIfAborted(signal);
      if (cachedResponse) {
        logger.debug('Watsonx: Returning cached response', {
          model: this.modelName,
          configHash,
        });
        const resp = JSON.parse(cachedResponse as string) as ProviderResponse;
        return { ...resp, cached: true };
      }
    }

    try {
      // Build parameters with conditional inclusion
      const parameters: TextGenRequestParametersModel = {
        max_new_tokens: config.maxNewTokens ?? 100,
        ...(config.minNewTokens !== undefined && { min_new_tokens: config.minNewTokens }),
        ...(config.decodingMethod && { decoding_method: config.decodingMethod }),
        ...(config.lengthPenalty && {
          length_penalty: {
            ...(config.lengthPenalty.decayFactor !== undefined && {
              decay_factor: config.lengthPenalty.decayFactor,
            }),
            ...(config.lengthPenalty.startIndex !== undefined && {
              start_index: config.lengthPenalty.startIndex,
            }),
          },
        }),
        ...(config.randomSeed !== undefined && { random_seed: config.randomSeed }),
        ...(config.stopSequences?.length && { stop_sequences: config.stopSequences }),
        ...(config.temperature !== undefined && { temperature: config.temperature }),
        ...(config.timeLimit !== undefined && { time_limit: config.timeLimit }),
        ...(config.topK !== undefined && { top_k: config.topK }),
        ...(config.topP !== undefined && { top_p: config.topP }),
        ...(config.repetitionPenalty !== undefined && {
          repetition_penalty: config.repetitionPenalty,
        }),
        ...(config.truncateInputTokens !== undefined && {
          truncate_input_tokens: config.truncateInputTokens,
        }),
        ...(config.includeStopSequence !== undefined && {
          include_stop_sequence: config.includeStopSequence,
        }),
      };

      const params: TextGenRequestParams = {
        input: prompt,
        modelId,
        projectId,
        parameters,
        ...(signal && { signal }),
      };

      let prepared: ReturnType<typeof normalizeTextResponse> | undefined;
      const apiResponse = await waitWithAbort(
        client.generateText(params),
        signal,
        retain
          ? (value) => {
              prepared = normalizeTextResponse(value.result);
              retainWatsonXCompletion(
                retain,
                client,
                modelId,
                config,
                prepared.response,
                prepared.promptTokens,
                prepared.completionTokens,
              );
            }
          : undefined,
      );
      throwIfAborted(signal);
      const normalized = prepared ?? normalizeTextResponse(apiResponse.result);
      const providerResponse = normalized.response;

      providerResponse.cost = await calculateWatsonXCost(
        client,
        modelId,
        config,
        normalized.promptTokens,
        normalized.completionTokens,
        signal,
      );

      throwIfAborted(signal);
      if (isCacheEnabled()) {
        await waitWithAbort(cache.set(cacheKey, JSON.stringify(providerResponse)), signal);
        throwIfAborted(signal);
      }

      return providerResponse;
    } catch (err) {
      if (isCallerAbortError(err, signal, { requireReasonMatch: true })) {
        throw err;
      }
      logger.error(`Watsonx: API call error: ${String(err)}`);

      return {
        error: `API call error: ${String(err)}`,
        output: '',
        tokenUsage: createEmptyTokenUsage(),
      };
    }
  }
}

/**
 * WatsonX Chat Provider using the textChat API for messages-based interactions.
 */
export class WatsonXChatProvider extends WatsonXProvider {
  protected override async callApiInternal(
    prompt: string,
    context?: CallApiContextParams,
    options?: CallApiOptionsParams,
    retain?: RetainCompletedResponse,
  ): Promise<ProviderResponse> {
    const signal = options?.abortSignal;
    throwIfAborted(signal);
    const client = await waitWithAbort(this.getClient(), signal);
    throwIfAborted(signal);

    // Merge configs: provider config -> prompt-level config
    const config = {
      ...this.config,
      ...context?.prompt?.config,
    };

    const modelId = this.getModelId();
    const projectId = this.getProjectId();

    const cache = getCache();
    const configHash = generateConfigHash(config);
    const authHash = this.getAuthCacheHash();
    const cacheKey = `watsonx:chat:${WATSONX_RESPONSE_CACHE_VERSION}:${this.modelName}:${configHash}:${authHash}:${generatePromptHash(prompt)}`;
    const cacheEnabled = isCacheEnabled();
    if (cacheEnabled) {
      const cachedResponse = await waitWithAbort(
        cache.get(cacheKey),
        signal,
        retain
          ? (value) => {
              if (value) {
                const response = {
                  ...(JSON.parse(value as string) as ProviderResponse),
                  cached: true,
                };
                retain(() => response);
              }
            }
          : undefined,
      );
      throwIfAborted(signal);
      if (cachedResponse) {
        logger.debug(
          `Watsonx Chat: Returning cached response for prompt with config "${configHash}"`,
        );
        const resp = JSON.parse(cachedResponse as string) as ProviderResponse;
        return { ...resp, cached: true };
      }
    }

    try {
      // Parse chat messages using shared utility
      const messages = parseChatPrompt(prompt, [{ role: 'user' as const, content: prompt }]);

      // Build chat params
      const params: Record<string, any> = {
        modelId,
        projectId,
        messages,
        ...(config.temperature !== undefined && { temperature: config.temperature }),
        ...(config.maxNewTokens !== undefined && { maxTokens: config.maxNewTokens }),
        ...(config.topP !== undefined && { topP: config.topP }),
        ...(config.stopSequences?.length && { stop: config.stopSequences }),
        ...(config.randomSeed !== undefined && { seed: config.randomSeed }),
        ...(signal && { signal }),
      };

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let prepared: ProviderResponse | undefined;
      const response: any = await waitWithAbort(
        (client as any).textChat(params),
        signal,
        retain
          ? (value: any) => {
              prepared = this.convertChatResponse(value.result);
              retainWatsonXCompletion(
                retain,
                client,
                modelId,
                config,
                prepared,
                prepared.tokenUsage?.prompt,
                prepared.tokenUsage?.completion,
              );
            }
          : undefined,
      );
      throwIfAborted(signal);
      const result = response.result as any;

      const providerResponse = prepared ?? this.convertChatResponse(result);

      providerResponse.cost = await calculateWatsonXCost(
        client,
        modelId,
        config,
        providerResponse.tokenUsage?.prompt,
        providerResponse.tokenUsage?.completion,
        signal,
      );

      throwIfAborted(signal);
      if (isCacheEnabled()) {
        await waitWithAbort(cache.set(cacheKey, JSON.stringify(providerResponse)), signal);
        throwIfAborted(signal);
      }

      return providerResponse;
    } catch (err) {
      if (isCallerAbortError(err, signal, { requireReasonMatch: true })) {
        throw err;
      }
      logger.error(`Watsonx Chat: API call error: ${String(err)}`);

      return {
        error: `API call error: ${String(err)}`,
        output: '',
        tokenUsage: createEmptyTokenUsage(),
      };
    }
  }

  private convertChatResponse(result: any): ProviderResponse {
    const choice = result?.choices?.[0];
    const message = choice?.message;

    // Handle tool calls if present
    if (message?.tool_calls?.length) {
      return {
        output: JSON.stringify(message.tool_calls),
        tokenUsage: {
          prompt: result?.usage?.prompt_tokens,
          completion: result?.usage?.completion_tokens,
          total: result?.usage?.total_tokens,
        },
      };
    }

    return {
      output: message?.content || '',
      tokenUsage: {
        prompt: result?.usage?.prompt_tokens,
        completion: result?.usage?.completion_tokens,
        total: result?.usage?.total_tokens,
      },
    };
  }
}
