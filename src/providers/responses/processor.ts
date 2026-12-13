import logger from '../../logger';
import { getFinishFields } from '../finishReason';
import { formatOpenAiError, getOpenAICompletionTokenDetails } from '../openai/util';
import { isRootFinalAnswer } from './stream';
import type { ChatCompletionMessageToolCall } from 'openai/resources/chat/completions';

import type { ProviderResponse, TokenUsage } from '../../types/index';
import type {
  ProcessedOutput,
  ProcessorConfig,
  ProcessorContext,
  ResponseOutputItem,
  ResponseProcessingOptions,
} from './types';

interface ProcessedItem {
  content?: string;
  isRefusal?: boolean;
  annotations?: any[];
  hasCallbackOutput?: boolean;
}

// Keep possible JSON and legacy letter grades, even when the assistant omits its phase.
// Only the matcher can decide whether these conflict with a callback result.
const GRADE_MARKER = /\{|\b[a-e]\)/i;

// Evaluations written for Chat inspect the nested payload and replay the
// call ID as tool_call_id on the next turn.
function asChatToolCall(item: ResponseOutputItem): ChatCompletionMessageToolCall | undefined {
  if (item.type === 'function_call') {
    return {
      id: item.call_id,
      type: 'function',
      function: { name: item.name, arguments: item.arguments },
    };
  }
  if (item.type === 'custom_tool_call') {
    return {
      id: item.call_id,
      type: 'custom',
      custom: { name: item.name, input: item.input },
    };
  }
  return undefined;
}

/**
 * Extract user-facing metadata from response data.
 * Only includes fields that are useful for users viewing eval results.
 */
function extractMetadata(data: any, processedOutput?: ProcessedOutput): Record<string, any> {
  const metadata: Record<string, any> = {};

  // Response ID - for linking to OpenAI dashboard
  if (typeof data.id === 'string' && data.id) {
    metadata.responseId = data.id;
  }

  // Actual model used - may differ from requested (e.g., gpt-5 -> gpt-5-2025-08-07)
  if (typeof data.model === 'string' && data.model) {
    metadata.model = data.model;
  }

  if (typeof data.status === 'string' && data.status) {
    metadata.responseStatus = data.status;
  }
  if (typeof data.incomplete_details?.reason === 'string' && data.incomplete_details.reason) {
    metadata.incompleteReason = data.incomplete_details.reason;
  }

  // Deep research annotations (citations)
  const annotations = processedOutput?.annotations;
  if (Array.isArray(annotations) && annotations.length > 0) {
    metadata.annotations = annotations;
  }

  return metadata;
}

/**
 * Extract token usage from response data, handling both OpenAI Chat Completions format
 * (prompt_tokens, completion_tokens) and Azure Responses format (input_tokens, output_tokens)
 */
export function getResponsesTokenUsage(data: any, cached: boolean): Partial<TokenUsage> {
  if (data.usage) {
    if (cached) {
      const totalTokens =
        data.usage.total_tokens || (data.usage.input_tokens || 0) + (data.usage.output_tokens || 0);
      return { cached: totalTokens, total: totalTokens, numRequests: 1 };
    } else {
      const promptTokens = data.usage.prompt_tokens || data.usage.input_tokens || 0;
      const completionTokens = data.usage.completion_tokens || data.usage.output_tokens || 0;
      const totalTokens = data.usage.total_tokens || promptTokens + completionTokens;
      const completionDetails = getOpenAICompletionTokenDetails(data.usage);

      return {
        total: totalTokens,
        prompt: promptTokens,
        completion: completionTokens,
        numRequests: 1,
        ...(completionDetails ? { completionDetails } : {}),
      };
    }
  }

  return {};
}

/**
 * Shared response processor for OpenAI and Azure Responses APIs.
 * Handles all response types with identical logic to ensure feature parity.
 */
export class ResponsesProcessor {
  constructor(private config: ProcessorConfig) {}

