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

  let toolsOutput: unknown = output;
  let text: string | undefined;
  if (typeof output === 'string') {
    text = output;
  } else if (output && typeof output === 'object') {
    if ('tool_calls' in output) {
      toolsOutput = output.tool_calls;
    } else if (
      !Array.isArray(output) &&
      'content' in output &&
      typeof output.content === 'string'
    ) {
      text = output.content;
    }
  }

  // MCP display text is untrusted. Keep names and error bodies out of persisted grades.
  if (text && /^[ \t]*MCP Tool Error\b/m.test(text)) {
    return verdict(
      false,
      'Output contains an MCP tool error record. Expected a structured function call.',
    );
  }
  const invalidShape = () =>
    verdict(
      false,
      'OpenAI did not return a valid-looking tools response. Expected a structured function call.',
    );
  if (!Array.isArray(toolsOutput) || toolsOutput.length === 0) {
    return invalidShape();
  }

  const functionCalls: { name: string; arguments: string }[] = [];
  for (const toolCall of toolsOutput) {
    const fn = toolCall?.function;
    if (typeof fn?.name !== 'string' || typeof fn.arguments !== 'string') {
      return invalidShape();
    }
    // Validate the fields of this tool call. The shared validator also accepts legacy wrappers.
    functionCalls.push({ name: fn.name, arguments: fn.arguments });
  }

  let tools: unknown = (provider as OpenAiChatCompletionProvider | undefined)?.config?.tools;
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
    const functions = tools
      .filter((tool) => tool.type === 'function' && 'function' in tool)
      .map((tool) => tool.function);
    for (const functionCall of functionCalls) {
      validateFunctionCall(functionCall, functions, test.vars);
    }
    return verdict(true, 'Assertion passed');
  } catch (err) {
    return toolCallErrorVerdict(assertion, inverse, err, 'OpenAI tools call');
  }
};
