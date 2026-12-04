import { validateFunctionCall } from '../providers/openai/util';
import { maybeLoadToolsFromExternalFile } from '../util/index';
import { toolCallErrorVerdict, toolCallVerdict } from './functionToolCall';

import type { OpenAiChatCompletionProvider } from '../providers/openai/chat';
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

  // Structured calls take precedence over any accompanying MCP text.
  let text = typeof output === 'string' ? output : '';
  if (output && typeof output === 'object') {
    if ('tool_calls' in output) {
      output = output.tool_calls as string | object;
    } else if (
      !Array.isArray(output) &&
      'content' in output &&
      typeof output.content === 'string'
    ) {
      text = output.content;
    }
  }
  if (/^[ \t]*MCP Tool Error\b/m.test(text)) {
    const error = /^[ \t]*MCP Tool Error \(([^()\r\n]+)\): (.+)/m.exec(text);
    return verdict(
      false,
      `MCP tool call failed for ${error?.[1] ?? 'unknown'}: ${error?.[2] ?? 'unknown error'}`,
    );
  }

  const toolsOutput = output as {
    type: 'function';
    function: { arguments: string; name: string };
  }[];
  if (
    !Array.isArray(toolsOutput) ||
    toolsOutput.length === 0 ||
    // findIndex also visits missing entries in sparse arrays.
    toolsOutput.findIndex(
      (toolCall) =>
        typeof toolCall?.function?.name !== 'string' ||
        typeof toolCall?.function?.arguments !== 'string',
    ) !== -1
  ) {
    return verdict(
      false,
      'OpenAI did not return a valid-looking tools response. Expected a structured function call.',
    );
  }

  let tools: unknown = (provider as OpenAiChatCompletionProvider).config?.tools;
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
        (tool.type === 'function' && !('function' in tool)),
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
    const functions = tools.filter((tool) => tool.type === 'function').map((tool) => tool.function);
    for (const toolOutput of toolsOutput) {
      validateFunctionCall(toolOutput.function, functions, test.vars);
    }
    return verdict(true, 'Assertion passed');
  } catch (err) {
    return toolCallErrorVerdict(assertion, inverse, err, 'OpenAI tools call');
  }
};
