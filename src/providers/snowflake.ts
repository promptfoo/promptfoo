import { type FetchWithCacheResult, fetchWithCache } from '../cache';
import { getEnvString, getProviderEnvString } from '../envars';
import logger from '../logger';
import { getProviderCallExecutionContext } from '../scheduler/providerCallExecutionContext';
import { isCallerAbortError } from '../util/fetch/requestSignal';
import {
  isResponseHeadersObserverError,
  preserveResponseHeadersObserverError,
} from '../util/fetch/responseHeadersObserver';
import { normalizeFinishReason } from '../util/finishReason';
import { OpenAiChatCompletionProvider } from './openai/chat';
import {
  calculateSafeOpenAICost,
  formatOpenAiError,
  getChatCompletionRefusal,
  getTokenUsageWithRequestCount,
  isOpenAiErrorOnlyResponse,
  parseChatCompletionJsonOutput,
  type ValidatedChatCompletionMessage,
  validateChatCompletionMessage,
} from './openai/util';
import { serializeProvider } from './serialization';
import { getRequestTimeoutMs, throwIfAborted, waitForPromiseWithAbort } from './shared';
import type OpenAI from 'openai';

import type {
  ApiProvider,
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderOptions,
  ProviderResponse,
} from '../types/providers';

type SnowflakeCortexResponse = OpenAI.ChatCompletion & {
  code?: number | string;
  error?: {
    code?: string;
    message?: string;
  };
  error_code?: number | string;
  message?: string;
  request_id?: string;
};

function getSnowflakeErrorCode(
  data: { code?: unknown; error_code?: unknown } | null | undefined,
): string | undefined {
  const value = data?.code ?? data?.error_code;
  return (typeof value === 'number' || typeof value === 'string') &&
    /^[A-Za-z0-9_.-]{1,64}$/.test(String(value))
    ? String(value)
    : undefined;
}

function getSnowflakeOutput(message: ValidatedChatCompletionMessage): string | object {
  return (
    message.functionCall ??
    message.toolCalls ??
    (typeof message.content === 'string' && message.content.trim() ? message.content : '')
  );
}

/**
 * Snowflake Cortex provider extends OpenAI chat completion provider
 * with Snowflake-specific endpoint handling.
 *
 * Documentation: https://docs.snowflake.com/en/user-guide/snowflake-cortex/cortex-rest-api
 *
 * Uses the existing REST COMPLETE endpoint, which is distinct from Snowflake's
 * newer OpenAI-compatible /api/v2/cortex/v1/chat/completions endpoint:
 * - Endpoint: https://<account_identifier>.snowflakecomputing.com/api/v2/cortex/inference:complete
 * - Authentication: Bearer token (JWT, OAuth, or programmatic access token)
 * - Supports text generation parameters such as temperature and max_tokens
 * - Model availability and capabilities depend on the account, region, and endpoint
 *
 * Use exact Snowflake model IDs. The example below uses a model documented on
 * this REST endpoint; it does not imply all OpenAI request formats are supported.
 * https://docs.snowflake.com/en/user-guide/snowflake-cortex/complete-structured-outputs#rest-api-example
 *
 * Example configuration:
 * ```yaml
 * providers:
 *   - id: snowflake:claude-sonnet-4-6
 *     config:
 *       accountIdentifier: "myorg-myaccount"  # or set SNOWFLAKE_ACCOUNT_IDENTIFIER
 *       apiKey: "your-bearer-token"           # or set SNOWFLAKE_API_KEY
 *       # Optional: override the base URL completely
 *       # apiBaseUrl: "https://myorg-myaccount.snowflakecomputing.com"
 * ```
 */
