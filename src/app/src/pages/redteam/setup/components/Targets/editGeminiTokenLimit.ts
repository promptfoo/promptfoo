import type { ProviderOptions } from '../../types';

type Config = ProviderOptions['config'];

export function isGeminiTarget(id: string) {
  return /^(?:google|palm|vertex):(?:(?:chat|interactions):)?gemini-/.test(id);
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

export function getGeminiTokenLimit(config?: Config) {
  return (
    nativeLimit(config?.passthrough?.generation_config) ??
    nativeLimit(config?.passthrough?.generationConfig) ??
    nativeLimit(config?.generationConfig) ??
    nativeLimit(config) ??
    config?.max_tokens
  );
}

// generationConfig overrides top-level options, and passthrough can replace the
// whole generation config. Edit the effective scope and clear shadowed caps.
export function withGeminiTokenLimit(config: Config, value: unknown): Config {
  const next = withoutNativeLimit(config);
  delete next.max_tokens;
  let destination = next;
  let key = 'maxOutputTokens';
  if (nativeLimit(config.generationConfig) !== undefined) {
    destination = withoutNativeLimit(config.generationConfig);
    next.generationConfig = destination;
  }
  for (const name of ['generationConfig', 'generation_config']) {
    const overrides = config.passthrough?.[name];
    if (overrides && typeof overrides === 'object') {
      destination = withoutNativeLimit(overrides);
      next.passthrough = { ...next.passthrough, [name]: destination };
      key = name === 'generation_config' ? 'max_output_tokens' : 'maxOutputTokens';
    }
  }
  if (value !== undefined) {
    destination[key] = value;
  }
  return next;
}
