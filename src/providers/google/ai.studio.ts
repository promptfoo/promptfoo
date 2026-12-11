import { createHash } from 'crypto';

import { fetchWithCache } from '../../cache';
import logger from '../../logger';
import { getNunjucksEngine } from '../../util/templates';
import { usesGenerateContentApi } from '../constants';
import { resolveProviderEnv } from '../env';
import {
  getRequestTimeoutMs,
  parseChatPrompt,
  shouldBustProviderCache,
  withResponseCacheMetadata,
} from '../shared';
import { GoogleGenericProvider, type GoogleProviderOptions } from './base';
import { getEmbedding2OptionError, isEmbeddingVector, isGeminiEmbedding2 } from './embedding';
import { CHAT_MODELS } from './shared';
import {
  calculateGoogleCost,
  calculateGoogleCostFromUsage,
  collectGroundingMetadata,
  collectThoughtSignatures,
  createAuthCacheDiscriminator,
  formatCandidateContents,
  geminiFormatAndSystemInstructions,
  getCandidate,
  getEffectiveGeminiApiModel,
  getGoogleApiBaseUrl,
  getGoogleGuardrails,
  getGoogleResponseServiceTier,
  getLastPromptSafetyRatings,
  hasGoogleSearchTool,
  isNonCandidateStreamChunk,
  mergeGoogleCompletionOptions,
  mergeGoogleRequestTools,
  mergeParts,
  normalizeGeminiAudio,
  normalizeGoogleServiceTier,
  normalizeSafetySettings,
  parseConfigResponseSchema,
  removeDeprecatedGeminiGenerationParams,
  removeGoogleFunctionDeclarations,
  resolveGoogleToolConfig,
} from './util';

import type { EnvOverrides } from '../../types/env';
import type {
  ApiEmbeddingProvider,
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderEmbeddingResponse,
  ProviderResponse,
} from '../../types/index';
import type { CompletionOptions, GoogleProviderConfig, Part } from './types';
import type { GeminiResponseData } from './util';

const DEFAULT_API_HOST = 'generativelanguage.googleapis.com';

// Lyria music models are billed per generated song, not per token.
// https://ai.google.dev/gemini-api/docs/pricing#lyria-3-5
const LYRIA_SONG_COSTS: Record<string, number> = {
  'lyria-3.5': 0.08,
  'lyria-3-pro-preview': 0.08,
  'lyria-3-clip-preview': 0.04,
};

// The normal audio field is stored separately. Do not retain a second copy of
// the song in raw candidates or change the cached API payload.
function withoutSongData(data: GeminiResponseData) {
  if (!data.candidates?.length) {
    return data;
  }
  return {
    ...data,
    candidates: data.candidates.map((candidate) => {
      const content = candidate.content;
      if (!Array.isArray(content?.parts)) {
        return candidate;
      }
      const parts = content.parts.filter(
        (part) => !part.inlineData?.mimeType?.startsWith('audio/'),
      );
      return { ...candidate, content: { ...content, parts } };
    }),
  };
}

/**
 * Lyria returns lyrics (or `<instrumental>`) as text parts alongside the song. Expose the
 * lyrics as text output and keep the song in `audio` for playback.
 */
function formatLyriaResponse(
  modelName: string,
  output: Part[] | string | undefined,
  audio: ProviderResponse['audio'],
  tokenCost: number | undefined,
): Pick<ProviderResponse, 'output' | 'audio' | 'cost'> {
  const lyrics =
    typeof output === 'string'
      ? output
      : (output ?? [])
          .filter((part) => typeof part.text === 'string')
          .map((part) => part.text)
          .join('\n');
  if (!audio) {
    return { output: lyrics, audio, cost: tokenCost };
  }
  return {
    output: lyrics,
    audio: { ...audio, ...(lyrics && { transcript: lyrics }) },
    cost: LYRIA_SONG_COSTS[modelName] ?? tokenCost,
  };
}

/**
 * Google AI Studio provider for Gemini models.
 *
 * Extends GoogleGenericProvider for shared functionality like MCP integration,
 * authentication management, and resource cleanup.
 */
export class AIStudioChatProvider extends GoogleGenericProvider {
  getImageInputFormat(): 'google' {
    return 'google';
  }

  hasWebSearchCapability(): boolean {
    return usesGenerateContentApi(this.modelName) && hasGoogleSearchTool(this.config);
  }

