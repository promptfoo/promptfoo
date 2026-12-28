/**
 * AWS Bedrock Converse API Provider
 *
 * This provider implements the AWS Bedrock Converse API, which provides a unified
 * interface for all Bedrock models. It supports:
 * - Extended thinking (reasoning/ultrathink) for Claude models
 * - Tool calling with standardized format
 * - Streaming responses via ConverseStream
 * - Performance configuration (latency optimization, service tiers)
 * - Guardrails integration
 * - Cache token tracking
 */

import { getCache, isCacheEnabled } from '../../cache';
import { getEnvFloat, getEnvInt, getEnvString } from '../../envars';
import logger from '../../logger';
import telemetry from '../../telemetry';
import {
  type GenAISpanContext,
  type GenAISpanResult,
  withGenAISpan,
} from '../../tracing/genaiTracer';
import { maybeLoadToolsFromExternalFile } from '../../util/index';
import {
  getClaudeModelWarningName,
  isAlwaysOnAdaptiveThinkingClaudeModel,
  isClaudeThinkingEnabled,
  isForcedToolChoiceUnsupportedClaudeModel,
  isSamplingParamsDeprecatedClaudeModel,
  normalizeClaudeThinkingConfig,
  resolveClaudeSamplingParams,
} from '../anthropic/util';
import { getFinishFields } from '../finishReason';
import {
  executeProviderFunctionCallback,
  loadProviderCallbackFromFileUrl,
} from '../functionCallbackUtils';
import { MCPClient } from '../mcp/client';
import { getMcpErrorMessage, isMcpErrorResult, normalizeMcpToolContent } from '../mcp/util';
import { providerRegistry } from '../providerRegistry';
import {
  isOpenAIToolChoice,
  type OpenAIToolChoice,
  openaiToolChoiceToBedrock,
  shouldBustProviderCache,
} from '../shared';
import {
  AwsBedrockGenericProvider,
  type BedrockOptions,
  createBedrockCacheKeyHash,
  missingGuardrailResult,
} from './base';
import { prepareClientForCache } from './cacheIdentity';
import {
  applyNovaConverseReasoning,
  type NovaReasoningConfig,
  resolveNovaConverseReasoning,
} from './novaReasoning';
import {
  calculateBedrockCost,
  getBedrockRuntimeBillingRegion,
  isBedrockGrokRuntimeProfile,
} from './pricing';
import { isBedrockErgoModel } from './routing';
import { getErgoFinishFields, omitErgoUnsupportedFields } from './util';
import type {
  ContentBlock,
  ConverseCommandInput,
  ConverseCommandOutput,
  GuardrailConfiguration,
  GuardrailTrace,
  InferenceConfiguration,
  Message,
  PerformanceConfiguration,
  ServiceTier,
  SystemContentBlock,
  Tool,
  ToolChoice,
  ToolConfiguration,
} from '@aws-sdk/client-bedrock-runtime';
import type { DocumentType } from '@smithy/types';

import type { BedrockConverseConfigInput } from '../../contracts/providerConfig/bedrock';
import type { EnvOverrides } from '../../types/env';
import type { ApiProvider, CallApiContextParams, ProviderResponse } from '../../types/providers';
import type { TokenUsage, VarValue } from '../../types/shared';
import type { ClaudeEffort, ClaudeThinkingConfig } from '../anthropic/types';
import type { MCPConfig, MCPTool, McpToolCallEntry } from '../mcp/types';

function getOneHourCacheWriteTokens(
  cacheDetails?: ReadonlyArray<{ ttl?: string; inputTokens?: number }>,
): number {
  return (
    cacheDetails?.reduce(
      (total, detail) => total + (detail.ttl === '1h' ? (detail.inputTokens ?? 0) : 0),
      0,
    ) ?? 0
  );
}

/**
 * Configuration options for the Bedrock Converse API provider
 * Extends base BedrockOptions with Converse-specific parameters
 */
export interface BedrockConverseOptions
  extends BedrockOptions,
    Pick<
      BedrockConverseConfigInput,
      | 'maxTokens'
      | 'max_tokens'
      | 'temperature'
      | 'topP'
      | 'top_p'
      | 'stopSequences'
      | 'stop'
      | 'inferenceModelType'
      | 'reasoning_effort'
    > {
  // Inference configuration (standard Converse API params)

  // Shared with the Anthropic Messages and Bedrock InvokeModel providers.
  thinking?: ClaudeThinkingConfig;

  // Reasoning configuration (Amazon Nova 2 models)
  reasoningConfig?: NovaReasoningConfig;

  // Performance configuration
  performanceConfig?: {
    latency: 'standard' | 'optimized';
  };
  serviceTier?: {
    type: 'priority' | 'default' | 'flex' | 'reserved';
  };

  // Tool configuration
  tools?: BedrockConverseToolConfig[];
  toolChoice?: 'auto' | 'any' | { tool: { name: string } };
  mcp?: MCPConfig;
  tool_choice?: OpenAIToolChoice | 'any' | { tool: { name: string } };

  // Function tool callbacks for executing tools locally
  // Keys are function names, values are file:// references or inline function strings
  functionToolCallbacks?: Record<string, string | Function>;

  // Additional model-specific parameters
  additionalModelRequestFields?: Record<string, unknown>;
  additionalModelResponseFieldPaths?: string[];

  // Streaming
  streaming?: boolean;
}

/**
 * Tool configuration for Converse API
 */
export interface BedrockConverseToolConfig {
  toolSpec?: {
    name: string;
    description?: string;
    inputSchema?: {
      json: DocumentType;
    };
    strict?: boolean;
  };
  // Support for OpenAI-compatible format
  type?: 'function';
  function?: {
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
    strict?: boolean;
  };
  // Support for Anthropic and shorthand formats
  name?: string;
  description?: string;
  input_schema?: Record<string, unknown>;
  parameters?: Record<string, unknown>;
}

// File and prompt tools can reach the converter without portable config validation.
function converseToolInput(schema: Record<string, unknown> = {}): DocumentType {
  if (schema && typeof schema === 'object' && !Array.isArray(schema)) {
    if (schema.type === 'object') {
      return schema as DocumentType;
    }
    if (Object.keys(schema).length === 0) {
      return { type: 'object', properties: {} };
    }
  }
  throw new Error('Bedrock Converse tool input schemas must declare type: object');
}

/**
 * Convert various tool formats to Converse API format.
 * Supports OpenAI, Anthropic, and native Bedrock formats.
 */
function convertToolsToConverseFormat(tools: BedrockConverseToolConfig[]): Tool[] {
  return tools.map((tool): Tool => {
    // Already in Converse format - cast to expected type
    if (tool.toolSpec) {
      return { toolSpec: tool.toolSpec } as Tool;
    }

    // OpenAI-compatible format
    if (tool.type === 'function' && tool.function) {
      return {
        toolSpec: {
          name: tool.function.name,
          ...(tool.function.description ? { description: tool.function.description } : {}),
          ...(tool.function.strict === undefined ? {} : { strict: tool.function.strict }),
          inputSchema: { json: converseToolInput(tool.function.parameters) },
        },
      };
    }

    // Anthropic input_schema takes precedence over shorthand parameters.
    if (tool.name) {
      const schema = 'input_schema' in tool ? tool.input_schema : tool.parameters;
      return {
        toolSpec: {
          name: tool.name,
          description: tool.description,
          inputSchema: { json: converseToolInput(schema) },
        },
      };
    }

    throw new Error(`Invalid tool configuration: ${JSON.stringify(tool)}`);
  });
}

function transformMCPToolsToBedrockConverse(tools: MCPTool[]): BedrockConverseToolConfig[] {
  // Bedrock rejects duplicate tool names with ValidationException. When two
  // configured MCP servers expose a tool with the same name, keep only the
  // first occurrence and warn about the collision so the user can rename one.
  const seen = new Set<string>();
  const result: BedrockConverseToolConfig[] = [];
  for (const tool of tools) {
    if (seen.has(tool.name)) {
      logger.warn(
        `[Bedrock Converse] Duplicate MCP tool name '${tool.name}' detected; using the first server's definition.`,
      );
      continue;
    }
    seen.add(tool.name);
    const { $schema: _$schema, ...cleanSchema } = tool.inputSchema || {};
    result.push({
      toolSpec: {
        name: tool.name,
        ...(tool.description?.trim() ? { description: tool.description } : {}),
        inputSchema: {
          json: {
            type: 'object',
            ...cleanSchema,
          } as DocumentType,
        },
      },
    });
  }
  return result;
}

