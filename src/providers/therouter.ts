import { getEnvString, getProviderEnvString } from '../envars';
import { renderVarsInObject } from '../util';
import { type ProviderCreatorOptions, resolveProviderCreatorInput } from './creator';
import { OpenAiChatCompletionProvider } from './openai/chat';
import { serializeProvider } from './serialization';

import type { EnvOverrides } from '../types/env';
import type {
  ApiProvider,
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderOptions,
} from '../types/providers';
import type { OpenAiCompletionOptions } from './openai/types';

export const THEROUTER_GLOBAL_API_BASE_URL = 'https://api.therouter.ai/v1';
export const THEROUTER_APAC_API_BASE_URL = 'https://hk-api.therouter.ai/v1';

export type TheRouterRegion = 'global' | 'apac';

export interface TheRouterProviderRoutingConfig {
  order?: string[];
  allow_fallbacks?: boolean;
  only?: string[];
  ignore?: string[];
}

export interface TheRouterCompletionOptions extends OpenAiCompletionOptions {
  /** Select `apac` for TheRouter's Hong Kong edge gateway (`hk-api.therouter.ai/v1`). */
  region?: TheRouterRegion;
  /** Ordered model fallback candidates evaluated when the primary model fails. */
  models?: string[];
  /** Explicit provider selection and fallback rules forwarded as `body.provider`. */
  provider?: TheRouterProviderRoutingConfig;
}

type TheRouterEnvKey = keyof EnvOverrides;

function readTheRouterEnv(env: EnvOverrides | undefined, key: TheRouterEnvKey): string | undefined {
  return getProviderEnvString(env, key) || getEnvString(key);
}

/** Resolve TheRouter endpoint without consulting generic `OPENAI_*` base URL env vars. */
function resolveTheRouterBaseUrl(
  config: Partial<TheRouterCompletionOptions> | undefined,
  env: EnvOverrides | undefined,
): string {
  if (config?.apiBaseUrl) {
    return config.apiBaseUrl;
  }
  if (config?.region === 'apac') {
    return THEROUTER_APAC_API_BASE_URL;
  }
  return readTheRouterEnv(env, 'THEROUTER_API_BASE_URL') || THEROUTER_GLOBAL_API_BASE_URL;
}

function mergeAttributionHeaders(userHeaders?: Record<string, string>): Record<string, string> {
  const result: Record<string, string> = {};
  let hasReferer = false;
  let hasTitle = false;
  if (userHeaders) {
    for (const [key, value] of Object.entries(userHeaders)) {
      const lower = key.toLowerCase();
      if (lower === 'http-referer') {
        hasReferer = true;
      } else if (lower === 'x-title') {
        hasTitle = true;
      }
      result[key] = value;
    }
  }
  if (!hasReferer) {
    result['HTTP-Referer'] = 'https://promptfoo.dev/';
  }
  if (!hasTitle) {
    result['X-Title'] = 'promptfoo';
  }
  return result;
}

/**
 * TheRouter provider — OpenAI-compatible AI gateway with global/APAC edge endpoints,
 * ordered model fallback chains (`models`), and per-request provider selection (`provider`).
 *
 * Overrides `OpenAiChatCompletionProvider` to:
 *  - Isolate `THEROUTER_API_KEY` and `THEROUTER_API_BASE_URL` / `region: 'apac'` from `OPENAI_*` env vars.
 *  - Promote `models` fallback arrays and `provider` routing policies with Nunjucks variable rendering.
 *  - Suppress `temperature` for upstream reasoning models that deprecate or reject it
 *    (`claude-opus-4.7+`, `claude-opus-5+`, `deepseek-reasoner`/`-r*`) without stripping `max_tokens`.
 *  - Send app-attribution headers (`HTTP-Referer`, `X-Title`) while preserving case-insensitive user overrides.
 */
export class TheRouterProvider extends OpenAiChatCompletionProvider {
  constructor(modelName: string, providerOptions: ProviderOptions) {
    const config = providerOptions.config as Partial<TheRouterCompletionOptions> | undefined;
    super(modelName, {
      ...providerOptions,
      config: {
        ...providerOptions.config,
        apiBaseUrl: resolveTheRouterBaseUrl(config, providerOptions.env),
        apiKeyEnvar: config?.apiKeyEnvar || 'THEROUTER_API_KEY',
        headers: mergeAttributionHeaders(config?.headers),
      },
    });
  }

