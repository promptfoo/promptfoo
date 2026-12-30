import type OpenAI from 'openai';

function validateTokenCounts(value: unknown, fields: string[]): void {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid streaming usage');
  }
  for (const field of fields) {
    const count = (value as Record<string, unknown>)[field];
    if (count != null && (typeof count !== 'number' || !Number.isFinite(count) || count < 0)) {
      throw new Error('Invalid streaming usage');
    }
  }
}

function validateUsage(usage: OpenAiStreamingUsage): void {
  validateTokenCounts(usage, [
    'prompt_tokens',
    'completion_tokens',
    'total_tokens',
    'audio_prompt_tokens',
    'audio_completion_tokens',
    'cache_read_input_tokens',
    'cache_creation_input_tokens',
  ]);
  if (usage.prompt_tokens_details != null) {
    validateTokenCounts(usage.prompt_tokens_details, [
      'cached_tokens',
      'cache_write_tokens',
      'audio_tokens',
    ]);
  }
  if (usage.completion_tokens_details != null) {
    validateTokenCounts(usage.completion_tokens_details, [
      'reasoning_tokens',
      'audio_tokens',
      'accepted_prediction_tokens',
      'rejected_prediction_tokens',
    ]);
  }
}

function appendText(current: string, delta: unknown): string {
  if (delta == null) {
    return current;
  }
  if (typeof delta !== 'string') {
    throw new Error('Invalid streamed text');
  }
  return current + delta;
}

type OpenAiStreamingUsage = {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  audio_prompt_tokens?: number;
  audio_completion_tokens?: number;
  prompt_tokens_details?: {
    cached_tokens?: number;
  };
  completion_tokens_details?: {
    reasoning_tokens?: number;
    accepted_prediction_tokens?: number;
    rejected_prediction_tokens?: number;
  };
};

type OpenAiStreamingFunctionCall = { name: string; arguments: string };

type OpenAiStreamingToolCall = {
  id: string;
  type: string;
  function: OpenAiStreamingFunctionCall;
};

type OpenAiStreamingChoice = {
  index: number;
  content: string | null;
  refusal: string;
  reasoning: string;
  reasoningContent: string;
  logProbs: number[];
  annotations: unknown[];
  finishReason: string | null;
  error?: unknown;
  functionCall: OpenAiStreamingFunctionCall | null;
  toolCalls: Map<number, OpenAiStreamingToolCall>;
};

type OpenAiStreamingState = {
  choices: Map<number, OpenAiStreamingChoice>;
  usage?: OpenAiStreamingUsage;
  error?: unknown;
  completed: boolean;
  malformed: boolean;
  response: Record<string, unknown>;
  events: number;
};

function getSseData(line: string): string | undefined {
  if (!line || line.startsWith(':') || !line.startsWith('data:')) {
    return undefined;
  }
  const data = line.slice(5);
  return data.startsWith(' ') ? data.slice(1) : data;
}

function normalizeStreamingError(error: unknown): unknown {
  if (error == null) {
    return error;
  }
  if (typeof error === 'string' && error.trim()) {
    return { message: error };
  }
  if (typeof error === 'object' && !Array.isArray(error)) {
    return error;
  }
  throw new Error('Invalid streaming error');
}

function appendFunctionCall(
  choice: OpenAiStreamingChoice,
  functionCallDelta: { name?: string; arguments?: string },
) {
  choice.functionCall ??= { name: '', arguments: '' };
  choice.functionCall.name = appendText(choice.functionCall.name, functionCallDelta.name);
  choice.functionCall.arguments = appendText(
    choice.functionCall.arguments,
    functionCallDelta.arguments,
  );
}

