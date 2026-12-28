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

  const message = output && typeof output === 'object' ? output : undefined;
  const calls = message && 'tool_calls' in message ? message.tool_calls : output;
  const malformed =
    'OpenAI did not return a valid-looking tools response. Expected a structured function call.';
  if (!Array.isArray(calls) || !calls.length) {
    // Text may explain a failure, but cannot prove that a tool ran.
    const text = message && 'content' in message ? message.content : output;
    const error =
      typeof text === 'string' && /^[ \t]*MCP Tool Error\b(?: \(([^()\r\n]+)\): (.+))?/m.exec(text);
    return verdict(
      false,
      error
        ? `MCP tool call failed for ${error[1] ?? 'unknown'}: ${error[2] ?? 'unknown error'}`
        : malformed,
    );
  }
  // Iteration also visits missing entries in sparse arrays.
  for (const call of calls) {
    if (typeof call?.function?.name !== 'string' || typeof call.function.arguments !== 'string') {
      return verdict(false, malformed);
    }
  }

  try {
    const configured = provider?.config?.tools;
    const tools: unknown =
      configured && ((await maybeLoadToolsFromExternalFile(configured, test.vars)) ?? configured);
    // Tools must be defined when validating tool calls. Missing tools is a
    // configuration error, so it fails under `not-` too.
    if (!tools) {
      throw new Error('No tools configured in provider, but output contains tool calls');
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
      throw new Error('Expected tools to be an array of tool definitions');
    }
    const functions = tools
      .filter((tool) => tool.type === 'function')
      .map((tool) => ('function' in tool ? tool.function : tool));
    for (const toolOutput of calls) {
      validateFunctionCall(toolOutput.function, functions, test.vars);
    }
    return verdict(true, 'Assertion passed');
  } catch (err) {
    return toolCallErrorVerdict(assertion, inverse, err, 'OpenAI tools call');
  }
};
