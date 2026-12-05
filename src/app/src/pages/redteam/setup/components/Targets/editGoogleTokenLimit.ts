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

function nativeLimit(config?: Config) {
  return config?.maxOutputTokens ?? config?.max_output_tokens;
}

function withoutNativeLimit(config: Config) {
  const copy = { ...config };
  delete copy.maxOutputTokens;
  delete copy.max_output_tokens;
  return copy;
}

export function getGoogleTokenLimit(style: LimitStyle, config?: Config) {
  const flat = nativeLimit(config) ?? config?.max_tokens;
  if (style === 'flat') {
    return flat;
  }
  if (style === 'llama') {
    return config?.generationConfig?.maxOutputTokens ?? flat;
  }
  const overrides = config?.passthrough;
  const overrideLimit =
    nativeLimit(overrides?.generation_config) ?? nativeLimit(overrides?.generationConfig);
  // GenerateContent spreads the passthrough over the whole body. Interactions
  // merges the fields of each generation config individually.
  if (
    style === 'generateContent' &&
    overrides &&
    Object.prototype.hasOwnProperty.call(overrides, 'generationConfig')
  ) {
    return overrideLimit;
  }
  return overrideLimit ?? nativeLimit(config?.generationConfig) ?? flat;
}

// generationConfig overrides top-level options, and passthrough can replace the
// whole generation config. Edit the effective scope and clear shadowed caps.
export function withGoogleTokenLimit(style: LimitStyle, config: Config, value: unknown): Config {
  const next = withoutNativeLimit(config);
  delete next.max_tokens;
  let destination = next;
  let key = 'maxOutputTokens';
  if (style !== 'flat' && nativeLimit(config.generationConfig) !== undefined) {
    destination = withoutNativeLimit(config.generationConfig);
    next.generationConfig = destination;
  }
  if (style === 'generateContent' || style === 'interactions') {
    for (const name of ['generationConfig', 'generation_config']) {
      if (config.passthrough && Object.prototype.hasOwnProperty.call(config.passthrough, name)) {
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