/**
 * Extract a printable message from an unknown thrown value without losing
 * non-`Error` payloads to `[object Object]`.
 */
function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Coerces a tool_use input value into a plain object suitable for `MCPClient.callTool`.
 * Total: never throws. Malformed JSON strings yield `{}` so an MCP call still happens with
 * empty args rather than crashing the whole eval row.
 */
function parseToolInput(input: unknown): Record<string, unknown> {
  if (typeof input === 'string') {
    if (!input) {
      return {};
    }
    try {
      const parsed = JSON.parse(input);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch (err) {
      logger.warn(`[Bedrock Converse] Failed to parse tool_use input as JSON: ${err}`);
      return {};
    }
  }
  return input && typeof input === 'object' && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : {};
}

/**
 * True when an MCP server config has at least one transport (command+args, path, or url).
 * Empty strings count as unset.
 */
function isMCPServerConfigured(
  server: { command?: string; path?: string; url?: string } | undefined,
): boolean {
  if (!server) {
    return false;
  }
  return Boolean(server.command || server.path || server.url);
}

function hasUsableMCPServer(mcp: MCPConfig | undefined): boolean {
  if (!mcp) {
    return false;
  }
  if (mcp.server && isMCPServerConfigured(mcp.server)) {
    return true;
  }
  return Boolean(mcp.servers?.some(isMCPServerConfigured));
}

function converseError(err: unknown) {
  const errorMessage = (err as Error | undefined)?.message || String(err);
  logger.error('Bedrock Converse API error', { error: errorMessage });

  // Provide helpful error messages for common issues
  if (errorMessage.includes('ValidationException')) {
    return {
      error: `Bedrock Converse API validation error: ${errorMessage}. Check that your model supports the Converse API and all parameters are valid.`,
    };
  }
  if (errorMessage.includes('AccessDeniedException')) {
    return {
      error: `Bedrock access denied: ${errorMessage}. Ensure you have bedrock:InvokeModel permission and model access is enabled.`,
    };
  }

  return {
    error: `Bedrock Converse API error: ${errorMessage}`,
  };
}

function joinMcpErrors(errors: string[]): string | undefined {
  return errors.length > 0 ? errors.join('; ') : undefined;
}

function formatMcpToolResult(name: string, content: unknown): string {
  const normalizedContent = normalizeMcpToolContent(content, (part) => {
    logger.debug('[Bedrock Converse] Unknown MCP content shape, serializing as JSON', {
      keys: Object.keys(part),
    });
  });
  return `MCP Tool Result (${name}): ${normalizedContent}`;
}

function formatMcpToolError(name: string, message: string): string {
  return `MCP Tool Error (${name}): ${message}`;
}

// Execution status is sufficient for assertions; do not retain private tool payloads.
type McpToolCallStatus = Pick<McpToolCallEntry, 'name' | 'is_error'> & { output: null };

interface StreamingToolUseBlock {
  toolUseId?: string;
  name?: string;
  input: string;
}

/**
 * Parses streaming tool_use input that arrived as concatenated JSON deltas.
 * Always returns a plain object (the only shape `MCPClient.callTool` accepts);
 * `failed` is `true` when the raw text was non-empty but not valid JSON, so
 * callers can surface the parse error rather than silently calling MCP with
 * `{}`.
 */
function parseStreamingToolInput(raw: string): {
  value: Record<string, unknown>;
  failed: boolean;
} {
  if (!raw) {
    return { value: {}, failed: false };
  }
  try {
    return { value: parseToolInput(JSON.parse(raw)), failed: false };
  } catch (err) {
    logger.warn(
      `[Bedrock Converse] Streaming tool_use input was not valid JSON: ${errorMessage(err)}`,
    );
    // Don't pass the broken string downstream; tracking the parse failure
    // here lets us surface it as an error on the response.
    return { value: {}, failed: true };
  }
}

/**
 * Convert tool choice to Converse API format.
 * Supports OpenAI tool choice format and native Bedrock format.
 */
function isNamedConverseToolChoice(toolChoice: unknown): toolChoice is { tool: { name: string } } {
  if (!toolChoice || typeof toolChoice !== 'object' || !('tool' in toolChoice)) {
    return false;
  }

  const tool = (toolChoice as { tool?: unknown }).tool;
  return Boolean(
    tool && typeof tool === 'object' && typeof (tool as { name?: unknown }).name === 'string',
  );
}

function convertToolChoiceToConverseFormat(toolChoice: unknown): ToolChoice | undefined {
  // Handle OpenAI tool choice format (strings 'auto'/'none'/'required' and object form)
  if (isOpenAIToolChoice(toolChoice)) {
    return openaiToolChoiceToBedrock(toolChoice);
  }

  // Handle native Bedrock format
  if (toolChoice === 'any') {
    return { any: {} };
  }
  if (isNamedConverseToolChoice(toolChoice)) {
    return { tool: { name: toolChoice.tool.name } };
  }
  return { auto: {} };
}

function isDisabledToolChoice(toolChoice: unknown): boolean {
  return toolChoice === 'none';
}

/**
 * Parse prompt into Converse API message format
 */
export function parseConverseMessages(prompt: string): {
  messages: Message[];
  system?: SystemContentBlock[];
} {
  // Try to parse as JSON first
  try {
    const parsed = JSON.parse(prompt);
    if (Array.isArray(parsed)) {
      const systemMessages: SystemContentBlock[] = [];
      const messages: Message[] = [];

      for (const msg of parsed) {
        if (msg.role === 'system') {
          // System messages go to the system field
          const content =
            typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content);
          systemMessages.push({ text: content });
        } else if (msg.role === 'user' || msg.role === 'assistant') {
          // Convert content to ContentBlock format
          const contentBlocks: ContentBlock[] = [];

          if (typeof msg.content === 'string') {
            contentBlocks.push({ text: msg.content });
          } else if (Array.isArray(msg.content)) {
            for (const block of msg.content) {
              if (typeof block === 'string') {
                contentBlocks.push({ text: block });
              } else if (block.type === 'text') {
                contentBlocks.push({ text: block.text });
              } else if (block.type === 'image' || block.image) {
                // Handle image content - multiple formats supported
                const imageData = block.image || block;
                let bytes: Buffer | undefined;
                let format: string = 'png';

                // Determine format from various sources
                if (imageData.format) {
                  format = imageData.format;
                } else if (imageData.source?.media_type) {
                  format = imageData.source.media_type.split('/')[1] || 'png';
                }

                // Get bytes from various sources
                if (imageData.source?.bytes) {
                  const rawBytes = imageData.source.bytes;
                  if (typeof rawBytes === 'string') {
                    // Check for data URL format: data:image/jpeg;base64,...
                    if (rawBytes.startsWith('data:')) {
                      const matches = rawBytes.match(/^data:image\/([^;]+);base64,(.+)$/);
                      if (matches) {
                        format = matches[1] === 'jpg' ? 'jpeg' : matches[1];
                        bytes = Buffer.from(matches[2], 'base64');
                      }
                    } else {
                      // Assume raw base64 string
                      bytes = Buffer.from(rawBytes, 'base64');
                    }
                  } else if (Buffer.isBuffer(rawBytes)) {
                    bytes = rawBytes;
                  }
                } else if (imageData.source?.data) {
                  // Anthropic format: {source: {type: 'base64', media_type: '...', data: '...'}}
                  bytes = Buffer.from(imageData.source.data, 'base64');
                }

                if (bytes) {
                  // Normalize format names for Converse API
                  if (format === 'jpg') {
                    format = 'jpeg';
                  }
                  contentBlocks.push({
                    image: {
                      format: format as 'png' | 'jpeg' | 'gif' | 'webp',
                      source: { bytes },
                    },
                  });
                } else {
                  logger.warn('Could not parse image content block', { block });
                }
              } else if (block.type === 'image_url' || block.image_url) {
                // OpenAI-compatible image_url format
                const imageUrl = block.image_url?.url || block.url;
                if (typeof imageUrl === 'string' && imageUrl.startsWith('data:')) {
                  const matches = imageUrl.match(/^data:image\/([^;]+);base64,(.+)$/);
                  if (matches) {
                    const format = matches[1] === 'jpg' ? 'jpeg' : matches[1];
                    const bytes = Buffer.from(matches[2], 'base64');
                    contentBlocks.push({
                      image: {
                        format: format as 'png' | 'jpeg' | 'gif' | 'webp',
                        source: { bytes },
                      },
                    });
                  }
                } else {
                  logger.warn('Unsupported image_url format (only data URLs supported)', {
                    imageUrl,
                  });
                }
              } else if (block.type === 'document' || block.document) {
                // Handle document content
                const docData = block.document || block;
                let bytes: Buffer | undefined;
                const format: string = docData.format || 'txt';
                const name: string = docData.name || 'document';

                if (docData.source?.bytes) {
                  const rawBytes = docData.source.bytes;
                  if (typeof rawBytes === 'string') {
                    // Check for data URL format
                    if (rawBytes.startsWith('data:')) {
                      const matches = rawBytes.match(/^data:[^;]+;base64,(.+)$/);
                      if (matches) {
                        bytes = Buffer.from(matches[1], 'base64');
                      }
                    } else {
                      bytes = Buffer.from(rawBytes, 'base64');
                    }
                  } else if (Buffer.isBuffer(rawBytes)) {
                    bytes = rawBytes;
                  }
                }

                if (bytes) {
                  contentBlocks.push({
                    document: {
                      format: format as
                        | 'pdf'
                        | 'csv'
                        | 'doc'
                        | 'docx'
                        | 'xls'
                        | 'xlsx'
                        | 'html'
                        | 'txt'
                        | 'md',
                      name,
                      source: { bytes },
                    },
                  });
                } else {
                  logger.warn('Could not parse document content block', { block });
                }
              } else if (block.type === 'tool_use' || block.toolUse) {
                const toolUseData = block.toolUse || block;
                contentBlocks.push({
                  toolUse: {
                    toolUseId: toolUseData.toolUseId || toolUseData.id,
                    name: toolUseData.name,
                    input: toolUseData.input,
                  },
                });
              } else if (block.type === 'tool_result' || block.toolResult) {
                const toolResultData = block.toolResult || block;
                contentBlocks.push({
                  toolResult: {
                    toolUseId: toolResultData.toolUseId || toolResultData.tool_use_id,
                    content: Array.isArray(toolResultData.content)
                      ? toolResultData.content.map((c: any) =>
                          typeof c === 'string' ? { text: c } : c,
                        )
                      : [{ text: String(toolResultData.content) }],
                    status: toolResultData.status,
                  },
                });
              } else {
                // Unknown block type, try to convert to text
                contentBlocks.push({ text: JSON.stringify(block) });
              }
            }
          } else {
            contentBlocks.push({ text: JSON.stringify(msg.content) });
          }

          messages.push({
            role: msg.role,
            content: contentBlocks,
          });
        }
      }

      return {
        messages,
        system: systemMessages.length > 0 ? systemMessages : undefined,
      };
    }
  } catch {
    // Not JSON, try line-based parsing
  }

  // Parse as line-based format or plain text
  const lines = prompt.split('\n');
  const messages: Message[] = [];
  let system: SystemContentBlock[] | undefined;
  let currentRole: 'user' | 'assistant' | null = null;
  let currentContent: string[] = [];

  const pushMessage = () => {
    if (currentRole && currentContent.length > 0) {
      messages.push({
        role: currentRole,
        content: [{ text: currentContent.join('\n') }],
      });
      currentContent = [];
    }
  };

  for (const line of lines) {
    const trimmedLine = line.trim();

    if (trimmedLine.toLowerCase().startsWith('system:')) {
      pushMessage();
      system = [{ text: trimmedLine.slice(7).trim() }];
      currentRole = null;
    } else if (trimmedLine.toLowerCase().startsWith('user:')) {
      pushMessage();
      currentRole = 'user';
      const content = trimmedLine.slice(5).trim();
      if (content) {
        currentContent.push(content);
      }
    } else if (trimmedLine.toLowerCase().startsWith('assistant:')) {
      pushMessage();
      currentRole = 'assistant';
      const content = trimmedLine.slice(10).trim();
      if (content) {
        currentContent.push(content);
      }
    } else if (currentRole) {
      currentContent.push(line);
    } else {
      // No role prefix, treat as user message
      currentRole = 'user';
      currentContent.push(line);
    }
  }

  pushMessage();

  // If no messages were parsed, treat entire prompt as user message
  if (messages.length === 0) {
    messages.push({
      role: 'user',
      content: [{ text: prompt }],
    });
  }

  return { messages, system };
}

