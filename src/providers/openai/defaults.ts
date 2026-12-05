import { OpenAiEmbeddingProvider } from './embedding';
import { OpenAiModerationProvider } from './moderation';
import { OpenAiResponsesProvider } from './responses';
import { createOpenAiTextProvider } from './text';
import { canMigrateOpenAiTextToResponses } from './util';

import type { EnvOverrides } from '../../contracts/env';

const DEFAULT_OPENAI_MODEL = 'gpt-6-sol';

function createTextProviders(env?: EnvOverrides) {
  return {
    gradingProvider: createOpenAiTextProvider(DEFAULT_OPENAI_MODEL, { env }),
    gradingJsonProvider: createOpenAiTextProvider(DEFAULT_OPENAI_MODEL, {
      env,
      config: { response_format: { type: 'json_object' } },
    }),
    suggestionsProvider: createOpenAiTextProvider(DEFAULT_OPENAI_MODEL, { env }),
  };
}

function createProviders(env?: EnvOverrides) {
  return {
    ...createTextProviders(env),
    embeddingProvider: new OpenAiEmbeddingProvider('text-embedding-3-large', { env }),
    moderationProvider: new OpenAiModerationProvider('omni-moderation-latest', { env }),
    webSearchProvider: new OpenAiResponsesProvider(DEFAULT_OPENAI_MODEL, {
      env,
      config: { tools: [{ type: 'web_search' }] },
    }),
  };
}

const defaults = createProviders();
const defaultUsesResponses = defaults.gradingProvider instanceof OpenAiResponsesProvider;
let alternateTextProviders: ReturnType<typeof createTextProviders> | undefined;

export const {
  embeddingProvider: DefaultEmbeddingProvider,
  gradingProvider: DefaultGradingProvider,
  gradingJsonProvider: DefaultGradingJsonProvider,
  suggestionsProvider: DefaultSuggestionsProvider,
  moderationProvider: DefaultModerationProvider,
  webSearchProvider: DefaultWebSearchProvider,
} = defaults;

/** Bind explicit helper overrides to the providers used after selection. */
export function getOpenAiProviders(env?: EnvOverrides) {
  if (env) {
    return createProviders(env);
  }

  // Suite and provider scopes can override the endpoint after module initialization.
  if (canMigrateOpenAiTextToResponses(DEFAULT_OPENAI_MODEL) === defaultUsesResponses) {
    return { ...defaults };
  }
  alternateTextProviders ??= createTextProviders();
  return { ...defaults, ...alternateTextProviders };
}