  constructor(modelName: string, options: GoogleProviderOptions = {}) {
    if (!CHAT_MODELS.includes(modelName)) {
      logger.debug(`Using unknown Google chat model: ${modelName}`);
    }
    // Force non-vertex mode for AI Studio
    super(modelName, {
      ...options,
      config: { ...options.config, vertexai: false },
    });
  }

  /**
   * Get the API endpoint URL for Google AI Studio.
   *
   * @param action - Optional action like 'generateContent'
   * @returns The full API endpoint URL
   */
  getApiEndpoint(action?: string): string {
    const apiVersion = this.getApiVersion();
    const baseUrl = this.getApiBaseUrl();
    const actionSuffix = action ? `:${action}` : '';
    return `${baseUrl}/${apiVersion}/models/${this.modelName}${actionSuffix}`;
  }

  /**
   * Get the API version.
   *
   * Uses config.apiVersion if set, otherwise defaults to v1beta — Google's
   * primary endpoint for current Gemini models, including the Gemini 3.x
   * family. The legacy gemini-2.0-flash-thinking-exp model only responds on
   * v1alpha. Set config.apiVersion to 'v1alpha' to opt into preview-only
   * features such as media_resolution.
   */
  private getApiVersion(): string {
    // Allow explicit override
    if (this.config.apiVersion) {
      return this.config.apiVersion;
    }
    // gemini-2.0-flash-thinking-exp only responds on v1alpha; everything else
    // (including Gemini 3.x) uses the stable v1beta endpoint.
    return this.modelName === 'gemini-2.0-flash-thinking-exp' ? 'v1alpha' : 'v1beta';
  }

  /**
   * Get the API host for Google AI Studio.
   * Public for use by integrations like Adaline Gateway.
   */
  getApiHost(): string {
    const apiHost =
      this.config.apiHost ||
      resolveProviderEnv(this.env, ['GOOGLE_API_HOST', 'PALM_API_HOST'])?.value ||
      DEFAULT_API_HOST;
    return getNunjucksEngine().renderString(apiHost, {});
  }

  /**
   * Get the base URL for Google AI Studio API.
   */
  private getApiBaseUrl(): string {
    return getGoogleApiBaseUrl(this.config, this.env);
  }

