import { setTimeout as delayWithSignal } from 'node:timers/promises';
import crypto from 'crypto';

import { z } from 'zod';
import { getEnvString, getMergedEnvOverrides } from '../envars';
import logger from '../logger';
import telemetry from '../telemetry';
import { getTransformErrorMessage, TransformInputType, transform } from '../util/transform';
import { StringOrFunctionSchema } from '../validators/shared';
import {
  getAwsCredentialCacheNamespace,
  getAwsCredentialProviderOptions,
  getAwsSdkProfile,
  resolveAwsCredentials,
} from './awsCredentials';
import { getScopedAwsEndpointOptions } from './awsEndpointConfig';
import { resolveProviderEnv } from './env';
import { createEnvironmentScopedState, destroyScopedClient } from './scopedState';

import type { EnvOverrides } from '../types/env';
import type {
  ApiEmbeddingProvider,
  ApiProvider,
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderEmbeddingResponse,
  ProviderOptions,
  ProviderResponse,
} from '../types/index';
import type { TransformContext, TransformFunction } from '../types/transform';

/**
 * Sleep utility function for implementing delays
 * @param ms Milliseconds to sleep
 * @returns Promise that resolves after the specified delay
 */
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function stringifyTransformResult(result: unknown): string | undefined {
  if (result === undefined || result === null) {
    logger.debug('Transform function returned null or undefined, using original prompt');
    return undefined;
  }
  if (typeof result === 'string') {
    return result;
  }
  return typeof result === 'object' ? JSON.stringify(result) : String(result);
}

const SUPPORTED_MODEL_TYPES = ['openai', 'llama', 'huggingface', 'jumpstart', 'custom'] as const;
/**
 * Zod schema for validating SageMaker options
 */
const SageMakerConfigSchema = z.strictObject({
  // AWS credentials options
  accessKeyId: z.string().optional(),
  profile: z.string().optional(),
  region: z.string().optional(),
  secretAccessKey: z.string().optional(),
  sessionToken: z.string().optional(),

  // SageMaker specific options
  endpoint: z.string().optional(),
  contentType: z.string().optional(),
  acceptType: z.string().optional(),

  // Model parameters
  maxTokens: z.number().optional(),
  temperature: z.number().optional(),
  topP: z.number().optional(),
  stopSequences: z.array(z.string()).optional(),

  // Provider behavior options
  delay: z.number().optional(), // Delay between API calls in milliseconds
  transform: StringOrFunctionSchema.optional(), // Transform expression, file path, or function

  // Model type for request/response handling
  // TODO(Will): What is custom? User uploaded model?
  // - Jumpstart is a model service, not a model type.
  modelType: z.enum(SUPPORTED_MODEL_TYPES).optional(),

  // Response format options
  responseFormat: z
    .strictObject({
      type: z.string().optional(),
      path: z.string().optional(), // JavaScript expression to extract content (formerly JSONPath)
    })
    .optional(),

  basePath: z.string().optional(),
});

type SageMakerConfig = z.infer<typeof SageMakerConfigSchema>;

interface SageMakerOptions extends ProviderOptions {
  config?: SageMakerConfig;
}

/**
 * Base class for SageMaker providers with common functionality
 */
abstract class SageMakerGenericProvider {
  private readonly getSdkState = createEnvironmentScopedState(
    () => ({
      cacheNamespace: getAwsCredentialCacheNamespace(this.config, this.env),
      privateClient: this.hasConfiguredCredentials(),
      client: undefined as any,
      runtimes: new Map<string, Promise<any>>(),
    }),
    (state) => {
      for (const initialization of state.runtimes.values()) {
        destroyScopedClient(undefined, initialization, (error) =>
          logger.warn('Error destroying late SDK client', { error }),
        );
      }
    },
  );
  private hasConfiguredCredentials(): boolean {
    const { profile, accessKeyId, secretAccessKey, sessionToken } = this.config;
    return !!(profile || accessKeyId || secretAccessKey || sessionToken);
  }

  protected canShareResponse(): boolean {
    // Reused clients retain their original credentials even if the config is cleared.
    const state = this.getSdkState();
    state.privateClient ||= this.hasConfiguredCredentials();
    return !state.privateClient && !this.injectedRuntime;
  }

  protected get responseCacheNamespace(): string | undefined {
    return this.getSdkState().cacheNamespace;
  }
  env?: EnvOverrides;

