import { generateIdFromPrompt } from '../models/prompt';

import type { Prompt, TestSuite } from '../types/index';

/** Match saved columns to authored IDs without collapsing ambiguous prompt definitions. */
export function promptIdentityCandidates(prompts: Prompt[]): Map<string, Set<string | undefined>> {
  const identities = new Map<string, Set<string | undefined>>();
  for (const prompt of prompts) {
    const key = JSON.stringify([generateIdFromPrompt(prompt), prompt.raw, prompt.label]);
    const ids = identities.get(key) ?? new Set<string | undefined>();
    ids.add(prompt.id);
    identities.set(key, ids);
  }
  return identities;
}

/** Returns an own label/ID override without copying its array; undefined means no override. */
export function getProviderPromptOverride(
  provider: Pick<TestSuite['providers'][number], 'label' | 'id'>,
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
