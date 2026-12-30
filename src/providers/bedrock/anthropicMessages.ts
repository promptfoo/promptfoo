import { buildIsolatedAnthropicClientOptions } from '../anthropic/generic';
import { AnthropicMessagesProvider } from '../anthropic/messages';
import {
  assertBedrockHttpConfig,
  getBedrockMantleOrigin,
  resolveBedrockMantleApiKey,
  resolveBedrockMantleRegion,
} from './mantle';
import { getGovCloudClaudePricing, selectBedrockTokenRates } from './pricing';
import { isBedrockRuntimeMessagesModel, MANTLE_MESSAGES_REGIONS } from './routing';
import { BedrockTokenProvider } from './tokenProvider';
import type Anthropic from '@anthropic-ai/sdk';
import type { ClientOptions } from '@anthropic-ai/sdk';

import type { ProviderOptions } from '../../types/providers';
import type { AnthropicMessageOptions } from '../anthropic/types';

export const DEFAULT_BEDROCK_ANTHROPIC_REGION = 'us-east-1';
const BEDROCK_ANTHROPIC_PROTECTED_HEADERS = new Set([
  'authorization',
  'x-api-key',
  'anthropic-version',
]);
const BEDROCK_NATIVE_HOSTNAME =
  /^(?:[a-z0-9-]+\.)?bedrock(?:-mantle|-runtime)?(?:-fips)?\.([a-z0-9-]+)(?:\.vpce)?\.(?:api\.aws|amazonaws\.com(?:\.cn)?)$/;

function nativeRegion(url: URL | null): string | undefined {
  return url ? BEDROCK_NATIVE_HOSTNAME.exec(url.hostname.replace(/\.+$/, ''))?.[1] : undefined;
}

function isConfiguredBedrockProxy(apiBaseUrl: string | undefined): boolean {
  const url = URL.parse(apiBaseUrl ?? '');
  return (url?.protocol === 'https:' || url?.protocol === 'http:') && !nativeRegion(url);
}

export function getBedrockAnthropicBaseUrl(region: string, useRuntime = false): string {
  // Validate the region before interpolating either host, which receives an API key.
  const mantleOrigin = getBedrockMantleOrigin(region);
  return useRuntime
    ? `https://bedrock-runtime.${region}.amazonaws.com/anthropic`
    : `${mantleOrigin}/anthropic`;
}

export class BedrockAnthropicMessagesProvider extends AnthropicMessagesProvider {
  declare config: AnthropicMessageOptions & { region: string; apiBaseUrl: string };
  constructor(
    modelName: string,
    options: Pick<
      ProviderOptions<AnthropicMessageOptions & { region?: string }>,
      'config' | 'id' | 'label' | 'env'
    > = {},
  ) {
    const config = options.config ?? {};
    assertBedrockHttpConfig(config);
    const region =
      nativeRegion(URL.parse(config.apiBaseUrl ?? '')) ??
      resolveBedrockMantleRegion(config, options.env, DEFAULT_BEDROCK_ANTHROPIC_REGION);
    const apiBaseUrl = config.apiBaseUrl || messagesUrl(modelName, region);
    const resolved = { ...config, region, apiBaseUrl };
    super(modelName, { ...options, config: resolved });
  }

  override async callApi(...args: Parameters<AnthropicMessagesProvider['callApi']>) {
    assertBedrockHttpConfig(this.config, args[1]?.prompt?.config);
    return super.callApi(...args);
  }

  protected override calculateMessageCost(
    config: AnthropicMessageOptions,
    message: Pick<Anthropic.Messages.Message, 'stop_details' | 'stop_reason' | 'usage'>,
  ): number | undefined {
    const modelName =
      typeof config.extra_body?.model === 'string' ? config.extra_body.model : this.modelName;
    const endpointRegion = nativeRegion(URL.parse(this.getApiBaseUrl()));
    const region = endpointRegion ?? this.config.region;
    // The Haiku 4.5 model card lists Mantle in GovCloud West, but the AWS pricing table
    // does not publish a corresponding Standard rate. Accept a complete explicit estimate.
    if (
      modelName === 'anthropic.claude-haiku-4-5' &&
      region.startsWith('us-gov-') &&
      config.cost == null &&
      (config.inputCost == null || config.outputCost == null)
    ) {
      return undefined;
    }
    // A US profile served by a native GovCloud host uses that partition's rates.
    // On a proxy the profile still takes precedence over the configured region.
    const billingModel = endpointRegion ? modelName.replace(/^us\./, '') : modelName;
    const regionalPricing = getGovCloudClaudePricing(billingModel, region);
    if (!regionalPricing || config.cost != null) {
      return super.calculateMessageCost(config, message, modelName);
    }
    const usage = message.usage;
    const totalInput =
      (usage?.input_tokens ?? 0) +
      (usage?.cache_read_input_tokens ?? 0) +
      (usage?.cache_creation_input_tokens ?? 0);
    const rates = selectBedrockTokenRates(modelName, regionalPricing, totalInput);
    const pricingConfig = {
      ...config,
      inputCost: config.inputCost ?? rates.input / 1e6,
      outputCost: config.outputCost ?? rates.output / 1e6,
    };
    return super.calculateMessageCost(pricingConfig, message, modelName);
  }

