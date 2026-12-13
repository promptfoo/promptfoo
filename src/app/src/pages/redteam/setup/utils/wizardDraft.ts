import { omitPersistedSensitiveValues } from '@app/stores/evalConfig';
import { isPlainObject } from '@app/utils/isPlainObject';
import { hasCustomOpenAiBaseUrl } from '../components/Targets/helpers';
import type { UnifiedConfig } from '@promptfoo/types';

import type { Config } from '../types';

const REENTER_API_KEY = '[Re-enter API key]';

function removedField(original: unknown, saved: unknown) {
  return (
    isPlainObject(original) &&
    Object.keys(original).some((name) => !isPlainObject(saved) || !(name in saved))
  );
}

function protectEndpoint(original: unknown, saved: unknown) {
  if (!isPlainObject(original) || !isPlainObject(saved)) {
    return;
  }
  const config = isPlainObject(original.config) ? original.config : {};
  const draft = isPlainObject(saved.config) ? saved.config : {};
  const env = isPlainObject(original.env) ? original.env : {};
  const endpoint =
    config.apiHost || config.apiBaseUrl
      ? config
      : {
          apiHost: env.OPENAI_API_HOST,
          apiBaseUrl: env.OPENAI_API_BASE_URL || env.OPENAI_BASE_URL,
        };

  // A gateway could inherit a server credential after removing a provider-local override.
  if (
    hasCustomOpenAiBaseUrl(endpoint) &&
    !draft.apiKey &&
    (config.apiKey || removedField(config.headers, draft.headers) || removedField(env, saved.env))
  ) {
    draft.apiKey = REENTER_API_KEY;
    saved.config = draft;
  }
  // The local editor accepts references as fallback selectors. The referenced
  // environment value was removed by the shared sanitizer.
  const selector = config.useDefaultApiKey;
  if (typeof selector === 'string' && /^(?:true|false|\{\{\s*env\.\w+\s*\}\})$/.test(selector)) {
    draft.useDefaultApiKey = selector;
  }
}

export function getDraftCredentialError({ target, provider }: Config) {
  if (target?.config?.apiKey === REENTER_API_KEY) {
    return 'Re-enter the target API key or use an environment variable reference.';
  }
  if (typeof provider === 'object' && provider?.config?.apiKey === REENTER_API_KEY) {
    return 'Re-enter the test generation API key or use an environment variable reference.';
  }
  return null;
}

// Map wizard fields to the evaluation editor's credential-aware draft format.
export function wizardDraft(config: Config): Config | undefined {
  const { target, provider, plugins, strategies, ...rest } = config;
  const { targets, redteam, ...draft } = omitPersistedSensitiveValues({
    ...rest,
    targets: [target],
    redteam: { provider, plugins, strategies },
  } as Partial<UnifiedConfig>);
  if (!Array.isArray(targets) || !redteam) {
    return undefined;
  }

  const saved = { ...draft, ...redteam, target: targets[0] } as Config;
  // These are variable descriptions. Names such as "session_token" are valid.
  if (target?.inputs) {
    saved.target.inputs = target.inputs;
  }
  protectEndpoint(target, saved.target);
  protectEndpoint(provider, saved.provider);
  return saved;
}
