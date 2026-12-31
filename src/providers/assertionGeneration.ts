import { AzureChatCompletionProvider } from './azure/chat';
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

/** Omit tool parameters together for a text-only Chat request. */
export function omitChatTools(
  provider: ApiProvider,
  overrides: Record<string, unknown>,
  callsDenied: boolean,
) {
  const { mcp, mcp_servers, passthrough } = provider.config ?? {};
  if (
    (mcp?.enabled ||
      mcp_servers?.length ||
      passthrough?.mcp_servers?.length ||
      (!callsDenied && passthrough?.parallel_tool_calls === false)) &&
    (provider instanceof OpenAiChatCompletionProvider ||
      provider instanceof AzureChatCompletionProvider)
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
