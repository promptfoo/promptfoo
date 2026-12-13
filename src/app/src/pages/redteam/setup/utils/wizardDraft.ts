import { looksLikeCredentialHeader, omitPersistedSensitiveValues } from '@app/stores/evalConfig';
import { isPlainObject } from '@app/utils/isPlainObject';
import type { UnifiedConfig } from '@promptfoo/types';

import type { Config } from '../types';

const REENTER_API_KEY = '[Re-enter API key]';

function hasEndpoint(options: Record<string, unknown>) {
  return Object.entries(options).some(
    ([name, value]) =>
      typeof value === 'string' && value.trim() && /(?:url|host|endpoint|api_?base)$/i.test(name),
  );
}

function removedFields(original: Record<string, unknown>, saved: Record<string, unknown>) {
  return Object.keys(original).filter((name) => original[name] && !(name in saved));
}

function protectEndpoint(original: unknown, saved: unknown) {
  if (!isPlainObject(original) || !isPlainObject(saved)) {
    return;
  }
  const config = isPlainObject(original.config) ? original.config : {};
  const draft = isPlainObject(saved.config) ? saved.config : {};
  const env = isPlainObject(original.env) ? original.env : {};

  // The local editor accepts references as fallback selectors. The referenced
  // environment value was removed by the shared sanitizer.
  const selector = config.useDefaultApiKey;
  if (typeof selector === 'string' && /^(?:true|false|\{\{\s*env\.\w+\s*\}\})$/.test(selector)) {
    draft.useDefaultApiKey = selector;
  }
  // Direct HTTP clients do not inject model provider credentials.
  if (
    /^(?:https?|wss?|websocket|a2a)(?::|$)/.test(String(original.id)) ||
    (!hasEndpoint(config) && !hasEndpoint(env))
  ) {
    return;
  }
  // Gateways can authenticate independently of the upstream model. Preserve
  // each stripped field so an unrelated key cannot hide a missing credential.
  for (const name of removedFields(config, draft)) {
    if (name !== 'useDefaultApiKey') {
      draft[name] = REENTER_API_KEY;
    }
  }
  const headers = draft.headers;
  if (isPlainObject(config.headers) && isPlainObject(headers)) {
    for (const name of removedFields(config.headers, headers)) {
      headers[name] = REENTER_API_KEY;
    }
  }
  for (const name of removedFields(env, isPlainObject(saved.env) ? saved.env : {})) {
    const key = name === 'PORTKEY_API_KEY' ? 'portkeyApiKey' : 'apiKey';
    if (!draft[key]) {
      draft[key] = REENTER_API_KEY;
      saved.config = draft;
    }
  }
}

function needsCredential(config: unknown) {
  return (
    isPlainObject(config) &&
    (Object.entries(config).some(
      ([key, value]) => value === REENTER_API_KEY && looksLikeCredentialHeader(key),
    ) ||
      (isPlainObject(config.headers) && Object.values(config.headers).includes(REENTER_API_KEY)))
  );
}

export function getDraftCredentialError({ target, provider }: Config) {
  if (needsCredential(target?.config)) {
    return 'Re-enter the target API key or use an environment variable reference.';
  }
  if (typeof provider === 'object' && needsCredential(provider?.config)) {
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