  /**
   * Get authentication headers for Google AI Studio.
   * API key is passed via x-goog-api-key header for improved security.
   */
  async getAuthHeaders(): Promise<Record<string, string>> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...this.config.headers,
    };

    const apiKey = this.getApiKey();
    if (apiKey) {
      headers['x-goog-api-key'] = apiKey;
    }

    return headers;
  }

  /**
   * Call the Google AI Studio API.
   */
  async callApi(
    prompt: string,
    context?: CallApiContextParams,
    options?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    // Wait for MCP initialization if pending
    await this.initializeMCP(options?.abortSignal);

    const apiKey = this.getApiKey();
    if (!apiKey) {
      throw new Error(
        'Google API key is not set. Set the GOOGLE_API_KEY or GEMINI_API_KEY environment variable or add `apiKey` to the provider config.',
      );
    }

    if (usesGenerateContentApi(this.modelName)) {
      return this.callGemini(prompt, context, options);
    }

    // Legacy PaLM API path
    // https://developers.generativeai.google/tutorials/curl_quickstart
    // https://ai.google.dev/api/rest/v1beta/models/generateMessage
    // Merge configs from the provider and the prompt
    const config = mergeGoogleCompletionOptions(
      this.config,
      context?.prompt?.config as Partial<CompletionOptions> | undefined,
    );
    const messages = parseChatPrompt(prompt, [{ content: prompt }]);
    const body = {
      prompt: { messages },
      temperature: config.temperature,
      topP: config.topP,
      topK: config.topK,
      safetySettings: normalizeSafetySettings(config.safetySettings),
      stopSequences: config.stopSequences,
      maxOutputTokens: config.maxOutputTokens,
    };

    let data,
      cached = false;
    try {
      const baseUrl = this.getApiBaseUrl();
      const headers = await this.getAuthHeaders();
      const authDiscriminator = createAuthCacheDiscriminator(headers);
      ({ data, cached } = (await fetchWithCache(
        `${baseUrl}/v1beta3/models/${this.modelName}:generateMessage`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          ...(authDiscriminator && { _authHash: authDiscriminator }),
        } as RequestInit,
        getRequestTimeoutMs(),
        'json',
        shouldBustProviderCache(context),
      )) as unknown as { data: any; cached: boolean });
    } catch (err) {
      return {
        error: `API call error: ${String(err)}`,
      };
    }

    if (!data?.candidates || data.candidates.length === 0) {
      return {
        error: `API did not return any candidate responses: ${JSON.stringify(data)}`,
      };
    }

    try {
      const output = data.candidates[0].content;
      const tokenUsage = {
        prompt:
          data.usageMetadata?.promptTokenCount === undefined
            ? undefined
            : data.usageMetadata.promptTokenCount +
              (data.usageMetadata?.toolUsePromptTokenCount ?? 0),
        completion: data.usageMetadata?.candidatesTokenCount,
        total: data.usageMetadata?.totalTokenCount,
        numRequests: 1,
        ...(data.usageMetadata?.cachedContentTokenCount !== undefined && {
          cached: data.usageMetadata.cachedContentTokenCount,
        }),
        ...(data.usageMetadata?.thoughtsTokenCount !== undefined && {
          completionDetails: {
            reasoning: data.usageMetadata.thoughtsTokenCount,
            acceptedPrediction: 0,
            rejectedPrediction: 0,
          },
        }),
      };

      // Include thinking tokens in output cost - Google bills them as output tokens
      const completionForCost =
        data.usageMetadata?.candidatesTokenCount == null
          ? undefined
          : data.usageMetadata.candidatesTokenCount + (data.usageMetadata?.thoughtsTokenCount ?? 0);
      const cost = calculateGoogleCostFromUsage(
        this.modelName,
        config,
        data.usageMetadata?.promptTokenCount,
        completionForCost,
        false,
        data.usageMetadata,
      );

      return withResponseCacheMetadata({ output, tokenUsage, cost, raw: data }, cached);
    } catch (err) {
      return {
        error: `API response error: ${String(err)}: ${JSON.stringify(data)}`,
      };
    }
  }

  /**
   * Call the Gemini API specifically.
   */
  async callGemini(
    prompt: string,
    context?: CallApiContextParams,
    options?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    const signal = options?.abortSignal;
    signal?.throwIfAborted();
    const apiKey = this.getApiKey();
    if (!apiKey) {
      throw new Error(
        'Google API key is not set. Set the GOOGLE_API_KEY or GEMINI_API_KEY environment variable or add `apiKey` to the provider config.',
      );
    }

    // Merge configs from the provider and the prompt
    const promptConfig = context?.prompt?.config as Partial<GoogleProviderConfig> | undefined;
    const config = mergeGoogleCompletionOptions(this.config, promptConfig);
    const promptBasePath = promptConfig?.basePath ?? this.config.basePath;

    const { contents, systemInstruction } = geminiFormatAndSystemInstructions(
      prompt,
      context?.vars,
      config.systemInstruction,
      {
        basePath:
          promptConfig?.systemInstruction === undefined ? this.config.basePath : promptBasePath,
        useAssistantRole: config.useAssistantRole,
      },
    );

    const { toolConfig, toolsDisabled } = resolveGoogleToolConfig(config);
    // Get all tools (MCP + config tools) using base class method
    const allTools = await this.getAllTools(context, {
      skipExecutableToolFiles: toolsDisabled,
    });
    const requestTools = toolsDisabled ? removeGoogleFunctionDeclarations(allTools) : allTools;
    const {
      service_tier: passthroughServiceTier,
      serviceTier: camelCasePassthroughServiceTier,
      tools: passthroughTools,
      // resolveGoogleToolConfig already folds these in; keeping them in the raw spread would
      // let a conflicting passthrough mode overwrite a resolved NONE, so the request would
      // carry mode ANY with the declarations already stripped.
      toolConfig: _passthroughToolConfig,
      tool_config: _passthroughToolConfigSnakeCase,
      ...passthrough
    } = config.passthrough || {};
    const serviceTier = normalizeGoogleServiceTier(
      passthroughServiceTier ?? camelCasePassthroughServiceTier ?? config.service_tier,
    );
    const requestPassthroughTools =
      toolsDisabled && passthroughTools !== undefined
        ? removeGoogleFunctionDeclarations(passthroughTools)
        : passthroughTools;
    const mergedTools = mergeGoogleRequestTools(requestTools, requestPassthroughTools);

    const body: Record<string, any> = {
      contents,
      generationConfig: {
        ...(config.temperature !== undefined && { temperature: config.temperature }),
        ...(config.topP !== undefined && { topP: config.topP }),
        ...(config.topK !== undefined && { topK: config.topK }),
        ...(config.stopSequences !== undefined && {
          stopSequences: config.stopSequences,
        }),
        ...(config.maxOutputTokens !== undefined && {
          maxOutputTokens: config.maxOutputTokens,
        }),
        ...config.generationConfig,
        ...(this.modelName.includes('-tts') && {
          response_modalities: undefined,
          responseModalities: config.generationConfig?.responseModalities ??
            config.generationConfig?.response_modalities?.map((modality) =>
              modality.toUpperCase(),
            ) ?? ['AUDIO'],
          speechConfig: config.generationConfig?.speechConfig ?? {
            voiceConfig: this.modelName.startsWith('gemini-3.8-')
              ? { voice: 'Kore' }
              : { prebuiltVoiceConfig: { voiceName: 'Kore' } },
          },
        }),
      },
      safetySettings: normalizeSafetySettings(config.safetySettings),
      ...(toolConfig ? { toolConfig } : {}),
      ...(mergedTools ? { tools: mergedTools } : {}),
      ...(systemInstruction ? { system_instruction: systemInstruction } : {}),
      ...(serviceTier ? { service_tier: serviceTier } : {}),
      ...passthrough,
    };
    body.generationConfig = removeDeprecatedGeminiGenerationParams(
      getEffectiveGeminiApiModel(this.modelName),
      body.generationConfig,
      this.modelName,
    );

    if (config.responseSchema) {
      if (body.generationConfig.response_schema) {
        throw new Error(
          '`responseSchema` provided but `generationConfig.response_schema` already set.',
        );
      }

      const schema = parseConfigResponseSchema(
        config.responseSchema,
        context?.vars,
        promptConfig?.responseSchema === undefined ? this.config.basePath : promptBasePath,
      );

      body.generationConfig.response_schema = schema;
      body.generationConfig.response_mime_type = 'application/json';
    }

    let data;
    let cached = false;
    let responseHeaders: unknown;
    let responseTimestamp: number | undefined;
    try {
      const apiBase = this.getApiBaseUrl();
      const interaction = await this.prepareTextInteraction(
        body,
        config,
        apiBase === 'https://generativelanguage.googleapis.com' && !this.config.apiVersion,
        context,
      );
      if (interaction && 'error' in interaction) {
        return interaction;
      }
      const endpoint = interaction
        ? `${apiBase}/v1beta/interactions`
        : this.getApiEndpoint(
            config.streaming === true ? 'streamGenerateContent' : 'generateContent',
          );
      const headers = { ...(await this.getAuthHeaders()), ...interaction?.headers };
      const authDiscriminator = interaction ? undefined : createAuthCacheDiscriminator(headers);
      const requestBody = JSON.stringify(interaction?.body ?? body);
      const bust = shouldBustProviderCache(context) || !!interaction?.stateful;
      const cacheOptions =
        interaction && !bust
          ? {
              cacheKey: createHash('sha256')
                .update(this.getInteractionCacheNamespace(headers))
                .update(requestBody)
                .digest('hex'),
            }
          : bust;
      const response = await fetchWithCache(
        endpoint,
        {
          method: 'POST',
          headers,
          signal,
          body: requestBody,
          ...(authDiscriminator && { _authHash: authDiscriminator }),
        } as RequestInit,
        getRequestTimeoutMs(),
        'json',
        cacheOptions,
      );
      signal?.throwIfAborted();
      // Cached headers retain the original response date for historical pricing.
      responseTimestamp = Date.parse(response.headers?.date ?? '');
      if (interaction) {
        if (response.status >= 400) {
          return {
            error: `Gemini Interactions HTTP ${response.status}: ${JSON.stringify(response.data)}`,
          };
        }
        const result = await interaction.read(response.data, response.headers, responseTimestamp);
        return withResponseCacheMetadata({ ...result, raw: response.data }, response.cached);
      }
      data = response.data as GeminiResponseData;
      cached = response.cached;
      responseHeaders = response.headers;
    } catch (err) {
      signal?.throwIfAborted();
      return {
        error: `API call error: ${String(err)}`,
      };
    }

    const dataWithResponse = (Array.isArray(data) ? data : [data]) as GeminiResponseData[];
    const lastData = dataWithResponse[dataWithResponse.length - 1];
    if (!lastData) {
      return {
        error: `No response data found in response: ${JSON.stringify(data)}`,
      };
    }
    let output: ReturnType<typeof formatCandidateContents> | undefined;
    let candidate: ReturnType<typeof getCandidate> | undefined;
    try {
      for (const datum of dataWithResponse) {
        if (Array.isArray(data) && isNonCandidateStreamChunk(datum)) {
          continue;
        }

        const candidateForChunk = getCandidate(datum);
        candidate = { ...candidate, ...candidateForChunk };
        if (
          !candidateForChunk.content?.parts &&
          (candidateForChunk.finishReason === 'STOP' ||
            candidateForChunk.finishReason === 'MAX_TOKENS')
        ) {
          continue;
        }

        output = mergeParts(output, formatCandidateContents(candidateForChunk));
      }

      if (output === undefined || output === '' || candidate === undefined) {
        throw new Error(`No output found in response: ${JSON.stringify(data)}`);
      }
    } catch (err) {
      return {
        error: `${String(err)}`,
      };
    }
    const finalCandidate = candidate;

    try {
      const guardrails = getGoogleGuardrails(
        getLastPromptSafetyRatings(dataWithResponse),
        finalCandidate.safetyRatings,
      );

      const grounding = collectGroundingMetadata(dataWithResponse);
      const thoughtSignatures = collectThoughtSignatures(dataWithResponse);
      const actualServiceTier = getGoogleResponseServiceTier(
        responseHeaders,
        lastData.usageMetadata,
      );

      const tokenUsage = {
        prompt:
          lastData.usageMetadata?.promptTokenCount === undefined
            ? undefined
            : lastData.usageMetadata.promptTokenCount +
              (lastData.usageMetadata?.toolUsePromptTokenCount ?? 0),
        completion: lastData.usageMetadata?.candidatesTokenCount,
        total: lastData.usageMetadata?.totalTokenCount,
        numRequests: 1,
        ...(lastData.usageMetadata?.cachedContentTokenCount !== undefined && {
          cached: lastData.usageMetadata.cachedContentTokenCount,
        }),
        ...(lastData.usageMetadata?.thoughtsTokenCount !== undefined && {
          completionDetails: {
            reasoning: lastData.usageMetadata.thoughtsTokenCount,
            acceptedPrediction: 0,
            rejectedPrediction: 0,
          },
        }),
      };

      // Include thinking tokens in output cost - Google bills them as output tokens
      const completionForCost =
        lastData.usageMetadata?.candidatesTokenCount == null
          ? undefined
          : lastData.usageMetadata.candidatesTokenCount +
            (lastData.usageMetadata?.thoughtsTokenCount ?? 0);
      const cost = calculateGoogleCostFromUsage(
        this.modelName,
        config,
        lastData.usageMetadata?.promptTokenCount,
        completionForCost,
        false,
        lastData.usageMetadata,
        actualServiceTier,
        undefined,
        undefined,
        responseTimestamp,
      );
      const audio = normalizeGeminiAudio(output);
      const isLyria = this.modelName.startsWith('lyria');
      const media = isLyria
        ? formatLyriaResponse(this.modelName, output, audio, cost)
        : { output, audio, cost };

      const response = withResponseCacheMetadata(
        {
          output: media.output,
          ...(media.audio && { audio: media.audio }),
          tokenUsage,
          cost: media.cost,
          raw:
            isLyria && audio
              ? Array.isArray(data)
                ? dataWithResponse.map(withoutSongData)
                : withoutSongData(data)
              : data,
          ...(guardrails && { guardrails }),
          metadata: {
            ...grounding,
            ...(thoughtSignatures.length > 0 && { thoughtSignatures }),
            ...(actualServiceTier && { serviceTier: actualServiceTier }),
          },
        },
        cached,
      );
      try {
        response.output = await this.executeFunctionToolCallbacks(
          media.output,
          {
            ...config,
            basePath:
              promptConfig?.functionToolCallbacks === undefined
                ? this.config.basePath
                : promptBasePath,
          },
          toolsDisabled,
        );
      } catch (error) {
        return { ...response, output: undefined, error: String(error) };
      }
      return response;
    } catch (err) {
      return {
        error: `API response error: ${String(err)}: ${JSON.stringify(data)}`,
      };
    }
  }

  // cleanup() is inherited from GoogleGenericProvider
}