function appendToolCalls(
  choice: OpenAiStreamingChoice,
  toolCallDeltas: Array<{
    index: number;
    id?: string;
    type?: string;
    function?: { name?: string; arguments?: string };
  }>,
) {
  for (const toolCallDelta of toolCallDeltas) {
    if (toolCallDelta.type != null && toolCallDelta.type !== 'function') {
      throw new Error('Unsupported streaming tool call type');
    }
    const index = toolCallDelta.index;
    if (!Number.isSafeInteger(index) || index < 0 || index >= 128) {
      throw new Error('Invalid streaming tool call index');
    }
    const toolCall = choice.toolCalls.get(index) ?? {
      id: '',
      type: 'function',
      function: { name: '', arguments: '' },
    };
    if (toolCallDelta.id != null && toolCallDelta.id !== '') {
      if (toolCall.id && toolCall.id !== toolCallDelta.id) {
        throw new Error('Conflicting streaming tool call IDs');
      }
      toolCall.id = appendText('', toolCallDelta.id);
    }
    toolCall.function.name = appendText(toolCall.function.name, toolCallDelta.function?.name);
    toolCall.function.arguments = appendText(
      toolCall.function.arguments,
      toolCallDelta.function?.arguments,
    );
    choice.toolCalls.set(index, toolCall);
  }
}

function getOpenAiStreamingChoice(
  state: OpenAiStreamingState,
  index: number,
): OpenAiStreamingChoice {
  if (!Number.isSafeInteger(index) || index < 0 || index >= 128) {
    throw new Error('Invalid streaming choice index');
  }
  let choice = state.choices.get(index);
  if (!choice) {
    choice = {
      index,
      content: null,
      refusal: '',
      reasoning: '',
      reasoningContent: '',
      logProbs: [],
      annotations: [],
      finishReason: null,
      functionCall: null,
      toolCalls: new Map(),
    };
    state.choices.set(index, choice);
  }
  return choice;
}

function appendStreamingChoice(
  state: OpenAiStreamingState,
  choice?: {
    index?: number;
    delta?: {
      content?: string;
      refusal?: string;
      reasoning?: string;
      reasoning_content?: string;
      annotations?: unknown[];
      function_call?: { name?: string; arguments?: string };
      tool_calls?: Array<{
        index: number;
        id?: string;
        function?: { name?: string; arguments?: string };
      }>;
    };
    logprobs?: {
      content?: Array<{ token?: string; logprob?: number }>;
    } | null;
    finish_reason?: string | null;
    error?: unknown;
  },
) {
  if (!choice || typeof choice !== 'object') {
    throw new Error('Invalid streaming choice');
  }
  if (
    choice.delta !== undefined &&
    (!choice.delta || typeof choice.delta !== 'object' || Array.isArray(choice.delta))
  ) {
    throw new Error('Invalid streaming delta');
  }
  const streamingChoice = getOpenAiStreamingChoice(state, choice.index ?? 0);
  if (streamingChoice.finishReason && choice.error == null) {
    throw new Error('Streaming choice received after completion');
  }
  if (choice.delta?.content != null) {
    streamingChoice.content = appendText(streamingChoice.content ?? '', choice.delta.content);
  }
  if (choice.error != null) {
    streamingChoice.error = normalizeStreamingError(choice.error);
  }
  streamingChoice.refusal = appendText(streamingChoice.refusal, choice.delta?.refusal);
  streamingChoice.reasoning = appendText(streamingChoice.reasoning, choice.delta?.reasoning);
  streamingChoice.reasoningContent = appendText(
    streamingChoice.reasoningContent,
    choice.delta?.reasoning_content,
  );
  if (choice.delta?.annotations != null) {
    if (!Array.isArray(choice.delta.annotations)) {
      throw new Error('Invalid streaming annotations');
    }
    for (const annotation of choice.delta.annotations) {
      streamingChoice.annotations.push(annotation);
    }
  }
  for (const logProb of choice.logprobs?.content ?? []) {
    if (typeof logProb.logprob !== 'number' || !Number.isFinite(logProb.logprob)) {
      throw new Error('Invalid streaming log probability');
    }
    streamingChoice.logProbs.push(logProb.logprob);
  }
  if (choice.delta?.function_call) {
    appendFunctionCall(streamingChoice, choice.delta.function_call);
  }
  if (choice.delta?.tool_calls) {
    appendToolCalls(streamingChoice, choice.delta.tool_calls);
  }
  if (choice.finish_reason != null) {
    streamingChoice.finishReason = appendText('', choice.finish_reason);
  }
}

