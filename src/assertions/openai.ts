import { responsesToolItems, validateFunctionCall } from '../providers/openai/util';
import { maybeLoadToolsFromExternalFile } from '../util/index';
import { toolCallErrorVerdict, toolCallVerdict } from './functionToolCall';

import type { AssertionParams, GradingResult } from '../types/index';

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}

function isWrappedToolCall(item: Record<string, unknown>) {
  return (
    item.type === 'function' || item.type === 'custom' || 'function' in item || 'custom' in item
  );
}

// Drop aliases that could make the legacy validator select a different payload.
function wrappedCall(item: Record<string, unknown>) {
  const call = item.function;
  return {
    type: item.type,
    function: isObject(call) ? { name: call.name, arguments: call.arguments } : call,
  };
}

function collectToolEvidence({ metadata, raw }: AssertionParams['providerResponse']) {
  const source = metadata?.toolCallsSource;
  const declarationsOnly = source === 'declaration' || source === 'activity';
  const additionalToolCalls: unknown[] = [];
  const mcpCalls: { name: unknown; success: boolean }[] = [];

  function collectDeclaration(item: unknown) {
    if (!isObject(item)) {
      return;
    }
    if (item.type === 'function_call' || item.type === 'tool_use') {
      additionalToolCalls.push({
        type: 'function',
        function: { name: item.name, arguments: item.arguments },
      });
    } else if (isWrappedToolCall(item)) {
      additionalToolCalls.push(wrappedCall(item));
    } else if (item.type === 'custom_tool_call' || (declarationsOnly && item.type === 'mcp_call')) {
      additionalToolCalls.push({ type: item.type });
    }
  }

  // Only provider-owned top-level Responses items establish MCP execution.
  // Assistant content can declare ordinary calls, but cannot verify execution.
  const items = raw?.output;
  if (Array.isArray(items) && (declarationsOnly || responsesToolItems.has(items))) {
    for (const item of items) {
      collectDeclaration(item);
      if (item?.type === 'message' && item.role === 'assistant' && Array.isArray(item.content)) {
        item.content.forEach(collectDeclaration);
      } else if (!declarationsOnly && item?.type === 'mcp_call') {
        mcpCalls.push({
          name: item.name,
          success:
            item.error == null &&
            (item.status === 'completed' ||
              (item.status === undefined && typeof item.output === 'string')),
        });
      }
    }
  }
  if (source !== 'activity' && Array.isArray(metadata?.toolCalls)) {
    for (const call of metadata.toolCalls) {
      if (isObject(call) && isWrappedToolCall(call)) {
        additionalToolCalls.push(wrappedCall(call));
      } else if (declarationsOnly) {
        additionalToolCalls.push(call);
      } else {
        mcpCalls.push({
          name: call?.name,
          success:
            call?.is_error === false && Object.hasOwn(call, 'output') && call.output !== undefined,
        });
      }
    }
  }
  return { additionalToolCalls, mcpCalls };
}

export const handleIsValidOpenAiToolsCall = async ({
  assertion,
  inverse,
  output,
  provider,
  providerResponse,
  test,
}: AssertionParams): Promise<GradingResult> => {
  const verdict = (valid: boolean, reason: string) =>
    toolCallVerdict(assertion, inverse, valid, reason, 'OpenAI tools call');

  const { additionalToolCalls, mcpCalls } = collectToolEvidence(providerResponse);
  // Chat callbacks can replace displayed calls. Prefer the provider's retained
  // ordinary calls, which exclude calls already routed to MCP execution.
  const retained = providerResponse.metadata?.functionToolCalls;
  const retainedToolCalls = Array.isArray(retained) ? retained : undefined;
  output = retainedToolCalls ?? output;
  const hasOutputToolCalls = Array.isArray(output) || (isObject(output) && 'tool_calls' in output);
  if (mcpCalls.length > 0) {
    const failedCall = mcpCalls.find(
      (call) => !call.success || typeof call.name !== 'string' || !call.name,
    );
    if (failedCall) {
      const toolName = typeof failedCall.name === 'string' ? failedCall.name : 'unknown';
      return verdict(false, `MCP tool call failed for ${toolName}`);
    }
    // Responses can render function calls or callback results as text. Successful
    // MCP execution must not bypass either raw or retained function-call checks.
    // Native pending calls can also remain outside those formats. In that case,
    // validate the current output instead of accepting completed history alone.
    if (
      providerResponse.metadata?.hasPendingToolCalls !== true &&
      additionalToolCalls.length === 0 &&
      (!hasOutputToolCalls || retainedToolCalls?.length === 0)
    ) {
      return verdict(true, `MCP tool call succeeded for ${mcpCalls[0].name}`);
    }
  }

  // Handle traditional OpenAI function/tool calls
  if (output && typeof output === 'object' && 'tool_calls' in output) {
    output = output.tool_calls as string | object;
  }
  if (Array.isArray(output)) {
    output = [...output, ...additionalToolCalls];
  } else if (additionalToolCalls.length > 0 && !hasOutputToolCalls) {
    output = additionalToolCalls;
  }
  const toolsOutput = output as {
    type: 'function';
    function: { arguments: string; name: string };
  }[];
  if (
    !Array.isArray(toolsOutput) ||
    toolsOutput.length === 0 ||
    toolsOutput.some(
      (toolCall) =>
        toolCall?.type !== 'function' ||
        typeof toolCall?.function?.name !== 'string' ||
        typeof toolCall?.function?.arguments !== 'string',
    )
  ) {
    return verdict(false, 'OpenAI did not return a valid-looking tools response');
  }

  let tools: unknown = provider?.config?.tools;
  try {
    if (tools) {
      const loadedTools = await maybeLoadToolsFromExternalFile(tools, test.vars);
      if (loadedTools !== undefined) {
        tools = loadedTools;
      }
    }
  } catch (err) {
    return toolCallErrorVerdict(assertion, inverse, err, 'OpenAI tools call');
  }

  // Tools must be defined when validating tool calls. Missing tools is a
  // configuration error, so it fails under `not-` too.
  if (!tools) {
    return {
      pass: false,
      score: 0,
      reason: 'No tools configured in provider, but output contains tool calls',
      assertion,
    };
  }
  if (
    !Array.isArray(tools) ||
    tools.some(
      (tool) =>
        !tool ||
        typeof tool !== 'object' ||
        typeof tool.type !== 'string' ||
        (tool.type === 'function' && !('function' in tool) && typeof tool.name !== 'string'),
    )
  ) {
    return {
      pass: false,
      score: 0,
      reason: 'Expected tools to be an array of tool definitions',
      assertion,
    };
  }
  try {
    const functions = tools
      .filter((tool) => tool.type === 'function')
      .map((tool) => ('function' in tool ? tool.function : tool));
    toolsOutput.forEach((toolOutput) =>
      validateFunctionCall(toolOutput.function, functions, test.vars),
    );
    return verdict(true, 'Assertion passed');
  } catch (err) {
    return toolCallErrorVerdict(assertion, inverse, err, 'OpenAI tools call');
  }
};
