import { isProviderOptionsMap } from '@app/pages/redteam/setup/components/Targets/helpers';
import { isRecord } from '@app/utils/isRecord';
import type { ProviderOptions, UnifiedConfig } from '@promptfoo/types';

function hasText(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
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

    if (hasText(provider.id)) {
      return [provider as ProviderOptions];
    }

    // The provider loader accepts one route per map, optionally with a different identity.
    if (!isProviderOptionsMap(provider) || Object.keys(provider).length !== 1) {
      return [];
    }
    const [[route, options]] = Object.entries(provider);
    return hasText(route) && isRecord(options)
      ? [{ ...options, id: hasText(options.id) ? options.id : route }]
      : [];
  });
}

export function hasProviderAlias(provider: unknown): boolean {
  return (
    isProviderOptionsMap(provider) &&
    Object.entries(provider).some(
      ([route, options]) => isRecord(options) && hasText(options.id) && options.id !== route,
    )
  );
}

export function normalizePrompts(prompts: UnifiedConfig['prompts'] | undefined): string[] {
  return normalizePromptsForJob(prompts)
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
    return Object.entries(prompts).flatMap(([raw, label]) =>
      hasText(raw) && hasText(label) ? [{ raw, label }] : [],
    );
  }

  return hasText(prompts) ? [prompts] : [];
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
