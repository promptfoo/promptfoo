import crypto from 'crypto';

import { z } from 'zod';
import { getCache, isCacheEnabled } from '../cache';
import { getEnvString, getProviderEnvString } from '../envars';
import logger from '../logger';
import { extractGenAIResponse, getSpanTestContext, withGenAISpan } from '../tracing/genaiTracer';
import invariant from '../util/invariant';
import { createEmptyTokenUsage } from '../util/tokenUsageUtils';
import { resolveApiKeyWithFallback } from './credentials';
import {
  getRequestTimeoutMs,
  isCallerAbortError,
  parseChatPrompt,
  shouldBustProviderCache,
  withResponseCacheMetadata,
} from './shared';
import { getTargetResponseHandler } from './targetResponse';
import { loadWatsonXDependency } from './watsonx-availability';
import type { WatsonXAI as WatsonXAIClient } from '@ibm-cloud/watsonx-ai';
import type { BearerTokenAuthenticator, IamAuthenticator } from 'ibm-cloud-sdk-core';

import type { EnvOverrides } from '../types/env';
import type {
  ApiProvider,
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderResponse,
  TokenUsage,
} from '../types/index';
import type { ProviderOptions } from '../types/providers';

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

function textParameters(config: z.infer<typeof ConfigSchema>) {
  return {
    max_new_tokens: config.maxNewTokens ?? 100,
    min_new_tokens: config.minNewTokens,
    decoding_method: config.decodingMethod,
    length_penalty: config.lengthPenalty && {
      decay_factor: config.lengthPenalty.decayFactor,
      start_index: config.lengthPenalty.startIndex,
    },
    random_seed: config.randomSeed,
    stop_sequences: config.stopSequences?.length ? config.stopSequences : undefined,
    temperature: config.temperature,
    time_limit: config.timeLimit,
    top_k: config.topK,
    top_p: config.topP,
    repetition_penalty: config.repetitionPenalty,
    truncate_input_tokens: config.truncateInputTokens,
    include_stop_sequence: config.includeStopSequence,
  };
}

