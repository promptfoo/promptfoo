import type { Config } from '../types';

/**
 * Counts the number of custom policies defined in the config.
 */
export function countSelectedCustomPolicies(config: Pick<Config, 'plugins'>): number {
  return config.plugins.filter((p) => typeof p === 'object' && p?.id === 'policy').length;
}

export function hasIntentContent(intent: unknown): boolean {
  if (typeof intent === 'string') {
    return intent.trim().length > 0;
  }
  if (Array.isArray(intent)) {
    return intent.some((step) => typeof step === 'string' && step.trim().length > 0);
  }
  return false;
}

// A multi-step sequence counts as one intent. The browser cannot expand
// external references, so each nonempty reference also counts as one.
export function countSelectedCustomIntents(config: Pick<Config, 'plugins'>): number {
  let count = 0;
  for (const plugin of config.plugins) {
    if (typeof plugin !== 'object' || plugin?.id !== 'intent') {
      continue;
    }
    const intents = plugin.config?.intent;
    for (const intent of Array.isArray(intents) ? intents : [intents]) {
      if (hasIntentContent(intent)) {
        count++;
      }
    }
  }
  return count;
}

// Read by position so numeric or duplicate headers cannot reorder the data.
export async function readPluginCsv(text: string) {
  const { parse } = await import('csv-parse/browser/esm/sync');
  return parse(text, { from: 2, skip_empty_lines: true, trim: true })
    .map(([first]) => first)
    .filter((value) => value.trim());
}
