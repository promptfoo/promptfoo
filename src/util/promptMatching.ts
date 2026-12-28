import { sha256 } from './createHash';

import type { Prompt, TestSuite } from '../types/index';

/** Returns an own label/ID override without copying its array; undefined means no override. */
export function getProviderPromptOverride(
  provider: TestSuite['providers'][number],
  map: TestSuite['providerPromptMap'],
): string[] | undefined {
  const ownSelectors = (key: string) =>
    map && Object.prototype.hasOwnProperty.call(map, key) ? map[key] : undefined;
  return (provider.label ? ownSelectors(provider.label) : undefined) ?? ownSelectors(provider.id());
}

/** Match a label or ID exactly, by namespace ("group"), or by wildcard ("group*"). */
export function createReferenceMatcher(ref: string) {
  const prefix = ref.endsWith('*') ? ref.slice(0, -1) : `${ref}:`;
  return (value?: string, exact = ref) =>
    typeof value === 'string' && (value === exact || value.startsWith(prefix));
}

export function doesPromptRefMatch(ref: string, prompt: Prompt): boolean {
  const matches = createReferenceMatcher(ref);
  return matches(prompt.label) || matches(prompt.id || undefined);
}

/**
 * Checks if a prompt is allowed based on a list of allowed prompt references.
 *
 * @param prompt - The prompt to check
 * @param allowedPrompts - Array of allowed prompt references (labels, IDs, or patterns).
 *                         If undefined, all prompts are allowed.
 *                         If empty array, no prompts are allowed.
 * @returns true if the prompt is allowed
 */
export function isPromptAllowed(prompt: Prompt, allowedPrompts: string[] | undefined): boolean {
  return (
    !Array.isArray(allowedPrompts) || allowedPrompts.some((ref) => doesPromptRefMatch(ref, prompt))
  );
}

// File prompts expand before selection. Match their callable identity without
// embedding executable paths or live functions in serialized evaluation results.
export const callableSources = new WeakMap<
  NonNullable<Prompt['function']>,
  { index: number; file?: string }
>();

/** Identify a shared input across providers, even when different prompts reuse a label. */
export function promptContentId({ raw, label }: Pick<Prompt, 'raw' | 'label'>): string {
  return sha256(JSON.stringify([raw, label]));
}