/**
 * Extract text output from Converse API response content blocks
 */
function extractTextFromContentBlocks(
  content: ContentBlock[],
  showThinking: boolean = true,
): string {
  const parts: string[] = [];

  for (const block of content) {
    if ('text' in block && block.text) {
      parts.push(block.text);
    } else if ('reasoningContent' in block && block.reasoningContent) {
      // Handle extended thinking content
      const reasoning = block.reasoningContent;
      if (showThinking) {
        if ('reasoningText' in reasoning && reasoning.reasoningText) {
          const thinkingText = reasoning.reasoningText.text || '';
          const signature = reasoning.reasoningText.signature || '';
          // Adaptive thinking with the default display "omitted" (Claude 5)
          // returns an empty thinking block carrying only a signature —
          // exclude it, matching outputFromMessage on the Anthropic paths.
          if (thinkingText.trim() !== '') {
            parts.push(`<thinking>\n${thinkingText}\n</thinking>`);
            if (signature) {
              parts.push(`Signature: ${signature}`);
            }
          }
        } else if ('redactedContent' in reasoning && reasoning.redactedContent) {
          parts.push('<thinking>[Redacted]</thinking>');
        }
      }
    } else if ('toolUse' in block && block.toolUse) {
      // Format tool use for output
      parts.push(
        JSON.stringify({
          type: 'tool_use',
          id: block.toolUse.toolUseId,
          name: block.toolUse.name,
          input: block.toolUse.input,
        }),
      );
    }
  }

  return parts.join('\n\n');
}

function getConverseGuardrailMetadata(stopReason?: string) {
  return stopReason === 'guardrail_intervened'
    ? { guardrails: { flagged: true, reason: stopReason } }
    : {};
}

/**
 * AWS Bedrock Converse API Provider
 */
export class AwsBedrockConverseProvider extends AwsBedrockGenericProvider implements ApiProvider {
  declare config: BedrockConverseOptions;
  private mcpClient: MCPClient | null = null;
  private initializationPromise: Promise<void> | null = null;
  private mcpInitError: Error | null = null;
  private registeredForShutdown = false;
  private loadedFunctionCallbacks: Record<string, Function> = {};
  private forcedToolChoiceRemovalWarned = false;

  constructor(
    modelName: string,
    options: { config?: BedrockConverseOptions; id?: string; env?: EnvOverrides } = {},
  ) {
    super(modelName, options);
    this.config = options.config || {};

    // Record telemetry
    if (this.config.thinking) {
      telemetry.record('feature_used', {
        feature: 'extended_thinking',
        provider: 'bedrock_converse',
      });
    }
    if (this.config.reasoningConfig?.type === 'enabled') {
      telemetry.record('feature_used', {
        feature: 'nova2_reasoning',
        provider: 'bedrock_converse',
      });
    }
    if (this.config.tools) {
      telemetry.record('feature_used', {
        feature: 'tool_use',
        provider: 'bedrock_converse',
      });
    }
    if (this.config.mcp?.enabled && hasUsableMCPServer(this.config.mcp)) {
      // Attach a sink-handler so a failed init never surfaces as an unhandled
      // promise rejection if the provider is constructed but never invoked
      // (e.g., during config validation or provider listing). The error is
      // surfaced lazily when callApi/callApiStreaming awaits the promise.
      this.initializationPromise = this.initializeMCP().catch((err) => {
        this.mcpInitError = err instanceof Error ? err : new Error(String(err));
        logger.error(`[Bedrock Converse] MCP initialization failed: ${this.mcpInitError.message}`);
      });
    }
  }