export class SnowflakeCortexProvider extends OpenAiChatCompletionProvider {
  constructor(modelName: string, providerOptions: ProviderOptions) {
    const accountIdentifier =
      providerOptions.config?.accountIdentifier ||
      (getProviderEnvString(providerOptions.env, 'SNOWFLAKE_ACCOUNT_IDENTIFIER') ??
        getEnvString('SNOWFLAKE_ACCOUNT_IDENTIFIER'));

    if (!accountIdentifier && !providerOptions.config?.apiBaseUrl) {
      throw new Error(
        'Snowflake provider requires an account identifier. Set SNOWFLAKE_ACCOUNT_IDENTIFIER environment variable or specify accountIdentifier in config.',
      );
    }

    // Construct the base URL from account identifier if not provided
    const apiBaseUrl =
      providerOptions.config?.apiBaseUrl || `https://${accountIdentifier}.snowflakecomputing.com`;

    super(modelName, {
      ...providerOptions,
      config: {
        ...providerOptions.config,
        apiBaseUrl,
        apiKeyEnvar: 'SNOWFLAKE_API_KEY',
        passthrough: {
          ...(providerOptions.config?.passthrough || {}),
        },
      },
    });
  }

  id(): string {
    return `snowflake:${this.modelName}`;
  }

  toString(): string {
    return `[Snowflake Cortex Provider ${this.modelName}]`;
  }

  toJSON() {
    return serializeProvider(this, 'snowflake');
  }

