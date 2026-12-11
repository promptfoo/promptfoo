import {
  claimCacheKeyOnce,
  type FetchWithCacheResult,
  fetchWithCache,
  getScopedCacheKey,
  isCacheEnabled,
} from '../../cache';
import { getEnvFloat, getEnvString, getEvalTimeoutMs } from '../../envars';
import logger from '../../logger';
import { getProviderCallExecutionContext } from '../../scheduler/providerCallExecutionContext';
import { sha256 } from '../../util/createHash';
import {
  formatRateLimitErrorMessage,
  getAbortError,
  HttpRateLimitError,
  isAbortError,
} from '../../util/fetch/errors';
import { fetchWithRetries } from '../../util/fetch/index';
import { isCallerAbortError } from '../../util/fetch/requestSignal';
import {
  isResponseHeadersObserverError,
  preserveResponseHeadersObserverError,
} from '../../util/fetch/responseHeadersObserver';
import { renderVarsInObject } from '../../util/index';
import { isSecretField, sanitizeUrl } from '../../util/sanitizer';
import { sleepWithAbort } from '../../util/time';
import { resolveProviderEnv } from '../env';
import { FunctionCallbackHandler } from '../functionCallbackUtils';
import { getOpenAiSearchToolType, hasResponsesSearchTool } from '../nativeSearch';
import {
  calculateOpenRouterResponseCost,
  getOpenRouterBillingMetadata,
  isOpenRouterEndpoint,
} from '../openrouterBilling';
import { providerRegistry } from '../providerRegistry';
import { ResponsesProcessor } from '../responses/index';
import { getResponsesTokenUsage } from '../responses/processor';
import {
  getResponsesOutputText,
  IncompleteResponsesStreamError,
  readResponsesStream,
} from '../responses/stream';
import {
  getOpenAIChatOutputLimitFromEnv,
  getOpenAICompletionTokenLimitFromEnv,
  getOpenAIDefaultMaxTokens,
  getOpenAIDefaultTemperature,
  getRequestTimeoutMs,
  LONG_RUNNING_MODEL_TIMEOUT_MS,
  throwIfAborted,
  withResponseCacheMetadata,
} from '../shared';
import { buildChatSpanContext, extractProviderResponseAttributes, withGenAISpan } from '../tracing';
import { OpenAiGenericProvider, type OpenAiRequestAuthentication, resolveOpenAiApiUrl } from '.';
import {
  calculateObservableOpenAIToolCost,
  calculateOpenAIUsageCost,
  getBedrockBillingEndpoint,
  getBedrockGptInferenceProfile,
  hasUnpricedAzureResponsesToolUsage,
  usesAzureOpenAiBilling,
} from './billing';
import { OpenAiChatCompletionProvider } from './chat';
import {
  applyGpt6RequestRules,
  getGpt6ResponsesReasoning,
  getGpt6Variant,
  getShorthandReasoning,
  isGpt6Model,
} from './gpt6';
import { OPENAI_SHORTHAND_TOKEN_LIMIT_FIELDS, resolveShorthandOutputLimit } from './outputLimit';
import {
  getChatRequestAttributes,
  getResponsesTextFormat,
  type PreparedOpenAiResponseFormat,
  prepareOpenAiReasoning,
  prepareOpenAiResponseFormat,
  prepareOpenAiResponsesInput,
  prepareOpenAiTools,
} from './prepare';
import {
  isOpenAiShortOutputLimit,
  OPENAI_RESPONSES_DEFAULT_MODEL_GROUPS,
  OpenAiChatOnlyRequestError,
  requiresOpenAiChat,
} from './routing';
import {
  appendOpenAiApiPath,
  assertOpenAiApiModel,
  classifyOpenAiGatewayStreamError,
  formatOpenAiError,
  getOpenAiEffectiveServiceTier,
  getOpenAiGatewayErrorType,
  getOpenAiPartialOutput,
  getOpenAiPolicyRefusal,
  getResponseToolFields,
  hasSensitiveOpenAiCachePath,
  hasSensitiveOpenAiCacheString,
  isAzureOpenAiEndpoint,
  isCustomOpenAiEndpoint,
  isOpenAiFirstPartyApiUrl,
  normalizeOpenAiBillingModelName,
  normalizeOpenAiServiceTierForWire,
  OPENAI_BILLING_MODELS,
  omitDeprecatedClaudeSamplingParams,
  RETIRED_OPENAI_MODEL_IDS,
} from './util';

import type {
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderResponse,
} from '../../types/index';
import type { ProviderOptions } from '../../types/providers';
import type {
  OpenAiBillingConfig,
  OpenAiChatConfig,
  OpenAiRequestBody,
  OpenAiResponsesConfig,
} from './config';
import type { ReasoningEffort } from './types';

// OpenAI SDK has APIError class for exceptions, but not a type for error responses
// in the JSON body. This interface represents the structure when the API returns
// an error object in the response body (not as an exception).
interface OpenAIErrorResponse {
  error: {
    message: string;
    type?: string;
    code?: string;
  };
}

const MULTI_AGENT_BETA = 'responses_multi_agent=v1';

function enableMultiAgentBeta(apiUrl: string, headers: Record<string, string>): boolean {
  const key =
    Object.keys(headers).find((name) => name.toLowerCase() === 'openai-beta') ?? 'OpenAI-Beta';
  const betas = (headers[key] ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter(Boolean);
  if (betas.includes(MULTI_AGENT_BETA)) {
    return true;
  }
  if (!isOpenAiFirstPartyApiUrl(apiUrl)) {
    return false;
  }
  headers[key] = [...betas, MULTI_AGENT_BETA].join(',');
  return true;
}

interface OpenAIResponsesResponse {
  id?: string;
  model?: string;
  status?: string;
  response?: OpenAIResponsesResponse;
  output_text?: string;
  output?: Array<{
    type?: string;
    role?: string;
    content?: Array<{
      type: string;
      text?: string;
      thinking?: { reasoning_text?: string };
      refusal?: string;
      logprobs?: Array<{ logprob: number }>;
    }>;
    tool_calls?: Array<{
      id: string;
      type: string;
      function: { name: string; arguments: string };
    }>;
  }>;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
  };
  error?: {
    code?: string;
    message?: string;
  };
}

interface BackgroundResponseResult {
  data: OpenAIResponsesResponse;
  status: number;
  statusText: string;
  headers?: Record<string, string>;
  error?: string;
  polledResponseId?: string;
  retried?: boolean;
  cancelled?: boolean;
  shared?: boolean;
  timedOut?: boolean;
}

class BackgroundPollError extends Error {
  constructor(
    readonly responseId: string,
    readonly cause: unknown,
  ) {
    super(`Failed to poll background response ${responseId}`);
  }
}

function getPollErrorMetadata(responseId?: string) {
  // Transport retries poll this ID. A scheduler retry could submit a second paid job.
  return responseId ? { responseId, rateLimitRetryable: false } : undefined;
}

function getBackgroundCompletionWindowMs(completionWindow?: string): number {
  if (completionWindow !== '2h' && completionWindow !== '8h') {
    return 0;
  }
  return Number.parseInt(completionWindow, 10) * 60 * 60 * 1000;
}

function getBackgroundAttemptTimeout(request: BackgroundRequest, timeout: number): number {
  return request.hasDiscountedWindow ? Math.min(timeout, LONG_RUNNING_MODEL_TIMEOUT_MS) : timeout;
}

function getBackgroundTimeoutResult(
  data: OpenAIResponsesResponse,
  timeout: number,
): BackgroundResponseResult {
  return {
    data,
    status: 0,
    statusText: 'Error',
    error: `Background response ${data.id} timed out after ${timeout}ms.`,
    polledResponseId: data.id,
    timedOut: true,
  };
}

function getLogProbs(data: OpenAIResponsesResponse): number[] | undefined {
  const items = Array.isArray(data.output) ? data.output : [];
  const parts = items.flatMap((item) =>
    item?.type === 'message' && Array.isArray(item.content) ? item.content : [],
  );
  const tokens = parts.flatMap((part) =>
    part?.type === 'output_text' && Array.isArray(part.logprobs) ? part.logprobs : [],
  );
  const values = tokens.map((token) => token?.logprob).filter((value) => typeof value === 'number');
  return values.length ? values : undefined;
}

const BACKGROUND_RESPONSE_CANCEL_TIMEOUT_MS = 10_000;
const BACKGROUND_STREAM_CREATION_GRACE_MIN_MS = 1_000;
const BACKGROUND_STREAM_CREATION_GRACE_MAX_MS = 30_000;
let nextBackgroundProviderScope = 0;

type BackgroundRequest = {
  method: string;
  headers: Record<string, string>;
  getAuthHeaders?: OpenAiRequestAuthentication;
  body: string;
  cacheScope: string;
  hasPerPromptAuthorization: boolean;
  hasDiscountedWindow: boolean;
  signal?: AbortSignal;
};
const inFlightBackgroundCreations = new Map<
  string,
  {
    promise: Promise<FetchWithCacheResult<OpenAIResponsesResponse>>;
    subscribers: number;
    billed: boolean;
  }
>();
const inFlightBackgroundResponses = new Map<
  string,
  {
    promise: Promise<BackgroundResponseResult>;
    controller: AbortController;
    subscribers: number;
    billed: boolean;
  }
>();

function isSensitiveBackgroundCacheHeader(key: string): boolean {
  return (
    isSecretField(key) ||
    /(?:^|[-_])(?:authorization|api[-_]?key|token|secret|signature|credential|cookie|password)(?:[-_]|$)/i.test(
      key,
    )
  );
}

