import { validateFunctionCall } from '../providers/openai/util';
import { maybeLoadToolsFromExternalFile } from '../util/index';
import { toolCallErrorVerdict, toolCallVerdict } from './functionToolCall';

import type { AssertionParams, GradingResult } from '../types/index';

export const handleIsValidOpenAiToolsCall = async ({
  assertion,
  inverse,
  output,
  provider,
  test,
}: AssertionParams): Promise<GradingResult> => {
  const verdict = (valid: boolean, reason: string) =>
    toolCallVerdict(assertion, inverse, valid, reason, 'OpenAI tools call');

  // Handle MCP tool outputs from Responses API
  const outputStr = typeof output === 'string' ? output : (JSON.stringify(output) ?? '');

  if (outputStr.includes('MCP Tool Error')) {
    const match = /MCP Tool Error \(([^()]+)\): (.+)/.exec(outputStr);
    return verdict(
      false,
      `MCP tool call failed for ${match?.[1] ?? 'unknown'}: ${match?.[2] ?? 'unknown error'}`,
    );
  }
  if (outputStr.includes('MCP Tool Result')) {
    const match = /MCP Tool Result \(([^()]+)\):/.exec(outputStr);
    return verdict(true, `MCP tool call succeeded for ${match?.[1] ?? 'unknown'}`);
  }

  // Handle traditional OpenAI function/tool calls
  if (output && typeof output === 'object' && 'tool_calls' in output) {
    output = output.tool_calls as string | object;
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
        typeof toolCall?.function?.name !== 'string' ||
        typeof toolCall?.function?.arguments !== 'string',
    )
  ) {
    return verdict(
      false,
      `OpenAI did not return a valid-looking tools response: ${JSON.stringify(toolsOutput)}`,
    );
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