  async callApi(
    prompt: string,
    context?: CallApiContextParams,
    callApiOptions?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    throwIfAborted(callApiOptions?.abortSignal);
    // Get the request body and config from parent class
    const { body, config } = await waitForPromiseWithAbort(
      this.getOpenAiBody(prompt, context, callApiOptions),
      callApiOptions?.abortSignal,
    );
    throwIfAborted(callApiOptions?.abortSignal);

    // Make the API call to Snowflake Cortex endpoint
    logger.debug('[Snowflake Cortex] Calling API', {
      model: this.modelName,
      apiBaseUrl: this.getApiUrl(),
    });

    const executionContext = getProviderCallExecutionContext();
    const onTargetResponse =
      executionContext?.targetProvider === this ? executionContext.onTargetResponse : undefined;
    let response: FetchWithCacheResult<SnowflakeCortexResponse>;
    let preparedResponse: FetchWithCacheResult<SnowflakeCortexResponse> | undefined;

    try {
      response = await fetchWithCache<SnowflakeCortexResponse>(
        `${this.getApiUrl()}/api/v2/cortex/inference:complete`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.getApiKey()}`,
            ...config.headers,
          },
          body: JSON.stringify(body),
          ...(callApiOptions?.abortSignal ? { signal: callApiOptions.abortSignal } : {}),
        },
        getRequestTimeoutMs(),
        'json',
        context?.bustCache ?? context?.debug,
        undefined,
        (response) => {
          if (response.status >= 200 && response.status < 300 && response.headers) {
            callApiOptions?.onResponseHeaders?.(response.headers);
          }
          preparedResponse = response;
        },
        callApiOptions?.onResponseHeaders
          ? (backoff) => callApiOptions.onResponseHeaders?.(backoff.headers, backoff)
          : undefined,
      );
      preparedResponse = response;
      if (
        response.status < 200 ||
        response.status >= 300 ||
        isOpenAiErrorOnlyResponse(response.data)
      ) {
        return await this.normalizeSnowflakeResponse(response, config);
      }
      throwIfAborted(callApiOptions?.abortSignal);
    } catch (err) {
      if (
        !isResponseHeadersObserverError(callApiOptions?.onResponseHeaders, err) &&
        isCallerAbortError(err, callApiOptions?.abortSignal)
      ) {
        if (
          onTargetResponse &&
          preparedResponse &&
          isCallerAbortError(err, callApiOptions?.abortSignal, { requireReasonMatch: true })
        ) {
          const completed = await this.normalizeSnowflakeResponse(
            { ...preparedResponse, deleteFromCache: undefined },
            config,
          );
          const usage = completed.tokenUsage;
          // A request count alone does not make an empty retry completed work.
          const hasCompletedAccounting = [
            completed.cost,
            usage?.total,
            usage?.prompt,
            usage?.completion,
            usage?.cached,
            ...Object.values(usage?.completionDetails ?? {}),
          ].some((value) => (value ?? 0) > 0);
          if (!completed.error || hasCompletedAccounting) {
            onTargetResponse(prompt, completed);
          }
        }
        throwIfAborted(callApiOptions?.abortSignal);
      }
      logger.error(`[Snowflake Cortex] API call error: ${String(err)}`);
      return preserveResponseHeadersObserverError(callApiOptions?.onResponseHeaders, err, {
        error: `API call error: ${String(err)}`,
      });
    }

    return this.normalizeSnowflakeResponse(response, config);
  }

  private async normalizeSnowflakeResponse(
    response: FetchWithCacheResult<SnowflakeCortexResponse>,
    config: Awaited<ReturnType<OpenAiChatCompletionProvider['getOpenAiBody']>>['config'],
  ): Promise<ProviderResponse> {
    const { data, cached, status, statusText, latencyMs, deleteFromCache } = response;

    interface OpenAIErrorResponse {
      error: {
        message: string;
        type?: string;
        code?: string;
      };
    }

    if (status < 200 || status >= 300) {
      return {
        error: `API error: ${status} ${statusText}\n${typeof data === 'string' ? data : JSON.stringify(data)}`,
      };
    }
    if (isOpenAiErrorOnlyResponse(data)) {
      return { error: formatOpenAiError(data) };
    }

    if (data?.error) {
      return {
        error: formatOpenAiError(data as OpenAIErrorResponse),
      };
    }

    const choice = Array.isArray(data?.choices) ? data.choices[0] : undefined;
    const finishReason = normalizeFinishReason(choice?.finish_reason);
    const tokenUsage = getTokenUsageWithRequestCount(data, cached);
    const cost = calculateSafeOpenAICost(this.modelName, config, data);

    if (finishReason === 'error') {
      await deleteFromCache?.();
      return {
        error: 'API error: Snowflake provider returned a generation error',
        tokenUsage,
        cached,
        latencyMs,
        cost,
        finishReason,
      };
    }

    const snowflakeErrorCode = getSnowflakeErrorCode(data);
    if (!choice && typeof data?.message === 'string' && snowflakeErrorCode) {
      await deleteFromCache?.();
      return {
        error: `API error: Snowflake provider returned error code ${snowflakeErrorCode}`,
        tokenUsage,
        cached,
        latencyMs,
        cost,
        metadata: { snowflakeErrorCode },
      };
    }

    // Process the response (should be OpenAI-compatible)
    const message = validateChatCompletionMessage(choice?.message, { finishReason });
    if (!message) {
      await deleteFromCache?.();
      return {
        error: 'Malformed response data: expected choices[0].message',
        tokenUsage,
        cached,
        latencyMs,
        cost,
        ...(finishReason && { finishReason }),
      };
    }

    const refusal = getChatCompletionRefusal(message, finishReason);
    if (refusal) {
      return {
        ...refusal,
        tokenUsage,
        cached,
        latencyMs,
        cost,
        ...(finishReason && { finishReason }),
      };
    }

    let output = getSnowflakeOutput(message);
    if (config.response_format?.type === 'json_schema') {
      output = parseChatCompletionJsonOutput(
        message,
        output,
        '[Snowflake Cortex] Failed to parse JSON output',
      );
    }

    return {
      output,
      tokenUsage,
      cached,
      latencyMs,
      cost,
      ...(finishReason && { finishReason }),
    };
  }
}

export function createSnowflakeProvider(
  providerPath: string,
  options: ProviderOptions = {},
): ApiProvider {
  const splits = providerPath.split(':');
  const modelName = splits.slice(1).join(':');

  if (!modelName) {
    throw new Error('Snowflake provider requires a model name. Use format: snowflake:<model_name>');
  }

  return new SnowflakeCortexProvider(modelName, {
    ...options,
    config: options.config ?? {},
  });
}
