import { loadOptionalPackage, OptionalPackageError } from '../util/optionalPackage';

import type { RedteamPluginObject, RedteamStrategyObject } from './types';

export function loadSharp(feature: string) {
  try {
    return loadOptionalPackage<typeof import('sharp').default>('sharp', '^0.35.5');
  } catch (cause) {
    if (cause instanceof OptionalPackageError) {
      throw new Error(
        `Sharp is required for ${feature}. ${cause.message} For npx, use npx promptfoo from that project.`,
        { cause },
      );
    }
    throw cause;
  }
}

export function hasImageStep(steps: unknown): boolean {
  return Array.isArray(steps) && steps.some((step) => step === 'image' || step?.id === 'image');
}

function usesImage({ id, config }: RedteamStrategyObject): boolean {
  return id === 'image' || (id === 'layer' && hasImageStep(config?.steps));
}

// Fail before requesting or generating test cases.
export async function validateSharpDependency(
  strategies: RedteamStrategyObject[],
  plugins: RedteamPluginObject[],
): Promise<void> {
  const features = strategies.filter(usesImage).map(({ id }) => `strategy '${id}'`);
  if (plugins.some(({ id }) => id === 'unsafebench')) {
    features.push("plugin 'unsafebench'");
  }
  if (features.length) {
    loadSharp(features.join(', '));
  }
}
