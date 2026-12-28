import {
  formatCandidateContents,
  geminiFormatAndSystemInstructions,
  getCandidate,
  isNonCandidateStreamChunk,
  mergeGoogleCompletionOptions,
  mergeGoogleRequestTools,
  mergeParts,
  normalizeGoogleServiceTier,
  removeGoogleFunctionDeclarations,
  resolveGoogleToolConfig,
} from './util';

import type { CallApiContextParams, ProviderResponse, TokenUsage } from './base';
import type { GoogleProviderConfig, Tool } from './types';
import type { GeminiApiResponse, GeminiResponseData } from './util';

type GeminiFacade = 'ai-studio' | 'vertex';

/** Resolve the common inputs before each provider builds its transport-specific request. */
export async function prepareGeminiRequest(
  providerConfig: GoogleProviderConfig,
  prompt: string,
  context: CallApiContextParams | undefined,
  getTools: (options: { skipExecutableToolFiles: boolean }) => Promise<Tool[]>,
) {
  const promptConfig = context?.prompt?.config as Partial<GoogleProviderConfig> | undefined;
  const config = mergeGoogleCompletionOptions(providerConfig, promptConfig);
  const promptBasePath = promptConfig?.basePath ?? providerConfig.basePath;

  const { contents, systemInstruction } = geminiFormatAndSystemInstructions(
    prompt,
    context?.vars,
    config.systemInstruction,
    {
      basePath:
        promptConfig?.systemInstruction === undefined ? providerConfig.basePath : promptBasePath,
      useAssistantRole: config.useAssistantRole,
    },
  );

  const { toolConfig, toolsDisabled } = resolveGoogleToolConfig(config);
  const allTools = await getTools({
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

  return {
    config,
    promptConfig,
    promptBasePath,
    contents,
    systemInstruction,
    toolConfig,
    toolsDisabled,
    passthrough,
    serviceTier,
    mergedTools,
  };
}

type GeminiContent =
  | { kind: 'response'; response: ProviderResponse }
  | {
      kind: 'content';
      output: NonNullable<ReturnType<typeof formatCandidateContents>>;
      safetyRatings: ReturnType<typeof getCandidate>['safetyRatings'] | undefined;
      data: GeminiResponseData[];
      usageMetadata: GeminiResponseData['usageMetadata'];
    };

/** Parse single and streamed responses once; callers retain their public response shape. */
export function parseGeminiContent(
  data: GeminiApiResponse | GeminiApiResponse[number],
  facade: GeminiFacade,
  safetyAsOutput = false,
): GeminiContent {
  const streaming = Array.isArray(data);
  const frames = streaming ? data : [data];
  const chunks = frames as GeminiResponseData[];
  let usageMetadata: GeminiResponseData['usageMetadata'];
  const respond = (response: ProviderResponse): GeminiContent => ({ kind: 'response', response });
  const isVertex = facade === 'vertex';
  if (!isVertex && !chunks.length) {
    return respond({ error: `No response data found in response: ${JSON.stringify(data)}` });
  }
  let output: ReturnType<typeof formatCandidateContents> | undefined;
  let safetyRatings: ReturnType<typeof getCandidate>['safetyRatings'] | undefined;
  for (const frame of frames) {
    if (!frame || typeof frame !== 'object') {
      return respond({ error: 'Invalid Gemini response frame' });
    }
    if ('error' in frame) {
      return respond({ error: `Error ${frame.error.code}: ${frame.error.message}` });
    }
    const datum = frame as GeminiResponseData;
    usageMetadata = datum.usageMetadata ?? usageMetadata;
    const promptBlock = isVertex ? getPromptBlockResponse(datum) : undefined;
    if (promptBlock) {
      return respond(promptBlock);
    }
    // Usage and prompt-safety frames do not replace the last meaningful candidate.
    if (streaming && isNonCandidateStreamChunk(datum)) {
      continue;
    }
    const current = getCandidate(datum);
    safetyRatings = current.safetyRatings ?? safetyRatings;
    const { finishReason } = current;
    const failure = isVertex ? getCandidateFailure(datum, finishReason, safetyAsOutput) : undefined;
    if (failure) {
      return respond(failure);
    }
    if (!current.content?.parts && (finishReason === 'STOP' || finishReason === 'MAX_TOKENS')) {
      continue;
    }
    if (isVertex && !current.content?.parts) {
      return respond({ error: 'No output found in response' });
    }
    output = mergeParts(output, formatCandidateContents(current));
  }
  if (output === undefined || output === '') {
    const error = 'No output found in response';
    if (!isVertex) {
      throw new Error(error);
    }
    return respond({ error });
  }
  return { kind: 'content', output, safetyRatings, data: chunks, usageMetadata };
}

function getBlockedTokenUsage(datum: GeminiResponseData): TokenUsage {
  return {
    total: datum.usageMetadata?.totalTokenCount || 0,
    prompt: datum.usageMetadata?.promptTokenCount || 0,
    completion: datum.usageMetadata?.candidatesTokenCount || 0,
  };
}

/** Preserve each provider's token accounting, including missing counts. */
export function getGeminiTokenUsage(
  usage: GeminiResponseData['usageMetadata'],
  facade: GeminiFacade,
): TokenUsage {
  const fallback = facade === 'vertex' ? 0 : undefined;
  const prompt = usage?.promptTokenCount ?? fallback;
  return {
    prompt: prompt === undefined ? undefined : prompt + (usage?.toolUsePromptTokenCount ?? 0),
    completion: usage?.candidatesTokenCount ?? fallback,
    total: usage?.totalTokenCount ?? fallback,
    ...(facade === 'ai-studio' && { numRequests: 1 }),
    ...(usage?.cachedContentTokenCount !== undefined && { cached: usage.cachedContentTokenCount }),
    ...(usage?.thoughtsTokenCount !== undefined && {
      completionDetails: {
        reasoning: usage.thoughtsTokenCount,
        acceptedPrediction: 0,
        rejectedPrediction: 0,
      },
    }),
  };
}

function getPromptBlockResponse(datum: GeminiResponseData): ProviderResponse | undefined {
  if (!datum.promptFeedback?.blockReason) {
    return undefined;
  }
  const { blockReason, blockReasonMessage } = datum.promptFeedback;
  const isModelArmor = blockReason === 'MODEL_ARMOR';
  const message =
    blockReasonMessage ||
    `Content was blocked due to ${isModelArmor ? 'Model Armor' : 'safety settings'}: ${blockReason}`;
  return {
    output: message,
    tokenUsage: getBlockedTokenUsage(datum),
    guardrails: { flagged: true, flaggedInput: true, flaggedOutput: false, reason: message },
    metadata: {
      modelArmor: isModelArmor
        ? { blockReason, ...(blockReasonMessage && { blockReasonMessage }) }
        : undefined,
    },
  };
}

function getCandidateFailure(
  datum: GeminiResponseData,
  finishReason: ReturnType<typeof getCandidate>['finishReason'],
  safetyAsOutput: boolean,
): ProviderResponse | undefined {
  if (!finishReason || finishReason === 'STOP' || finishReason === 'MAX_TOKENS') {
    return undefined;
  }
  const safetyReasons = [
    'SAFETY',
    'PROHIBITED_CONTENT',
    'RECITATION',
    'BLOCKLIST',
    'SPII',
    'IMAGE_SAFETY',
  ];
  if (safetyReasons.includes(finishReason)) {
    const message = `Content was blocked due to safety settings with finish reason: ${finishReason}.`;
    const guardrails = {
      flagged: true,
      flaggedInput: false,
      flaggedOutput: true,
      reason: message,
    };
    return safetyAsOutput
      ? { output: message, tokenUsage: getBlockedTokenUsage(datum), guardrails }
      : { error: message, guardrails };
  }
  return { error: `Finish reason ${finishReason}` };
}
