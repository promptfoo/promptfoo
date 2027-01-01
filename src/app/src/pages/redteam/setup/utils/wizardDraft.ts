import { looksLikeCredentialValue, omitPersistedSensitiveValues } from '@app/stores/evalConfig';
import { isPlainObject } from '@app/utils/isPlainObject';
import { redactAzureBlobSasTokens } from '@promptfoo/util/sanitizer';
import type { UnifiedConfig } from '@promptfoo/types';

import type { Config } from '../types';

const MISSING = '[Re-enter credential]';
// URL-safe and distinct from literal [REDACTED] in request or policy text.
const INLINE_MISSING = 'PROMPTFOO-REENTER-CREDENTIAL';
// Test vars are user data. Reserve a distinct marker for redacted references.
const MISSING_VAR = '[Re-enter referenced credential]';

function safeReference(name: string, value: unknown) {
  return (
    typeof value === 'string' &&
    (name === 'credentials'
      ? /^file:\/\/[^?#@]+$/.test(value) && !looksLikeCredentialValue(value)
      : name === 'useDefaultApiKey' && /^(?:true|false|\{\{\s*env\.\w+\s*\}\})$/.test(value))
  );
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
      markMissing(
        value,
        saved[name],
        name === 'config' ? original.id : undefined,
        inVars || name === 'vars',
      );
    } else if (value !== undefined && !(name in saved) && !/[?&]|:\/\//.test(name)) {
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

// Prompt text and expected outputs can contain the human-readable markers.
// The URL-safe marker is reserved everywhere, including map keys and raw prompts.
const OVERRIDE_FIELDS = new Set(['config', 'provider', 'providers', 'options', 'metadata']);
function needsCredential(
  value: unknown,
  scope?: 'overrides' | 'data' | 'vars',
  seen = new WeakSet<object>(),
): boolean {
  if (typeof value === 'string') {
    return (
      value.includes(INLINE_MISSING) ||
      (value === MISSING_VAR && (!scope || scope === 'vars')) ||
      (!scope && (value === MISSING || value === '[Re-enter API key]'))
    );
  }
  if (!value || typeof value !== 'object' || seen.has(value)) {
    return false;
  }
  seen.add(value);
  return Object.entries(value).some(([key, child]) => {
    if (key.includes(INLINE_MISSING)) {
      return true;
    }
    if (scope === 'overrides' && !Array.isArray(value) && key !== 'assert') {
      return needsCredential(child, OVERRIDE_FIELDS.has(key) ? undefined : 'data');
    }
    return needsCredential(child, scope, seen);
  });
}

const RESTORE_OVERRIDE =
  'A saved configuration override needs credentials. Use Load Config to restore it or Reset Config to start over.';

export function getTargetCredentialError(config: Partial<Config>) {
  const { target } = config;
  if (needsCredential([target?.id, target?.config]) || needsCredential(target?.inputs, 'data')) {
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
  const { targets, redteam, ...draft } = omitPersistedSensitiveValues(
    {
      ...rest,
      targets: [{ ...target, inputs: undefined }],
      redteam: { provider, plugins, strategies },
    } as Partial<UnifiedConfig>,
    INLINE_MISSING,
  );
  if (!Array.isArray(targets) || !redteam) {
    return undefined;
  }

  const saved = { ...draft, ...redteam, target: targets[0] } as Config;
  // Input keys like session_token name variables. Scrub their descriptions without dropping keys.
  saved.target.inputs = redactAzureBlobSasTokens(target?.inputs, INLINE_MISSING);
  markMissing(config, saved);
  return saved;
}
