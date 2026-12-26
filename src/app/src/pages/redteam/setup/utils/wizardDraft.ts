import { looksLikeCredentialValue, omitPersistedSensitiveValues } from '@app/stores/evalConfig';
import { isPlainObject } from '@app/utils/isPlainObject';
import type { UnifiedConfig } from '@promptfoo/types';

import type { Config } from '../types';

const MISSING = '[Re-enter credential]';
// Test vars are user data. Reserve a distinct marker for redacted references.
const MISSING_VAR = '[Re-enter referenced credential]';

function safeReference(name: string, value: unknown) {
  if (typeof value !== 'string') {
    return false;
  }
  return name === 'credentials'
    ? /^file:\/\/[^?#@]+$/.test(value) && !looksLikeCredentialValue(value)
    : name === 'useDefaultApiKey' && /^(?:true|false|\{\{\s*env\.\w+\s*\}\})$/.test(value);
}

// Mark the fields the shared sanitizer actually removed. In particular, keep
// each missing env override in place: replacing several with a single apiKey
// could leave other credentials falling back to the server's environment.
function markMissing(original: unknown, saved: unknown, providerId?: unknown, inVars = false) {
  if (original === saved) {
    return; // Opaque schemas may still belong to the live editor.
  }
  if (Array.isArray(original) && Array.isArray(saved)) {
    original.forEach((item, i) => markMissing(item, saved[i], undefined, inVars));
    return;
  }
  if (!isPlainObject(original) || !isPlainObject(saved)) {
    return;
  }
  for (const [name, value] of Object.entries(original)) {
    if (Object.prototype.hasOwnProperty.call(saved, name)) {
      const clean = saved[name];
      if (
        (name === 'body' || name === 'request' || name === 'value') &&
        typeof value === 'string' &&
        typeof clean === 'string' &&
        value !== clean
      ) {
        saved[name] = markJsonBody(value, clean, name === 'request');
      } else {
        markMissing(
          value,
          clean,
          name === 'config' ? original.id : undefined,
          inVars || name === 'vars',
        );
      }
    } else if (value && !(name in saved) && !/[?&]|:\/\//.test(name)) {
      // Browser cookies are intentionally session-only. Never restore a
      // scrubbed URL map key, which can itself carry a credential.
      if (providerId === 'browser' && name === 'cookies') {
        continue;
      }
      const reference = typeof providerId === 'string' && safeReference(name, value);
      saved[name] = inVars ? MISSING_VAR : reference ? value : MISSING;
    }
  }
}

// JSON bodies can also arrive as strings or inside a raw HTTP request.
// Other string formats already carry [REDACTED] wherever text was scrubbed.
function markJsonBody(original: string, saved: string, raw: boolean) {
  const body = (text: string) => (raw ? text.replace(/^[\s\S]*?\r?\n\r?\n/, '') : text);
  try {
    const clean = body(saved);
    const parsed = JSON.parse(clean);
    markMissing(JSON.parse(body(original)), parsed);
    return saved.slice(0, saved.length - clean.length) + JSON.stringify(parsed);
  } catch {
    return saved;
  }
}

// Check prompt and assertion overrides without treating their free-form
// text or expected outputs as credentials.
const redacted = /\[REDACTED\]|%5BREDACTED%5D/;
function needsCredential(
  value: unknown,
  scope?: 'overrides' | 'vars',
  seen = new WeakSet<object>(),
): boolean {
  if (typeof value === 'string') {
    if (scope) {
      return scope === 'vars' && value === MISSING_VAR;
    }
    return (
      value.includes(MISSING) ||
      value.includes(MISSING_VAR) ||
      redacted.test(value) ||
      value === '[Re-enter API key]'
    );
  }
  if (!value || typeof value !== 'object' || seen.has(value)) {
    return false;
  }
  seen.add(value);
  if (scope === 'overrides' && !Array.isArray(value)) {
    const fields = value as Record<string, unknown>;
    return (
      ['config', 'provider', 'providers', 'options', 'metadata'].some((key) =>
        needsCredential(fields[key]),
      ) || needsCredential(fields.assert, scope, seen)
    );
  }
  return Object.entries(value).some(
    ([key, child]) =>
      (scope === undefined && redacted.test(key)) || needsCredential(child, scope, seen),
  );
}

const RESTORE_OVERRIDE =
  'A saved configuration override needs credentials. Use Load Config to restore it or Reset Config to start over.';

export function getTargetCredentialError(config: Partial<Config>) {
  const { target } = config;
  if (needsCredential([target?.id, target?.config])) {
    return 'Re-enter or remove the missing target credential, or use an environment variable reference.';
  }
  return needsCredential(config.defaultTest?.vars, 'vars') ||
    needsCredential([target?.env, 'env' in config && config.env])
    ? RESTORE_OVERRIDE
    : null;
}

export function getDraftCredentialError(config: Partial<Config>) {
  const targetError = getTargetCredentialError(config);
  if (targetError) {
    return targetError;
  }
  const { provider, defaultTest, prompts, plugins, strategies } = config;
  if (needsCredential(typeof provider === 'object' ? [provider?.id, provider?.config] : provider)) {
    return 'Re-enter or remove the missing test generation credential, or use an environment variable reference.';
  }
  return needsCredential(provider) ||
    needsCredential([defaultTest, prompts, plugins, strategies], 'overrides')
    ? RESTORE_OVERRIDE
    : null;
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
  markMissing(config, saved);
  return saved;
}