  protected getNumericEnv(key: string, integer: boolean, defaultValue: number): number {
    const value = this.env?.[key] ?? getEnvString(key);
    const parsed = integer ? Number.parseInt(value ?? '', 10) : Number.parseFloat(value ?? '');
    return Number.isNaN(parsed) ? defaultValue : parsed;
  }
  private injectedRuntime?: any;
  get sagemakerRuntime(): any {
    return this.injectedRuntime ?? this.getSdkState().client;
  }
  set sagemakerRuntime(client: any) {
    this.injectedRuntime = client || undefined;
    if (!client) {
      this.getSdkState.reset();
    }
  }
  config: SageMakerConfig;
  endpointName: string;
  delay?: number; // Delay between API calls in milliseconds
  transform?: string | TransformFunction;

  // Custom provider ID, separate from the id() method
  private providerId?: string;

  constructor(endpointName: string, options: SageMakerOptions) {
    const { config, id, env, delay, transform } = options;
    this.env = env;
    this.endpointName = endpointName;

    try {
      const { error } = SageMakerConfigSchema.safeParse(config);
      if (error) {
        logger.warn(`Error validating SageMaker config\n${z.prettifyError(error)}`);
      }
    } catch {
      // Reading a config property can throw an exception containing credentials.
      logger.warn('Error validating SageMaker config');
    }

    this.config = config ?? {};
    this.delay = delay || this.config.delay;
    this.transform = transform || this.config.transform;
    this.providerId = id; // Store custom ID if provided

    // Record telemetry for SageMaker usage
    telemetry.record('feature_used', {
      feature: 'sagemaker',
    });
  }

  id(): string {
    // Use custom provider ID if provided, otherwise use default format
    return this.providerId || `sagemaker:${this.endpointName}`;
  }

  toString(): string {
    return `[Amazon SageMaker Provider ${this.endpointName}]`;
  }

  /**
   * Get AWS credentials from config or environment
   */
  async getCredentials() {
    this.getSdkState().privateClient ||= this.hasConfiguredCredentials();
    return resolveAwsCredentials(this.config, this.env);
  }

  /**
   * Initialize and return the SageMaker runtime client
   */
  async getSageMakerRuntimeInstance(region?: string) {
    if (this.injectedRuntime) {
      return this.injectedRuntime;
    }
    const state = this.getSdkState();
    const runtimeRegion = region ?? this.getRegion();
    let initialization = state.runtimes.get(runtimeRegion);
    if (!initialization) {
      initialization = (async () => {
        const { SageMakerRuntimeClient } = await import('@aws-sdk/client-sagemaker-runtime').catch(
          (cause) => {
            const error = new Error(
              'The @aws-sdk/client-sagemaker-runtime package is required. Please install it with: npm install @aws-sdk/client-sagemaker-runtime',
            );
            // The app also typechecks this provider with ES2020 Error types.
            (error as Error & { cause?: unknown }).cause = cause;
            throw error;
          },
        );
        const credentials = await this.getCredentials();
        const profile = getAwsSdkProfile(this.config, this.env);
        const sdkOptions = {
          ...getAwsCredentialProviderOptions(this.env),
          ...(profile === undefined ? {} : { profile }),
        };
        const endpointOptions = await getScopedAwsEndpointOptions(
          'SageMaker Runtime',
          sdkOptions,
          getMergedEnvOverrides(this.env),
        );

        const runtime = new SageMakerRuntimeClient({
          ...sdkOptions,
          ...endpointOptions,
          region: runtimeRegion,
          maxAttempts: this.getNumericEnv('AWS_SAGEMAKER_MAX_RETRIES', true, 3),
          retryMode: 'adaptive',
          ...(credentials ? { credentials } : {}),
        });

        state.client = runtime;
        logger.debug(`SageMaker client initialized for region ${runtimeRegion}`);
        return runtime;
      })().catch((error) => {
        state.runtimes.delete(runtimeRegion);
        throw error;
      });
      state.runtimes.set(runtimeRegion, initialization);
    }
    return initialization;
  }

  /**
   * Get AWS region from config or environment
   */
  getRegion(): string {
    return (
      this.config?.region ||
      resolveProviderEnv(this.env, ['AWS_REGION', 'AWS_DEFAULT_REGION'])?.value ||
      'us-east-1'
    );
  }

  /**
   * Get SageMaker endpoint name
   */
  getEndpointName(): string {
    return this.config?.endpoint || this.endpointName;
  }

  /**
   * Get content type for request
   */
  getContentType(): string {
    return this.config?.contentType || 'application/json';
  }

  /**
   * Get accept type for response
   */
  getAcceptType(): string {
    return this.config?.acceptType || 'application/json';
  }

