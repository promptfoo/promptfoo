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

  const calls =
    output && typeof output === 'object' && 'tool_calls' in output ? output.tool_calls : output;
  const invalidShape = () =>
    verdict(
      false,
      'OpenAI did not return a valid-looking tools response. Expected a structured function call.',
    );
  if (!Array.isArray(calls) || calls.length === 0) {
    // Display text cannot prove tool execution. Never persist the tool's error body.
    const text = calls && typeof calls === 'object' && 'content' in calls ? calls.content : calls;
    if (typeof text === 'string' && /^[ \t]*MCP Tool Error\b/m.test(text)) {
      return verdict(
        false,
        'Output contains an MCP tool error record. Expected a structured function call.',
      );
    }
    return invalidShape();
  }
  // Snapshot only the two validated fields. A custom iterator can omit malformed slots.
  const functionsToCheck = [];
  const count = calls.length;
  for (let i = 0; i < count; i++) {
    if (!Object.prototype.hasOwnProperty.call(calls, i)) {
      return invalidShape();
    }
    const { name, arguments: args } = calls[i]?.function ?? {};
    if (typeof name !== 'string' || typeof args !== 'string') {
      return invalidShape();
    }
    functionsToCheck.push({ name, arguments: args });
  }

  let tools: unknown = provider?.config?.tools;
  try {
    if (tools) {
      const loadedTools = await maybeLoadToolsFromExternalFile(tools, test.vars);
      tools = loadedTools === undefined ? tools : loadedTools;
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
    for (const call of functionsToCheck) {
      validateFunctionCall(call, functions, test.vars);
    }
    return verdict(true, 'Assertion passed');
  } catch (err) {
    return toolCallErrorVerdict(assertion, inverse, err, 'OpenAI tools call');
  }
};
