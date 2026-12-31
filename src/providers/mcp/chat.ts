import { AzureChatCompletionProvider } from '../azure/chat';
import { OpenAiChatCompletionProvider } from '../openai/chat';

import type { ApiProvider } from '../../types/index';

/** Omit tool parameters together for a text-only Chat request. */
export function omitChatTools(
  provider: ApiProvider,
  overrides: Record<string, unknown>,
  callsDenied: boolean,
) {
  if (
    (provider.config?.mcp?.enabled ||
      (!callsDenied && provider.config?.passthrough?.parallel_tool_calls === false)) &&
    (provider instanceof OpenAiChatCompletionProvider ||
      provider instanceof AzureChatCompletionProvider)
  ) {
    // Chat injects discovered tools before merging passthrough. A selector
    // or parallel_tool_calls (even false) requires a matching tools list.
    overrides.passthrough = {
      ...(overrides.passthrough ?? provider.config.passthrough),
      tools: undefined,
      tool_choice: undefined,
      parallel_tool_calls: undefined,
    };
  }
}