  /**
   * Apply transformation to a prompt if a transform function is specified
   * @param prompt The original prompt to transform
   * @param context Optional context information for the transformation
   * @returns The transformed prompt, or the original if no transformation is applied
   */
  async applyTransformation(prompt: string, context?: CallApiContextParams): Promise<string> {
    // If no transform is specified, return the original prompt
    if (!this.transform) {
      return prompt;
    }

    try {
      // Create a transform context from the available information
      const transformContext: TransformContext = {
        vars: context?.vars || {},
        prompt: context?.prompt || { raw: prompt },
        uuid: `sagemaker-${this.endpointName}-${Date.now()}`,
      };

      const transformFn = this.transform;

      logger.debug(`Applying transform to prompt for SageMaker endpoint ${this.getEndpointName()}`);

      // Inline string expressions are evaluated directly here because SageMaker exposes
      // the inline identifier as `prompt` rather than `output`; routing them through
      // `src/util/transform` would rename the identifier and break existing configs.
      // Direct TransformFunction values and file:// references delegate to the shared
      // `transform()` utility.
      if (typeof transformFn === 'string' && !transformFn.startsWith('file://')) {
        // SECURITY WARNING: Using new Function() with dynamic content can be risky
        // This is safe only if transform content comes from trusted sources (like config files)
        // and not from user input or external API responses
        let result: unknown;
        if (transformFn.includes('=>')) {
          const fn = new Function(
            'prompt',
            'context',
            `try { return (${transformFn})(prompt, context); } catch(e) { throw new Error("Transform function error: " + e.message); }`,
          );
          result = await Promise.resolve(fn(prompt, transformContext));
        } else {
          const fn = new Function(
            'prompt',
            'context',
            `try { ${transformFn} } catch(e) { throw new Error("Transform function error: " + e.message); }`,
          );
          result = await Promise.resolve(fn(prompt, transformContext));
        }

        const transformedPrompt = stringifyTransformResult(result);
        if (transformedPrompt !== undefined) {
          return transformedPrompt;
        }
      } else {
        const transformed = await transform(
          transformFn,
          prompt,
          transformContext,
          false,
          TransformInputType.OUTPUT,
        );

        const transformedPrompt = stringifyTransformResult(transformed);
        if (transformedPrompt !== undefined) {
          return transformedPrompt;
        }
      }

      // Fall back to the original prompt if the transform result is not usable
      logger.warn(`Transform did not produce a valid result, using original prompt`);
      return prompt;
    } catch (error) {
      // User-supplied function transforms must surface their errors so programming
      // mistakes don't silently run the endpoint against the untransformed prompt.
      // Inline-string and file:// transforms keep the legacy best-effort contract
      // (log and fall through) so existing SageMaker configs aren't regressed.
      if (typeof this.transform === 'function') {
        throw error;
      }
      logger.error(`Error applying transform to prompt: ${error}`);
      return prompt;
    }
  }

  /**
   * Run `applyTransformation` and convert a function-transform throw into a
   * `ProviderResponse.error` so the evaluator sees a uniform error row instead
   * of an uncaught rejection.
   */
  protected async runTransformSafely(
    input: string,
    context: CallApiContextParams | undefined,
    errorPrefix: string,
  ): Promise<{ ok: true; value: string } | { ok: false; error: string }> {
    try {
      return { ok: true, value: await this.applyTransformation(input, context) };
    } catch (transformError) {
      const message = `${errorPrefix}: ${getTransformErrorMessage(transformError)}`;
      logger.error(message);
      return { ok: false, error: message };
    }
  }

  /**
   * Extracts data from a response using a path expression
   * Supports JavaScript expressions and file-based transforms
   */
  protected async extractFromPath(
    responseJson: any,
    pathExpression: string | undefined,
  ): Promise<any> {
    if (!pathExpression) {
      return responseJson;
    }

    try {
      // For file-based transforms, use them directly
      if (pathExpression.startsWith('file://')) {
        try {
          // Use the transform utility for file-based transforms
          const transformedResult = await transform(
            pathExpression,
            responseJson,
            { prompt: {} }, // Minimal context since we're just transforming the response
            false, // Don't validate return to allow undefined/null
            TransformInputType.OUTPUT,
          );

          // Return the transformed result, or original JSON if undefined/null
          return transformedResult !== undefined && transformedResult !== null
            ? transformedResult
            : responseJson;
        } catch (error) {
          logger.warn(`Failed to transform response using file: ${error}`);
          return responseJson;
        }
      }

      // For JavaScript expressions, create a simple function
      try {
        // Create a function that evaluates the expression with 'json' as the input
        const result = new Function(
          'json',
          `try { return ${pathExpression}; } catch(e) { return undefined; }`,
        )(responseJson);

        if (result === undefined) {
          logger.warn(`Path expression "${pathExpression}" did not match any data in the response`);
          logger.debug(
            `Response JSON structure: ${JSON.stringify(responseJson).substring(0, 200)}...`,
          );
          return responseJson;
        }

        return result;
      } catch (error) {
        logger.warn(`Failed to evaluate expression "${pathExpression}": ${error}`);
        return responseJson;
      }
    } catch (error) {
      logger.warn(`Failed to extract data using path expression "${pathExpression}": ${error}`);
      logger.debug(`Response JSON structure: ${JSON.stringify(responseJson).substring(0, 200)}...`);
      return responseJson;
    }
  }
}

