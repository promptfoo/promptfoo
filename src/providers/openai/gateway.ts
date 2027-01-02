import { sanitizeObject } from '../../util/sanitizer';
import { resolveProviderEnv } from '../env';
import { serializeProvider } from '../serialization';
import { OpenAiChatCompletionProvider } from './chat';
import { isGpt6Model } from './gpt6';
import { resolveOpenAiApiUrl } from './index';
import { prepareOpenAiReasoningEffort } from './prepare';

import type {
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderOptions,
} from '../../types/providers';
import type { OpenAiSharedOptions } from './types';

/** Only the gateway's own HTTPS origins may receive its implicit credential. */
export function resolveOpenAiGatewayConfig(
  config: OpenAiSharedOptions,
  gateway: string,
  key: string,
  origins: readonly [string, ...string[]],
) {
  const apiBaseUrl = resolveOpenAiApiUrl({
    apiHost: config.apiHost,
    apiBaseUrl: config.apiBaseUrl || `${origins[0]}/v1`,
  });
  const endpoint = URL.parse(apiBaseUrl);
  if (
    !endpoint ||
    !['https:', 'http:'].includes(endpoint.protocol) ||
    endpoint.username ||
    endpoint.password
  ) {
    throw new Error(
      `Use an HTTP(S) ${gateway} endpoint without credentials in the URL. Set apiKeyEnvar separately.`,
    );
  }
  const apiKeyEnvar = config.apiKeyEnvar || (origins.includes(endpoint.origin) ? key : undefined);
  if (!apiKeyEnvar && !config.apiKey && config.apiKeyRequired !== false) {
    throw new Error(
      `For a custom ${gateway} endpoint, select apiKeyEnvar or apiKey, or set apiKeyRequired: false.`,
    );
  }
  return { ...config, apiBaseUrl, apiKeyEnvar, useDefaultApiKey: false };
}

// Gateways that accept explicit reasoning effort on models outside the OpenAI catalog.
export abstract class OpenAiGatewayChatProvider extends OpenAiChatCompletionProvider {
  private readonly apiBaseUrl: string;

  constructor(
    model: string,
    options: ProviderOptions,
    private readonly gateway: string,
    origins: readonly [string, ...string[]],
  ) {
    const { config = {}, env } = options;
    const prefix = gateway.toUpperCase();
    const apiBaseUrl =
      config.apiBaseUrl?.trim() ||
      resolveProviderEnv(env, [`${prefix}_API_BASE_URL`])?.value.trim();
    const resolved = resolveOpenAiGatewayConfig(
      { ...config, apiBaseUrl },
      gateway,
      `${prefix}_API_KEY`,
      origins,
    );
    super(model, { ...options, config: resolved });
    this.apiBaseUrl = resolved.apiBaseUrl;
  }

  override getApiUrl() {
    // Bind the selected key to the endpoint checked at load time.
    if (this.config.apiBaseUrl !== this.apiBaseUrl) {
      throw new Error(`Reload the ${this.gateway} provider to change its endpoint.`);
    }
    return this.apiBaseUrl;
  }

  override id() {
    return `${this.gateway.toLowerCase()}:${this.modelName}`;
  }

  override toString() {
    return `[${this.gateway} Provider ${this.modelName}]`;
  }

  toJSON() {
    return sanitizeObject(serializeProvider(this, this.gateway.toLowerCase()), {
      sanitizeUrls: true,
    });
  }

  override async getOpenAiBody(
    prompt: string,
    context?: CallApiContextParams,
    callApiOptions?: CallApiOptionsParams,
  ) {
    const result = await super.getOpenAiBody(prompt, context, callApiOptions);
    const { body, config } = result;
    // Preserve passthrough (including null) and GPT-6's validated choice, even if it cleared the field.
    if (!('reasoning_effort' in body) && !isGpt6Model(body.model)) {
      const effort = prepareOpenAiReasoningEffort(config.reasoning_effort, context?.vars);
      if (effort) {
        body.reasoning_effort = effort;
      }
    }
    return result;
  }
}