function hasSensitiveBackgroundCacheValue(value: unknown, fieldName?: string): boolean {
  if (fieldName && isSensitiveBackgroundCacheHeader(fieldName)) {
    return value !== undefined && value !== null && value !== '';
  }
  if (typeof value === 'string') {
    return hasSensitiveOpenAiCacheString(value);
  }
  if (Array.isArray(value)) {
    return value.some((item) => hasSensitiveBackgroundCacheValue(item, fieldName));
  }
  if (value && typeof value === 'object') {
    return Object.entries(value).some(([key, nestedValue]) =>
      hasSensitiveBackgroundCacheValue(nestedValue, key),
    );
  }
  return false;
}

function canonicalizeBackgroundCacheValue(value: unknown, fieldName?: string): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeBackgroundCacheValue(item, fieldName));
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      (fieldName === 'properties'
        ? Object.entries(value)
        : Object.entries(value).sort(([left], [right]) => left.localeCompare(right))
      ).map(([key, nestedValue]) => [key, canonicalizeBackgroundCacheValue(nestedValue, key)]),
    );
  }
  return value;
}

function getBackgroundCacheIdentity(
  url: string,
  request: BackgroundRequest,
  responseId?: string,
): { key: string; cacheable: boolean; coalescable: boolean } {
  // Request-time credentials do not identify a principal here. Gate creation,
  // polling and billing together, even when a gateway reuses a job ID.
  if (request.getAuthHeaders) {
    return { key: '', cacheable: false, coalescable: false };
  }
  const headerEntries = Object.entries(request.headers);
  const cacheHeaders = headerEntries
    .filter(
      ([key, value]) =>
        !isSensitiveBackgroundCacheHeader(key) && !hasSensitiveBackgroundCacheValue(value),
    )
    .map(([key, value]) => [key.toLowerCase(), value])
    .sort(([left], [right]) => left.localeCompare(right));
  const hasSensitiveHeader = headerEntries.some(
    ([key, value]) => isSensitiveBackgroundCacheHeader(key) && value.trim().length > 0,
  );
  const hasSensitiveHeaderValue = headerEntries.some(
    ([key, value]) =>
      !isSensitiveBackgroundCacheHeader(key) && hasSensitiveBackgroundCacheValue(value),
  );
  const hasTenantDiscriminator = cacheHeaders.some(
    ([key, value]) =>
      /(?:^|[-_])(?:project|tenant|account)(?:[-_]|$)/i.test(key) && value.trim().length > 0,
  );
  const sanitizedUrl = sanitizeUrl(url);
  const hasSensitiveUrlCredentials = sanitizedUrl !== url;
  let sendsToOpenAiApi = false;
  let hasSensitiveUrlPath = false;
  try {
    const parsedUrl = new URL(url);
    hasSensitiveUrlPath = hasSensitiveOpenAiCachePath(decodeURIComponent(parsedUrl.pathname));
    sendsToOpenAiApi = parsedUrl.hostname.toLowerCase() === 'api.openai.com';
  } catch {
    hasSensitiveUrlPath = true;
  }
  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(request.body);
  } catch {
    parsedBody = request.body;
  }
  const hasSensitiveBody = hasSensitiveBackgroundCacheValue(parsedBody);
  const key = sha256(
    JSON.stringify({
      url: hasSensitiveUrlPath ? '[sensitive]' : sanitizedUrl,
      method: request.method,
      headers: cacheHeaders,
      ...(responseId
        ? { id: responseId }
        : {
            body: hasSensitiveBody ? '[sensitive]' : canonicalizeBackgroundCacheValue(parsedBody),
          }),
      ...(hasSensitiveHeader && !hasTenantDiscriminator ? { scope: request.cacheScope } : {}),
    }),
  );
  return {
    key,
    cacheable:
      !hasSensitiveBody &&
      !hasSensitiveUrlCredentials &&
      !hasSensitiveUrlPath &&
      !hasSensitiveHeaderValue &&
      (!hasSensitiveHeader || (sendsToOpenAiApi && hasTenantDiscriminator)),
    coalescable:
      !hasSensitiveBody &&
      !hasSensitiveUrlCredentials &&
      !hasSensitiveUrlPath &&
      !hasSensitiveHeaderValue &&
      (sendsToOpenAiApi
        ? !request.hasPerPromptAuthorization || hasTenantDiscriminator
        : !hasSensitiveHeader),
  };
}

async function cancelBackgroundResponse(
  responseId: string,
  url: string,
  { headers, getAuthHeaders }: Pick<BackgroundRequest, 'headers' | 'getAuthHeaders'>,
): Promise<void> {
  try {
    await fetchWithCache<OpenAIResponsesResponse>(
      appendOpenAiApiPath(url, `${encodeURIComponent(responseId)}/cancel`),
      {
        method: 'POST',
        headers,
        ...(getAuthHeaders ? { getAuthHeaders } : {}),
      },
      BACKGROUND_RESPONSE_CANCEL_TIMEOUT_MS,
      'json',
      true,
      0,
    );
  } catch (error) {
    logger.warn(`Failed to cancel background response ${responseId}: ${String(error)}`);
  }
}

async function pollBackgroundResponse(
  initial: OpenAIResponsesResponse,
  url: string,
  request: BackgroundRequest,
  timeout: number,
  maxRetries: number | undefined,
  deadline: number,
  cancelOnStop: boolean,
): Promise<BackgroundResponseResult> {
  if (!initial.id) {
    return {
      data: initial,
      status: 0,
      statusText: 'Error',
      error: 'Background response is missing its response ID.',
    };
  }

  let intervalMs = 0;
  const maxIntervalMs = request.hasDiscountedWindow ? 30_000 : 1_000;
  const { signal } = request;
  const deadlineSignal = AbortSignal.timeout(Math.max(0, deadline - Date.now()));
  const pollSignal = signal ? AbortSignal.any([signal, deadlineSignal]) : deadlineSignal;

  try {
    while (true) {
      if (intervalMs > 0) {
        await sleepWithAbort(Math.min(intervalMs, Math.max(0, deadline - Date.now())), pollSignal);
      }
      pollSignal.throwIfAborted();
      intervalMs = Math.min(maxIntervalMs, Math.max(1_000, intervalMs * 2));
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        break;
      }

      const { data, status, statusText, headers } = await fetchWithCache<OpenAIResponsesResponse>(
        appendOpenAiApiPath(url, encodeURIComponent(initial.id)),
        {
          method: 'GET',
          headers: request.headers,
          ...(request.getAuthHeaders ? { getAuthHeaders: request.getAuthHeaders } : {}),
          signal: pollSignal,
        },
        getBackgroundAttemptTimeout(request, remainingMs),
        'json',
        true,
        maxRetries,
      );
      if (status < 200 || status >= 300) {
        const shouldCancel =
          status >= 400 && status < 500 && ![404, 408, 409, 410, 425, 429].includes(status);
        if (shouldCancel) {
          await cancelBackgroundResponse(initial.id, url, request);
        }
        return {
          data,
          status,
          statusText,
          headers,
          error: `API error: ${status} ${statusText}\n${JSON.stringify(data)}`,
          polledResponseId: initial.id,
          cancelled: shouldCancel,
        };
      }
      if (data.status !== 'queued' && data.status !== 'in_progress') {
        return { data, status, statusText, headers };
      }
    }
  } catch (error) {
    if (signal?.aborted) {
      if (cancelOnStop) {
        await cancelBackgroundResponse(initial.id, url, request);
      }
      throw error;
    }
    if (!deadlineSignal.aborted && Date.now() < deadline) {
      throw new BackgroundPollError(initial.id, error);
    }
  }

  if (cancelOnStop) {
    await cancelBackgroundResponse(initial.id, url, request);
  }
  return getBackgroundTimeoutResult(initial, timeout);
}

