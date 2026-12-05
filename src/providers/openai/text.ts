import { OpenAiChatCompletionProvider } from './chat';
import { OpenAiResponsesProvider } from './responses';
import { canMigrateOpenAiTextToResponses } from './util';

import type { OpenAiGenericProvider } from './index';

type TextProviderOptions = NonNullable<ConstructorParameters<typeof OpenAiGenericProvider>[1]> & {
  config?: Record<string, unknown>;
};

export function createOpenAiTextProvider(modelName: string, options: TextProviderOptions = {}) {
  return canMigrateOpenAiTextToResponses(modelName, options)
    ? new OpenAiResponsesProvider(modelName, { ...options, preserveChatDefaults: true })
    : new OpenAiChatCompletionProvider(modelName, options);
}