function processOpenAiStreamingChunk(
  state: OpenAiStreamingState,
  data: string,
  errorEvent = false,
): boolean {
  if (data === '[DONE]' && !errorEvent) {
    state.completed = true;
    return true;
  }

  try {
    if (++state.events > 250_000) {
      throw new Error('Too many streaming events');
    }
    const chunk = JSON.parse(data) as {
      choices?: Array<Parameters<typeof appendStreamingChoice>[1]>;
      usage?: OpenAiStreamingUsage;
      service_tier?: string | null;
      error?: unknown;
    };
    if (!chunk || typeof chunk !== 'object' || Array.isArray(chunk)) {
      throw new Error('Invalid streaming chunk');
    }
    const error = errorEvent ? (chunk.error ?? chunk) : chunk.error;
    if (error != null) {
      state.error = normalizeStreamingError(error);
    }
    if (chunk.choices !== undefined && !Array.isArray(chunk.choices)) {
      throw new Error('Invalid streaming choices');
    }
    for (const choice of chunk.choices ?? []) {
      appendStreamingChoice(state, choice);
    }
    if (chunk.usage != null) {
      validateUsage(chunk.usage);
      state.usage = chunk.usage;
    }
    if (chunk.service_tier != null && typeof chunk.service_tier !== 'string') {
      throw new Error('Invalid service tier');
    }
    const { choices: _choices, usage: _usage, error: _error, ...metadata } = chunk;
    Object.assign(state.response, metadata);
    if (state.error != null || chunk.choices?.some((choice) => choice?.error != null)) {
      return true;
    }
  } catch {
    state.malformed = true;
    return true;
  }

  return false;
}

function processOpenAiSseEvent(state: OpenAiStreamingState, event: string): boolean {
  const lines = event.split(/\r\n|\r|\n/);
  let errorEvent = false;
  for (const line of lines) {
    if (line.startsWith('event:')) {
      errorEvent = line.slice(6).trim() === 'error';
    }
  }
  const dataLines = lines.map(getSseData).filter((data): data is string => data !== undefined);
  if (dataLines.length === 0) {
    return false;
  }

  if (dataLines.length === 1) {
    return processOpenAiStreamingChunk(state, dataLines[0], errorEvent);
  }
  const joinedData = dataLines.join('\n');
  try {
    if (joinedData !== '[DONE]') {
      JSON.parse(joinedData);
    }
    return processOpenAiStreamingChunk(state, joinedData, errorEvent);
  } catch {
    // Some proxies emit one JSON chunk per line and omit the event separator.
    return dataLines.some((data) => processOpenAiStreamingChunk(state, data, errorEvent));
  }
}

export class OpenAiChatStreamError extends Error {
  constructor(
    message: string,
    readonly response: Partial<OpenAI.ChatCompletion>,
  ) {
    super(message);
  }
}

// Scan only new text plus a possible line ending from the preceding read.
// Joining the entire unfinished event on every read makes small chunks quadratic.
function createEventReader(state: OpenAiStreamingState) {
  const parts: string[] = [];
  let eventBytes = 0;
  let carry = '';
  let endedWithCr = false;

  function append(part: string) {
    if (!part) {
      return;
    }
    eventBytes += Buffer.byteLength(part);
    if (eventBytes > 1024 * 1024) {
      throw new Error('Streaming event exceeds the 1 MiB limit');
    }
    parts.push(part);
  }

  return (chunk: string, final: boolean) => {
    if (!chunk && !final) {
      return false;
    }
    // A separator ending in CR may be followed by LF in the next read.
    const text = carry + (endedWithCr && chunk.startsWith('\n') ? chunk.slice(1) : chunk);
    const separator = /(?:\r\n|\r(?!\n)|\n){2}/g;
    let start = 0;
    let match: RegExpExecArray | null;
    while ((match = separator.exec(text))) {
      append(text.slice(start, match.index));
      if (processOpenAiSseEvent(state, parts.join(''))) {
        return true;
      }
      parts.length = 0;
      eventBytes = 0;
      start = separator.lastIndex;
    }
    endedWithCr = start === text.length && text.endsWith('\r');
    const rest = text.slice(start);
    carry = final ? '' : (/\r\n$|[\r\n]$/.exec(rest)?.[0] ?? '');
    append(rest.slice(0, rest.length - carry.length));
    return final && parts.length > 0 && processOpenAiSseEvent(state, parts.join(''));
  };
}

