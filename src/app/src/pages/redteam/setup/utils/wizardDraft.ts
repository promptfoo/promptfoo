import {
  credentialTemplatePaths,
  looksLikeCredential,
  omitPersistedSensitiveValues,
} from '@app/stores/evalConfig';
import { isPlainObject } from '@app/utils/isPlainObject';
import type { UnifiedConfig } from '@promptfoo/types';

import type { Config } from '../types';

const REENTER_API_KEY = '[Re-enter API key]';

function removedEnvNames(original: unknown, saved: unknown) {
  return isPlainObject(original)
    ? Object.keys(original).filter((name) => !isPlainObject(saved) || !(name in saved))
    : [];
}

function protectProviderCredentials(original: unknown, saved: unknown, removedConfigEnv: string[]) {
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
  // Model providers can inherit a server key independently of how their
  // destination is selected (domain, deployment, CLI settings, environment).
  const model = !/^(?:https?|wss?|websocket|a2a|browser)(?::|$)/.test(String(original.id));
  const scoped = removedEnvNames(env, saved.env);
  const removed = new Set([...scoped, ...removedConfigEnv]);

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
      if (model && value && !(name in stored) && !/^cookies?$/i.test(name)) {
        // A file reference names a credential kept on the server; it is not the secret.
        stored[name] =
          typeof value === 'string' && value.startsWith('file://') ? value : REENTER_API_KEY;
      }
      // A surviving template must not switch from a local override to the
      // server's value. Mark the field that needs editing, not an unrelated key.
      for (const [scope, variable] of credentialTemplatePaths(value)) {
        if (scope === 'env' && removed.has(variable)) {
          stored[name] = REENTER_API_KEY;
        }
      }
      protectFields(value, stored[name]);
    }
  }

  protectFields(config, draft);
  // Even a retained template can render empty and trigger server key fallback.
  // A reference in a header is independent of the provider's own credential.
  if (model) {
    for (const name of scoped) {
      if (
        looksLikeCredential(name) ||
        Object.entries(config).some(([key, value]) => /envar$/i.test(key) && value === name)
      ) {
        draft[name === 'PORTKEY_API_KEY' ? 'portkeyApiKey' : 'apiKey'] = REENTER_API_KEY;
        saved.config = draft;
      }
    }
  }
}

function needsCredential(config: unknown, seen = new WeakSet<object>()): boolean {
  if (config === REENTER_API_KEY) {
    return true;
  }
  if (!config || typeof config !== 'object' || seen.has(config)) {
    return false;
  }
  seen.add(config);
  return Object.values(config).some((value) => needsCredential(value, seen));
}

// Grading providers can also be maps (e.g. provider.text). Traverse the
// same provider slots for projection and validation, never user-supplied data.
function nestedProviders(config: Partial<Config>, saved = config) {
  const providers: [object, object][] = [];
  const seen = new WeakSet<object>();
  function visit(value: unknown, draft: unknown, provider = false) {
    if (
      !value ||
      typeof value !== 'object' ||
      !draft ||
      typeof draft !== 'object' ||
      seen.has(draft)
    ) {
      return;
    }
    seen.add(draft);
    if (provider && ('config' in value || 'env' in value)) {
      providers.push([value, draft]);
    }
    for (const [key, child] of Object.entries(value)) {
      if (key !== 'vars' && key !== 'value' && key !== 'prompts') {
        visit(child, Reflect.get(draft, key), provider || /providers?$/i.test(key));
      }
    }
  }
  visit(config.defaultTest, saved.defaultTest);
  visit(config.plugins, saved.plugins);
  visit(config.strategies, saved.strategies);
  return providers;
}

export function getDraftCredentialError(config: Pick<Config, 'target'> & Partial<Config>) {
  const { target, provider } = config;
  if (needsCredential(target?.config)) {
    return 'Re-enter the target API key or use an environment variable reference.';
  }
  if (typeof provider === 'object' && needsCredential(provider?.config)) {
    return 'Re-enter the test generation API key or use an environment variable reference.';
  }
  if (nestedProviders(config).some(([nested]) => needsCredential(nested))) {
    return 'A nested provider needs credentials. Use Load Config to restore a saved configuration or Reset Config to start over.';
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
  protectProviderCredentials(target, saved.target, removedEnv);
  protectProviderCredentials(provider, saved.provider, removedEnv);
  for (const [original, draftProvider] of nestedProviders(config, saved)) {
    protectProviderCredentials(original, draftProvider, removedEnv);
  }
  return saved;
}