/**
 * Google AI Studio embedding provider.
 *
 * Calls the Gemini API `:embedContent` endpoint and normalizes the response
 * into `ProviderEmbeddingResponse`.
 *
 * Exposes the three standard knobs the Gemini API accepts: `taskType`
 * (optimizes the vector for a particular use case), `outputDimensionality`
 * (truncates the vector; useful for storage cost), and `title` (only
 * meaningful when `taskType` is `RETRIEVAL_DOCUMENT`).
 */
export class AIStudioEmbeddingProvider
  extends AIStudioChatProvider
  implements ApiEmbeddingProvider
{
  hasWebSearchCapability(): boolean {
    return false;
  }

  readonly supportsEmbeddingCancellation = true;

  id(): string {
    if (this.customId) {
      return this.customId();
    }
    return `google:embedding:${this.modelName}`;
  }

  toString(): string {
    return `[Google AI Studio Embedding Provider ${this.modelName}]`;
  }

  async callApi(_prompt: string, _context?: CallApiContextParams): Promise<ProviderResponse> {
    return {
      error: `Provider ${this.id()} is an embedding provider; use a non-embedding google: provider for chat completions.`,
    };
  }

  async callEmbeddingApi(
    text: string,
    context?: CallApiContextParams,
    options?: CallApiOptionsParams,
  ): Promise<ProviderEmbeddingResponse> {
    const apiKey = this.getApiKey();
    if (!apiKey) {
      return {
        error:
          'Google API key is not set. Set the GOOGLE_API_KEY or GEMINI_API_KEY environment variable or add `apiKey` to the provider config.',
      };
    }

    if (typeof text !== 'string') {
      return {
        error: `Invalid input type for embedding API. Expected string, got ${typeof text}.`,
      };
    }

    const config = this.config;
    if (isGeminiEmbedding2(this.modelName)) {
      const error = getEmbedding2OptionError(config, this.modelName);
      if (error) {
        return { error };
      }
    }

    const body: Record<string, any> = {
      content: { parts: [{ text }] },
      ...(config.taskType !== undefined && { taskType: config.taskType }),
      ...(config.outputDimensionality !== undefined && {
        outputDimensionality: config.outputDimensionality,
      }),
      ...(config.title !== undefined && { title: config.title }),
    };

    let data: any;
    let cached = false;
    try {
      const endpoint = this.getApiEndpoint('embedContent');
      const headers = await this.getAuthHeaders();
      const authDiscriminator = createAuthCacheDiscriminator(headers);
      ({ data, cached } = (await fetchWithCache(
        endpoint,
        {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          ...(options?.abortSignal && { signal: options.abortSignal }),
          ...(authDiscriminator && { _authHash: authDiscriminator }),
        } as RequestInit,
        getRequestTimeoutMs(),
        'json',
        shouldBustProviderCache(context),
      )) as unknown as { data: any; cached: boolean });
    } catch (err) {
      options?.abortSignal?.throwIfAborted();
      logger.error(`Google AI Studio embedding API call error: ${String(err)}`);
      return {
        error: `API call error: ${String(err)}`,
      };
    }

    const values = data?.embedding?.values;
    if (!isEmbeddingVector(values)) {
      return {
        error:
          typeof data?.error?.message === 'string'
            ? `Google AI Studio embedding API error: ${data.error.message}`
            : 'No valid embedding vector in Google AI Studio response.',
      };
    }

    const promptTokens: number | undefined = data?.usageMetadata?.promptTokenCount;
    return withResponseCacheMetadata(
      {
        embedding: values,
        tokenUsage: {
          ...(promptTokens === undefined ? {} : { total: promptTokens }),
          numRequests: 1,
        },
        cost:
          promptTokens === undefined
            ? undefined
            : calculateGoogleCost(this.modelName, this.config, promptTokens, 0),
      },
      cached,
    );
  }
}

const DEFAULT_AI_STUDIO_MODEL = 'gemini-3.8-flash';

export function getGoogleAiStudioEmbeddingProvider(env?: EnvOverrides) {
  return new AIStudioEmbeddingProvider('gemini-embedding-001', { env });
}

export function getGoogleAiStudioProviders(env?: EnvOverrides) {
  const options = { env, preferInteractions: true };
  const gradingProvider = new AIStudioChatProvider(DEFAULT_AI_STUDIO_MODEL, options);
  return {
    embeddingProvider: getGoogleAiStudioEmbeddingProvider(env),
    gradingJsonProvider: new AIStudioChatProvider(DEFAULT_AI_STUDIO_MODEL, {
      ...options,
      config: { generationConfig: { response_mime_type: 'application/json' } },
    }),
    gradingProvider,
    llmRubricProvider: new AIStudioChatProvider(DEFAULT_AI_STUDIO_MODEL, options),
    suggestionsProvider: gradingProvider,
    synthesizeProvider: gradingProvider,
    webSearchProvider: new AIStudioChatProvider(DEFAULT_AI_STUDIO_MODEL, {
      env,
      config: { tools: [{ googleSearch: {} }] },
    }),
  };
}