  // Bedrock's Anthropic-compatible endpoint authenticates with an API key via
  // x-api-key resolved for each HTTP request. Never fall back to a local Claude
  // Code OAuth session — that would send an Anthropic OAuth token to the
  // Bedrock host.
  static override readonly SUPPORTS_CLAUDE_CODE_OAUTH = false;

  protected override buildAnthropicClientOptions(options: ClientOptions): ClientOptions {
    const config = this.config;
    const tokens = new BedrockTokenProvider(config, this.env, config.region);
    const isolated = buildIsolatedAnthropicClientOptions(options, this.env, undefined);
    const fetch = options.fetch ?? globalThis.fetch;
    return {
      ...isolated,
      // Explicit nulls prevent SDK fallback to Anthropic credentials. The transport below
      // authenticates every HTTP operation, including retries and tool continuations.
      apiKey: null,
      authToken: null,
      defaultHeaders: {
        ...isolated.defaultHeaders,
        'x-api-key': null,
        authorization: null,
      },
      fetch: async (input, init) => {
        const token = await tokens.getToken(init?.signal ?? undefined);
        const headers = new Headers(init?.headers);
        // Ambient headers were suppressed above. Explicit per-request proxy auth still wins.
        if (token && !headers.has('x-api-key') && !headers.has('authorization')) {
          headers.set('x-api-key', token);
        }
        return fetch(input, { ...init, headers });
      },
    };
  }

  getApiKey(): string | undefined {
    return resolveBedrockMantleApiKey(this.config, this.env);
  }

  getApiBaseUrl(): string {
    return this.config.apiBaseUrl;
  }

  requiresApiKey(): boolean {
    return false;
  }

  protected override validateAuthentication(): void {
    // The fetch hook validates AWS credentials at each SDK HTTP attempt, not at construction.
  }

  protected override shouldCacheResponses(): boolean {
    // AWS credentials may rotate to a different principal; we have no stable cache identity.
    return false;
  }

  protected override getGenAISystem(): string {
    return 'bedrock';
  }
  protected override sanitizeRequestHeaders(
    headers: Record<string, string>,
  ): Record<string, string> {
    // A configured proxy may require its own explicit bearer credential or API key.
    // Native AWS credentials and Anthropic-scoped defaults stay isolated.
    const allowProxyCredentials = isConfiguredBedrockProxy(this.config.apiBaseUrl);
    return {
      ...Object.fromEntries(
        Object.entries(headers).filter(
          ([name]) =>
            (allowProxyCredentials &&
              (name.toLowerCase() === 'authorization' || name.toLowerCase() === 'x-api-key')) ||
            !BEDROCK_ANTHROPIC_PROTECTED_HEADERS.has(name.toLowerCase()),
        ),
      ),
      // The SDK merges request headers after the null defaults used to suppress
      // ambient Anthropic headers, so restore Bedrock's required version here.
      'anthropic-version': '2023-06-01',
    };
  }
}

function messagesUrl(modelName: string, region: string): string {
  if (isBedrockRuntimeMessagesModel(modelName, region)) {
    return getBedrockAnthropicBaseUrl(region, true);
  }
  if (
    region === 'us-gov-east-1' &&
    [
      'anthropic.claude-haiku-5-5',
      'anthropic.claude-opus-5-5',
      'anthropic.claude-sonnet-5-5',
    ].includes(modelName)
  ) {
    throw new Error(
      `Amazon Bedrock model "${modelName}" uses Mantle only in us-gov-west-1 within GovCloud. ` +
        `For GovCloud East, use "bedrock:messages:us-gov.${modelName}" with the Runtime Messages endpoint.`,
    );
  }

  const allowed = MANTLE_MESSAGES_REGIONS.get(modelName);
  if (allowed && !allowed.includes(region)) {
    const profile = `global.${modelName}`;
    // Only commercial regions have global profiles, so name one only there.
    const example = /^(us-gov|cn)-/.test(region) ? '' : ` such as "bedrock:messages:${profile}"`;
    throw new Error(
      `Amazon Bedrock model "${modelName}" uses Mantle only in ${allowed.join(' and ')}. ` +
        `Set config.region or AWS_BEDROCK_REGION, ` +
        (isBedrockRuntimeMessagesModel(profile)
          ? `use a Runtime inference profile available in ${region}${example} (see the model card), `
          : '') +
        `or set config.apiBaseUrl for a provisioned endpoint.`,
    );
  }
  return getBedrockAnthropicBaseUrl(region);
}

export function createBedrockAnthropicMessagesProvider(
  modelName: string,
  providerOptions: ProviderOptions & { id?: string } = {},
): BedrockAnthropicMessagesProvider {
  return new BedrockAnthropicMessagesProvider(modelName, providerOptions);
}
