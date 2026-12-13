import { isProviderOptionKey } from '@promptfoo/validators/providers';
import { isRecord } from './assertionValueValidation';
import type { ProviderOptions, UnifiedConfig } from '@promptfoo/types';

function hasText(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

function isProviderOptionsShape(value: Record<string, unknown>): boolean {
  return Object.keys(value).some(isProviderOptionKey);
}

function isProviderMapShape(value: Record<string, unknown>): boolean {
  const entries = Object.values(value);
  return (
    entries.length > 0 &&
    entries.every(
      (entry) => isRecord(entry) && (typeof entry.id === 'string' || isProviderOptionsShape(entry)),
    )
  );
}

export function normalizeProviders(
  providers: UnifiedConfig['providers'] | undefined,
): ProviderOptions[] {
  const providerList = Array.isArray(providers) ? providers : providers ? [providers] : [];

  return providerList.flatMap((provider) => {
    if (typeof provider === 'string') {
      return hasText(provider) ? [{ id: provider }] : [];
    }

    if (!isRecord(provider)) {
      return [];
    }

    if (!isProviderMapShape(provider) && isProviderOptionsShape(provider)) {
      const providerOptions = provider as ProviderOptions;
      return hasText(providerOptions.id) ? [providerOptions] : [];
    }

    return Object.entries(provider).flatMap(([id, providerOptions]) => {
      if (!isRecord(providerOptions)) {
        return [];
      }

      const providerId = hasText(providerOptions.id) ? providerOptions.id : id;
      return hasText(providerId) ? [{ ...providerOptions, id: providerId }] : [];
    });
  });
}

export function normalizePrompts(prompts: UnifiedConfig['prompts'] | undefined): string[] {
  if (isRecord(prompts)) {
    return Object.entries(prompts).flatMap(([raw, label]) =>
      hasText(raw) && typeof label === 'string' ? [raw] : [],
    );
  }

  const list = Array.isArray(prompts) ? prompts : [prompts];
  return list
    .map((prompt) => {
      if (!isRecord(prompt)) {
        return prompt;
      }
      return hasText(prompt.raw) ? prompt.raw : prompt.id;
    })
    .filter(hasText);
}

export function normalizePromptsForJob(
  prompts: UnifiedConfig['prompts'] | undefined,
): Array<string | Record<string, unknown>> {
  if (Array.isArray(prompts)) {
    return prompts as Array<string | Record<string, unknown>>;
  }

  if (isRecord(prompts)) {
    // Setup counts any prompt text, but job entries also need a nonblank label.
    return Object.entries(prompts).flatMap(([raw, label]) =>
      hasText(raw) && hasText(label) ? [{ raw, label }] : [],
    );
  }

  return normalizePrompts(prompts);
}

export function countTests(tests: UnifiedConfig['tests'] | undefined): number {
  if (Array.isArray(tests)) {
    return tests.length;
  }

  if (typeof tests === 'string') {
    return tests.trim() === '' ? 0 : 1;
  }

  return tests ? 1 : 0;
}