  id(): string {
    return `therouter:${this.modelName}`;
  }

  toString(): string {
    return `[TheRouter Provider ${this.modelName}]`;
  }

  toJSON() {
    return serializeProvider(this, 'therouter');
  }

  /**
   * Resolve API key using only `THEROUTER_API_KEY` (or custom `apiKeyEnvar`),
   * never falling back to `OPENAI_API_KEY`.
   */
  getApiKey(): string | undefined {
    const envar = (this.config?.apiKeyEnvar || 'THEROUTER_API_KEY') as TheRouterEnvKey;
    return this.config.apiKey || readTheRouterEnv(this.env, envar);
  }

  protected getMissingApiKeyErrorMessage(): string {
    return `API key is not set. Set the ${this.config.apiKeyEnvar || 'THEROUTER_API_KEY'} environment variable or add \`apiKey\` to the provider config.`;
  }

  /**
   * Return the configured TheRouter gateway URL, ignoring `OPENAI_API_HOST`,
   * `OPENAI_API_BASE_URL`, and `OPENAI_BASE_URL`.
   */
  getApiUrl(): string {
    return resolveTheRouterBaseUrl(this.config as Partial<TheRouterCompletionOptions>, this.env);
  }

  protected getGenAISystem(): string {
    return 'therouter';
  }

  async getOpenAiBody(
    prompt: string,
    context?: CallApiContextParams,
    callApiOptions?: CallApiOptionsParams,
  ) {
    const result = await super.getOpenAiBody(prompt, context, callApiOptions);
    const { body, config } = result;
    const routerConfig = config as TheRouterCompletionOptions;
    const promptConfig = context?.prompt?.config as Partial<TheRouterCompletionOptions> | undefined;

    if (config.reasoning_effort !== undefined) {
      body.reasoning_effort = renderVarsInObject(config.reasoning_effort, context?.vars);
    }

    const providerSelection =
      promptConfig?.provider ?? routerConfig.provider ?? (body as Record<string, unknown>).provider;
    if (providerSelection !== undefined) {
      (body as Record<string, unknown>).provider = renderVarsInObject(
        providerSelection,
        context?.vars,
      );
    }

    const effectiveModel = typeof body.model === 'string' ? body.model : this.modelName;
    const primaryRejectsTemperature =
      effectiveModel === this.modelName
        ? !this.supportsTemperature()
        : !this.supportsTemperatureForCapabilityModel(effectiveModel) ||
          reasoningUpstreamRejectsTemperature(effectiveModel);
    const anyFallbackRejectsTemperature =
      Array.isArray(body.models) &&
      (body.models as unknown[]).some(
        (m) => typeof m === 'string' && reasoningUpstreamRejectsTemperature(m),
      );
    if ('temperature' in body && (primaryRejectsTemperature || anyFallbackRejectsTemperature)) {
      delete body.temperature;
    }

    return result;
  }

  protected supportsTemperature(): boolean {
    if (!super.supportsTemperature()) {
      return false;
    }
    return !reasoningUpstreamRejectsTemperature(this.modelName);
  }
}

/**
 * Upstream reasoning families routed by TheRouter where manual `temperature` is
 * unsupported or ignored (`claude-opus-4.7+`, `claude-opus-5+`, `deepseek-reasoner`/`-r*`),
 * while `claude-opus-4.6` retains explicit `temperature` support.
 */
function reasoningUpstreamRejectsTemperature(modelName: string): boolean {
  if (/(^|\/)claude-opus-(?:4\.[7-9]|4\.\d{2,}|[5-9]|\d{2,})/.test(modelName)) {
    return true;
  }
  if (/(^|\/)deepseek-(reasoner|r\d+)\b/.test(modelName)) {
    return true;
  }
  return false;
}

export function createTheRouterProvider(
  providerPath: string,
  options: ProviderCreatorOptions = {},
): ApiProvider {
  const splits = providerPath.split(':');
  const modelName = splits.slice(1).join(':');
  if (!modelName.trim()) {
    throw new Error(
      `Invalid therouter provider path: ${providerPath}. Expected format therouter:<model> (e.g. therouter:anthropic/claude-sonnet-4.5).`,
    );
  }

  return new TheRouterProvider(modelName, resolveProviderCreatorInput(options));
}
