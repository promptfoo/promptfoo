import { credentialTemplatePaths, omitPersistedSensitiveValues } from '@app/stores/evalConfig';
import { isPlainObject } from '@app/utils/isPlainObject';
import type { UnifiedConfig } from '@promptfoo/types';

import type { Config } from '../types';

const REENTER_API_KEY = '[Re-enter API key]';

function hasOption(
  options: unknown,
  matches: (name: string, value: unknown) => boolean,
  seen = new WeakSet<object>(),
): boolean {
  if (!options || typeof options !== 'object' || seen.has(options)) {
    return false;
  }
  seen.add(options);
  return Object.entries(options).some(
    ([name, value]) => matches(name, value) || hasOption(value, matches, seen),
  );
}

function removedEnvNames(original: unknown, saved: unknown) {
  return isPlainObject(original)
    ? Object.keys(original).filter((name) => !isPlainObject(saved) || !(name in saved))
    : [];
}

function protectEndpoint(original: unknown, saved: unknown, removedConfigEnv: string[]) {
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
  const gateway =
    !/^(?:https?|wss?|websocket|a2a)(?::|$)/.test(String(original.id)) &&
    hasOption(
      saved,
      (name, value) =>
        typeof value === 'string' &&
        value.trim() !== '' &&
        /(?:url|host|endpoint|api_?base)$/i.test(name),
    );
  const implicit = new Set(removedEnvNames(env, saved.env));
  const removed = new Set([...implicit, ...removedConfigEnv]);

  function protectFields(fields: unknown, stored: unknown) {
    // The sanitizer keeps opaque schemas by reference. Never modify the live configuration.
    if (fields === stored) {
      return;
    }
    if (Array.isArray(fields) && Array.isArray(stored)) {
      fields.forEach((value, i) => protectFields(value, stored[i]));
      return;
    }
    if (!isPlainObject(fields) || !isPlainObject(stored)) {
      return;
    }
    for (const [name, value] of Object.entries(fields)) {
      if (name === 'useDefaultApiKey') {
        continue;
      }
      if (gateway && value && !(name in stored)) {
        stored[name] = REENTER_API_KEY;
      }
      // A surviving template must not switch from a local override to the
      // server's value. Mark the field that needs editing, not an unrelated key.
      for (const [scope, variable] of credentialTemplatePaths(value)) {
        if (scope === 'env' && removed.has(variable)) {
          stored[name] = REENTER_API_KEY;
          implicit.delete(variable);
        }
      }
      protectFields(value, stored[name]);
    }
  }

  protectFields(config, draft);
  // A gateway may also select a credential directly from its provider environment.
  if (gateway) {
    for (const name of implicit) {
      const key = name === 'PORTKEY_API_KEY' ? 'portkeyApiKey' : 'apiKey';
      if (!draft[key]) {
        draft[key] = REENTER_API_KEY;
        saved.config = draft;
      }
    }
  }
}

function needsCredential(config: unknown) {
  return hasOption(config, (_, value) => value === REENTER_API_KEY);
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
  const removedEnv = removedEnvNames('env' in rest ? rest.env : undefined, draft.env);
  protectEndpoint(target, saved.target, removedEnv);
  protectEndpoint(provider, saved.provider, removedEnv);
  return saved;
}