export async function readOpenAiChatStream(response: Response): Promise<OpenAI.ChatCompletion> {
  if (!response.body) {
    throw new Error('No response body for streaming request');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const state: OpenAiStreamingState = {
    choices: new Map(),
    completed: false,
    malformed: false,
    response: Object.create(null),
    events: 0,
  };
  const readEvents = createEventReader(state);
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        readEvents(decoder.decode(), true);
        break;
      }
      bytes += value.byteLength;
      if (bytes > 32 * 1024 * 1024) {
        throw new Error('Streaming response exceeds the 32 MiB limit');
      }
      if (readEvents(decoder.decode(value, { stream: true }), false)) {
        break;
      }
    }
    const error = getOpenAiStreamingValidationError(state);
    if (error) {
      // Never return a partial completion, but keep a final usage report for billing.
      const { created, service_tier } = state.response;
      throw new OpenAiChatStreamError(error, {
        usage: state.usage,
        created,
        service_tier,
      } as Partial<OpenAI.ChatCompletion>);
    }
    return {
      ...state.response,
      ...(state.error != null && { error: state.error }),
      usage: state.usage,
      choices: [...state.choices.values()]
        .sort((a, b) => a.index - b.index)
        .map((choice) => ({
          index: choice.index,
          finish_reason: choice.error == null ? choice.finishReason : 'error',
          ...(choice.error != null && { error: choice.error }),
          ...(choice.logProbs.length && {
            logprobs: { content: choice.logProbs.map((logprob) => ({ logprob })) },
          }),
          message: {
            role: 'assistant',
            content: choice.content,
            ...(choice.annotations.length && { annotations: choice.annotations }),
            ...(choice.refusal && { refusal: choice.refusal }),
            ...(choice.reasoning && { reasoning: choice.reasoning }),
            ...(choice.reasoningContent && { reasoning_content: choice.reasoningContent }),
            ...(choice.functionCall && { function_call: choice.functionCall }),
            ...(choice.toolCalls.size && { tool_calls: getOpenAiStreamingToolCalls(choice) }),
          },
        })),
    } as OpenAI.ChatCompletion;
  } finally {
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function getOpenAiStreamingValidationError(state: OpenAiStreamingState): string | undefined {
  if (state.malformed) {
    return 'API returned malformed SSE data during streaming request';
  }
  if (state.error != null || state.choices.get(0)?.error != null) {
    return undefined;
  }
  if (!state.completed) {
    return 'Streaming response ended before the [DONE] completion marker was received';
  }
  if (!state.choices.has(0)) {
    return 'Streaming response did not include a primary choice';
  }
  if ([...state.choices.values()].some((choice) => choice.finishReason === 'error')) {
    return 'API returned a streaming completion error';
  }
  if ([...state.choices.values()].some((choice) => !choice.finishReason)) {
    return 'Streaming response ended before every choice finished';
  }
  for (const choice of state.choices.values()) {
    const fn = choice.functionCall;
    if (fn && (!fn.name.trim() || !fn.arguments.trim())) {
      return 'Streaming response contains an incomplete function call';
    }
    for (const tool of choice.toolCalls.values()) {
      if (!tool.id.trim() || !tool.function.name.trim() || !tool.function.arguments.trim()) {
        return 'Streaming response contains an incomplete tool call';
      }
    }
  }
  return undefined;
}

function getOpenAiStreamingToolCalls(choice: OpenAiStreamingChoice): OpenAiStreamingToolCall[] {
  return Array.from(choice.toolCalls.entries())
    .sort(([left], [right]) => left - right)
    .map(([, toolCall]) => toolCall);
}