  async processResponseOutput(
    data: any,
    requestConfig: any,
    cached: boolean,
    options: ResponseProcessingOptions = {},
  ): Promise<ProviderResponse> {
    // Log response metadata for debugging
    logger.debug(`Processing ${this.config.providerType} responses output`, {
      responseId: data.id,
      model: data.model,
    });

    if (data.error) {
      return {
        error: formatOpenAiError(data),
      };
    }

    // Keep usable partial output while exposing why generation stopped.
    const reason = data.status === 'incomplete' ? data.incomplete_details?.reason : undefined;
    let { finishReason } = getFinishFields(reason);

    try {
      const context: ProcessorContext = {
        config: requestConfig,
        cached,
        data,
        ...options,
      };

      const filtered = options.preserveChatDefaults && finishReason === 'content_filter';
      const processedOutput: ProcessedOutput =
        filtered && !data.output?.length
          ? { result: '', refusal: '', isRefusal: true }
          : await this.processOutput(data.output, context);
      const { toolCalls } = processedOutput;
      if (options.preserveChatDefaults && data.status === 'completed') {
        finishReason = toolCalls?.length ? 'tool_calls' : 'stop';
      }
      const cost = this.config.costCalculator(
        this.config.modelName,
        data.usage,
        requestConfig,
        data,
      );

      const flagged = processedOutput.isRefusal || Boolean(filtered);
      const result: ProviderResponse = {
        ...(options.preserveChatDefaults && { guardrails: { flagged } }),
        tokenUsage: getResponsesTokenUsage(data, cached),
        cached,
        ...(cost === undefined ? {} : { cost }),
        raw: data,
        metadata: extractMetadata(data, processedOutput),
        ...(finishReason && { finishReason }),
      };

      if (flagged) {
        const output = filtered
          ? processedOutput.refusal || processedOutput.result || 'Content filtered by provider'
          : processedOutput.refusal;
        return { ...result, output, isRefusal: true };
      }

      let finalOutput: string | any = processedOutput.result;
      if (toolCalls?.length) {
        finalOutput = processedOutput.result
          ? { role: 'assistant', content: processedOutput.result, tool_calls: toolCalls }
          : toolCalls;
      }

      // Handle JSON schema parsing
      if (
        requestConfig.response_format?.type === 'json_schema' &&
        typeof finalOutput === 'string'
      ) {
        try {
          finalOutput = JSON.parse(finalOutput);
        } catch (error) {
          logger.error(`Failed to parse JSON output: ${error}`);
        }
      }

      result.output = finalOutput;
      if (options.emptyLengthError) {
        Object.assign(
          result,
          getFinishFields(reason, options.emptyLengthError, processedOutput.result),
        );
      }

      // Add annotations if present (for deep research citations)
      // This maintains backwards compatibility for code reading result.raw.annotations
      if (processedOutput.annotations && processedOutput.annotations.length > 0) {
        result.raw = { ...data, annotations: processedOutput.annotations };
      }

      return result;
    } catch (err) {
      return {
        error: `Error parsing response: ${String(err)}\nResponse: ${JSON.stringify(data)}`,
        ...(data.status === 'incomplete' && {
          tokenUsage: getResponsesTokenUsage(data, cached),
          cached,
          raw: data,
          metadata: extractMetadata(data),
          ...getFinishFields(
            reason,
            Array.isArray(data.output) && !data.output.length
              ? options.emptyLengthError
              : undefined,
          ),
        }),
      };
    }
  }