function parseTextResponse(apiResponse: { result: unknown }) {
  const parsedResponse = TextGenResponseSchema.safeParse(apiResponse.result);

  if (!parsedResponse.success) {
    const resultKeys =
      apiResponse?.result && typeof apiResponse.result === 'object'
        ? Object.keys(apiResponse.result)
        : undefined;
    logger.error('Watsonx: Invalid response structure from API', {
      issues: parsedResponse.error.issues,
      resultKeys,
    });
    throw new Error(
      `Invalid API response structure: ${parsedResponse.error.issues.map((i) => i.message).join(', ')}`,
    );
  }
  const firstResult = parsedResponse.data.results[0];
  if (!firstResult) {
    throw new Error('No results returned from text generation API.');
  }
  return firstResult;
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
    return resolveApiKeyWithFallback(this, 'WATSONX_AI_APIKEY');
  }

  private getBearerToken(): string | undefined {
    const namedToken = this.config.apiBearerTokenEnvar
      ? (getProviderEnvString(this.env, this.config.apiBearerTokenEnvar) ??
        getEnvString(this.config.apiBearerTokenEnvar))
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

    const onCompletedTarget = getTargetResponseHandler(this);
    let completed: (() => ProviderResponse) | undefined;
    const retain = onCompletedTarget
      ? (snapshot: () => ProviderResponse) => {
          completed = snapshot;
        }
      : undefined;

    return withGenAISpan(
      {
        system: 'watsonx',
        operationName: 'chat',
        model: this.modelName,
        providerId: this.id(),
        maxTokens: config.maxNewTokens,
        ...getSpanTestContext(context),
      },
      async () => {
        try {
          return await this.callApiInternal(prompt, config, context, options, retain);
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

  protected get isChat(): boolean {
    return false;
  }

  private async callApiInternal(
    prompt: string,
    config: z.infer<typeof ConfigSchema>,
    context?: CallApiContextParams,
    options?: CallApiOptionsParams,
    retain?: RetainCompletedResponse,
  ): Promise<ProviderResponse> {
    const signal = options?.abortSignal;
    throwIfAborted(signal);
    const client = await waitWithAbort(this.getClient(), signal);
    throwIfAborted(signal);

    const modelId = this.getModelId();
    const projectId = this.getProjectId();
    const chat = this.isChat;
    const prefix = chat ? 'watsonx:chat' : 'watsonx';
    const cacheKey =
      isCacheEnabled() && !shouldBustProviderCache(context)
        ? `${prefix}:${WATSONX_RESPONSE_CACHE_VERSION}:${this.modelName}:${generateConfigHash(config)}:${this.getAuthCacheHash()}:${generatePromptHash(prompt)}`
        : undefined;
    if (cacheKey) {
      const cachedResponse = await waitWithAbort(
        getCache().get(cacheKey),
        signal,
        retain
          ? (value) => {
              if (value) {
                const response = withResponseCacheMetadata(
                  JSON.parse(value as string) as ProviderResponse,
                  true,
                );
                retain(() => response);
              }
            }
          : undefined,
      );
      throwIfAborted(signal);
      if (cachedResponse) {
        return withResponseCacheMetadata(
          JSON.parse(cachedResponse as string) as ProviderResponse,
          true,
        );
      }
    }

    try {
      type Completion = { response: ProviderResponse; usage: TokenUsage };
      const waitForCompletion = async <T>(
        result: Promise<T>,
        normalize: (value: T) => Completion,
      ): Promise<Completion> => {
        let prepared: Completion | undefined;
        const value = await waitWithAbort(
          result,
          signal,
          retain
            ? (received) => {
                prepared = normalize(received);
                retainWatsonXCompletion(
                  retain,
                  client,
                  modelId,
                  config,
                  prepared.response,
                  prepared.usage.prompt,
                  prepared.usage.completion,
                );
              }
            : undefined,
        );
        throwIfAborted(signal);
        return prepared ?? normalize(value);
      };
      let completed: Completion;
      if (chat) {
        const messages = parseChatPrompt(prompt, [{ role: 'user' as const, content: prompt }]);
        const params = {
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

        completed = await waitForCompletion(client.textChat(params), (response) => {
          const result = response.result;
          const message = result?.choices?.[0]?.message;
          if (!message) {
            throw new Error('No message returned from chat API.');
          }
          const output = message.tool_calls?.length
            ? JSON.stringify(message.tool_calls)
            : message.content || '';
          const usage = {
            prompt: result?.usage?.prompt_tokens,
            completion: result?.usage?.completion_tokens,
            total: result?.usage?.total_tokens,
          };
          return { response: { output, tokenUsage: usage }, usage };
        });
      } else {
        const params = {
          input: prompt,
          modelId,
          projectId,
          parameters: textParameters(config),
          ...(signal && { signal }),
        };
        completed = await waitForCompletion(client.generateText(params), (apiResponse) => {
          const result = parseTextResponse(apiResponse);
          // Display missing counts as zero, but never price an incomplete pair.
          const usage = {
            prompt: result.input_token_count,
            completion: result.generated_token_count,
          };
          const promptTokens = usage.prompt ?? 0;
          const completionTokens = usage.completion ?? 0;
          const response = {
            output: result.generated_text,
            tokenUsage: {
              total: promptTokens + completionTokens,
              prompt: promptTokens,
              completion: completionTokens,
            },
          };
          return { response, usage };
        });
      }

      const { response: providerResponse, usage } = completed;
      providerResponse.cost = await calculateWatsonXCost(
        client,
        modelId,
        config,
        usage.prompt,
        usage.completion,
        signal,
      );
      throwIfAborted(signal);
      if (cacheKey) {
        await waitWithAbort(getCache().set(cacheKey, JSON.stringify(providerResponse)), signal);
        throwIfAborted(signal);
      }

      return providerResponse;
    } catch (err) {
      if (isCallerAbortError(err, signal, { requireReasonMatch: true })) {
        throw err;
      }
      logger.error(`${chat ? 'Watsonx Chat' : 'Watsonx'}: API call error: ${String(err)}`);

      return {
        error: `API call error: ${String(err)}`,
        output: '',
        tokenUsage: createEmptyTokenUsage(),
      };
    }
  }
}

export class WatsonXChatProvider extends WatsonXProvider {
  protected override get isChat(): boolean {
    return true;
  }
}
