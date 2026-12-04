import { type McpConfigParsed, McpConfigSchema } from '../../contracts/providerConfig/mcp';
import logger from '../../logger';
import { waitForPromiseWithAbort } from '../shared';
import { loadTransformModule } from '../transformUtils';
import { McpClientSession } from './session';
import { createTransformResponse, type MCPTransformResponseContext } from './transforms';
import { sanitizeMcpToolData } from './util';

import type {
  ApiProvider,
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderResponse,
} from '../../types/index';
import type { MCPClient } from './client';
import type { MCPConfig } from './types';

interface MCPProviderOptions {
  config?: MCPConfig;
  id?: string;
  // Default args to pass to tools
  defaultArgs?: Record<string, unknown>;
}

export class MCPProvider implements ApiProvider {
  private mcpClient!: MCPClient;
  private readonly mcpSession: McpClientSession;
  config: McpConfigParsed;
  private defaultArgs?: Record<string, unknown>;
  private transformResponse: Promise<
    (
      result: unknown,
      content: string,
      context: MCPTransformResponseContext,
    ) => Promise<ProviderResponse>
  >;

  constructor(options: MCPProviderOptions = {}) {
    this.config = McpConfigSchema.parse(options.config ?? {});
    this.defaultArgs = options.defaultArgs ?? this.config.defaultArgs ?? {};

    this.mcpSession = new McpClientSession(this.config);
    this.transformResponse = loadTransformModule(
      this.config.transformResponse || this.config.responseParser,
    ).then(createTransformResponse);
    // Startup can fail or be cancelled before any caller waits for the transform.
    void this.transformResponse.catch(() => undefined);

    // Set id function if provided
    if (options.id) {
      this.id = () => options.id!;
    }
  }

  id(): string {
    return 'mcp';
  }

  toString(): string {
    return `[MCP Provider]`;
  }

  private async initialize(signal?: AbortSignal): Promise<void> {
    this.mcpClient = await this.mcpSession.initialize(signal);

    if (this.config.verbose) {
      const tools = this.mcpClient.getAllTools();
      console.log(
        'MCP Provider initialized with tools:',
        tools.map((t) => t.name),
      );
    }
  }

  async callApi(
    prompt: string,
    context?: CallApiContextParams,
    options?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    const signal = options?.abortSignal;
    try {
      signal?.throwIfAborted();
      // Ensure initialization is complete
      await this.initialize(signal);
      signal?.throwIfAborted();

      // Parse the prompt as JSON to extract tool call information
      let toolCallData: any;
      try {
        const rawToolCall = context?.vars?.prompt ?? prompt;
        toolCallData = JSON.parse(String(rawToolCall));
      } catch {
        return {
          error:
            'Invalid JSON in prompt. MCP provider expects a JSON payload with tool call information.',
        };
      }

      // Extract tool name from various possible fields
      const toolName =
        toolCallData.tool ||
        toolCallData.toolName ||
        toolCallData.function ||
        toolCallData.functionName ||
        toolCallData.name;

      if (!toolName || typeof toolName !== 'string') {
        return {
          error:
            'No tool name found in JSON payload. Expected format: {"tool": "function_name", "args": {...}}',
        };
      }

      // Extract tool arguments from various possible fields
      let toolArgs =
        toolCallData.args ||
        toolCallData.arguments ||
        toolCallData.params ||
        toolCallData.parameters ||
        {};

      // Ensure toolArgs is an object
      if (typeof toolArgs !== 'object' || toolArgs === null || Array.isArray(toolArgs)) {
        toolArgs = {};
      }

      // Merge with default args
      const finalArgs = {
        ...this.defaultArgs,
        ...toolArgs,
      };

      logger.debug('MCP Provider calling tool', {
        toolName,
        argumentNames: Object.keys(finalArgs),
      });

      // Call the MCP tool
      const result = signal
        ? await this.mcpClient.callTool(toolName, finalArgs, signal)
        : await this.mcpClient.callTool(toolName, finalArgs);
      signal?.throwIfAborted();

      if (result.error) {
        return {
          error: `MCP tool error: ${result.error}`,
          raw: result,
        };
      }

      return this.transformToolResult(
        result,
        {
          toolName,
          toolArgs: finalArgs,
          originalPayload: toolCallData,
        },
        signal,
      );
    } catch (error) {
      signal?.throwIfAborted();
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.error('MCP Provider error', { error: errorMessage });
      return {
        error: `MCP Provider error: ${errorMessage}`,
      };
    }
  }

  async cleanup(): Promise<void> {
    try {
      await this.mcpSession.cleanup();
    } catch (error) {
      logger.error(
        `Error during MCP provider cleanup: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  // Method to call specific MCP tools directly
  async callTool(
    toolName: string,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<ProviderResponse> {
    try {
      signal?.throwIfAborted();
      await this.initialize(signal);
      signal?.throwIfAborted();

      const toolArgs = { ...this.defaultArgs, ...args };
      const result = signal
        ? await this.mcpClient.callTool(toolName, toolArgs, signal)
        : await this.mcpClient.callTool(toolName, toolArgs);
      signal?.throwIfAborted();

      if (result.error) {
        return {
          error: `MCP tool error: ${result.error}`,
        };
      }

      return this.transformToolResult(result, { toolName, toolArgs }, signal);
    } catch (error) {
      signal?.throwIfAborted();
      const errorMessage = error instanceof Error ? error.message : String(error);
      return {
        error: `MCP tool call error: ${errorMessage}`,
      };
    }
  }

  // Get all available tools
  async getAvailableTools() {
    await this.initialize();

    return this.mcpClient.getAllTools();
  }

  private async transformToolResult(
    result: Awaited<ReturnType<MCPClient['callTool']>>,
    context: MCPTransformResponseContext,
    signal?: AbortSignal,
  ): Promise<ProviderResponse> {
    // A transform may be responsible for removing sensitive output. Never publish
    // a partial response or its tool arguments when the caller cancels this wait.
    const pending = this.transformResponse.then((transform) => {
      signal?.throwIfAborted();
      return transform(result.raw ?? result, result.content, context);
    });
    let transformedResponse: ProviderResponse;
    try {
      transformedResponse = await waitForPromiseWithAbort(pending, signal);
    } finally {
      signal?.throwIfAborted();
    }

    return {
      ...transformedResponse,
      raw: transformedResponse.raw ?? result.raw ?? result,
      metadata: {
        ...transformedResponse.metadata,
        toolName: context.toolName,
        toolArgs: sanitizeMcpToolData(context.toolArgs),
        ...(context.originalPayload === undefined
          ? {}
          : { originalPayload: sanitizeMcpToolData(context.originalPayload) }),
      },
    };
  }

  // Get connected servers
  getConnectedServers() {
    return this.mcpSession.client?.connectedServers ?? [];
  }
}
