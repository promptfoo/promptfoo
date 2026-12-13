import { omitPersistedSensitiveValues } from '@app/stores/evalConfig';
import { isPlainObject } from '@app/utils/isPlainObject';
import { hasCustomOpenAiBaseUrl } from '../components/Targets/helpers';
import type { UnifiedConfig } from '@promptfoo/types';

import type { Config } from '../types';

const REENTER_API_KEY = '[Re-enter API key]';

function protectEndpoint(original: unknown, saved: unknown) {
  if (!isPlainObject(original) || !isPlainObject(saved)) {
    return;
  }
  // A missing key can make a custom gateway inherit the server's default key.
  if (hasCustomOpenAiBaseUrl(original) && !saved.apiKey) {
    const headers = saved.headers;
    const removedHeader =
      isPlainObject(original.headers) &&
      Object.keys(original.headers).some((name) => !isPlainObject(headers) || !(name in headers));
    if (original.apiKey || removedHeader) {
      saved.apiKey = REENTER_API_KEY;
    }
  }
  // The local editor accepts references as fallback selectors. The referenced
  // environment value was removed by the shared sanitizer.
  const selector = original.useDefaultApiKey;
  if (typeof selector === 'string' && /^(?:true|false|\{\{\s*env\.\w+\s*\}\})$/.test(selector)) {
    saved.useDefaultApiKey = selector;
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
  protectEndpoint(target?.config, saved.target?.config);
  if (typeof provider === 'object' && typeof saved.provider === 'object') {
    protectEndpoint(provider?.config, saved.provider?.config);
  }
  return saved;
}
