import { OpenAiChatCompletionProvider } from './openai/chat';
import { OpenAiEmbeddingProvider } from './openai/embedding';
import { isGpt6Model } from './openai/gpt6';
import { serializeProvider } from './serialization';

import type {
  ApiEmbeddingProvider,
  ApiProvider,
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderOptions,
  ProviderResponse,
} from '../types/providers';
import type { OpenAiCompletionOptions, OpenAiSharedOptions } from './openai/types';

type TrueFoundryMetadata = Record<string, any>;

type TrueFoundryLoggingConfig = {
  enabled?: boolean;
  [key: string]: any;
};

type TrueFoundryMCPServer = {
  integration_fqn: string;
  enable_all_tools?: boolean;
  tools?: Array<{ name: string }>;
};

type TrueFoundryCompletionOptions = OpenAiCompletionOptions & {
  task?: 'chat' | 'embedding';
  metadata?: TrueFoundryMetadata;
  loggingConfig?: TrueFoundryLoggingConfig;
  mcp_servers?: TrueFoundryMCPServer[];
  iteration_limit?: number;
  openaiAccountNames?: string[];
};

type TrueFoundryProviderOptions = ProviderOptions & {
  config?: TrueFoundryCompletionOptions;
};

type JsonRecord = Record<string, unknown>;

const TRUEFOUNDRY_GUARDRAIL_ERROR_TYPE = 'guardrail_checks_failed';
const DEFAULT_TRUEFOUNDRY_OPENAI_ACCOUNT_NAMES = new Set(['openai-main']);
const DOWNSTREAM_GUARDRAIL_ERROR_CODES = new Set(['content_filter', 'content_policy_violation']);
const BLOCKED_SUBJECT =
  /\b(prompt|input|response|output|completion) (?:content )?(?:(?:is|was) )?(?:blocked|filtered)\b/i;
const DOWNSTREAM_GUARDRAIL_MESSAGE_PATTERNS = [
  BLOCKED_SUBJECT,
  /\bcontent management policy\b/i,
  /\bresponsible\s*ai\s*policy(?:\s*violation)?\b/i,
];

function isJsonRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function getString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function getTrueFoundryBillingModelName(modelName: string, openaiAccountNames?: string[]): string {
  const separatorIndex = modelName.indexOf('/');
  if (separatorIndex <= 0) {
    return modelName;
  }

  const accountName = modelName.slice(0, separatorIndex);
  const isOpenAiAccount =
    DEFAULT_TRUEFOUNDRY_OPENAI_ACCOUNT_NAMES.has(accountName) ||
    openaiAccountNames?.includes(accountName);
  return isOpenAiAccount ? modelName.slice(separatorIndex + 1) : modelName;
}

function hasGuardrailCheck(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.some(hasGuardrailCheck);
  }
  if (isJsonRecord(value)) {
    const verdict = isJsonRecord(value.data)
      ? (value.data.verdict ?? value.verdict)
      : value.verdict;
    if (typeof verdict === 'boolean') {
      return !verdict;
    }
    if (typeof value.result === 'boolean') {
      return !value.result;
    }
    const result = getString(value.result)?.toLowerCase();
    if (result === 'passed') {
      return false;
    }
    if (result === 'failed') {
      return true;
    }
    return Object.keys(value).length > 0;
  }
  return Boolean(value);
}

function hasFilteredContent(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.some(hasFilteredContent);
  }
  if (!isJsonRecord(value)) {
    return false;
  }
  if (value.filtered === true) {
    return true;
  }
  return Object.values(value).some(hasFilteredContent);
}

function parseHttpErrorBody(response: ProviderResponse): JsonRecord | undefined {
  if (response.metadata?.http?.status !== 400 || typeof response.error !== 'string') {
    return undefined;
  }

  const bodyStart = response.error.indexOf('\n');
  if (bodyStart < 0) {
    return undefined;
  }

  try {
    const body = JSON.parse(response.error.slice(bodyStart + 1));
    return isJsonRecord(body) ? body : undefined;
  } catch {
    return undefined;
  }
}

function getInnerError(error: JsonRecord): JsonRecord | undefined {
  const innerError = error.innererror ?? error.inner_error;
  return isJsonRecord(innerError) ? innerError : undefined;
}

function isGuardrailError(payload: JsonRecord, error: JsonRecord): boolean {
  if (getString(error.type) === TRUEFOUNDRY_GUARDRAIL_ERROR_TYPE) {
    return true;
  }

  const innerError = getInnerError(error);
  const errorCode = getString(error.code)?.toLowerCase();
  const innerErrorCode = getString(innerError?.code)?.toLowerCase();
  if (
    (errorCode && DOWNSTREAM_GUARDRAIL_ERROR_CODES.has(errorCode)) ||
    innerErrorCode === 'responsibleaipolicyviolation'
  ) {
    return true;
  }

  const contentFilterResults = [
    error.content_filter_result,
    error.content_filter_results,
    innerError?.content_filter_result,
    innerError?.content_filter_results,
    payload.content_filter_result,
    payload.content_filter_results,
  ];
  if (contentFilterResults.some(hasFilteredContent)) {
    return true;
  }

  if (errorCode === 'content_filter_error' || innerErrorCode === 'content_filter_error') {
    return false;
  }

  const message = getString(error.message);
  return (
    message !== undefined &&
    DOWNSTREAM_GUARDRAIL_MESSAGE_PATTERNS.some((pattern) => pattern.test(message))
  );
}

