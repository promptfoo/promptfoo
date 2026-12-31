import { AzureChatCompletionProvider } from './azure/chat';
import { AzureResponsesProvider } from './azure/responses';
import { AwsBedrockConverseProvider } from './bedrock/converse';
import { ClaudeCodeSDKProvider } from './claude-agent-sdk';
import { OpenAiChatCompletionProvider } from './openai/chat';
import { OpenAiResponsesProvider } from './openai/responses';

import type { ApiProvider } from '../types/index';

// Both synthesis steps parse the final answer. Setting showThinking on a
// migrated Responses provider selects Chat and loses the response history.
export function answerOnlyConfig(provider: ApiProvider) {
  return provider instanceof OpenAiResponsesProvider
    ? { suppressReasoningOutput: true }
    : { showThinking: false };
}

/** Keep native defaults and late-bound tools out of text conversion. */
export function applyConversionOverrides(
  provider: ApiProvider,
  overrides: Record<string, unknown>,
  callsDenied: boolean,
) {
  if (provider instanceof ClaudeCodeSDKProvider) {
    // This SDK treats strings as permission names. Removing its list can enable file reads.
    delete overrides.tools;
    return;
  }
  if (provider instanceof AwsBedrockConverseProvider) {
    // undefined would restore AWS_BEDROCK_STOP, which can include a newline.
    overrides.stopSequences = [];
    // Converse uses this choice to disable both tool loading and callback dispatch.
    overrides.tool_choice = 'none';
    return;
  }

  const isChat =
    provider instanceof OpenAiChatCompletionProvider ||
    provider instanceof AzureChatCompletionProvider;
  // These adapters render tool references at request time. A string can load
  // multiple functions, even if it does not yet look like a file reference.
  if (
    !callsDenied &&
    overrides.tool_choice !== 'none' &&
    (isChat ||
      provider instanceof OpenAiResponsesProvider ||
      provider instanceof AzureResponsesProvider)
  ) {
    overrides.tools = undefined;
  }

  const { mcp, mcp_servers, passthrough } = provider.config ?? {};
  if (
    (mcp?.enabled ||
      mcp_servers?.length ||
      passthrough?.mcp_servers?.length ||
      (!callsDenied && passthrough?.parallel_tool_calls === false)) &&
    isChat
  ) {
    // TrueFoundry adds gateway servers from its instance after the Chat body is built.
    overrides.mcp_servers = undefined;
    // Chat injects discovered tools before merging passthrough. A selector
    // or parallel_tool_calls (even false) requires a matching tools list.
    overrides.passthrough = {
      ...(overrides.passthrough ?? passthrough),
      mcp_servers: undefined,
      tools: undefined,
      tool_choice: undefined,
      parallel_tool_calls: undefined,
    };
  }
}