  id(): string {
    return `bedrock:converse:${this.modelName}`;
  }

  toString(): string {
    return `[AWS Bedrock Converse Provider ${this.modelName}]`;
  }

  private get isErgo(): boolean {
    return isBedrockErgoModel(this.modelName, this.config.inferenceModelType);
  }

  private async initializeMCP(): Promise<void> {
    if (!this.config.mcp) {
      return;
    }
    this.mcpClient = new MCPClient(this.config.mcp);
    // Register BEFORE awaiting initialize() so a partial init failure
    // (e.g., one server connects, a later server fails) still gets cleaned
    // up by `providerRegistry.shutdownAll()`. `cleanup()` is resilient to a
    // rejected initializationPromise.
    if (!this.registeredForShutdown) {
      providerRegistry.register(this);
      this.registeredForShutdown = true;
    }
    await this.mcpClient.initialize();
  }

  /**
   * Called by `providerRegistry.shutdownAll()` from the evaluator. Delegates
   * to `cleanup()` so external callers can use either name.
   */
  async shutdown(): Promise<void> {
    await this.cleanup();
  }

  /**
   * Releases the MCP client and any spawned transport (e.g. stdio child
   * processes). Safe to call multiple times and resilient to a failed init —
   * partially-initialized state is still attempted to be torn down so we don't
   * leak resources.
   */
  async cleanup(): Promise<void> {
    if (!this.mcpClient && this.initializationPromise == null) {
      return;
    }
    if (this.initializationPromise != null) {
      try {
        await this.initializationPromise;
      } catch (err) {
        logger.warn(
          `[Bedrock Converse] MCP init had failed; cleaning up anyway: ${errorMessage(err)}`,
        );
      }
    }
    if (this.mcpClient) {
      try {
        await this.mcpClient.cleanup();
      } catch (err) {
        logger.error(`[Bedrock Converse] MCP client cleanup failed: ${errorMessage(err)}`);
      }
      this.mcpClient = null;
    }
    this.initializationPromise = null;
    if (this.registeredForShutdown) {
      providerRegistry.unregister(this);
      this.registeredForShutdown = false;
    }
  }

  /**
   * Loads a function from an external file
   * @param fileRef The file reference in the format 'file://path/to/file:functionName'
   * @returns The loaded function
   */
  private async loadExternalFunction(fileRef: string): Promise<Function> {
    return loadProviderCallbackFromFileUrl(fileRef, '[Bedrock Converse]');
  }

  /**
   * Executes a function callback with proper error handling
   */
  private async executeFunctionCallback(
    functionName: string,
    args: string,
    callId?: string,
  ): Promise<string> {
    return executeProviderFunctionCallback({
      functionName,
      args,
      callId,
      callbacks: this.config.functionToolCallbacks,
      cache: this.loadedFunctionCallbacks,
      logPrefix: '[Bedrock Converse]',
    });
  }

  private buildInferenceConfig(): InferenceConfiguration | undefined {
    // Get potential values
    const maxTokensValue =
      this.config.maxTokens ??
      this.config.max_tokens ??
      getEnvInt('AWS_BEDROCK_MAX_TOKENS') ??
      undefined;

    // Ergo accepts an output budget but rejects temperature, topP and stopSequences.
    if (this.isErgo) {
      return maxTokensValue === undefined ? undefined : { maxTokens: maxTokensValue };
    }

    const temperatureValue =
      this.config.temperature ?? getEnvFloat('AWS_BEDROCK_TEMPERATURE') ?? undefined;

    const topPValue = this.config.topP ?? this.config.top_p ?? getEnvFloat('AWS_BEDROCK_TOP_P');

    let stopSequences = this.config.stopSequences || this.config.stop;
    if (!stopSequences) {
      const envStop = getEnvString('AWS_BEDROCK_STOP');
      if (envStop) {
        try {
          stopSequences = JSON.parse(envStop);
        } catch {
          // Ignore invalid JSON
        }
      }
    }

    const { highEffort, omitSampling } = resolveNovaConverseReasoning(this.modelName, this.config);
    const maxTokens = highEffort ? undefined : maxTokensValue;
    // Newer Claude models deprecate manual sampling controls at the model
    // level — a request that pins `temperature` or `topP` on Bedrock returns
    // ValidationException. Drop both regardless of where they came from (config
    // or AWS_BEDROCK_TEMPERATURE / AWS_BEDROCK_TOP_P).
    const samplingParamsDeprecated = isSamplingParamsDeprecatedClaudeModel(this.modelName);
    let temperature = omitSampling || samplingParamsDeprecated ? undefined : temperatureValue;
    let topP = omitSampling || samplingParamsDeprecated ? undefined : topPValue;
    // Converse relays Claude's own rules as ValidationExceptions: no temperature with topP,
    // and with extended thinking no temperature and a topP of at least 0.95. Other model
    // families accept both, so only Claude models go through the shared resolver.
    if (this.modelName.includes('anthropic.claude')) {
      const rawThinking = this.config.additionalModelRequestFields?.thinking as
        | { type?: string }
        | undefined;
      const { sampling, warnings } = resolveClaudeSamplingParams(
        { temperature, top_p: topP },
        {
          thinkingEnabled: isClaudeThinkingEnabled(this.config.thinking ?? rawThinking),
          samplingParamsDeprecated,
        },
      );
      for (const warning of warnings) {
        logger.warn(warning);
      }
      temperature = sampling.temperature;
      topP = sampling.top_p;
    }

    const config = {
      ...(maxTokens === undefined ? {} : { maxTokens }),
      ...(temperature === undefined ? {} : { temperature }),
      ...(topP === undefined ? {} : { topP }),
      ...(stopSequences ? { stopSequences } : {}),
    };
    return Object.keys(config).length ? config : undefined;
  }

  /**
   * Build the tool configuration from options
   * Merges prompt.config with provider config, with prompt.config taking precedence
   */
  private async buildToolConfig(
    vars?: Record<string, VarValue>,
    promptConfig?: Partial<BedrockConverseOptions>,
  ): Promise<ToolConfiguration | undefined> {
    const configToolChoice = this.getEffectiveToolChoice(promptConfig);
    if (isDisabledToolChoice(configToolChoice)) {
      return undefined;
    }

    const mcpTools = this.mcpClient
      ? transformMCPToolsToBedrockConverse(this.mcpClient.getAllTools())
      : [];

    // Merge prompt.config.tools with this.config.tools (prompt.config takes precedence)
    const configTools = promptConfig?.tools ?? this.config.tools;
    if (mcpTools.length === 0 && (!configTools || configTools.length === 0)) {
      return undefined;
    }

    // Load tools from external file with variable rendering if needed
    const tools = configTools ? await maybeLoadToolsFromExternalFile(configTools, vars) : [];
    if (mcpTools.length === 0 && (!tools || tools.length === 0)) {
      return undefined;
    }

    // Bedrock rejects duplicate tool names with ValidationException. MCP-discovered
    // tools take precedence; explicit config.tools entries with conflicting names
    // are dropped with a warning so users can detect the collision.
    const mcpToolNames = new Set(
      mcpTools
        .map((tool) => tool.toolSpec?.name)
        .filter((name): name is string => typeof name === 'string'),
    );
    const dedupedConfigTools = (tools || []).filter((tool: BedrockConverseToolConfig) => {
      const name = tool.toolSpec?.name ?? tool.function?.name ?? tool.name;
      if (typeof name === 'string' && mcpToolNames.has(name)) {
        logger.warn(
          `[Bedrock Converse] Tool name '${name}' is defined in both config.tools and an MCP server; using the MCP-provided tool.`,
        );
        return false;
      }
      return true;
    });

    const converseTools = convertToolsToConverseFormat([...mcpTools, ...dedupedConfigTools]);
    const requestedToolChoice = configToolChoice
      ? convertToolChoiceToConverseFormat(configToolChoice)
      : undefined;
    const modelRejectsForcedToolChoice = isForcedToolChoiceUnsupportedClaudeModel(this.modelName);
    const dropForcedToolChoice =
      (modelRejectsForcedToolChoice || isAlwaysOnAdaptiveThinkingClaudeModel(this.modelName)) &&
      requestedToolChoice !== undefined &&
      ('any' in requestedToolChoice || 'tool' in requestedToolChoice);
    if (dropForcedToolChoice && !this.forcedToolChoiceRemovalWarned) {
      const modelName = getClaudeModelWarningName(this.modelName) ?? 'this Claude model';
      logger.warn(
        modelRejectsForcedToolChoice
          ? `Forced tool choice (any/tool) is not supported on ${modelName} and has been omitted. The model decides when to call tools; remove toolChoice to silence this warning.`
          : `Forced tool choice (any/tool) is incompatible with the always-on adaptive thinking of ${modelName} and has been omitted. The model decides when to call tools; remove toolChoice to silence this warning.`,
      );
      this.forcedToolChoiceRemovalWarned = true;
    }
    const toolChoice = dropForcedToolChoice ? undefined : requestedToolChoice;

    return {
      tools: converseTools,
      ...(toolChoice ? { toolChoice } : {}),
    };
  }

