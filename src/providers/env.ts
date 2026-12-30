import {
  type EnvVarKey,
  getEnvBool,
  getEnvFloat,
  getEnvInt,
  getEnvOverrides,
  getEnvString,
} from '../envars';
import { getExplicitProviderEnv } from '../envOverrides';

export function getProviderEnvLayers(
  env: Readonly<Record<string, string | undefined>> | undefined,
) {
  return [
    getExplicitProviderEnv(env),
    getEnvOverrides('provider'),
    env,
    getEnvOverrides(),
    getEnvOverrides('file'),
  ];
}

/** Resolve aliases within each scope; an empty value masks only that variable. */
export function resolveProviderEnv(
  env: Readonly<Record<string, string | undefined>> | undefined,
  names: readonly string[],
  ambientNames: readonly string[] = names,
): { name: string; value: string } | undefined {
  const masked = new Set<string>();
  const ambient = Object.fromEntries(names.map((name) => [name, getEnvString(name as EnvVarKey)]));
  for (const layer of [...getProviderEnvLayers(env), ambient]) {
    // A few providers historically prefer a different alias in the host environment.
    for (const name of layer === ambient ? ambientNames : names) {
      const value = layer?.[name];
      if (masked.has(name) || value === undefined) {
        continue;
      }
      masked.add(name);
      if (value) {
        return { name, value };
      }
    }
  }
  return undefined;
}

/**
 * The default timeout for API requests in milliseconds.
 */
export function getRequestTimeoutMs(): number {
  return getEnvInt('REQUEST_TIMEOUT_MS', 300_000);
}

/** Match OpenAI-compatible output-limit environment precedence. */
export function getOpenAIChatOutputLimitFromEnv(): number | undefined {
  return getOpenAICompletionTokenLimitFromEnv() ?? getEnvInt('OPENAI_MAX_TOKENS');
}

export function getOpenAICompletionTokenLimitFromEnv(): number | undefined {
  return getEnvInt('OPENAI_MAX_COMPLETION_TOKENS');
}

export function isLivePricingEnabled(): boolean {
  return getEnvBool('PROMPTFOO_LIVE_PRICING', false);
}

export function isTemplatingDisabled(): boolean {
  return getEnvBool('PROMPTFOO_DISABLE_TEMPLATING');
}

export function requiresJsonPrompts(): boolean {
  return getEnvBool('PROMPTFOO_REQUIRE_JSON_PROMPTS');
}

export function getOpenAIDefaultMaxTokens(omitDefaults?: boolean) {
  return getEnvInt('OPENAI_MAX_TOKENS') ?? (omitDefaults ? undefined : 1024);
}

export function getOpenAIDefaultTemperature(omitDefaults?: boolean) {
  return getEnvFloat('OPENAI_TEMPERATURE') ?? (omitDefaults ? undefined : 0);
}
