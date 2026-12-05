import { resolveProviderEnv } from '../env';
import { OpenAiChatCompletionProvider } from './chat';
import { type OpenAiGenericProvider, resolveOpenAiApiUrl } from './index';
import { OpenAiResponsesProvider } from './responses';
import { requiresOpenAiChat } from './routing';
import { isOpenAiFirstPartyApiUrl } from './util';

type TextProviderOptions = NonNullable<ConstructorParameters<typeof OpenAiGenericProvider>[1]> & {
  config?: Record<string, unknown>;
};

/** Choose an endpoint for text providers that previously defaulted to Chat Completions. */
export function canMigrateOpenAiTextToResponses(
  modelName: string,
  { config, env }: TextProviderOptions = {},
): boolean {
  return (
    isOpenAiFirstPartyApiUrl(resolveOpenAiApiUrl(config, env)) &&
    !requiresOpenAiChat(config, modelName) &&
    !resolveProviderEnv(env, ['OPENAI_PRESENCE_PENALTY', 'OPENAI_FREQUENCY_PENALTY'])
  );
}

export function createOpenAiTextProvider(modelName: string, options: TextProviderOptions = {}) {
  return canMigrateOpenAiTextToResponses(modelName, options)
    ? new OpenAiResponsesProvider(modelName, { ...options, preserveChatDefaults: true })
    : new OpenAiChatCompletionProvider(modelName, options);
}