/**
 * Provider for text generation with SageMaker endpoints
 */
export class SageMakerCompletionProvider extends SageMakerGenericProvider implements ApiProvider {
  readonly modelType: SageMakerConfig['modelType'];

  constructor(endpointName: string, options: SageMakerOptions) {
    super(endpointName, options);

    this.modelType = this.parseModelType(options.config?.modelType);
  }

  /**
   * Model type must be specified within the id or the `config.modelType` field.
   */
  private parseModelType(modelType: SageMakerConfig['modelType']): SageMakerConfig['modelType'] {
    // If an ID is provided, attempt to extract the model type from it
    const match = this.id().match(/^sagemaker:(?<modelType>.+):.+$/);
    if (match) {
      const modelTypeFromId = match.groups!.modelType;

      // Validate the model type from ID
      if (SUPPORTED_MODEL_TYPES.includes(modelTypeFromId as any)) {
        return modelTypeFromId as SageMakerConfig['modelType'];
      } else {
        throw new Error(
          `Invalid model type "${modelTypeFromId}" in provider ID. Valid types are: ${SUPPORTED_MODEL_TYPES.join(', ')}`,
        );
      }
    }

    // If a model type is provided in the config, validate it
    if (modelType) {
      if (SUPPORTED_MODEL_TYPES.includes(modelType)) {
        return modelType;
      } else {
        throw new Error(
          `Invalid model type "${modelType}" in \`config.modelType\`. Valid types are: ${SUPPORTED_MODEL_TYPES.join(', ')}`,
        );
      }
    }

    throw new Error(
      'Model type must be set either in `config.modelType` or as part of the Provider ID, for example: "sagemaker:<model_type>:<endpoint>"',
    );
  }

  /**
   * Format the request payload based on model type
   */
  formatPayload(prompt: string): string {
    const maxTokens =
      this.config.maxTokens ?? this.getNumericEnv('AWS_SAGEMAKER_MAX_TOKENS', true, 1024);
    const temperature =
      typeof this.config.temperature === 'number'
        ? this.config.temperature
        : this.getNumericEnv('AWS_SAGEMAKER_TEMPERATURE', false, 0.7);
    const topP =
      typeof this.config.topP === 'number'
        ? this.config.topP
        : this.getNumericEnv('AWS_SAGEMAKER_TOP_P', false, 1.0);
    const stopSequences = this.config.stopSequences || [];

    let payload: any;

    logger.debug(`Formatting payload for model type: ${this.modelType}`);

    switch (this.modelType) {
      case 'openai':
        try {
          // Try to parse as JSON array of messages
          const messages = JSON.parse(prompt);
          if (Array.isArray(messages)) {
            payload = {
              messages,
              max_tokens: maxTokens,
              temperature,
              top_p: topP,
              stop: stopSequences.length > 0 ? stopSequences : undefined,
            };
          } else {
            throw new Error('Not valid messages format');
          }
        } catch {
          // Fall back to text completion format
          payload = {
            prompt,
            max_tokens: maxTokens,
            temperature,
            top_p: topP,
            stop: stopSequences.length > 0 ? stopSequences : undefined,
          };
        }
        break;

      case 'llama':
        // TODO(Will): Can these be consolidated?
        try {
          const messages = JSON.parse(prompt);
          if (Array.isArray(messages)) {
            payload = {
              inputs: messages,
              parameters: {
                max_new_tokens: maxTokens,
                temperature,
                top_p: topP,
                stop: stopSequences.length > 0 ? stopSequences : undefined,
              },
            };
          } else {
            throw new Error('Not valid messages format');
          }
        } catch {
          // Simple text completion for Llama
          payload = {
            inputs: prompt,
            parameters: {
              max_new_tokens: maxTokens,
              temperature,
              top_p: topP,
              stop: stopSequences.length > 0 ? stopSequences : undefined,
            },
          };
        }
        break;

      case 'jumpstart':
        // Format specifically for JumpStart models which require this format
        payload = {
          inputs: prompt,
          parameters: {
            max_new_tokens: maxTokens,
            temperature,
            top_p: topP,
            do_sample: temperature > 0,
          },
        };
        break;

      case 'huggingface':
        payload = {
          inputs: prompt,
          parameters: {
            max_new_tokens: maxTokens,
            temperature,
            top_p: topP,
            do_sample: temperature > 0,
            return_full_text: false,
          },
        };
        break;

      case 'custom':
      default:
        // For custom, we just pass through the raw prompt data
        try {
          // Try to parse as JSON
          const parsedPrompt = JSON.parse(prompt);
          payload = parsedPrompt;
        } catch {
          // If not valid JSON, wrap in a simple object
          payload = { prompt };
        }
        break;
    }

    return JSON.stringify(payload);
  }