async function createBackgroundResponseWithCancellation(
  url: string,
  request: BackgroundRequest,
  timeout: number,
  bustCache: boolean | undefined,
  maxRetries: number | undefined,
): Promise<FetchWithCacheResult<OpenAIResponsesResponse>> {
  const signal = request.signal;
  const cacheIdentity = getBackgroundCacheIdentity(url, request);
  const canCoalesce = isCacheEnabled() && !bustCache && cacheIdentity.coalescable;
  const effectiveCacheOptions = cacheIdentity.cacheable
    ? { bust: bustCache, cacheKey: cacheIdentity.key }
    : true;
  const cacheKey = getScopedCacheKey(cacheIdentity.key);
  let inFlight = canCoalesce ? inFlightBackgroundCreations.get(cacheKey) : undefined;
  if (!inFlight) {
    const promise = fetchWithCache<OpenAIResponsesResponse>(
      url,
      {
        method: request.method,
        headers: request.headers,
        body: request.body,
        ...(request.getAuthHeaders ? { getAuthHeaders: request.getAuthHeaders } : {}),
      },
      getBackgroundAttemptTimeout(request, timeout),
      'json',
      effectiveCacheOptions,
      maxRetries,
    );
    inFlight = { promise, subscribers: 0, billed: false };
    if (canCoalesce) {
      inFlightBackgroundCreations.set(cacheKey, inFlight);
      void promise
        .finally(() => {
          if (inFlightBackgroundCreations.get(cacheKey) === inFlight) {
            inFlightBackgroundCreations.delete(cacheKey);
          }
        })
        .catch(() => {});
    }
  }

  inFlight.subscribers++;
  let released = false;
  let onAbort: (() => void) | undefined;
  const release = (aborted = false) => {
    if (released) {
      return;
    }
    released = true;
    inFlight.subscribers--;
    if (!aborted || inFlight.subscribers > 0) {
      return;
    }
    void inFlight.promise
      .then(async (created) => {
        if (inFlight.subscribers > 0) {
          return;
        }
        if (
          !canCoalesce &&
          created.data.id &&
          (created.data.status === 'queued' || created.data.status === 'in_progress')
        ) {
          await cancelBackgroundResponse(created.data.id, url, request);
        }
        await created.deleteFromCache?.();
      })
      .catch((error) => {
        logger.warn(`Failed to clean up an aborted background response: ${String(error)}`);
      });
  };
  const cancellation = new Promise<never>((_resolve, reject) => {
    if (!signal) {
      return;
    }
    onAbort = () => {
      release(true);
      reject(getAbortError(signal));
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
  });

  try {
    const created = await Promise.race([inFlight.promise, cancellation]);
    if (
      created.cached ||
      created.status < 200 ||
      created.status >= 300 ||
      (created.data.status !== 'completed' && created.data.status !== 'incomplete')
    ) {
      return created;
    }
    const shared = inFlight.billed;
    inFlight.billed = true;
    return shared ? { ...created, cached: true } : created;
  } finally {
    if (onAbort) {
      signal?.removeEventListener('abort', onAbort);
    }
    release();
  }
}

async function resolveBackgroundResponse(
  initial: OpenAIResponsesResponse,
  url: string,
  request: BackgroundRequest,
  timeout: number,
  maxRetries: number | undefined,
  cached: boolean,
  deleteFromCache: (() => Promise<void>) | undefined,
  cancelOnStop: boolean,
  callDeadline?: number,
): Promise<BackgroundResponseResult> {
  const pollDeadline = callDeadline ?? Date.now() + timeout;
  const polled = await pollBackgroundResponse(
    initial,
    url,
    request,
    timeout,
    maxRetries,
    pollDeadline,
    cancelOnStop,
  );
  if (!cached || !polled.error || (polled.status !== 404 && polled.status !== 410)) {
    return polled;
  }

  await deleteFromCache?.();
  const remainingMs = pollDeadline - Date.now();
  if (remainingMs <= 0) {
    return getBackgroundTimeoutResult(initial, timeout);
  }
  request.signal?.throwIfAborted();
  const retried = await createBackgroundResponseWithCancellation(
    url,
    request,
    remainingMs,
    cancelOnStop,
    maxRetries,
  );
  if (retried.status < 200 || retried.status >= 300) {
    return {
      data: retried.data,
      status: retried.status,
      statusText: retried.statusText,
      headers: retried.headers,
      error: `API error: ${retried.status} ${retried.statusText}\n${JSON.stringify(retried.data)}`,
      retried: true,
    };
  }

  if (retried.data.status === 'queued' || retried.data.status === 'in_progress') {
    return {
      ...(await pollBackgroundResponse(
        retried.data,
        url,
        request,
        timeout,
        maxRetries,
        callDeadline ?? Date.now() + timeout,
        cancelOnStop,
      )),
      retried: true,
    };
  }

  return {
    data: retried.data,
    status: retried.status,
    statusText: retried.statusText,
    headers: retried.headers,
    retried: true,
  };
}

async function coalesceBackgroundResponse(
  initial: OpenAIResponsesResponse,
  url: string,
  request: BackgroundRequest,
  timeout: number,
  maxRetries: number | undefined,
  cached: boolean,
  deleteFromCache: (() => Promise<void>) | undefined,
  cancelOnStop: boolean,
  callDeadline?: number,
): Promise<BackgroundResponseResult> {
  const cacheIdentity = getBackgroundCacheIdentity(url, request, initial.id);
  if (!cacheIdentity.coalescable) {
    return resolveBackgroundResponse(
      initial,
      url,
      request,
      timeout,
      maxRetries,
      cached,
      deleteFromCache,
      cancelOnStop,
      callDeadline,
    );
  }
  const subscriberDeadline = callDeadline ?? Date.now() + timeout;
  const cacheKey = getScopedCacheKey(cacheIdentity.key);
  let inFlight = inFlightBackgroundResponses.get(cacheKey);
  if (!inFlight) {
    const controller = new AbortController();
    const promise = resolveBackgroundResponse(
      initial,
      url,
      { ...request, signal: controller.signal },
      timeout,
      maxRetries,
      cached,
      deleteFromCache,
      cancelOnStop,
      callDeadline,
    );
    inFlight = { promise, controller, subscribers: 0, billed: false };
    inFlightBackgroundResponses.set(cacheKey, inFlight);
    void promise
      .finally(() => {
        if (inFlightBackgroundResponses.get(cacheKey) === inFlight) {
          inFlightBackgroundResponses.delete(cacheKey);
        }
      })
      .catch(() => {});
  }

  inFlight.subscribers++;
  const callerSignal = request.signal;
  let released = false;
  let onAbort: (() => void) | undefined;
  const release = (): boolean => {
    if (released) {
      return false;
    }
    released = true;
    inFlight.subscribers--;
    if (inFlight.subscribers === 0 && callerSignal?.aborted) {
      inFlight.controller.abort(callerSignal.reason);
      return true;
    }
    return false;
  };
  const cancellation = new Promise<never>((_resolve, reject) => {
    if (!callerSignal) {
      return;
    }
    onAbort = () => {
      if (release() && cancelOnStop) {
        void deleteFromCache?.();
      }
      reject(getAbortError(callerSignal));
    };
    if (callerSignal.aborted) {
      onAbort();
      return;
    }
    callerSignal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    const result = await Promise.race([inFlight.promise, cancellation]);
    if (result.timedOut && Date.now() < subscriberDeadline) {
      if (inFlightBackgroundResponses.get(cacheKey) === inFlight) {
        inFlightBackgroundResponses.delete(cacheKey);
      }
      release();
      return await coalesceBackgroundResponse(
        result.data,
        url,
        request,
        timeout,
        maxRetries,
        cached,
        deleteFromCache,
        cancelOnStop,
        subscriberDeadline,
      );
    }
    if (result.error) {
      return result;
    }
    const shared = inFlight.billed;
    inFlight.billed = true;
    return shared ? { ...result, shared: true } : result;
  } finally {
    if (onAbort) {
      callerSignal?.removeEventListener('abort', onAbort);
    }
    release();
  }
}

/** Choose an endpoint for text providers that previously defaulted to Chat Completions. */
export function canMigrateOpenAiTextToResponses(
  modelName: string,
  { config, env }: Partial<Pick<OpenAiGenericProvider, 'config' | 'env'>> = {},
): boolean {
  return (
    isOpenAiFirstPartyApiUrl(resolveOpenAiApiUrl(config, env)) &&
    !requiresOpenAiChat(config, modelName) &&
    !resolveProviderEnv(env, ['OPENAI_PRESENCE_PENALTY', 'OPENAI_FREQUENCY_PENALTY'])
  );
}

export function createOpenAiTextProvider(
  modelName: string,
  options: Pick<ProviderOptions<Record<string, unknown>>, 'config' | 'env' | 'id'> = {},
) {
  return canMigrateOpenAiTextToResponses(modelName, options)
    ? new OpenAiResponsesProvider(modelName, { ...options, preserveChatDefaults: true })
    : new OpenAiChatCompletionProvider(modelName, { ...options, shorthand: true });
}

export class OpenAiResponsesProvider extends OpenAiGenericProvider {
  getImageInputFormat(): 'responses' {
    return 'responses';
  }

  hasWebSearchCapability(): boolean {
    return hasResponsesSearchTool(this.config, this.getGenAISystem());
  }

  private functionCallbackHandler = new FunctionCallbackHandler();
  private processor: ResponsesProcessor;
  private readonly backgroundCacheScope = `provider:${++nextBackgroundProviderScope}`;

  static OPENAI_RESPONSES_MODEL_NAMES = [
    'gpt-4o',
    'gpt-4o-2024-08-06',
    'gpt-4o-2024-11-20',
    'gpt-4o-2024-05-13',
    'gpt-4o-mini',
    'gpt-4o-mini-2024-07-18',
    'gpt-4.1',
    'gpt-4.1-2025-04-14',
    'gpt-4.1-mini',
    'gpt-4.1-mini-2025-04-14',
    'gpt-4.1-nano',
    'gpt-4.1-nano-2025-04-14',
    // GPT-5 models
    'gpt-5',
    'gpt-5-2025-08-07',
    'gpt-5-nano',
    'gpt-5-nano-2025-08-07',
    'gpt-5-mini',
    'gpt-5-mini-2025-08-07',
    ...OPENAI_RESPONSES_DEFAULT_MODEL_GROUPS.gpt5Pro,
    // GPT-5.1 models
    'gpt-5.1',
    'gpt-5.1-2025-11-13',
    // GPT-5.2 models
    'gpt-5.2',
    'gpt-5.2-2025-12-11',
    ...OPENAI_RESPONSES_DEFAULT_MODEL_GROUPS.gpt52Pro,
    // GPT-5.3 models
    ...OPENAI_RESPONSES_DEFAULT_MODEL_GROUPS.gpt53Codex,
    // GPT-6 models
    'gpt-6-astra',
    'gpt-6-sol',
    'gpt-6-luna',
    'gpt-6.1-sol',
    'gpt-6.1-terra',
    'gpt-6.3-astra',
    'gpt-6.2-astra',
    'gpt-6.2-sol',
    // GPT-5.6 models
    'gpt-5.6-cyber',
    'gpt-5.6',
    'gpt-5.6-sol',
    'gpt-5.6-terra',
    'gpt-5.6-luna',
    // GPT-5.5 models
    'gpt-5.5',
    'gpt-5.5-2026-04-23',
    ...OPENAI_RESPONSES_DEFAULT_MODEL_GROUPS.gpt55Pro,
    // GPT-5.4 models
    'gpt-5.4',
    'gpt-5.4-2026-03-05',
    'gpt-5.4-mini',
    'gpt-5.4-mini-2026-03-17',
    'gpt-5.4-nano',
    'gpt-5.4-nano-2026-03-17',
    ...OPENAI_RESPONSES_DEFAULT_MODEL_GROUPS.gpt54Pro,
    // Reasoning models
    'o1',
    'o1-2024-12-17',
    ...OPENAI_RESPONSES_DEFAULT_MODEL_GROUPS.o1Pro,
    ...OPENAI_RESPONSES_DEFAULT_MODEL_GROUPS.o3Pro,
    'o3',
    'o3-2025-04-16',
    'o4-mini',
    'o4-mini-2025-04-16',
    'o3-mini',
    'o3-mini-2025-01-31',
    ...OPENAI_RESPONSES_DEFAULT_MODEL_GROUPS.gpt5CodexMini,
  ].filter((model) => !RETIRED_OPENAI_MODEL_IDS.has(model));

  config: OpenAiResponsesConfig;
  private readonly preserveChatDefaults: boolean;
  private chatFallback?: OpenAiChatCompletionProvider;

  constructor(
    modelName: string,
    options: Pick<ProviderOptions<OpenAiResponsesConfig>, 'config' | 'id' | 'env'> & {
      /** For shorthand routes and helpers that formerly used Chat Completions. */
      preserveChatDefaults?: boolean;
    } = {},
  ) {
    super(modelName, options);
    this.config = options.config ? { ...options.config } : {};
    this.preserveChatDefaults = options.preserveChatDefaults ?? false;

    // Initialize the shared response processor
    this.processor = new ResponsesProcessor({
      modelName: this.modelName,
      providerType: 'openai',
      functionCallbackHandler: this.functionCallbackHandler,
      costCalculator: () => undefined,
    });
  }

  protected isReasoningModel(modelName = this.getCapabilityModelName()): boolean {
    return modelName === 'codex-mini-latest' || super.isReasoningModel(modelName);
  }

  protected isReasoningCapabilityModel(modelName: string): boolean {
    const configuredModelName = this.getCapabilityModelName().replace(/(^|\/)ft:/, '$1');
    if (modelName === configuredModelName) {
      return this.isReasoningModel();
    }

    return modelName === 'codex-mini-latest' || super.isReasoningModel(modelName);
  }

  protected supportsTemperatureForCapabilityModel(modelName: string): boolean {
    const configuredModelName = this.getCapabilityModelName().replace(/(^|\/)ft:/, '$1');
    return modelName === configuredModelName
      ? this.supportsTemperature()
      : !this.isReasoningCapabilityModel(modelName);
  }

  protected getConfiguredTopP(config: Pick<OpenAiResponsesConfig, 'top_p'>): number | undefined {
    return config.top_p !== undefined || getEnvString('OPENAI_TOP_P')
      ? (config.top_p ?? getEnvFloat('OPENAI_TOP_P', 1))
      : undefined;
  }

  private getEffectiveModelName(config: OpenAiBillingConfig): string {
    const passthroughModel = (config.passthrough as { model?: unknown } | undefined)?.model;
    return typeof passthroughModel === 'string'
      ? this.normalizeCapabilityModelName(passthroughModel)
      : this.getCapabilityModelName();
  }

  protected getBillingModelName(config: OpenAiBillingConfig): string {
    return this.getEffectiveModelName(config);
  }

  private usesGatewayErrorFormat(): boolean {
    return this.getGenAISystem() === 'openai' && isCustomOpenAiEndpoint(this.getApiUrl());
  }

  protected requiresResponsesStreamTerminalEvent(): boolean {
    return false;
  }

  protected getBillingUsage(data: any, _config: OpenAiBillingConfig): any {
    return data.usage;
  }

  protected getBillingRegion(): string | undefined {
    return undefined;
  }

  protected getObservableToolCost(
    data: unknown,
    modelName: string,
    config: OpenAiBillingConfig,
  ): number {
    return calculateObservableOpenAIToolCost(data, modelName, config);
  }

  protected applyBilling(
    result: ProviderResponse,
    data: any,
    config: OpenAiBillingConfig,
    cached: boolean,
  ): ProviderResponse {
    // Some graders propagate only tokenUsage, so include replay provenance there.
    if (this.preserveChatDefaults && cached) {
      result = withResponseCacheMetadata(result, cached);
    }
    if (this.getGenAISystem() === 'openai' && isOpenRouterEndpoint(this.getApiUrl())) {
      const { cost: _existingCost, ...unbilled } = result;
      const cost = calculateOpenRouterResponseCost(data, config, 'responses');
      const billingMetadata = getOpenRouterBillingMetadata(data);
      return {
        ...unbilled,
        ...(cost === undefined ? {} : { cost }),
        ...(billingMetadata ? { metadata: { ...result.metadata, ...billingMetadata } } : {}),
      };
    }
    const serviceTier =
      (data as { service_tier?: string | null }).service_tier ?? config.service_tier;
    const modelName = this.getBillingModelName(config);
    const unprefixedModelName = normalizeOpenAiBillingModelName(modelName);
    const bedrockEndpoint = this.getBedrockEndpoint();
    const isBedrock = this.getGenAISystem() === 'bedrock' || bedrockEndpoint !== undefined;
    const runtimeProfile =
      bedrockEndpoint === 'runtime' ? getBedrockGptInferenceProfile(unprefixedModelName) : null;
    const billingModelName =
      runtimeProfile?.model ??
      (isBedrock && bedrockEndpoint !== 'runtime'
        ? unprefixedModelName.replace(/^openai\./, '')
        : unprefixedModelName);
    const regionalProcessing =
      bedrockEndpoint === 'runtime'
        ? Boolean(runtimeProfile && runtimeProfile.scope !== 'global')
        : isBedrock || this.modelName.startsWith('openai.');
    const billingLookupModel = normalizeOpenAiBillingModelName(billingModelName);
    const responseCost = calculateOpenAIUsageCost(
      billingLookupModel,
      config,
      this.getBillingUsage(data, config),
      {
        apiUrl: this.getApiUrl(),
        cachedResponse: cached,
        createdAt: data.created_at,
        completionWindow:
          data.background === false
            ? undefined
            : (data.background_options?.completion_window ?? config.backgroundCompletionWindow),
        provider: isBedrock ? 'bedrock' : this.getGenAISystem(),
        region: this.getBillingRegion(),
        bedrockProfile: runtimeProfile?.scope,
        regionalProcessing,
        serviceTier,
      },
    );
    const variant = getGpt6Variant(billingModelName);
    if (
      variant !== undefined &&
      variant !== 'astra' &&
      usesAzureOpenAiBilling(config, this.getApiUrl(), this.getGenAISystem())
    ) {
      const { cost: _existingCost, ...unbilled } = result;
      return responseCost === undefined || (!cached && hasUnpricedAzureResponsesToolUsage(data))
        ? unbilled
        : { ...unbilled, cost: responseCost };
    }
    const observableToolCost = cached
      ? 0
      : this.getObservableToolCost(data, billingLookupModel, config);

    return {
      ...result,
      ...(responseCost === undefined ? {} : { cost: responseCost + observableToolCost }),
    };
  }

  private getBedrockEndpoint(): 'mantle' | 'runtime' | undefined {
    return getBedrockBillingEndpoint(URL.parse(this.getApiUrl())?.hostname)?.service;
  }

  private supportsPersistedGpt6EffortUpdates(): boolean {
    return this.getGenAISystem() !== 'bedrock' && this.getBedrockEndpoint() === undefined;
  }

  private getPolicyResponse(
    data: OpenAIResponsesResponse,
    config: OpenAiBillingConfig & { response_format?: PreparedOpenAiResponseFormat },
    cached: boolean,
    status: number,
    statusText: string,
    multiAgent: boolean,
    headers?: Record<string, string>,
  ): ProviderResponse | undefined {
    const policy = getOpenAiPolicyRefusal(data, this.usesGatewayErrorFormat());
    if (!policy) {
      return undefined;
    }
    const response = data.response ?? data;
    const billingData = { ...response, usage: response.usage ?? data.usage };
    const partialOutput = getResponsesOutputText(response, multiAgent);
    return this.applyBilling(
      {
        output:
          partialOutput === undefined
            ? policy.message
            : getOpenAiPartialOutput(partialOutput, config.response_format?.type === 'json_schema'),
        ...(billingData.usage ? { tokenUsage: getResponsesTokenUsage(billingData, cached) } : {}),
        cached,
        isRefusal: true,
        guardrails: {
          flagged: true,
          ...(!partialOutput && policy.flaggedInput ? { flaggedInput: true } : {}),
          reason: policy.message,
        },
        raw: response,
        metadata: {
          ...(response.id ? { responseId: response.id } : {}),
          ...(response.model ? { model: response.model } : {}),
          ...(policy.code ? { providerPolicy: { code: policy.code } } : {}),
          http: { status, statusText, headers: headers ?? {} },
        },
      },
      billingData,
      config,
      cached,
    );
  }

  private getDeploymentCapabilities(config: OpenAiResponsesConfig) {
    const effectiveModelName = this.getEffectiveModelName(config);
    const capabilityModelName = effectiveModelName.replace(/(^|\/)ft:/, '$1');
    const isEffectiveGpt5Model =
      capabilityModelName.startsWith('gpt-5') || capabilityModelName.includes('/gpt-5');
    const isEffectiveReasoningModel = this.isReasoningCapabilityModel(capabilityModelName);
    const supportsTemperature = this.supportsTemperatureForCapabilityModel(capabilityModelName);
    // Azure model ids can be opaque deployment names. Preserve explicit capability hints
    // for those overrides; known OpenAI models supply their own capabilities instead.
    const passthroughModel = (config.passthrough as { model?: unknown } | undefined)?.model;
    const normalizedModelName = normalizeOpenAiBillingModelName(effectiveModelName);
    const modelLookupName = normalizedModelName.startsWith('ft:')
      ? normalizedModelName.split(':')[1]
      : normalizedModelName;
    const isKnownModelOverride =
      typeof passthroughModel === 'string' &&
      OPENAI_BILLING_MODELS.some(({ id }) => id === modelLookupName);
    const hasAzureCustomDeploymentHost =
      !isKnownModelOverride &&
      [config.apiHost, config.apiBaseUrl, this.getApiUrl()].some((endpoint) =>
        isAzureOpenAiEndpoint(endpoint),
      );
    const isGPT6Model = isGpt6Model(capabilityModelName);
    const isAzureResponsesDeploymentWithReasoningConfig =
      hasAzureCustomDeploymentHost &&
      (config.reasoning !== undefined || config.reasoning_effort !== undefined);
    const isAzureResponsesDeploymentWithVerbosityConfig =
      hasAzureCustomDeploymentHost && config.verbosity !== undefined;
    // Verbosity is separate from reasoning; only reasoning config
    // should promote a custom deployment to "reasoning model" status, otherwise
    // max_output_tokens defaults change unexpectedly.
    const isReasoningModel =
      isGPT6Model || isEffectiveReasoningModel || isAzureResponsesDeploymentWithReasoningConfig;
    const supportsVerbosity =
      isGPT6Model || isEffectiveGpt5Model || isAzureResponsesDeploymentWithVerbosityConfig;

    return {
      isGPT6Model,
      isAzureResponsesDeploymentWithReasoningConfig,
      isReasoningModel,
      supportsVerbosity,
      supportsTemperature: isGPT6Model || supportsTemperature,
    };
  }

  protected getShorthandOutputLimit(fallback: number | undefined, context?: CallApiContextParams) {
    const limit = resolveShorthandOutputLimit(this.config, context?.prompt?.config, fallback);
    if (isOpenAiShortOutputLimit(limit)) {
      throw new OpenAiChatOnlyRequestError();
    }
    return limit;
  }

  protected prepareResponsesInput(prompt: string, promptConfig?: object) {
    if (
      this.preserveChatDefaults &&
      (!canMigrateOpenAiTextToResponses(this.modelName, this) || requiresOpenAiChat(promptConfig))
    ) {
      throw new OpenAiChatOnlyRequestError();
    }
    return prepareOpenAiResponsesInput(prompt, this.preserveChatDefaults);
  }

  async getOpenAiBody(
    prompt: string,
    context?: CallApiContextParams,
    callApiOptions?: CallApiOptionsParams,
  ) {
    const promptConfig = context?.prompt?.config;
    const mergedConfig: OpenAiResponsesConfig = { ...this.config, ...promptConfig };
    const passthrough: Record<string, unknown> | undefined = mergedConfig.passthrough
      ? { ...mergedConfig.passthrough }
      : undefined;
    const config = { ...mergedConfig, passthrough };
    const effectiveServiceTier = getOpenAiEffectiveServiceTier(this.config, promptConfig);
    // Prompt options override inherited passthrough. Keep active passthrough values literal.
    const backgroundConfig = promptConfig?.background_options === undefined ? config : promptConfig;
    const backgroundOptions =
      backgroundConfig.passthrough?.background_options === undefined
        ? renderVarsInObject(config.background_options, context?.vars)
        : undefined;

    const input = this.prepareResponsesInput(prompt, promptConfig);

    const {
      isGPT6Model,
      isAzureResponsesDeploymentWithReasoningConfig,
      isReasoningModel,
      supportsVerbosity,
      supportsTemperature,
    } = this.getDeploymentCapabilities(config);
    const resolveReasoning = isGPT6Model
      ? getGpt6ResponsesReasoning
      : this.preserveChatDefaults && isReasoningModel && isOpenAiFirstPartyApiUrl(this.getApiUrl())
        ? getShorthandReasoning
        : undefined;
    const renderedReasoning = resolveReasoning
      ? resolveReasoning(this.config, promptConfig, (value) =>
          renderVarsInObject(value, context?.vars ?? {}),
        )
      : prepareOpenAiReasoning(config.reasoning, context?.vars);
    const renderedReasoningEffort =
      isReasoningModel && !resolveReasoning
        ? (renderVarsInObject(config.reasoning_effort, context?.vars ?? {}) as ReasoningEffort)
        : undefined;
    const effectiveReasoningEffort = renderedReasoning?.effort ?? renderedReasoningEffort;
    // On migrated Chat routes, OPENAI_MAX_TOKENS is a visible output budget.
    const useVisibleBudget =
      !this.preserveChatDefaults || (isGPT6Model && effectiveReasoningEffort === 'none');
    const reasoningLimit = useVisibleBudget
      ? getOpenAIChatOutputLimitFromEnv()
      : getOpenAICompletionTokenLimitFromEnv();
    const defaultLimit = isReasoningModel
      ? reasoningLimit
      : getOpenAIDefaultMaxTokens(config.omitDefaults);
    const maxOutputTokens = this.preserveChatDefaults
      ? this.getShorthandOutputLimit(defaultLimit, context)
      : (config.max_output_tokens ?? defaultLimit);
    if (this.preserveChatDefaults && passthrough) {
      for (const key of OPENAI_SHORTHAND_TOKEN_LIMIT_FIELDS) {
        delete passthrough[key];
      }
      Object.assign(passthrough, getResponseToolFields(passthrough, true));
    }
    const hasAzureReasoningEffort =
      isAzureResponsesDeploymentWithReasoningConfig &&
      effectiveReasoningEffort !== undefined &&
      effectiveReasoningEffort !== 'none';

    const temperature =
      supportsTemperature && (isGPT6Model || !hasAzureReasoningEffort)
        ? (config.temperature ?? getOpenAIDefaultTemperature(config.omitDefaults || isGPT6Model))
        : undefined;
    const reasoningEffort = isReasoningModel ? effectiveReasoningEffort : undefined;
    const topP = this.getConfiguredTopP(config);

    const instructions = config.instructions;
    const previousResponseId = renderVarsInObject(config.previous_response_id, context?.vars);

    // Load response_format from external file if needed (handles nested schema loading)
    const responseFormat = prepareOpenAiResponseFormat(config.response_format, context?.vars);

    const loadedTools = await prepareOpenAiTools(
      config.tools,
      context?.vars,
      callApiOptions?.abortSignal,
    );
    const bodyFields = {
      model: this.modelName,
      input,
      ...(config.access_programs === undefined ? {} : { access_programs: config.access_programs }),
      ...(maxOutputTokens == null ? {} : { max_output_tokens: maxOutputTokens }),
      ...(reasoningEffort ? { reasoning: { effort: reasoningEffort } } : {}),
      ...(temperature === undefined ? {} : { temperature }),
      ...(instructions ? { instructions } : {}),
      ...((isGPT6Model || !reasoningEffort || reasoningEffort === 'none') && topP !== undefined
        ? { top_p: topP }
        : {}),
      ...getResponseToolFields(
        { tools: loadedTools, tool_choice: config.tool_choice },
        this.preserveChatDefaults,
      ),
      ...(config.max_tool_calls ? { max_tool_calls: config.max_tool_calls } : {}),
      ...(config.include === undefined ? {} : { include: config.include }),
      ...(previousResponseId ? { previous_response_id: previousResponseId } : {}),
      text: {
        format: getResponsesTextFormat(responseFormat, this.preserveChatDefaults),
        ...(supportsVerbosity && config.verbosity ? { verbosity: config.verbosity } : {}),
      },
      ...(config.truncation ? { truncation: config.truncation } : {}),
      ...(config.metadata ? { metadata: config.metadata } : {}),
      ...('parallel_tool_calls' in config
        ? { parallel_tool_calls: Boolean(config.parallel_tool_calls) }
        : {}),
      ...(config.stream ? { stream: config.stream } : {}),
      ...('store' in config ? { store: Boolean(config.store) } : {}),
      ...(config.background ? { background: config.background } : {}),
      ...(config.webhook_url ? { webhook_url: config.webhook_url } : {}),
      ...(config.user ? { user: config.user } : {}),
      ...(config.safety_identifier === undefined
        ? {}
        : { safety_identifier: config.safety_identifier }),
      ...(config.service_tier ? { service_tier: config.service_tier } : {}),
      ...(config.prompt_cache_key === undefined
        ? {}
        : { prompt_cache_key: config.prompt_cache_key }),
      ...(config.prompt_cache_options === undefined
        ? {}
        : { prompt_cache_options: config.prompt_cache_options }),
      ...(config.prompt_cache_retention === undefined
        ? {}
        : { prompt_cache_retention: config.prompt_cache_retention }),
      ...passthrough,
      ...(this.preserveChatDefaults && getChatRequestAttributes(config)),
      ...(backgroundOptions === undefined ? {} : { background_options: backgroundOptions }),
      ...(effectiveServiceTier === undefined || effectiveServiceTier === null
        ? {}
        : {
            service_tier: normalizeOpenAiServiceTierForWire(effectiveServiceTier, this.getApiUrl()),
          }),
    };
    const body: OpenAiRequestBody<typeof bodyFields> = bodyFields;
    if (
      this.preserveChatDefaults &&
      !body.previous_response_id &&
      !body.conversation &&
      !body.background
    ) {
      body.store ??= false;
    }
    if (callApiOptions?.includeLogProbs) {
      const logProbs = 'message.output_text.logprobs';
      if (!body.include?.includes(logProbs)) {
        body.include = [...(body.include ?? []), logProbs];
      }
      body.top_logprobs ??= 1;
    }
    // A nullable prompt tier clears an inherited provider tier. Preserve an
    // explicitly nullable passthrough field, but never leave a stale string on
    // the wire while the effective billing tier is null.
    if (effectiveServiceTier === null && config.passthrough?.service_tier !== null) {
      delete body.service_tier;
    }
    assertOpenAiApiModel(body.model, this.getApiUrl());

    // Handle reasoning parameters for reasoning models
    // Note: reasoning_effort is deprecated and has been moved to reasoning.effort
    // Merge with existing body.reasoning (from reasoning_effort) so that
    // config.reasoning extra fields (e.g. summary) don't silently drop effort.
    if (resolveReasoning) {
      if (renderedReasoning) {
        body.reasoning = renderedReasoning;
      } else {
        delete body.reasoning;
      }
    } else if (renderedReasoning && isReasoningModel) {
      body.reasoning = { ...body.reasoning, ...renderedReasoning };
    }

    // The Responses API uses max_output_tokens, never max_tokens; strip max_tokens if it
    // leaked in via passthrough or YAML anchors.
    if ('max_tokens' in body) {
      delete body.max_tokens;
    }

    applyGpt6RequestRules(
      body,
      config.passthrough?.model ?? this.getCapabilityModelName(),
      'responses',
      {
        defaultResponsesTemperature: config.omitDefaults ? undefined : 0,
        supportsPersistedEffortUpdates: this.supportsPersistedGpt6EffortUpdates(),
      },
    );

    omitDeprecatedClaudeSamplingParams(body);

    const completionWindow = body.background_options?.completion_window;
    const stream: unknown = body.stream; // Passthrough can override the typed flag.
    if (
      getBackgroundCompletionWindowMs(completionWindow) > 0 &&
      (body.background !== true || (stream !== undefined && stream !== false)) &&
      // Include regional, mTLS and Private Link hosts without restricting compatible gateways.
      /(?:^|\.)api\.openai\.com\.?$/.test(URL.parse(this.getApiUrl())?.hostname ?? '')
    ) {
      throw new Error(
        `OpenAI background_options.completion_window "${completionWindow}" requires background: true and stream omitted or false.`,
      );
    }

    return {
      body,
      config: {
        ...config,
        backgroundCompletionWindow: body.background === true ? completionWindow : undefined,
        service_tier: effectiveServiceTier,
        tools: Array.isArray(body.tools) ? body.tools : loadedTools, // Include effective tools for downstream validation.
        response_format: responseFormat,
      },
    };
  }

  protected createChatFallback(): OpenAiChatCompletionProvider {
    const chat = new OpenAiChatCompletionProvider(this.modelName, {
      id: this.id(),
      env: this.env,
      shorthand: true,
    });
    // Share in-place updates. The Chat adapter initializes MCP inside its first call.
    chat.config = this.config as OpenAiChatConfig;
    return chat;
  }

  private async callChat(
    prompt: string,
    context?: CallApiContextParams,
    options?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    const signal = options?.abortSignal;
    providerRegistry.throwIfResourceUseAborted(signal);
    if (this.chatFallback?.config !== this.config || this.chatFallback?.env !== this.env) {
      this.chatFallback = this.createChatFallback();
    }
    const chat = this.chatFallback;
    return providerRegistry.withEvaluation(async () => {
      if (chat.config.mcp?.enabled) {
        await providerRegistry.cleanupWhenIdle([chat], signal);
      }
      return providerRegistry.withProvider(
        chat,
        () => chat.callApi(prompt, context, options),
        signal,
      );
    });
  }

  async callApi(
    prompt: string,
    context?: CallApiContextParams,
    callApiOptions?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    if (callApiOptions?.abortSignal?.aborted) {
      throw getAbortError(callApiOptions.abortSignal);
    }
    const apiKey = this.getApiKey();
    if (this.requiresApiKey() && !apiKey) {
      throw new Error(this.getMissingApiKeyErrorMessage());
    }

    // Resolve the effective request config first so spanContext reflects what
    // we actually send (merged config from getOpenAiBody, not raw this.config).
    // The Responses API uses `max_output_tokens` rather than `max_tokens`.
    let resolved: Awaited<ReturnType<OpenAiResponsesProvider['getOpenAiBody']>>;
    try {
      resolved = await this.getOpenAiBody(prompt, context, callApiOptions);
    } catch (error) {
      if (!this.preserveChatDefaults || !(error instanceof OpenAiChatOnlyRequestError)) {
        throw error;
      }
      // Route in the active evaluation scope before either endpoint receives the prompt.
      return this.callChat(prompt, context, callApiOptions);
    }
    if (callApiOptions?.abortSignal?.aborted) {
      throw getAbortError(callApiOptions.abortSignal);
    }
    const effectiveBody = resolved.body as Record<string, any>;
    // Read request params from the resolved body (what we actually send) rather
    // than the raw config, so defaults/env-derived values (e.g. a default
    // temperature, OPENAI_TOP_P) are reflected on the span. The Responses API
    // has no `stop` param, so stopSequences is only set if the body carries it.
    const asNumber = (v: unknown): number | undefined => (typeof v === 'number' ? v : undefined);

    const spanContext = buildChatSpanContext({
      system: this.getGenAISystem(),
      model: String(effectiveBody.model),
      providerId: this.id(),
      prompt,
      context,
      request: {
        maxTokens: asNumber(effectiveBody.max_output_tokens),
        temperature: asNumber(effectiveBody.temperature),
        topP: asNumber(effectiveBody.top_p),
        stopSequences: Array.isArray(effectiveBody.stop) ? effectiveBody.stop : undefined,
      },
    });

    const executionContext = getProviderCallExecutionContext();
    const onTargetResponse =
      executionContext?.targetProvider === this &&
      !effectiveBody.stream &&
      !effectiveBody.background
        ? executionContext.onTargetResponse
        : undefined;
    return withGenAISpan(
      { ...spanContext, openaiApiType: 'responses' },
      () =>
        this.callApiInternal(
          context,
          resolved,
          apiKey,
          callApiOptions,
          onTargetResponse ? (response) => onTargetResponse(prompt, response) : undefined,
        ),
      extractProviderResponseAttributes,
    );
  }

  private async callApiInternal(
    context: CallApiContextParams | undefined,
    // `callApi` always resolves the body once (so spanContext reflects what we
    // send) and passes it here, avoiding a second getOpenAiBody call. The prompt
    // is already baked into `prepared.body`, so it is not needed here.
    prepared: { body: any; config: any },
    apiKey: string | undefined,
    callApiOptions?: CallApiOptionsParams,
    onCompletedTarget?: (response: ProviderResponse) => void,
  ): Promise<ProviderResponse> {
    const { body, config } = prepared;
    // Every call appends a turn to the server-side conversation.
    const bustCache = Boolean(body.conversation) || this.shouldBustCache(context);
    const { abortSignal, onResponseHeaders } = callApiOptions ?? {};
    const observers: [
      Parameters<typeof fetchWithCache>[6]?,
      Parameters<typeof fetchWithCache>[7]?,
    ] =
      this.preserveChatDefaults && onResponseHeaders
        ? [
            ({ headers, status }) => {
              if (headers && status >= 200 && status < 300) {
                onResponseHeaders(headers);
              }
            },
            (backoff) => onResponseHeaders(backoff.headers, backoff),
          ]
        : [];
    const effectiveModelName = this.getEffectiveModelName(config);

    // Validate deep research models have required tools. Use the capability model name so
    // detection stays consistent with the other capability checks (isGPT5Model, isReasoningModel,
    // the gpt-5-pro timeout regex) for subclasses that strip a vendor prefix.
    const isDeepResearchModel = effectiveModelName.includes('deep-research');
    if (isDeepResearchModel) {
      const hasDataSource =
        getOpenAiSearchToolType(config.tools) ||
        config.tools?.some(
          (tool: any) =>
            (tool.type === 'file_search' &&
              Array.isArray(tool.vector_store_ids) &&
              tool.vector_store_ids.length > 0) ||
            tool.type === 'mcp',
        );
      if (!hasDataSource) {
        return {
          error: `Deep research model ${effectiveModelName} requires at least one data source. Configure web_search, web_search_preview, file_search with vector_store_ids, or an MCP tool.`,
        };
      }

      // Validate MCP configuration for deep research
      const mcpTools = config.tools?.filter((tool: any) => tool.type === 'mcp') || [];
      for (const mcpTool of mcpTools) {
        if (mcpTool.require_approval !== 'never') {
          return {
            error: `Deep research model ${effectiveModelName} requires MCP tools to have require_approval: 'never'. Update your MCP tool configuration:\ntools:\n  - type: mcp\n    require_approval: never`,
          };
        }
      }
    }

    // Calculate timeout for long-running models and background responses.
    let timeout = getRequestTimeoutMs();
    const windowMs = body.stream
      ? 0
      : getBackgroundCompletionWindowMs(config.backgroundCompletionWindow);
    const isGpt5ProModel = /(^|\/)gpt-5(?:\.\d+)?-pro(?:-|$)/.test(effectiveModelName);
    const isLongRunningModel = isDeepResearchModel || isGpt5ProModel || body.background === true;
    const evalTimeout = isLongRunningModel ? getEvalTimeoutMs() : 0;
    if (isLongRunningModel) {
      // Completion windows are targets. Allow the normal polling budget beyond the target.
      timeout = evalTimeout > 0 ? evalTimeout : windowMs + LONG_RUNNING_MODEL_TIMEOUT_MS;
      logger.debug(`Using timeout of ${timeout}ms for long-running model ${effectiveModelName}`);
    }

    let data: OpenAIResponsesResponse;
    let preparedResponse: FetchWithCacheResult<OpenAIResponsesResponse> | undefined;
    const responseObservers: [
      Parameters<typeof fetchWithCache<OpenAIResponsesResponse>>[6]?,
      Parameters<typeof fetchWithCache>[7]?,
    ] = onCompletedTarget
      ? [
          (response) => {
            observers[0]?.(response);
            preparedResponse = response;
          },
          observers[1],
        ]
      : observers;

    let status = 0;
    let statusText = 'Error';
    let cached = false;
    let deleteFromCache: (() => Promise<void>) | undefined;
    let updateCache:
      | ((
          data: OpenAIResponsesResponse,
          status: number,
          statusText: string,
          headers?: Record<string, string>,
        ) => Promise<void>)
      | undefined;
    let responseHeaders: Record<string, string> | undefined;
    let pollingBackground = false;
    let latencyMs: number | undefined;
    let multiAgent = false;
    try {
      const apiUrl = this.getApiUrl();
      const customHeaders = this.getOpenAiRequestHeaders(config.headers);
      const requestedMultiAgent = body.multi_agent?.enabled === true;
      const azureMultiAgent =
        requestedMultiAgent && usesAzureOpenAiBilling(config, apiUrl, this.getGenAISystem());
      const openAiMultiAgentBeta =
        requestedMultiAgent && !azureMultiAgent && enableMultiAgentBeta(apiUrl, customHeaders);
      multiAgent = azureMultiAgent || openAiMultiAgentBeta;
      const url = appendOpenAiApiPath(
        apiUrl,
        'responses',
        openAiMultiAgentBeta && URL.parse(apiUrl)?.searchParams.get('beta') !== 'true'
          ? 'beta=true'
          : undefined,
      );
      // Default discounted windows start when OpenAI accepts the job.
      const callDeadline =
        body.background && !body.stream && (windowMs === 0 || evalTimeout > 0)
          ? Date.now() + timeout
          : undefined;
      const hasCustomHeader = (name: string) =>
        Object.keys(customHeaders).some((header) => header.toLowerCase() === name);
      const buildHeaders = (key: string | undefined) => ({
        ...(hasCustomHeader('content-type') ? {} : { 'Content-Type': 'application/json' }),
        ...(key && !hasCustomHeader('authorization') ? { Authorization: `Bearer ${key}` } : {}),
        ...customHeaders,
      });
      const getAuthHeaders = this.getRequestAuthentication();
      const request = {
        method: 'POST',
        headers: buildHeaders(getAuthHeaders ? undefined : apiKey),
        ...(getAuthHeaders ? { getAuthHeaders } : {}),
        body: JSON.stringify(body),
        cacheScope: this.backgroundCacheScope,
        hasDiscountedWindow: windowMs > 0,
        hasPerPromptAuthorization: Object.keys(context?.prompt?.config?.headers ?? {}).some(
          (header) => header.toLowerCase() === 'authorization',
        ),
        ...(abortSignal ? { signal: abortSignal } : {}),
      };

      if (body.stream && body.background) {
        let backgroundResponseId: string | undefined;
        let streamAccepted = false;
        let streamTimedOut = false;
        let streamCreationGraceHandle: ReturnType<typeof setTimeout> | undefined;
        const controller = new AbortController();
        let rejectPendingCreation: ((reason: Error) => void) | undefined;
        const pendingCreationCancellation = new Promise<never>((_resolve, reject) => {
          rejectPendingCreation = reject;
        });
        const startStreamCreationGrace = () => {
          if (streamCreationGraceHandle) {
            return;
          }
          streamCreationGraceHandle = setTimeout(
            () => controller.abort(),
            Math.min(
              Math.max(timeout, BACKGROUND_STREAM_CREATION_GRACE_MIN_MS),
              BACKGROUND_STREAM_CREATION_GRACE_MAX_MS,
            ),
          );
        };
        const timeoutHandle = setTimeout(() => {
          streamTimedOut = true;
          if (streamAccepted && !backgroundResponseId) {
            rejectPendingCreation?.(
              new Error(`OpenAI streaming response timed out after ${timeout}ms`),
            );
            startStreamCreationGrace();
            return;
          }
          controller.abort();
        }, timeout);
        const abortStream = () => {
          if (backgroundResponseId) {
            controller.abort(abortSignal?.reason);
            return;
          }
          const stopStreamCreation = () => {
            if (backgroundResponseId || !streamAccepted) {
              controller.abort(abortSignal?.reason);
              return;
            }
            if (abortSignal) {
              startStreamCreationGrace();
              rejectPendingCreation?.(getAbortError(abortSignal));
            }
          };
          if (streamAccepted) {
            stopStreamCreation();
          } else {
            queueMicrotask(stopStreamCreation);
          }
        };
        abortSignal?.addEventListener('abort', abortStream, { once: true });
        const streamCompletion = (async (): Promise<{
          data: OpenAIResponsesResponse;
          status: number;
          statusText: string;
          headers: Record<string, string>;
        }> => {
          try {
            const response = await fetchWithRetries(
              url,
              {
                method: request.method,
                headers: request.headers,
                body: request.body,
                ...(request.getAuthHeaders ? { getAuthHeaders: request.getAuthHeaders } : {}),
                signal: controller.signal,
              },
              timeout,
              config.maxRetries,
            );
            let responseData: OpenAIResponsesResponse;
            if (response.status >= 200 && response.status < 300) {
              streamAccepted = true;
              responseData = await readResponsesStream(
                response,
                'OpenAI',
                logger,
                (streamedResponse) => {
                  if (typeof streamedResponse.id === 'string') {
                    backgroundResponseId = streamedResponse.id;
                    if (abortSignal?.aborted || streamTimedOut) {
                      controller.abort(abortSignal?.reason);
                    }
                  }
                },
                {
                  multiAgent,
                  preserveFailedOutput: this.usesGatewayErrorFormat(),
                  requireTerminalEvent: this.requiresResponsesStreamTerminalEvent(),
                  classifyError: classifyOpenAiGatewayStreamError,
                },
              );
            } else {
              const text = await response.text();
              try {
                responseData = JSON.parse(text);
              } catch {
                responseData = text as OpenAIResponsesResponse;
              }
            }
            return {
              data: responseData,
              status: response.status,
              statusText: response.statusText,
              headers: Object.fromEntries(response.headers.entries()),
            };
          } catch (err) {
            if (backgroundResponseId) {
              await cancelBackgroundResponse(backgroundResponseId, url, request);
            }
            if (controller.signal.aborted && !abortSignal?.aborted) {
              throw new Error(`OpenAI streaming response timed out after ${timeout}ms`);
            }
            throw err;
          } finally {
            clearTimeout(timeoutHandle);
            clearTimeout(streamCreationGraceHandle);
            abortSignal?.removeEventListener('abort', abortStream);
          }
        })();
        ({
          data,
          status,
          statusText,
          headers: responseHeaders,
        } = await Promise.race([streamCompletion, pendingCreationCancellation]));
      } else if (body.stream) {
        const controller = new AbortController();
        const timeoutHandle = setTimeout(() => controller.abort(), timeout);
        const signal = abortSignal
          ? AbortSignal.any([controller.signal, abortSignal])
          : controller.signal;
        try {
          const response = await fetchWithCache<string>(
            url,
            { ...request, signal },
            timeout,
            'text',
            true,
            config.maxRetries,
            ...observers,
          );
          status = response.status;
          statusText = response.statusText;
          responseHeaders = response.headers;
          if (status >= 200 && status < 300) {
            data = await readResponsesStream(
              new Response(response.data),
              'OpenAI',
              logger,
              undefined,
              {
                multiAgent,
                preserveFailedOutput: this.usesGatewayErrorFormat(),
                requireTerminalEvent: this.requiresResponsesStreamTerminalEvent(),
                classifyError: classifyOpenAiGatewayStreamError,
              },
            );
          } else {
            try {
              data = JSON.parse(response.data);
            } catch {
              data = response.data as OpenAIResponsesResponse;
            }
          }
        } catch (err) {
          if (controller.signal.aborted) {
            throw new Error(`OpenAI streaming response timed out after ${timeout}ms`);
          }
          throw err;
        } finally {
          clearTimeout(timeoutHandle);
        }
      } else {
        ({
          data,
          cached,
          status,
          statusText,
          deleteFromCache,
          updateCache,
          latencyMs,
          headers: responseHeaders,
        } = body.background
          ? await createBackgroundResponseWithCancellation(
              url,
              request,
              timeout,
              bustCache,
              config.maxRetries,
            )
          : await fetchWithCache<OpenAIResponsesResponse>(
              url,
              {
                method: request.method,
                headers: request.headers,
                body: request.body,
                ...(request.getAuthHeaders ? { getAuthHeaders: request.getAuthHeaders } : {}),
                ...(request.signal ? { signal: request.signal } : {}),
              },
              timeout,
              'json',
              bustCache,
              config.maxRetries,
              ...responseObservers,
            ));
        if (onCompletedTarget && !body.background && status >= 200 && status < 300) {
          preparedResponse = { data, cached, status, statusText, headers: responseHeaders };
          abortSignal?.throwIfAborted();
        }
      }

      const policyResponse = this.getPolicyResponse(
        data,
        config,
        cached,
        status,
        statusText,
        multiAgent,
        responseHeaders,
      );
      if (policyResponse) {
        return policyResponse;
      }
      if (status < 200 || status >= 300) {
        const errorMessage = `API error: ${status} ${statusText}\n${
          typeof data === 'string' ? data : JSON.stringify(data)
        }`;

        // OpenRouter reuses invalid_prompt for malformed requests; actual refusals are explicitly marked.
        if (
          typeof data === 'object' &&
          data?.error?.code === 'invalid_prompt' &&
          !isOpenRouterEndpoint(this.getApiUrl()) &&
          (!this.usesGatewayErrorFormat() || getOpenAiGatewayErrorType(data) === undefined)
        ) {
          const refusal = {
            output: errorMessage,
            tokenUsage: data?.usage ? getResponsesTokenUsage(data, cached) : undefined,
            isRefusal: true,
            ...(this.preserveChatDefaults && {
              cached,
              latencyMs,
              guardrails: { flagged: true, flaggedInput: true },
            }),
            metadata: {
              http: {
                status,
                statusText,
                headers: responseHeaders ?? {},
              },
            },
          };
          return this.preserveChatDefaults
            ? this.applyBilling(refusal, data, config, cached)
            : refusal;
        }

        return {
          error: errorMessage,
          metadata: {
            http: {
              status,
              statusText,
              headers: responseHeaders ?? {},
            },
          },
        };
      }

      if (body.background && (data.status === 'queued' || data.status === 'in_progress')) {
        pollingBackground = true;
        const cancelOnStop =
          !isCacheEnabled() ||
          Boolean(bustCache) ||
          !getBackgroundCacheIdentity(url, request, data.id).cacheable;
        const polled = await coalesceBackgroundResponse(
          data,
          url,
          request,
          timeout,
          config.maxRetries,
          cached,
          deleteFromCache,
          cancelOnStop,
          callDeadline,
        );
        if (polled.shared) {
          cached = true;
        } else if (
          !polled.error &&
          (polled.data.status === 'completed' || polled.data.status === 'incomplete')
        ) {
          const billingIdentity = getBackgroundCacheIdentity(url, request, polled.data.id);
          cached =
            billingIdentity.cacheable &&
            isCacheEnabled() &&
            !bustCache &&
            !claimCacheKeyOnce(`openai:background-billing:${billingIdentity.key}`);
        }
        data = polled.data;
        status = polled.status;
        statusText = polled.statusText;
        responseHeaders = polled.headers;
        const polledPolicy = this.getPolicyResponse(
          data,
          config,
          cached,
          status,
          statusText,
          multiAgent,
          responseHeaders,
        );
        if (polledPolicy) {
          await deleteFromCache?.();
          return polledPolicy;
        }
        if (!polled.error && (data.status === 'completed' || data.status === 'incomplete')) {
          await updateCache?.(data, status, statusText, responseHeaders);
        }
        if (polled.error) {
          if ((polled.status === 0 && cancelOnStop) || polled.cancelled) {
            await deleteFromCache?.();
          }
          return {
            error: polled.error,
            metadata: {
              ...getPollErrorMetadata(polled.polledResponseId),
              http: { status, statusText, headers: responseHeaders ?? {} },
            },
          };
        }
      }

      if (body.background && (data.status === 'cancelled' || data.status === 'failed')) {
        await deleteFromCache?.();
        const upstreamError = data.error?.message;
        return {
          error: upstreamError
            ? `Background response ${data.id} ${data.status}: ${upstreamError}`
            : `Background response ${data.id} was ${data.status}.`,
          metadata: { http: { status, statusText, headers: responseHeaders ?? {} } },
        };
      }
    } catch (error) {
      const pollError = error instanceof BackgroundPollError ? error : undefined;
      const err = pollError ? pollError.cause : error;
      const pollMetadata = getPollErrorMetadata(pollError?.responseId);
      if (isResponseHeadersObserverError(onResponseHeaders, err)) {
        return preserveResponseHeadersObserverError(onResponseHeaders, err, {
          error: `API call error: ${String(err)}`,
        });
      }
      if (onCompletedTarget && isCallerAbortError(err, abortSignal, { requireReasonMatch: true })) {
        if (
          preparedResponse?.data &&
          typeof preparedResponse.data === 'object' &&
          preparedResponse.status >= 200 &&
          preparedResponse.status < 300
        ) {
          const { data, cached, status, statusText, headers } = preparedResponse;
          const policyResponse = this.getPolicyResponse(
            data,
            config,
            cached,
            status,
            statusText,
            multiAgent,
            headers,
          );
          if (
            policyResponse ||
            data.error?.message ||
            !this.hasPendingFunctionCallbacks(data, config, multiAgent)
          ) {
            // The received model output can be normalized locally, but a callback
            // not yet executed remains unfinished work and must still be resumable.
            const completed =
              policyResponse ??
              (await this.normalizeResponse(
                preparedResponse,
                { ...config, functionToolCallbacks: undefined },
                { body, multiAgent, latencyMs },
              ));
            const usage = completed.tokenUsage;
            const hasCompletedAccounting = [
              completed.cost,
              usage?.total,
              usage?.prompt,
              usage?.completion,
              usage?.cached,
              ...Object.values(usage?.completionDetails ?? {}),
            ].some((value) => (value ?? 0) > 0);
            if (!completed.error || completed.output !== undefined || hasCompletedAccounting) {
              onCompletedTarget(completed);
            }
          }
        }
        throwIfAborted(abortSignal);
      }
      if (isAbortError(err) || abortSignal?.aborted) {
        throw abortSignal?.aborted ? getAbortError(abortSignal) : err;
      }
      if (err instanceof HttpRateLimitError) {
        return {
          error: formatRateLimitErrorMessage(err),
          metadata: {
            rateLimitKind: err.kind,
            ...pollMetadata,
            http: {
              status: err.status,
              statusText: err.statusText,
              headers: err.headers ?? {},
            },
          },
        };
      }
      logger.error(`API call error: ${String(err)}`);
      if (!pollingBackground) {
        await deleteFromCache?.();
      }
      // A failed background poll must not reuse the creation response's status.
      const foregroundStream = body.stream && !body.background;
      const result = {
        error: `API call error: ${String(err)}`,
        metadata: {
          ...pollMetadata,
          http: {
            status: foregroundStream ? status : 0,
            statusText: foregroundStream ? statusText : 'Error',
            headers: responseHeaders ?? {},
          },
        },
      };
      if (err instanceof IncompleteResponsesStreamError && err.response?.usage) {
        return this.applyBilling(
          { ...result, tokenUsage: getResponsesTokenUsage(err.response, false), cached: false },
          err.response,
          config,
          false,
        );
      }
      return result;
    }

    if (data.error?.message) {
      await deleteFromCache?.();
    }
    return this.normalizeResponse(
      { data, cached, status, statusText, headers: responseHeaders },
      config,
      { body, multiAgent, latencyMs },
    );
  }

  private hasPendingFunctionCallbacks(
    data: OpenAIResponsesResponse,
    config: OpenAiResponsesConfig,
    multiAgent: boolean,
  ): boolean {
    const callbacks = config.functionToolCallbacks;
    if (!callbacks || !Array.isArray(data.output)) {
      return false;
    }
    const hasCallback = (call: { name?: unknown }) =>
      typeof call.name === 'string' &&
      call.name.length > 0 &&
      Object.prototype.hasOwnProperty.call(callbacks, call.name) &&
      Boolean(callbacks[call.name]);
    return data.output.some((output) => {
      if (!output || typeof output !== 'object') {
        return false;
      }
      const item = output as Record<string, any>;
      if (item.type === 'function_call') {
        const status = item.status ?? data.status;
        const statusOnly =
          item.arguments === '{}' && item.status === 'completed' && !(multiAgent && item.call_id);
        return (
          status !== 'incomplete' && status !== 'in_progress' && !statusOnly && hasCallback(item)
        );
      }
      return (
        item.type === 'message' &&
        item.role === 'assistant' &&
        Array.isArray(item.content) &&
        item.content.some((call: Record<string, any> | null) => {
          if (!call || (call.type !== 'tool_use' && call.type !== 'function_call')) {
            return false;
          }
          const status = call.status ?? item.status ?? data.status;
          return status !== 'incomplete' && status !== 'in_progress' && hasCallback(call);
        })
      );
    });
  }

  private async normalizeResponse(
    response: Pick<
      FetchWithCacheResult<OpenAIResponsesResponse>,
      'data' | 'cached' | 'status' | 'statusText' | 'headers'
    >,
    config: OpenAiResponsesConfig,
    {
      body,
      multiAgent,
      latencyMs,
    }: {
      body: {
        model: unknown;
        stream?: unknown;
        background?: boolean;
        reasoning?: { summary?: string };
      };
      multiAgent: boolean;
      latencyMs?: number;
    },
  ): Promise<ProviderResponse> {
    const { data, cached, status, statusText, headers: responseHeaders } = response;
    if (data.error?.message) {
      const result = {
        error: formatOpenAiError(data as OpenAIErrorResponse),
        metadata: {
          http: {
            status,
            statusText,
            headers: responseHeaders ?? {},
          },
        },
      };
      return data.usage
        ? this.applyBilling(
            { ...result, tokenUsage: getResponsesTokenUsage(data, cached), cached },
            data,
            config,
            cached,
          )
        : result;
    }

    // Use shared processor for consistent behavior with Azure
    const result = await this.processor.processResponseOutput(data, config, cached, {
      suppressReasoningOutput: Boolean(
        body.stream || (this.preserveChatDefaults && !body.reasoning?.summary),
      ),
      multiAgent,
      ...this.getResponseProcessingOptions(String(body.model), data),
      preserveChatDefaults: this.preserveChatDefaults,
    });
    const billedResult = this.applyBilling(result, data, config, cached);
    const logProbs = getLogProbs(data);

    // Merge HTTP metadata with any existing metadata from the processor
    return {
      ...billedResult,
      ...(logProbs && { logProbs }),
      ...(this.preserveChatDefaults &&
        !body.background &&
        latencyMs !== undefined && { latencyMs }),
      metadata: {
        ...billedResult.metadata,
        http: {
          status,
          statusText,
          headers: responseHeaders ?? {},
        },
      },
    };
  }
}
