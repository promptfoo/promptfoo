import { isProviderOptionsMap } from '@app/pages/redteam/setup/components/Targets/helpers';
import { isRecord } from '@app/utils/isRecord';
import type { ProviderOptions, UnifiedConfig } from '@promptfoo/types';

function hasText(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '';
}

export function getProviderSetup(providers: UnifiedConfig['providers'] | undefined) {
  const entries = Array.isArray(providers) ? providers : providers ? [providers] : [];
  const options: ProviderOptions[] = [];
  let requiresYaml = false;

  for (const provider of entries) {
    if (hasText(provider)) {
      // A provider list loaded from a file cannot be flattened into an options object.
      requiresYaml ||= /^file:\/\/.*\.(?:ya?ml|json)$/.test(provider);
      options.push({ id: provider });
    } else if (isRecord(provider) && hasText(provider.id)) {
      options.push(provider as ProviderOptions);
    } else if (isProviderOptionsMap(provider) && Object.keys(provider).length === 1) {
      // The loader routes by map key, even when an ID gives the result a different name.
      const [[route, value]] = Object.entries(provider);
      if (hasText(route) && isRecord(value)) {
        const id = hasText(value.id) ? value.id : route;
        requiresYaml ||= id !== route;
        options.push({ ...value, id });
      }
    }
  }

  // Run submits the whole list. The flat editor must never drop incomplete entries.
  const incomplete = entries.length !== options.length;
  return { options, ready: !incomplete && options.length > 0, managed: incomplete || requiresYaml };
}

type JobPrompt = string | { raw: string; [key: string]: unknown };

export function normalizePromptsForJob(prompts: UnifiedConfig['prompts'] | undefined): JobPrompt[] {
  if (isRecord(prompts)) {
    return Object.entries(prompts).flatMap<JobPrompt>(([raw, label]) =>
      hasText(raw) ? [hasText(label) ? { raw, label } : raw] : [],
    );
  }

  return (Array.isArray(prompts) ? prompts : [prompts]).flatMap<JobPrompt>((prompt) => {
    if (isRecord(prompt)) {
      const raw = hasText(prompt.raw) ? prompt.raw : prompt.id;
      return hasText(raw) ? [{ ...prompt, raw }] : [];
    }
    return hasText(prompt) ? [prompt] : [];
  });
}

export function normalizePrompts(prompts: UnifiedConfig['prompts'] | undefined): string[] {
  return normalizePromptsForJob(prompts).map((prompt) =>
    typeof prompt === 'string' ? prompt : prompt.raw,
  );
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