  private getEffectiveToolChoice(promptConfig?: Partial<BedrockConverseOptions>): unknown {
    return (
      promptConfig?.tool_choice ??
      promptConfig?.toolChoice ??
      this.config.tool_choice ??
      this.config.toolChoice
    );
  }

  /**
   * Build the guardrail configuration
   */
  private buildGuardrailConfig(overrides?: BedrockOptions): GuardrailConfiguration | undefined {
    const { guardrailIdentifier, guardrailVersion, trace } = this.getGuardrailSettings(overrides);
    if (!guardrailIdentifier) {
      return undefined;
    }

    return {
      guardrailIdentifier,
      guardrailVersion: guardrailVersion ?? 'DRAFT',
      ...(trace ? { trace: trace.toLowerCase() as GuardrailTrace } : {}),
    };
  }

  /**
   * Build additional model request fields (including thinking config and reasoningConfig)
   */
  private buildAdditionalModelRequestFields(
    reasoningEffort = this.config.reasoning_effort,
  ): DocumentType | undefined {
    const fields: Record<string, unknown> = {
      ...(this.config.additionalModelRequestFields || {}),
    };
    if (this.isErgo) {
      omitErgoUnsupportedFields(fields);
      if (reasoningEffort !== undefined) {
        const reasoning = fields.reasoning;
        fields.reasoning = {
          ...(typeof reasoning === 'object' && !Array.isArray(reasoning) ? reasoning : {}),
          effort: reasoningEffort,
        };
      }
      return Object.keys(fields).length > 0 ? (fields as DocumentType) : undefined;
    }
    // Converse has no typed effort option, but `output_config.effort` is a supported escape
    // hatch through these raw fields, so read it back out for the effort-capped thinking rules
    // (turning thinking off at `xhigh`/`max` is a 400 on Opus 5 and Sonnet 5.5).
    const effort = (fields.output_config as { effort?: ClaudeEffort } | undefined)?.effort;
    // Raw additional fields must not bypass the model's sampling/thinking constraints. Every
    // sampling-deprecated Claude model (Claude 5, Opus 4.7/4.8) rejects temperature/top_p/top_k,
    // so strip them from the raw fields too; normalizeClaudeThinkingConfig then converts enabled
    // -> adaptive and applies the model's rules for `disabled` (dropped, or `between_tools`).
    if (isSamplingParamsDeprecatedClaudeModel(this.modelName)) {
      delete fields.temperature;
      delete fields.top_p;
      delete fields.top_k;
      const additionalThinking = fields.thinking as
        | { type: string; display?: 'summarized' | 'omitted' }
        | undefined;
      const normalizedThinking = normalizeClaudeThinkingConfig(
        this.modelName,
        additionalThinking,
        effort,
      );
      if (normalizedThinking === undefined) {
        delete fields.thinking;
      } else {
        fields.thinking = normalizedThinking;
      }
    }

    // Add thinking configuration for Claude models
    if (this.config.thinking) {
      const normalizedThinking = normalizeClaudeThinkingConfig(
        this.modelName,
        this.config.thinking,
        effort,
      );
      if (normalizedThinking !== undefined) {
        fields.thinking = normalizedThinking;
      }
    }

    applyNovaConverseReasoning(fields, resolveNovaConverseReasoning(this.modelName, this.config));

    return Object.keys(fields).length > 0 ? (fields as DocumentType) : undefined;
  }

  /**
   * Build performance configuration
   */
  private buildPerformanceConfig(): PerformanceConfiguration | undefined {
    if (!this.config.performanceConfig) {
      return undefined;
    }
    return {
      latency: this.config.performanceConfig.latency,
    };
  }

  /**
   * Build service tier configuration
   */
  private buildServiceTier(): ServiceTier | undefined {
    if (!this.config.serviceTier) {
      return undefined;
    }
    if (
      isBedrockGrokRuntimeProfile(this.modelName) &&
      this.modelName.endsWith('grok-4.7') &&
      this.config.serviceTier.type !== 'default'
    ) {
      throw new Error(
        'Grok 4.7 Converse supports the default service tier only. Use Runtime Chat, Responses, or InvokeModel for Priority or Flex.',
      );
    }
    return {
      type: this.config.serviceTier.type,
    };
  }

  /**
   * Main API call using Converse API
   */
  async callApi(prompt: string, context?: CallApiContextParams): Promise<ProviderResponse> {
    // Only wait on MCP init when this request actually needs MCP. A
    // tool-disabled request must not stall on a slow or hung MCP transport,
    // and a recorded init error must not block a request that opted out of
    // tools entirely.
    const initErrorResponse = await this.awaitMcpReadyForRequest(context);
    if (initErrorResponse) {
      return initErrorResponse;
    }

    const inferenceConfig = this.buildInferenceConfig();

    // Set up tracing context
    const spanContext: GenAISpanContext = {
      system: 'bedrock',
      operationName: 'chat',
      model: this.modelName,
      providerId: this.id(),
      // Optional request parameters
      maxTokens: inferenceConfig?.maxTokens,
      temperature: inferenceConfig?.temperature,
      topP: inferenceConfig?.topP,
      stopSequences: inferenceConfig?.stopSequences,
      // Promptfoo context from test case if available
      testIndex: context?.testIdx ?? (context?.test?.vars?.__testIdx as number | undefined),
      promptLabel: context?.prompt?.label,
      // W3C Trace Context for linking to evaluation trace
      traceparent: context?.traceparent,
    };

    // Result extractor to set response attributes on the span
    const resultExtractor = (response: ProviderResponse): GenAISpanResult => {
      const result: GenAISpanResult = {};

      if (response.tokenUsage) {
        result.tokenUsage = {
          prompt: response.tokenUsage.prompt,
          completion: response.tokenUsage.completion,
          total: response.tokenUsage.total,
        };
      }

      // Extract finish reason if available from metadata
      const stopReason = (response.metadata as { stopReason?: string } | undefined)?.stopReason;
      if (stopReason) {
        result.finishReasons = [stopReason];
      }

      return result;
    };

    // Wrap the API call in a span
    return withGenAISpan(
      spanContext,
      () => this.callApiInternal(prompt, inferenceConfig, context),
      resultExtractor,
    );
  }

  private async buildConverseRequest(
    prompt: string,
    inferenceConfig: InferenceConfiguration | undefined,
    context?: CallApiContextParams,
  ) {
    const { messages, system } = parseConverseMessages(prompt);
    const promptConfig = context?.prompt?.config as Partial<BedrockConverseOptions> | undefined;
    const toolConfig = await this.buildToolConfig(context?.vars, promptConfig);
    const guardrailConfig = this.buildGuardrailConfig(promptConfig);
    const additionalModelRequestFields = this.buildAdditionalModelRequestFields(
      promptConfig?.reasoning_effort,
    );
    const performanceConfig = this.buildPerformanceConfig();
    const serviceTier = this.buildServiceTier();

    const converseInput: ConverseCommandInput = {
      modelId: this.modelName,
      messages,
      ...(system ? { system } : {}),
      ...(inferenceConfig ? { inferenceConfig } : {}),
      ...(toolConfig ? { toolConfig } : {}),
      ...(guardrailConfig ? { guardrailConfig } : {}),
      ...(additionalModelRequestFields ? { additionalModelRequestFields } : {}),
      ...(performanceConfig ? { performanceConfig } : {}),
      ...(serviceTier ? { serviceTier } : {}),
    };
    return { converseInput, toolsDisabled: this.isRequestToolsDisabled(context) };
  }

