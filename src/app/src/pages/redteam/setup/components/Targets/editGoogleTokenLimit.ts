import { GeminiProviderOptionsInputSchema } from '@promptfoo/contracts';
import { isVertexResponsesId } from './helpers';

import type { ProviderOptions } from '../../types';

type Config = ProviderOptions['config'];

type LimitStyle = 'generateContent' | 'interactions' | 'llama' | 'flat';

export interface TokenLimit {
  key: string;
  fields: readonly string[];
  value: number | string | null | undefined;
  googleStyle?: LimitStyle;
  claudeStyle?: boolean;
}

/** Identify where each Google text adapter reads the native maxOutputTokens field. */
function getGoogleLimitStyle(id: string): LimitStyle | 'claude' | undefined {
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
    return GeminiProviderOptionsInputSchema.safeParse({ id: `${provider}:${model}` }).success
      ? 'generateContent'
      : 'interactions';
  }
  if (provider === 'vertex') {
    if (model.includes('claude')) {
      return 'claude';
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

// Interactions normalizes aliases in insertion order. The last alias in a layer wins.
function nativeLimitKey(config?: Config) {
  return Object.keys(config ?? {})
    .reverse()
    .find((key) => key === 'maxOutputTokens' || key === 'max_output_tokens');
}

function withoutNativeLimit(config: Config) {
  const copy = { ...config };
  delete copy.maxOutputTokens;
  delete copy.max_output_tokens;
  return copy;
}

export function resolveGoogleTokenLimit(id: string, config?: Config): TokenLimit | undefined {
  if (isVertexResponsesId(id)) {
    return {
      key: 'max_output_tokens',
      fields: ['max_output_tokens'],
      value: config?.max_output_tokens,
    };
  }
  const googleStyle = getGoogleLimitStyle(id);
  if (googleStyle === 'claude') {
    return {
      key: 'max_tokens',
      fields: ['max_tokens', 'maxOutputTokens'],
      // Vertex Claude treats a zero cap as unset and reads the nested value first.
      value:
        config?.generationConfig?.maxOutputTokens ||
        config?.max_tokens ||
        config?.maxOutputTokens ||
        undefined,
      claudeStyle: true,
    };
  }
  if (!googleStyle) {
    return undefined;
  }
  return {
    googleStyle,
    key: 'maxOutputTokens',
    fields: ['maxOutputTokens', 'max_tokens', 'max_output_tokens'],
    value: getGoogleTokenLimit(googleStyle, config),
  };
}

function getGoogleTokenLimit(style: LimitStyle, config?: Config) {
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
  const key = style === 'interactions' ? 'max_output_tokens' : 'maxOutputTokens';
  const base = { ...(topLevel !== undefined && { [key]: topLevel }), ...config?.generationConfig };
  const passthrough = [overrides?.generationConfig, overrides?.generation_config];
  const layers = replacesBase ? passthrough : [base, ...passthrough];
  let limit = replacesBase ? undefined : legacy;
  for (const layer of layers) {
    const field = nativeLimitKey(layer);
    if (field) {
      limit = layer[field];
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
  if (style !== 'flat' && nativeLimitKey(config.generationConfig)) {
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