  /**
   * Parse the response from SageMaker endpoint
   */
  async parseResponse(
    responseBody: string,
    responsePath: string | null = this.config.responseFormat?.path ?? null,
  ): Promise<any> {
    let responseJson;

    logger.debug(`Parsing response for model type: ${this.modelType}`);

    try {
      responseJson = JSON.parse(responseBody);
    } catch {
      logger.debug('Response is not JSON, returning as-is');
      return responseBody; // Return as is if not JSON
    }

    // If response format specifies a path, extract it using expression evaluation
    if (responsePath) {
      try {
        const extracted = await this.extractFromPath(responseJson, responsePath);
        return extracted;
      } catch (error) {
        logger.warn(`Failed to extract from path: ${responsePath}, Error: ${error}`);
        logger.debug(
          `Response JSON structure: ${JSON.stringify(responseJson).substring(0, 200)}...`,
        );
        return responseJson;
      }
    }

    // Check for JumpStart Llama format first since that's common
    if (responseJson.generated_text) {
      logger.debug('Detected JumpStart model response format with generated_text field');
      return responseJson.generated_text;
    }

    switch (this.modelType) {
      case 'openai':
        return (
          responseJson.choices?.[0]?.message?.content ||
          responseJson.choices?.[0]?.text ||
          responseJson.generation ||
          responseJson
        );

      case 'llama':
        return (
          responseJson.generation ||
          responseJson.choices?.[0]?.message?.content ||
          responseJson.choices?.[0]?.text ||
          responseJson
        );

      case 'huggingface':
        return Array.isArray(responseJson)
          ? responseJson[0]?.generated_text || responseJson[0]
          : responseJson.generated_text || responseJson;

      case 'jumpstart':
        // For AWS JumpStart models
        return responseJson.generated_text || responseJson;

      case 'custom':
      default:
        // For custom endpoints, try common patterns
        return (
          responseJson.output ||
          responseJson.generation ||
          responseJson.response ||
          responseJson.text ||
          responseJson.generated_text ||
          responseJson.choices?.[0]?.message?.content ||
          responseJson.choices?.[0]?.text ||
          responseJson
        );
    }
  }