  private async processOutput(output: any, context: ProcessorContext): Promise<ProcessedOutput> {
    // Log the structure for debugging deep research responses
    if (this.config.modelName.includes('deep-research')) {
      logger.debug(`Deep research response structure: ${JSON.stringify(context.data, null, 2)}`);
    }

    if (!output || !Array.isArray(output) || output.length === 0) {
      throw new Error('Invalid response format: Missing output array');
    }

    const chunks: string[] = [];
    let retainedChunks = 0;
    const pendingToolOutputs: string[] = [];
    const toolCalls: ChatCompletionMessageToolCall[] = [];
    let refusal = '';
    let isRefusal = false;
    const annotations: any[] = [];

    // Process all output items
    for (const item of output) {
      if (!item || typeof item !== 'object') {
        logger.warn(`Skipping invalid output item: ${JSON.stringify(item)}`);
        continue;
      }

      // Hosted tools and reasoning can quote the answer being graded. Keep them in raw.
      if (
        context.isGrading &&
        item.type !== 'function_call' &&
        (item.type !== 'message' || item.phase === 'commentary')
      ) {
        continue;
      }

      // Chat consumers grade assistant output. Hosted activity stays in raw.
      if (
        context.preserveChatDefaults &&
        !context.isGrading &&
        !context.multiAgent &&
        item.type !== 'message' &&
        item.type !== 'reasoning'
      ) {
        const call = asChatToolCall(item);
        if (call) {
          toolCalls.push(call);
        }
        continue;
      }

      const processed = await this.processOutputItem(item, context);
      // A turn can pause for tools before the root produces a final answer.
      if (context.multiAgent && !isRootFinalAnswer(item)) {
        if (item.type === 'function_call' && processed.content) {
          pendingToolOutputs.push(processed.content);
        }
        continue;
      }

      if (processed.isRefusal) {
        refusal = processed.content || '';
        isRefusal = true;
      } else if (processed.content) {
        // A successful grading callback supersedes progress, never other callbacks or final answers.
        if (processed.hasCallbackOutput) {
          chunks.length = retainedChunks;
        }
        chunks.push(processed.content);
        if (
          context.isGrading &&
          (processed.hasCallbackOutput ||
            item.phase === 'final_answer' ||
            GRADE_MARKER.test(processed.content))
        ) {
          retainedChunks = chunks.length;
        }
      }

      // Collect annotations
      if (processed.annotations) {
        annotations.push(...processed.annotations);
      }
    }

    return {
      result: (chunks.length ? chunks : pendingToolOutputs).join('\n'),
      toolCalls,
      refusal,
      isRefusal,
      annotations: annotations.length > 0 ? annotations : undefined,
    };
  }

  private async processOutputItem(
    item: ResponseOutputItem,
    context: ProcessorContext,
  ): Promise<ProcessedItem> {
    switch (item.type) {
      case 'function_call':
        return await this.processFunctionCall(item, context);

      case 'message':
        return await this.processMessage(item, context);

      case 'tool_result':
        return Promise.resolve({
          content: JSON.stringify(item),
        });

      case 'reasoning': {
        if (context.suppressReasoningOutput) {
          return Promise.resolve({});
        }

        if (!item.summary || !item.summary.length) {
          return Promise.resolve({});
        }

        const reasoningText = `Reasoning: ${item.summary.map((s: { text: string }) => s.text).join('\n')}`;
        return Promise.resolve({ content: reasoningText });
      }

      case 'web_search_call': {
        if (context.suppressWebSearchOutput) {
          return {};
        }
        let content = '';
        const action = item.action;

        if (action) {
          if (action.type === 'search') {
            content = `Web Search: "${action.query}"`;
          } else if (action.type === 'open_page') {
            content = `Opening page: ${action.url}`;
          } else if (action.type === 'find_in_page') {
            content = `Finding in page: "${action.query}"`;
          } else {
            content = `Web action: ${action.type}`;
          }
        } else {
          content = `Web Search Call (status: ${item.status || 'unknown'})`;
        }

        if (item.status === 'failed' && item.error) {
          content += ` (Error: ${item.error})`;
        }

        return Promise.resolve({ content });
      }

      case 'code_interpreter_call': {
        let content = `Code Interpreter: ${item.code || 'Running code...'}`;

        if (item.status === 'failed' && item.error) {
          content += ` (Error: ${item.error})`;
        }

        return Promise.resolve({ content });
      }

      case 'mcp_list_tools': {
        const content = `MCP Tools from ${item.server_label}: ${JSON.stringify(item.tools, null, 2)}`;
        return Promise.resolve({ content });
      }

      case 'mcp_call': {
        let content: string;

        if (item.error) {
          content = `MCP Tool Error (${item.name}): ${item.error}`;
        } else {
          content = `MCP Tool Result (${item.name}): ${item.output}`;
        }

        return Promise.resolve({ content });
      }

      case 'mcp_approval_request': {
        const content = `MCP Approval Required for ${item.server_label}.${item.name}: ${item.arguments}`;
        return Promise.resolve({ content });
      }

      default:
        logger.debug(`Unknown output item type: ${item.type}`);
        return {};
    }
  }

