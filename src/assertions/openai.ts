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

  const invalidShape = () =>
    verdict(
      false,
      'OpenAI did not return a valid-looking tools response. Expected a structured function call.',
    );
  const functionsToCheck: { name: string; arguments: string }[] = [];
  try {
    const calls =
      output && typeof output === 'object' && 'tool_calls' in output ? output.tool_calls : output;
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
    const count = calls.length;
    for (let i = 0; i < count; i++) {
      const item = Object.prototype.hasOwnProperty.call(calls, i) ? calls[i] : undefined;
      if (item?.type !== undefined && item.type !== 'function') {
        return invalidShape();
      }
      const { name, arguments: args } = item?.function ?? {};
      if (typeof name !== 'string' || typeof args !== 'string') {
        return invalidShape();
      }
      functionsToCheck.push({ name, arguments: args });
    }
  } catch {
    // A provider object may have unreadable getters. Never persist their error messages.
    return invalidShape();
  }

  try {
    const configured = provider?.config?.tools;
    const tools =
      configured && ((await maybeLoadToolsFromExternalFile(configured, test.vars)) ?? configured);
    // Configuration failures cannot pass an inverse assertion.
    const invalidConfig = (reason: string) => ({ pass: false, score: 0, reason, assertion });
    if (!tools) {
      return invalidConfig('No tools configured in provider, but output contains tool calls');
    }
    const invalidDefinition = 'Expected tools to be an array of tool definitions';
    if (!Array.isArray(tools)) {
      return invalidConfig(invalidDefinition);
    }
    const functions = [];
    for (const tool of tools) {
      if (typeof tool?.type !== 'string') {
        return invalidConfig(invalidDefinition);
      }
      if (tool.type === 'function') {
        const definition = 'function' in tool ? tool.function : tool;
        if (typeof definition?.name !== 'string') {
          return invalidConfig(invalidDefinition);
        }
        functions.push(definition);
      }
    }
    for (const call of functionsToCheck) {
      validateFunctionCall(call, functions, test.vars);
    }
    return verdict(true, 'Assertion passed');
  } catch (err) {
    return toolCallErrorVerdict(assertion, inverse, err, 'OpenAI tools call');
  }
};