  private async callApiInternal(
    prompt: string,
    inferenceConfig: InferenceConfiguration | undefined,
    context?: CallApiContextParams,
  ): Promise<ProviderResponse> {
    const { converseInput, toolsDisabled } = await this.buildConverseRequest(
      prompt,
      inferenceConfig,
      context,
    );
    if (this.config.additionalModelResponseFieldPaths) {
      converseInput.additionalModelResponseFieldPaths =
        this.config.additionalModelResponseFieldPaths;
    }
    const betweenToolsThinking =
      (converseInput.additionalModelRequestFields as { thinking?: { type?: string } } | undefined)
        ?.thinking?.type === 'between_tools';

    logger.debug('Calling AWS Bedrock Converse API', {
      modelId: this.modelName,
      messageCount: converseInput.messages?.length,
      hasSystem: !!converseInput.system,
      hasTools: !!converseInput.toolConfig,
      hasThinking: !!this.config.thinking,
    });

    // Check cache
    const store =
      isCacheEnabled() && !shouldBustProviderCache(context) ? await getCache() : undefined;
    const region = this.getRegion();
    let prepared;
    try {
      prepared = await prepareClientForCache(await this.getBedrockInstance(), store);
    } catch (err) {
      return converseError(err);
    }
    const { client, cache } = prepared;
    const cacheKey = `bedrock:converse:${this.modelName}:${region}:${createBedrockCacheKeyHash({
      params: converseInput,
      region,
    })}`;

    if (cache) {
      const cachedResponse = await cache.get(cacheKey);
      if (cachedResponse) {
        logger.debug('Returning cached response');
        const parsed = JSON.parse(cachedResponse as string) as ConverseCommandOutput;
        if (converseInput.guardrailConfig && !parsed.stopReason) {
          return { ...missingGuardrailResult('stopReason'), cached: true };
        }
        const result = await this.parseResponse(parsed, toolsDisabled, betweenToolsThinking);
        return { ...result, cached: true };
      }
    }

    let response: ConverseCommandOutput;
    try {
      // Import and use ConverseCommand
      const { ConverseCommand } = await import('@aws-sdk/client-bedrock-runtime');
      const command = new ConverseCommand(converseInput);
      response = await client.send(command);
    } catch (err) {
      return converseError(err);
    }

    // Bedrock signals intervention through stopReason. A normal stop needs no trace.
    // Reject incomplete guarded responses before caching or executing tools.
    if (converseInput.guardrailConfig && !response.stopReason) {
      return {
        ...missingGuardrailResult('stopReason'),
        ...this.getBilling(
          response.usage,
          response.serviceTier?.type
            ? { type: response.serviceTier.type }
            : this.config.serviceTier,
        ),
      };
    }

    // Cache the response
    if (cache && isCacheEnabled()) {
      try {
        await cache.set(cacheKey, JSON.stringify(response));
      } catch (err) {
        logger.error(`Failed to cache response: ${String(err)}`);
      }
    }

    logger.debug('Bedrock Converse API response received', {
      stopReason: response.stopReason,
      hasUsage: !!response.usage,
      hasMetrics: !!response.metrics,
    });

    return await this.parseResponse(response, toolsDisabled, betweenToolsThinking);
  }

  /**
   * Resolves the effective tool choice for a request without touching the MCP
   * client. Used by `callApi`/`callApiStreaming` to short-circuit MCP init for
   * tool-disabled requests so a hung MCP transport never stalls them, and to supply
   * the `toolsDisabled` flag those methods pass on to `parseResponse`.
   */
  private isRequestToolsDisabled(context?: CallApiContextParams): boolean {
    return isDisabledToolChoice(
      this.getEffectiveToolChoice(
        context?.prompt?.config as Partial<BedrockConverseOptions> | undefined,
      ),
    );
  }

  /**
   * Awaits MCP init only when this request actually needs MCP, then returns an
   * error response if init failed. Tool-disabled requests skip both the wait
   * and the error check entirely so they can proceed even with MCP offline.
   * Returns `undefined` when the request can proceed.
   */
  private async awaitMcpReadyForRequest(
    context?: CallApiContextParams,
  ): Promise<ProviderResponse | undefined> {
    if (this.isRequestToolsDisabled(context)) {
      return undefined;
    }
    if (this.initializationPromise != null) {
      await this.initializationPromise;
    }
    if (!this.mcpInitError) {
      return undefined;
    }
    return {
      error: `Bedrock Converse MCP initialization failed: ${this.mcpInitError.message}`,
    };
  }

  /**
   * Invoke a single MCP tool and return a formatted result string plus the
   * error string (if any). Centralizes the try/catch + error-message wrapping
   * shared by streaming and non-streaming dispatch paths. Caller is
   * responsible for ensuring `this.mcpClient` is non-null and that `name`
   * matches a discovered MCP tool.
   */
  private async dispatchMcpToolCall(
    name: string,
    input: unknown,
  ): Promise<{ output: string; error?: string }> {
    try {
      const mcpResult = await this.mcpClient!.callTool(name, parseToolInput(input));
      if (isMcpErrorResult(mcpResult)) {
        const msg = formatMcpToolError(name, getMcpErrorMessage(mcpResult));
        return { output: msg, error: msg };
      }
      return { output: formatMcpToolResult(name, mcpResult?.content) };
    } catch (err) {
      logger.error(`[Bedrock Converse] MCP tool execution failed for ${name}: ${err}`);
      const msg = formatMcpToolError(name, errorMessage(err));
      return { output: msg, error: msg };
    }
  }

  /**
   * Format streaming tool_use blocks for output. Routes blocks to MCP when
   * MCP is enabled and a matching tool exists; otherwise falls back to
   * default tool_use JSON serialization.
   */
  private async formatStreamingToolUseBlocks(
    blocks: StreamingToolUseBlock[],
    toolsDisabled: boolean,
  ): Promise<{
    toolUseParts: string[];
    mcpErrors: string[];
    toolCalls: McpToolCallStatus[];
    hasPendingToolCalls: boolean;
  }> {
    const toolUseParts: string[] = [];
    const mcpErrors: string[] = [];
    const toolCalls: McpToolCallStatus[] = [];
    let hasInvalidMcpInput = false;
    let hasPendingToolCalls = false;
    const mcpTools = this.mcpClient?.getAllTools() ?? [];

    for (const toolBlock of blocks) {
      if (!toolBlock.name) {
        hasPendingToolCalls = true;
        continue;
      }
      const { value: parsedInput, failed: parseFailed } = parseStreamingToolInput(toolBlock.input);
      const matchedMcpTool = mcpTools.find((tool) => tool.name === toolBlock.name);

      if (toolsDisabled || !this.mcpClient || !matchedMcpTool) {
        hasPendingToolCalls = true;
        toolUseParts.push(
          JSON.stringify({
            type: 'tool_use',
            id: toolBlock.toolUseId,
            name: toolBlock.name,
            input: parsedInput,
          }),
        );
        continue;
      }

      if (parseFailed) {
        hasInvalidMcpInput = true;
        const msg = formatMcpToolError(toolBlock.name, 'model emitted invalid JSON arguments');
        toolUseParts.push(msg);
        mcpErrors.push(msg);
        continue;
      }

      const { output, error } = await this.dispatchMcpToolCall(toolBlock.name, parsedInput);
      toolCalls.push({ name: toolBlock.name, is_error: Boolean(error), output: null });
      toolUseParts.push(output);
      if (error) {
        mcpErrors.push(error);
      }
    }

    // Omit execution evidence for an incomplete turn: a successful subcall must
    // not mask another MCP request rejected before dispatch. Keep its error.
    return {
      toolUseParts,
      mcpErrors,
      toolCalls: hasInvalidMcpInput ? [] : toolCalls,
      hasPendingToolCalls,
    };
  }

