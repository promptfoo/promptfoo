import {
  GoogleAiStudioProviderOptionsInputSchema,
  VertexGeminiProviderOptionsInputSchema,
} from '@promptfoo/contracts';

import type { ProviderOptions } from '../../types';

type Config = ProviderOptions['config'];

type LimitStyle = 'generateContent' | 'interactions' | 'llama' | 'flat';

/** Identify where each Google text adapter reads the native maxOutputTokens field. */
export function getGoogleLimitStyle(id: string): LimitStyle | undefined {
  const match = /^(google|palm|vertex):(?:(chat|interactions):)?([^:]+)$/.exec(id);
  if (!match) {
    return undefined;
  }
  const [, provider, route, model] = match;
  if (route === 'interactions') {
    return 'interactions';
  }
  // For these families the portable Gemini contracts identify which platform
  // serves the bare ID through GenerateContent, even with a passthrough config.
  if (
    model.startsWith('gemini-omni-') ||
    model === 'gemini-3.5-transcribe' ||
    model === 'gemini-robotics-er-2-preview'
  ) {
    const schema =
      provider === 'vertex'
        ? VertexGeminiProviderOptionsInputSchema
        : GoogleAiStudioProviderOptionsInputSchema;
    return schema.shape.id.safeParse(`${provider}:${model}`).success
      ? 'generateContent'
      : 'interactions';
  }
  if (provider === 'vertex') {
    if (model.includes('claude')) {
      return undefined;
    }
    if (model.includes('gemini')) {
      return 'generateContent';
    }
    return model.includes('llama') ? 'llama' : 'flat';
  }
  return /^(gemini|gemma|codegemma|paligemma)/.test(model) ? 'generateContent' : 'flat';
}

function hasField(config: Config | undefined, key: string) {
  return config != null && Object.prototype.hasOwnProperty.call(config, key);
}

function withoutNativeLimit(config: Config) {
  const copy = { ...config };
  delete copy.maxOutputTokens;
  delete copy.max_output_tokens;
  return copy;
}

export function getGoogleTokenLimit(style: LimitStyle, config?: Config) {
  const legacy = config?.max_output_tokens ?? config?.max_tokens;
  const topLevel = config?.maxOutputTokens;
  if (style === 'flat') {
    return topLevel ?? legacy;
  }
  if (style === 'llama') {
    return config?.generationConfig?.maxOutputTokens ?? topLevel ?? legacy;
  }
  const overrides = config?.passthrough;
  // GenerateContent spreads the passthrough over the whole body. Interactions
  // merges the fields of each generation config individually.
  const replacesBase = style === 'generateContent' && hasField(overrides, 'generationConfig');
  const topLevelKey = style === 'interactions' ? 'max_output_tokens' : 'maxOutputTokens';
  const base = replacesBase
    ? undefined
    : {
        ...(topLevel !== undefined && { [topLevelKey]: topLevel }),
        ...config?.generationConfig,
      };
  // Interactions normalizes aliases in insertion order after spreading the
  // nested config over the top-level option. Preserve that order in each layer.
  let limit = replacesBase ? undefined : legacy;
  for (const layer of [base, overrides?.generationConfig, overrides?.generation_config]) {
    for (const field of Object.keys(layer ?? {})) {
      if (field === 'maxOutputTokens' || field === 'max_output_tokens') {
        limit = layer[field];
      }
    }
  }
  return limit;
}

// generationConfig overrides top-level options, and passthrough can replace the
// whole generation config. Edit the effective scope and clear shadowed caps.
export function withGoogleTokenLimit(style: LimitStyle, config: Config, value: unknown): Config {
  const next = withoutNativeLimit(config);
  delete next.max_tokens;
  let destination = next;
  let key = 'maxOutputTokens';
  if (
    style !== 'flat' &&
    (hasField(config.generationConfig, 'maxOutputTokens') ||
      hasField(config.generationConfig, 'max_output_tokens'))
  ) {
    destination = withoutNativeLimit(config.generationConfig);
    next.generationConfig = destination;
  }
  if (style === 'generateContent' || style === 'interactions') {
    for (const name of ['generationConfig', 'generation_config']) {
      if (hasField(config.passthrough, name)) {
        destination = withoutNativeLimit(config.passthrough[name]);
        next.passthrough = { ...next.passthrough, [name]: destination };
        key = name === 'generation_config' ? 'max_output_tokens' : 'maxOutputTokens';
      }
    }
  }
  if (value !== undefined) {
    destination[key] = value;
  }
  return next;
}