function getGuardrailDirection(
  payload: JsonRecord,
  error: JsonRecord,
  message: string,
): Pick<NonNullable<ProviderResponse['guardrails']>, 'flaggedInput' | 'flaggedOutput'> {
  const checks = payload.guardrail_checks;
  if (isJsonRecord(checks)) {
    const flaggedInput =
      hasGuardrailCheck(checks.llm_input_guardrails) || hasGuardrailCheck(checks.input_guardrails);
    const flaggedOutput =
      hasGuardrailCheck(checks.llm_output_guardrails) ||
      hasGuardrailCheck(checks.output_guardrails);
    if (flaggedInput || flaggedOutput) {
      return { flaggedInput, flaggedOutput };
    }
  }

  const parameter = getString(error.param) ?? '';
  // Prefer an explicit direction. Wrapper messages may quote the other side.
  const subject =
    BLOCKED_SUBJECT.exec(message)?.[1] ??
    /\b(prompt|input|response|output|completion) (?:content )?(?:(?:is|was) )?guardrail checks failed\b/i.exec(
      message,
    )?.[1];
  const direction = /^(prompt|input|response|output|completion)$/i.test(parameter)
    ? parameter
    : (subject ?? getString(error.message) ?? '');
  const flaggedInput = /\b(prompt|input)\b/i.test(direction);
  const flaggedOutput = /\b(response|output|completion)\b/i.test(direction);
  return flaggedInput === flaggedOutput ? {} : { flaggedInput, flaggedOutput };
}

/**
 * Normalize blocked gateway and downstream-model responses into guardrail results.
 *
 * The OpenAI-compatible parent provider returns unrecognized HTTP 400 responses
 * as an error string. TrueFoundry can return its own guardrail envelope or proxy
 * a downstream model's safety envelope, so recover the serialized response body
 * and only convert known safety signals. Other 400s remain ordinary API errors.
 */
function normalizeGuardrailErrorResponse(response: ProviderResponse): ProviderResponse {
  const payload = parseHttpErrorBody(response);
  const error = payload?.error;
  if (!payload || !isJsonRecord(error) || !isGuardrailError(payload, error)) {
    return response;
  }

  const message =
    getString(error.message) ??
    getString(payload.message) ??
    'Content blocked by provider guardrail';

  const { error: _error, ...responseWithoutError } = response;
  return {
    ...responseWithoutError,
    output: message,
    isRefusal: true,
    guardrails: {
      flagged: true,
      ...getGuardrailDirection(payload, error, message),
      reason: message,
    },
  };
}

function getTrueFoundryProviderOptions(providerOptions: TrueFoundryProviderOptions) {
  return {
    ...providerOptions,
    config: {
      ...providerOptions.config,
      apiKeyEnvar: 'TRUEFOUNDRY_API_KEY',
      apiBaseUrl: providerOptions.config?.apiBaseUrl || 'https://llm-gateway.truefoundry.com',
    },
  };
}

/** OpenAI-compatible gateway with TrueFoundry metadata and guardrail responses. */
export class TrueFoundryProvider extends OpenAiChatCompletionProvider {
  constructor(modelName: string, providerOptions: TrueFoundryProviderOptions = {}) {
    super(modelName, getTrueFoundryProviderOptions(providerOptions));
  }

  protected getBillingModelName(config: OpenAiCompletionOptions): string {
    const tfConfig = config as TrueFoundryCompletionOptions;
    return getTrueFoundryBillingModelName(
      super.getBillingModelName(config),
      tfConfig.openaiAccountNames,
    );
  }

  /**
   * Override isReasoningModel to correctly detect OpenAI reasoning models
   * despite TrueFoundry's provider-account/model-name format
   */
  protected isReasoningModel(): boolean {
    // Extract the actual model name after the provider prefix (e.g., "openai/gpt-5-nano" -> "gpt-5-nano")
    const actualModelName = this.modelName.split('/').pop() || this.modelName;
    return (
      actualModelName.startsWith('o1') ||
      actualModelName.startsWith('o3') ||
      actualModelName.startsWith('o4') ||
      actualModelName.startsWith('gpt-5') ||
      isGpt6Model(actualModelName)
    );
  }