  /**
   * Execute MCP tool calls for the given tool_use blocks. Blocks whose name
   * doesn't match a discovered MCP tool are skipped silently; the caller is
   * responsible for deciding what to do with them. Returns formatted result
   * strings and any errors encountered.
   */
  private async executeMcpToolCalls(
    blocks: { name: string; input: unknown }[],
  ): Promise<{ results: string[]; errors: string[]; toolCalls: McpToolCallStatus[] }> {
    const results: string[] = [];
    const errors: string[] = [];
    const toolCalls: McpToolCallStatus[] = [];

    if (!this.mcpClient) {
      return { results, errors, toolCalls };
    }
    const tools = this.mcpClient.getAllTools();

    for (const { name, input } of blocks) {
      if (!name || !tools.find((tool) => tool.name === name)) {
        continue;
      }
      const { output, error } = await this.dispatchMcpToolCall(name, input);
      toolCalls.push({ name, is_error: Boolean(error), output: null });
      results.push(output);
      if (error) {
        errors.push(error);
      }
    }

    return { results, errors, toolCalls };
  }

  private getBilling(
    usage: ConverseCommandOutput['usage'],
    serviceTier: BedrockConverseOptions['serviceTier'],
  ) {
    const {
      inputTokens,
      outputTokens,
      cacheReadInputTokens = 0,
      cacheWriteInputTokens = 0,
    } = usage ?? {};
    // Converse reports three disjoint input counts, each with its own billing rate.
    // https://docs.aws.amazon.com/bedrock/latest/userguide/prompt-caching.html#prompt-caching-converse
    const prompt =
      inputTokens === undefined
        ? undefined
        : inputTokens + cacheReadInputTokens + cacheWriteInputTokens;
    const tokenUsage: TokenUsage = {
      prompt,
      completion: outputTokens,
      total: usage?.totalTokens || (prompt ?? 0) + (outputTokens ?? 0),
      numRequests: 1,
    };
    if (cacheReadInputTokens || cacheWriteInputTokens) {
      tokenUsage.completionDetails = {
        cacheReadInputTokens,
        cacheCreationInputTokens: cacheWriteInputTokens,
      };
    }
    const cost = calculateBedrockCost(
      this.modelName,
      inputTokens,
      outputTokens,
      cacheReadInputTokens,
      cacheWriteInputTokens,
      getBedrockRuntimeBillingRegion(this.getRegion(), this.config.endpoint),
      serviceTier,
      getOneHourCacheWriteTokens(usage?.cacheDetails),
    );
    return { tokenUsage, cost };
  }

  /**
   * Parse the Converse API response into ProviderResponse format
   */
  private async parseResponse(
    response: ConverseCommandOutput,
    toolsDisabled = false,
    betweenToolsThinking = false,
  ): Promise<ProviderResponse> {
    // Extract output text
    const blocks = response.output?.message?.content || [];
    // Ergo includes an opaque continuation token before even a JSON-only answer.
    const content = this.isErgo
      ? blocks.filter((block) => block.reasoningContent?.redactedContent === undefined)
      : blocks;
    const finishFields = this.isErgo
      ? getErgoFinishFields(
          response.stopReason,
          content.some((block) => block.text?.trim() || block.toolUse),
        )
      : getFinishFields(response.stopReason);
    const showThinking = this.config.showThinking !== false;

    const { tokenUsage, cost } = this.getBilling(
      response.usage,
      response.serviceTier?.type ? { type: response.serviceTier.type } : this.config.serviceTier,
    );

    // Build metadata
    const metadata: Record<string, unknown> = {};

    // Add latency
    if (response.metrics?.latencyMs) {
      metadata.latencyMs = response.metrics.latencyMs;
    }

    // Add stop reason
    if (response.stopReason) {
      metadata.stopReason = response.stopReason;
    }

    // Add cache token info
    const cacheReadTokens = response.usage?.cacheReadInputTokens;
    const cacheWriteTokens = response.usage?.cacheWriteInputTokens;
    if (cacheReadTokens !== undefined || cacheWriteTokens !== undefined) {
      metadata.cacheTokens = {
        read: cacheReadTokens,
        write: cacheWriteTokens,
      };
    }

    // Add performance config info
    if (response.performanceConfig) {
      metadata.performanceConfig = response.performanceConfig;
    }

    // Add service tier info
    if (response.serviceTier) {
      metadata.serviceTier = response.serviceTier;
    }

    // Add additional model response fields
    if (response.additionalModelResponseFields) {
      metadata.additionalModelResponseFields = response.additionalModelResponseFields;
    }

    // Add trace info if present
    if (response.trace) {
      metadata.trace = response.trace;
    }

    // Check for malformed output stop reasons (added in AWS SDK 3.943.0)
    let malformedError: string | undefined;
    if (response.stopReason === 'malformed_model_output') {
      malformedError = 'Model produced invalid output. The response could not be parsed correctly.';
      metadata.isModelError = true;
    } else if (response.stopReason === 'malformed_tool_use') {
      malformedError =
        'Model produced a malformed tool use request. Check tool configuration and input schema.';
      metadata.isModelError = true;
    }

    const toolUseBlocks = content.filter(
      (block): block is ContentBlock & { toolUse: NonNullable<ContentBlock['toolUse']> } =>
        'toolUse' in block && block.toolUse !== undefined,
    );

    // Mixed dispatch: each tool_use block goes to MCP if a matching MCP tool
    // exists, otherwise to a configured `functionToolCallbacks` entry, otherwise
    // falls through to the default `tool_use` JSON serialization. We aggregate
    // results across the whole response so a mix of MCP + local callbacks both
    // run instead of one short-circuiting the other.
    const mcpToolNames = new Set(
      this.mcpClient ? this.mcpClient.getAllTools().map((tool) => tool.name) : [],
    );
    const dispatchResults: string[] = [];
    const mcpErrors: string[] = [];
    const handledIndexes = new Set<number>();

    if (!toolsDisabled && toolUseBlocks.length > 0) {
      // 1) MCP for matching tool names.
      const mcpEligible: { idx: number; name: string; input: unknown }[] = [];
      toolUseBlocks.forEach((block, idx) => {
        const name = block.toolUse.name;
        if (this.mcpClient && name && mcpToolNames.has(name)) {
          mcpEligible.push({ idx, name, input: block.toolUse.input });
        }
      });

      if (mcpEligible.length > 0) {
        const mcpResult = await this.executeMcpToolCalls(mcpEligible);
        for (const { idx } of mcpEligible) {
          handledIndexes.add(idx);
        }
        dispatchResults.push(...mcpResult.results);
        mcpErrors.push(...mcpResult.errors);
        if (mcpResult.toolCalls.length > 0) {
          metadata.toolCalls = mcpResult.toolCalls;
          if (mcpEligible.length < toolUseBlocks.length) {
            metadata.hasPendingToolCalls = true;
          }
        }
      }

      // 2) functionToolCallbacks for any remaining (non-MCP) tool_use blocks.
      if (this.config.functionToolCallbacks) {
        for (let idx = 0; idx < toolUseBlocks.length; idx++) {
          if (handledIndexes.has(idx)) {
            continue;
          }
          const block = toolUseBlocks[idx];
          const functionName = block.toolUse.name;
          if (!functionName || !this.config.functionToolCallbacks[functionName]) {
            continue;
          }
          try {
            const args =
              typeof block.toolUse.input === 'string'
                ? block.toolUse.input
                : JSON.stringify(block.toolUse.input || {});
            const result = await this.executeFunctionCallback(
              functionName,
              args,
              block.toolUse.toolUseId,
            );
            dispatchResults.push(result);
            handledIndexes.add(idx);
          } catch (err) {
            logger.warn(
              `[Bedrock Converse] Function callback failed for ${functionName}: ${errorMessage(err)}; falling back to tool_use output`,
            );
            // Leave the block unhandled so the default serialization below
            // surfaces it.
          }
        }
      }
    }

    // 3) Default tool_use JSON for any remaining unhandled blocks. Rendered
    // alongside any MCP / callback results so a mixed response shows everything.
    // Skip when tools are disabled — in that case we want the regular text
    // extraction path below to render text + tool_use as one combined output
    // (matching the pre-MCP contract).
    if (!toolsDisabled && toolUseBlocks.length > 0 && handledIndexes.size < toolUseBlocks.length) {
      const fallbackText = extractTextFromContentBlocks(
        toolUseBlocks
          .filter((_, idx) => !handledIndexes.has(idx))
          .map((block) => ({ toolUse: block.toolUse })) as ContentBlock[],
        showThinking,
      );
      if (fallbackText) {
        dispatchResults.push(fallbackText);
      }
    }

    if (dispatchResults.length > 0) {
      if (betweenToolsThinking) {
        const progress = extractTextFromContentBlocks(
          content.filter((block) => block.reasoningContent),
          showThinking,
        );
        if (progress) {
          dispatchResults.unshift(progress);
        }
      }
      // Surface MCP failures via the response `error` field so downstream
      // consumers (assertions, exit codes, redteam grader) treat broken MCP
      // calls as failures rather than greenlighting them on the strength of an
      // embedded "MCP Tool Error: ..." string. Malformed-output stop reasons
      // take precedence since they're a model-level (not tool-level) failure.
      const error = malformedError ?? joinMcpErrors(mcpErrors);
      return {
        ...finishFields,
        output: dispatchResults.join('\n'),
        tokenUsage,
        ...(cost === undefined ? {} : { cost }),
        ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
        ...getConverseGuardrailMetadata(response.stopReason),
        ...(error ? { error } : {}),
      };
    }

    // No tool_use blocks (or tools disabled) — fall through to the regular text
    // output extraction.
    const output = extractTextFromContentBlocks(content, showThinking);

    return {
      ...finishFields,
      output,
      tokenUsage,
      ...(cost === undefined ? {} : { cost }),
      ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
      ...getConverseGuardrailMetadata(response.stopReason),
      ...(malformedError ? { error: malformedError } : {}),
    };
  }