  /**
   * Invoke SageMaker endpoint for text generation with caching, delay support, and transformations
   */
  async callApi(
    prompt: string,
    context?: CallApiContextParams,
    _options?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    // Import cache functions dynamically to avoid circular dependencies
    const { isCacheEnabled, getCache } = await import('../cache');

    // Get the delay value - the context delay takes precedence over the provider's delay
    const delayMs = context?.originalProvider?.delay || this.delay;

    const transformResult = await this.runTransformSafely(
      prompt,
      context,
      'SageMaker transform error',
    );
    if (!transformResult.ok) {
      return { error: transformResult.error };
    }
    const transformedPrompt = transformResult.value;
    const isTransformed = transformedPrompt !== prompt;

    if (isTransformed) {
      logger.debug(`Prompt transformed for SageMaker endpoint ${this.getEndpointName()}`);
      logger.debug(`Original: ${prompt.substring(0, 100)}${prompt.length > 100 ? '...' : ''}`);
      logger.debug(
        `Transformed: ${transformedPrompt.substring(0, 100)}${transformedPrompt.length > 100 ? '...' : ''}`,
      );
    }

    // Keep request and parsing settings together across cache and network awaits.
    const payload = this.formatPayload(transformedPrompt);
    const request = {
      cacheNamespace: this.responseCacheNamespace,
      payload,
      endpoint: this.getEndpointName(),
      modelType: this.modelType,
      contentType: this.getContentType(),
      acceptType: this.getAcceptType(),
      responsePath: this.config.responseFormat?.path ?? null,
      region: this.getRegion(),
    };
    let cacheKey: string | undefined;
    const getCacheKey = () => {
      if (cacheKey === undefined) {
        const hash = crypto.createHash('sha256').update(JSON.stringify(request)).digest('hex');
        cacheKey = `sagemaker:v4:${request.endpoint}:${hash}`;
      }
      return cacheKey;
    };
    const bustCache = context?.bustCache ?? context?.debug === true; // If debug mode is on, bust the cache
    if (isCacheEnabled() && !bustCache && this.canShareResponse()) {
      const cache = await getCache();

      // Try to get from cache
      const cachedResult = await cache.get<string>(getCacheKey());
      if (cachedResult) {
        logger.debug(`Using cached SageMaker response for ${request.endpoint}`);

        try {
          // Parse the cached result
          const parsedResult = JSON.parse(cachedResult) as ProviderResponse;

          // Add cache flag to token usage
          if (parsedResult.tokenUsage) {
            parsedResult.tokenUsage.cached = parsedResult.tokenUsage.total || 0;
          }

          // Add metadata about transformation if prompt was transformed
          if (isTransformed && parsedResult.metadata) {
            parsedResult.metadata.transformed = true;
            parsedResult.metadata.originalPrompt = prompt;
          }

          return { ...parsedResult, cached: true };
        } catch (_) {
          logger.warn(`Failed to parse cached SageMaker response: ${_}`);
          // Continue with API call if parsing fails
        }
      }
    }

    // Apply delay if specified and not using cached response
    if (delayMs && delayMs > 0) {
      logger.debug(
        `Applying delay of ${delayMs}ms before calling SageMaker endpoint ${request.endpoint}`,
      );
      await sleep(delayMs);
    }

    // Not in cache or cache disabled, make the actual API call
    const runtime = await this.getSageMakerRuntimeInstance(request.region);

    logger.debug(`Calling SageMaker endpoint ${request.endpoint}`);
    logger.debug(
      `With payload: ${payload.length > 1000 ? payload.substring(0, 1000) + '...' : payload}`,
    );

    try {
      const { InvokeEndpointCommand } = await import('@aws-sdk/client-sagemaker-runtime');

      const command = new InvokeEndpointCommand({
        EndpointName: request.endpoint,
        ContentType: request.contentType,
        Accept: request.acceptType,
        Body: payload,
      });

      const startTime = Date.now();
      const response = await runtime.send(command);
      const endTime = Date.now();
      const _latency = endTime - startTime;

      if (!response.Body) {
        logger.error('No response body returned from SageMaker endpoint');
        return {
          error: 'No response body returned from SageMaker endpoint',
        };
      }

      const responseBody = new TextDecoder().decode(response.Body);
      logger.debug(
        `SageMaker response (truncated): ${responseBody.length > 1000 ? responseBody.substring(0, 1000) + '...' : responseBody}`,
      );

      const output = await this.parseResponse(responseBody, request.responsePath);

      // Handle known errors:
      if (typeof output === 'object' && output !== null && 'code' in output) {
        const code = output.code;
        // 424 has been observed to result from malformed request payloads, specifically incorrect keys within the
        // `parameters` object.
        if (Number.isInteger(code) && code === 424) {
          const errorMessage = `API Error: 424${output?.message ? ` ${output.message}` : ''}\n${JSON.stringify(output)}`;
          logger.error(errorMessage);
          return { error: errorMessage };
        }
      }

      // Calculate token usage estimation (very rough estimate)
      // Note: 4 characters per token is a simplified approximation
      const promptTokens = Math.ceil(payload.length / 4);
      const completionTokens = Math.ceil((typeof output === 'string' ? output.length : 0) / 4);

      const result: ProviderResponse = {
        output,
        raw: responseBody,
        tokenUsage: {
          prompt: promptTokens,
          completion: completionTokens,
          total: promptTokens + completionTokens,
          cached: 0, // No caching for this request
          numRequests: 1,
        },
        metadata: {
          latencyMs: _latency,
          modelType: request.modelType,
          transformed: isTransformed,
          originalPrompt: isTransformed ? prompt : undefined,
        },
      };

      // Save result to cache if successful and caching enabled
      if (
        isCacheEnabled() &&
        !bustCache &&
        this.canShareResponse() &&
        result.output &&
        !result.error
      ) {
        const cache = await getCache();
        const resultToCache = JSON.stringify(result);

        try {
          await cache.set(getCacheKey(), resultToCache);
          logger.debug(
            `Stored SageMaker response in cache with key: ${getCacheKey().substring(0, 100)}...`,
          );
        } catch (_) {
          logger.warn(`Failed to store SageMaker response in cache: ${_}`);
        }
      }

      return result;
    } catch (error: any) {
      logger.error(`SageMaker API error: ${error}`);
      return {
        error: `SageMaker API error: ${error.message || String(error)}`,
      };
    }
  }
}

/**
 * Provider for embeddings with SageMaker endpoints
 */