  /**
   * Override getOpenAiBody to add TrueFoundry-specific headers and body parameters
   */
  async getOpenAiBody(
    prompt: string,
    context?: CallApiContextParams,
    callApiOptions?: CallApiOptionsParams,
  ) {
    const { body, config } = await super.getOpenAiBody(prompt, context, callApiOptions);

    // Add TrueFoundry-specific headers
    const headers: Record<string, string> = {
      ...config.headers,
    };

    const tfConfig = this.config as TrueFoundryCompletionOptions;

    // Add metadata header if provided
    if (tfConfig.metadata) {
      headers['X-TFY-METADATA'] = JSON.stringify(tfConfig.metadata);
    }

    // Add logging config header if provided
    if (tfConfig.loggingConfig) {
      headers['X-TFY-LOGGING-CONFIG'] = JSON.stringify(tfConfig.loggingConfig);
    }

    // Add TrueFoundry-specific body parameters (MCP servers, iteration limit)
    const tfBody: typeof body = {
      ...body,
    };

    // Remove metadata from body since it's sent as a header in TrueFoundry
    // The parent OpenAI class adds it to the body, but TrueFoundry uses X-TFY-METADATA header
    if (tfConfig.metadata && tfBody.metadata) {
      delete tfBody.metadata;
    }

    if (tfConfig.mcp_servers) {
      tfBody.mcp_servers = tfConfig.mcp_servers;
    }

    if (tfConfig.iteration_limit !== undefined) {
      tfBody.iteration_limit = tfConfig.iteration_limit;
    }

    return {
      body: tfBody,
      config: {
        ...config,
        headers,
      },
    };
  }

  async callApi(
    prompt: string,
    context?: CallApiContextParams,
    callApiOptions?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    const response = await super.callApi(prompt, context, callApiOptions);
    return normalizeGuardrailErrorResponse(response);
  }

  id(): string {
    return `truefoundry:${this.modelName}`;
  }

  toString(): string {
    return `[TrueFoundry Provider ${this.modelName}]`;
  }

  toJSON() {
    return serializeProvider(this, 'truefoundry');
  }
}

/**
 * TrueFoundry Embedding Provider
 *
 * Provides embedding capabilities through TrueFoundry's gateway
 */
export class TrueFoundryEmbeddingProvider extends OpenAiEmbeddingProvider {
  constructor(modelName: string, providerOptions: TrueFoundryProviderOptions = {}) {
    super(modelName, getTrueFoundryProviderOptions(providerOptions));
  }

  protected getBillingModelName(config: OpenAiSharedOptions): string {
    const tfConfig = config as TrueFoundryCompletionOptions;
    return getTrueFoundryBillingModelName(
      super.getBillingModelName(config),
      tfConfig.openaiAccountNames,
    );
  }

  /**
   * Override callEmbeddingApi to add TrueFoundry-specific headers
   */
  async callEmbeddingApi(
    text: string,
    context?: CallApiContextParams,
    options?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    const tfConfig = this.config as TrueFoundryCompletionOptions;

    // Add TrueFoundry-specific headers
    const headers: Record<string, string> = {
      ...(this.config.headers || {}),
    };

    if (tfConfig.metadata) {
      headers['X-TFY-METADATA'] = JSON.stringify(tfConfig.metadata);
    }

    if (tfConfig.loggingConfig) {
      headers['X-TFY-LOGGING-CONFIG'] = JSON.stringify(tfConfig.loggingConfig);
    }

    // Keep generated headers local to this request.
    const providerForRequest = new TrueFoundryEmbeddingProvider(this.modelName, {
      config: { ...this.config, headers },
      env: this.env,
    });
    return super.callEmbeddingApi.call(providerForRequest, text, context, options);
  }

  id(): string {
    return `truefoundry:${this.modelName}`;
  }

  toString(): string {
    return `[TrueFoundry Embedding Provider ${this.modelName}]`;
  }

  toJSON() {
    return serializeProvider(this, 'truefoundry');
  }
}

/**
 * Creates a TrueFoundry provider
 *
 * @param providerPath - Provider path, e.g., "truefoundry:openai/gpt-4"
 * @param options - Provider options
 * @returns A TrueFoundry provider selected by config.task, with legacy model-name inference
 */
export function createTrueFoundryProvider(
  providerPath: string,
  options: {
    config?: ProviderOptions;
    id?: string;
    env?: Record<string, string | undefined>;
  } = {},
): ApiProvider | ApiEmbeddingProvider {
  const splits = providerPath.split(':');
  const modelName = splits.slice(1).join(':');

  const task = options.config?.config?.task;
  if (task !== undefined && task !== 'chat' && task !== 'embedding') {
    throw new Error('TrueFoundry config.task must be "chat" or "embedding"');
  }

  // Keep legacy inference when task is omitted. Account and deployment names are opaque,
  // so explicit task selection must not consume or rewrite any part of the model name.
  const isEmbeddingModel =
    task === 'embedding' || (task === undefined && modelName.toLowerCase().includes('embedding'));

  const providerOptions: TrueFoundryProviderOptions = {
    ...options.config,
    env: options.env,
  };

  if (isEmbeddingModel) {
    return new TrueFoundryEmbeddingProvider(modelName, providerOptions);
  }

  return new TrueFoundryProvider(modelName, providerOptions);
}