  private async processFunctionCall(
    item: any,
    context: ProcessorContext,
    status = item.status ?? context.data.status,
  ): Promise<ProcessedItem> {
    if (status === 'incomplete' || status === 'in_progress') {
      return context.isGrading ? {} : { content: JSON.stringify(item) };
    }

    let functionResult: string;

    // Check if this is a meaningful function call or just a status update
    if (
      item.arguments === '{}' &&
      item.status === 'completed' &&
      !(context.multiAgent && item.call_id)
    ) {
      if (context.isGrading) {
        return {};
      }
      // This appears to be a status update with no meaningful arguments
      // This often happens when using Chat API tool format with Responses API
      // In this case, return the function call info instead of trying to execute with empty args
      functionResult = JSON.stringify({
        type: 'function_call',
        name: item.name,
        status: 'no_arguments_provided',
        note: 'Function called but no arguments were extracted. Consider using the correct Responses API tool format.',
      });
    } else if (context.isGrading) {
      // The regular fallback echoes the original call. Never grade an unhandled or failed call.
      const callbacks = context.config.functionToolCallbacks;
      if (
        (status && status !== 'completed') ||
        typeof item.name !== 'string' ||
        !item.name ||
        !callbacks ||
        !Object.prototype.hasOwnProperty.call(callbacks, item.name) ||
        !callbacks[item.name]
      ) {
        return {};
      }
      const result = await this.config.functionCallbackHandler.processCall(item, callbacks);
      return result.isError ? {} : { content: result.output, hasCallbackOutput: true };
    } else {
      // Normal function call with arguments - execute the callback
      functionResult = await this.config.functionCallbackHandler.processCalls(
        item,
        context.config.functionToolCallbacks,
      );
    }

    return { content: functionResult };
  }

  private async processMessage(item: any, context: ProcessorContext): Promise<ProcessedItem> {
    if (item.role !== 'assistant') {
      return {};
    }

    let content = '';
    const callbackOutputs: string[] = [];
    let isRefusal = false;
    let refusal = '';
    const annotations: any[] = [];

    for (const contentItem of item.content ?? []) {
      if (!contentItem || typeof contentItem !== 'object') {
        logger.warn(`Skipping invalid content item: ${JSON.stringify(contentItem)}`);
        continue;
      }

      if (contentItem.type === 'output_text') {
        content += contentItem.text;
        // Preserve annotations for deep research citations
        if (Array.isArray(contentItem.annotations) && contentItem.annotations.length > 0) {
          annotations.push(...contentItem.annotations);
        }
      } else if (contentItem.type === 'tool_use' || contentItem.type === 'function_call') {
        const status = contentItem.status ?? item.status ?? context.data.status;
        if (context.isGrading) {
          const result = await this.processFunctionCall(contentItem, context, status);
          if (result.content && !context.multiAgent) {
            if (GRADE_MARKER.test(content)) {
              callbackOutputs.push(content);
            }
            content = '';
            callbackOutputs.push(result.content);
          }
          continue;
        }
        const incomplete = ['incomplete', 'in_progress'].includes(status);
        const toolOutput = incomplete
          ? content + JSON.stringify(contentItem)
          : await this.config.functionCallbackHandler.processCalls(
              contentItem,
              context.config.functionToolCallbacks,
            );
        if (!context.multiAgent) {
          content = toolOutput;
        }
      } else if (contentItem.type === 'refusal') {
        refusal = contentItem.refusal;
        isRefusal = true;
      }
    }

    if (!item.content && item.refusal) {
      refusal = item.refusal;
      isRefusal = true;
    }

    return {
      content: isRefusal ? refusal : [...callbackOutputs, content].filter(Boolean).join('\n'),
      hasCallbackOutput: callbackOutputs.length > 0,
      isRefusal,
      annotations: annotations.length > 0 ? annotations : undefined,
    };
  }
}