export class SageMakerEmbeddingProvider
  extends SageMakerGenericProvider
  implements ApiEmbeddingProvider
{
  readonly supportsEmbeddingCancellation = true;

  async callApi(): Promise<ProviderResponse> {
    throw new Error(
      'callApi is not implemented for embedding provider. Use callEmbeddingApi instead.',
    );
  }

  private getCacheKey(text: string): string {
    const request = {
      text,
      cacheNamespace: this.responseCacheNamespace,
      endpoint: this.getEndpointName(),
      modelType: this.config.modelType,
      contentType: this.getContentType(),
      acceptType: this.getAcceptType(),
      region: this.getRegion(),
      responseFormat: this.config.responseFormat,
    };
    const hash = crypto.createHash('sha256').update(JSON.stringify(request)).digest('hex');
    return `sagemaker:embedding:v2:${request.endpoint}:${hash}`;
  }

  /**
   * Invoke SageMaker endpoint for embeddings with caching, delay support, and transformations
   */
  async callEmbeddingApi(
    text: string,
    context?: CallApiContextParams,
    options?: CallApiOptionsParams,
  ): Promise<ProviderEmbeddingResponse> {
    const signal = options?.abortSignal;
    // Import cache functions dynamically to avoid circular dependencies
    const { isCacheEnabled, getCache } = await import('../cache');

    // Get the delay value - the context delay takes precedence over the provider's delay
    const delayMs = context?.originalProvider?.delay || this.delay;

    const transformResult = await this.runTransformSafely(
      text,
      context,
      'SageMaker embedding transform error',
    );
    if (!transformResult.ok) {
      return { error: transformResult.error };
    }
    const transformedText = transformResult.value;
    const isTransformed = transformedText !== text;

    if (isTransformed) {
      logger.debug(`Text transformed for SageMaker embedding endpoint ${this.getEndpointName()}`);
      logger.debug(`Original: ${text.substring(0, 100)}${text.length > 100 ? '...' : ''}`);
      logger.debug(
        `Transformed: ${transformedText.substring(0, 100)}${transformedText.length > 100 ? '...' : ''}`,
      );
    }

    // Check if we should use cache - use the transformed text for cache key
    const bustCache = context?.debug === true; // If debug mode is on, bust the cache
    if (isCacheEnabled() && !bustCache && this.canShareResponse()) {
      const cacheKey = this.getCacheKey(transformedText);
      const cache = await getCache();

      // Try to get from cache
      const cachedResult = await cache.get<string>(cacheKey);
      if (cachedResult) {
        logger.debug(`Using cached SageMaker embedding response for ${this.getEndpointName()}`);

        try {
          // Parse the cached result
          const parsedResult = JSON.parse(cachedResult) as ProviderEmbeddingResponse;

          // Add cache flag to token usage
          if (parsedResult.tokenUsage) {
            parsedResult.tokenUsage.cached = parsedResult.tokenUsage.prompt || 0;
          }

          return { ...parsedResult, cached: true };
        } catch (_) {
          logger.warn(`Failed to parse cached SageMaker embedding response: ${_}`);
          // Continue with API call if parsing fails
        }
      }
    }

    // Apply delay if specified and not using cached response
    if (delayMs && delayMs > 0) {
      logger.debug(
        `Applying delay of ${delayMs}ms before calling SageMaker embedding endpoint ${this.getEndpointName()}`,
      );
      await (signal
        ? delayWithSignal(delayMs, undefined, { signal }).catch((error) => {
            signal.throwIfAborted();
            throw error;
          })
        : sleep(delayMs));
    }

    // Not in cache or cache disabled, make the actual API call
    const runtime = await this.getSageMakerRuntimeInstance();

    let payload;
    const modelType = this.config.modelType || 'custom';

    logger.debug(`Formatting embedding payload for model type: ${modelType}`);

    switch (modelType) {
      case 'openai':
        payload = JSON.stringify({
          input: transformedText,
          model: 'embedding',
        });
        break;

      case 'huggingface':
        payload = JSON.stringify({
          inputs: transformedText,
        });
        break;

      case 'custom':
      default:
        // Try to support multiple common formats
        payload = JSON.stringify({
          input: transformedText,
          text: transformedText,
          inputs: transformedText,
        });
        break;
    }

    logger.debug(`Calling SageMaker embedding endpoint ${this.getEndpointName()}`);
    logger.debug(`With payload: ${payload}`);

    try {
      const { InvokeEndpointCommand } = await import('@aws-sdk/client-sagemaker-runtime');

      const command = new InvokeEndpointCommand({
        EndpointName: this.getEndpointName(),
        ContentType: this.getContentType(),
        Accept: this.getAcceptType(),
        Body: payload,
      });

      const startTime = Date.now();
      const response = signal
        ? await runtime.send(command, { abortSignal: signal })
        : await runtime.send(command);
      const endTime = Date.now();
      const _latency = endTime - startTime;

      if (!response.Body) {
        logger.error('No response body returned from SageMaker embedding endpoint');
        return {
          error: 'No response body returned from SageMaker embedding endpoint',
        };
      }

      const responseBody = new TextDecoder().decode(response.Body);
      logger.debug(`SageMaker embedding response: ${responseBody.substring(0, 200)}...`);

      let responseJson;
      try {
        responseJson = JSON.parse(responseBody);
      } catch (_) {
        return {
          error: `Failed to parse embedding response as JSON: ${_}`,
        };
      }

      // Try various common embedding response formats first
      const embedding =
        responseJson.embedding ||
        responseJson.embeddings ||
        responseJson.data?.[0]?.embedding ||
        (Array.isArray(responseJson) ? responseJson[0] : responseJson);

      // If response format specifies a path, extract it using JavaScript expression evaluation
      if (this.config.responseFormat?.path) {
        try {
          const pathExpression = this.config.responseFormat.path;

          // Extract data using the expression
          const extracted = await this.extractFromPath(responseJson, pathExpression);

          // Validate that the extracted data is an array of numbers (embedding)
          if (Array.isArray(extracted) && extracted.every((val) => typeof val === 'number')) {
            const result = {
              embedding: extracted,
              tokenUsage: {
                prompt: Math.ceil(text.length / 4), // Approximate token count
                cached: 0,
                numRequests: 1,
              },
              metadata: {
                transformed: isTransformed,
                originalText: isTransformed ? text : undefined,
              },
            };

            // Cache the result if caching is enabled
            await this.cacheEmbeddingResult(
              result,
              transformedText,
              context,
              isTransformed,
              isTransformed ? text : undefined,
            );

            return result;
          } else {
            logger.warn(
              'Extracted data is not a valid embedding array, trying other extraction methods',
            );
          }
        } catch (error) {
          logger.warn(
            `Failed to extract embedding from path expression: ${this.config.responseFormat.path}, Error: ${error}`,
          );
          logger.debug(
            `Response JSON structure: ${JSON.stringify(responseJson).substring(0, 200)}...`,
          );
          // Continue to try other extraction methods
        }
      }

      if (!embedding || !Array.isArray(embedding)) {
        return {
          error: `Invalid embedding response format. Could not find embedding array in: ${JSON.stringify(responseJson).substring(0, 100)}...`,
        };
      }

      const result = {
        embedding,
        tokenUsage: {
          prompt: Math.ceil(text.length / 4), // Approximate token count
          cached: 0,
          numRequests: 1,
        },
        metadata: {
          transformed: isTransformed,
          originalText: isTransformed ? text : undefined,
        },
      };

      // Cache the result if caching is enabled
      await this.cacheEmbeddingResult(
        result,
        transformedText,
        context,
        isTransformed,
        isTransformed ? text : undefined,
      );

      return result;
    } catch (error: any) {
      signal?.throwIfAborted();
      logger.error(`SageMaker embedding API error: ${error}`);
      return {
        error: `SageMaker embedding API error: ${error.message || String(error)}`,
      };
    }
  }

  /**
   * Helper method to cache embedding results
   */
  private async cacheEmbeddingResult(
    result: ProviderEmbeddingResponse,
    text: string, // This is the transformed text
    context?: CallApiContextParams,
    isTransformed: boolean = false,
    originalText?: string,
  ): Promise<void> {
    const { isCacheEnabled, getCache } = await import('../cache');
    const bustCache = context?.debug === true;

    // Save result to cache if successful and caching enabled
    if (
      isCacheEnabled() &&
      !bustCache &&
      this.canShareResponse() &&
      result.embedding &&
      !result.error
    ) {
      const cacheKey = this.getCacheKey(text);
      const cache = await getCache();

      // Add metadata about transformation
      if (isTransformed && originalText && !result.metadata) {
        result.metadata = {
          transformed: true,
          originalText,
        };
      } else if (isTransformed && originalText && result.metadata) {
        result.metadata.transformed = true;
        result.metadata.originalText = originalText;
      }

      const resultToCache = JSON.stringify(result);

      try {
        await cache.set(cacheKey, resultToCache);
        logger.debug(
          `Stored SageMaker embedding response in cache with key: ${cacheKey.substring(0, 100)}...`,
        );
      } catch (_) {
        logger.warn(`Failed to store SageMaker embedding response in cache: ${_}`);
      }
    }
  }
}