  /**
   * Streaming API call using ConverseStream.
   *
   * Tool handling in streaming mode:
   * - **MCP tools** ARE executed automatically when an MCP server is
   *   configured and the model emits a `tool_use` block matching a discovered
   *   MCP tool. Results (or error strings) are inlined in the response output.
   * - **`functionToolCallbacks`** are NOT executed in streaming mode. Local
   *   callback dispatch only runs in non-streaming `callApi`. Streaming
   *   `tool_use` blocks for non-MCP tools fall through to the default
   *   `{ "type": "tool_use", ... }` JSON serialization.
   *
   * Use non-streaming mode if you need automatic local callback execution.
   */
  async callApiStreaming(
    prompt: string,
    context?: CallApiContextParams,
  ): Promise<ProviderResponse & { stream?: AsyncIterable<string> }> {
    // Same MCP-init gating as `callApi`: tool-disabled requests must not stall
    // on a slow or failed MCP transport.
    const initErrorResponse = await this.awaitMcpReadyForRequest(context);
    if (initErrorResponse) {
      return initErrorResponse;
    }

    const { converseInput, toolsDisabled } = await this.buildConverseRequest(
      prompt,
      this.buildInferenceConfig(),
      context,
    );
    logger.debug('Calling AWS Bedrock ConverseStream API', {
      modelId: this.modelName,
      messageCount: converseInput.messages?.length,
    });

    try {
      const bedrockInstance = await this.getBedrockInstance();
      const { ConverseStreamCommand } = await import('@aws-sdk/client-bedrock-runtime');
      const command = new ConverseStreamCommand(converseInput);
      const response = await bedrockInstance.send(command);

      // Collect the full response while also providing a stream
      let output = '';
      let reasoning = '';
      let stopReason: string | undefined;
      let billedTier = this.config.serviceTier;
      let usage: ConverseCommandOutput['usage'];

      // Track tool use blocks being streamed
      const toolUseBlocks = new Map<number, StreamingToolUseBlock>();

      const showThinking = this.config.showThinking !== false;

      // Process the stream
      if (response.stream) {
        for await (const event of response.stream) {
          // Handle content block start - includes tool use and image initialization
          if ('contentBlockStart' in event && event.contentBlockStart) {
            const blockIndex = event.contentBlockStart.contentBlockIndex ?? 0;
            const start = event.contentBlockStart.start;
            if (start && 'toolUse' in start && start.toolUse) {
              toolUseBlocks.set(blockIndex, {
                toolUseId: start.toolUse.toolUseId,
                name: start.toolUse.name,
                input: '',
              });
            }
          }

          if ('contentBlockDelta' in event && event.contentBlockDelta?.delta) {
            const delta = event.contentBlockDelta.delta;
            const blockIndex = event.contentBlockDelta.contentBlockIndex ?? 0;

            if ('text' in delta && delta.text) {
              output += delta.text;
            }
            if ('reasoningContent' in delta && delta.reasoningContent && showThinking) {
              const rc = delta.reasoningContent as { text?: string };
              if (rc.text) {
                reasoning += rc.text;
              }
            }
            // Handle streaming tool use input
            if ('toolUse' in delta && delta.toolUse) {
              const toolBlock = toolUseBlocks.get(blockIndex);
              if (toolBlock && delta.toolUse.input) {
                toolBlock.input += delta.toolUse.input;
              }
            }
          }
          if ('messageStop' in event && event.messageStop) {
            stopReason = event.messageStop.stopReason;
          }
          if ('metadata' in event && event.metadata) {
            usage = event.metadata.usage ?? usage;
            if (event.metadata.serviceTier?.type) {
              billedTier = { type: event.metadata.serviceTier.type };
            }
          }
        }
      }

      if (converseInput.guardrailConfig && !stopReason) {
        return { ...missingGuardrailResult('stopReason'), ...this.getBilling(usage, billedTier) };
      }

      // Format tool use blocks for output (same as non-streaming)
      const { toolUseParts, mcpErrors, toolCalls, hasPendingToolCalls } =
        await this.formatStreamingToolUseBlocks(Array.from(toolUseBlocks.values()), toolsDisabled);

      // Combine reasoning, output, and tool use. Skip whitespace-only
      // reasoning — omitted-display adaptive thinking streams empty deltas.
      const parts: string[] = [];
      if (reasoning.trim()) {
        parts.push(`<thinking>\n${reasoning}\n</thinking>`);
      }
      if (output) {
        parts.push(output);
      }
      if (toolUseParts.length > 0) {
        parts.push(...toolUseParts);
      }
      const finalOutput = parts.join('\n\n');

      // Check for malformed output stop reasons (added in AWS SDK 3.943.0)
      let malformedError: string | undefined;
      const metadata: Record<string, unknown> = {};
      if (toolCalls.length > 0) {
        metadata.toolCalls = toolCalls;
        if (hasPendingToolCalls) {
          metadata.hasPendingToolCalls = true;
        }
      }
      if (stopReason) {
        metadata.stopReason = stopReason;
      }
      if (stopReason === 'malformed_model_output') {
        malformedError =
          'Model produced invalid output. The response could not be parsed correctly.';
        metadata.isModelError = true;
      } else if (stopReason === 'malformed_tool_use') {
        malformedError =
          'Model produced a malformed tool use request. Check tool configuration and input schema.';
        metadata.isModelError = true;
      }

      const { tokenUsage, cost } = this.getBilling(usage, billedTier);

      // Surface MCP failures via the response `error` field. If the model also
      // produced a malformed-output stop reason, that takes precedence since it
      // is a model-level failure rather than a tool-level one.
      const error = malformedError ?? joinMcpErrors(mcpErrors);

      return {
        ...(this.isErgo
          ? getErgoFinishFields(stopReason, Boolean(output.trim() || toolUseBlocks.size))
          : getFinishFields(stopReason)),
        output: finalOutput,
        tokenUsage,
        ...getConverseGuardrailMetadata(stopReason),
        ...(cost === undefined ? {} : { cost }),
        ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
        ...(error ? { error } : {}),
      };
    } catch (err: any) {
      return {
        error: `Bedrock ConverseStream API error: ${err?.message || String(err)}`,
      };
    }
  }
}
