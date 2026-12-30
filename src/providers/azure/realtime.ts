import { getEnvString, getProviderEnvString } from '../../envars';
import logger from '../../logger';
import { AgenticRunQueue } from '../agenticRunQueue';
import {
  OpenAiRealtimeProvider,
  RealtimeSessions,
  realtimeConversationKey,
  sumRealtimeUsage,
  usesRealtimeSession,
} from '../openai/realtime';
import { getOpenAICacheReadInputTokens } from '../openai/util';
import { AzureGenericProvider } from './generic';
import { calculateAzureCost, throwConfigurationError } from './util';

import type {
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderResponse,
} from '../../types/index';
import type { OpenAiRealtimeOptions } from '../openai/realtime';

function getAzureRealtimeBaseUrl(baseUrl: string): string {
  const normalized = baseUrl.replace(/\/+$/, '');
  if (/\/openai\/v1$/i.test(normalized)) {
    return normalized;
  }
  if (/\/openai$/i.test(normalized)) {
    return `${normalized}/v1`;
  }
  return `${normalized}/openai/v1`;
}

export class AzureRealtimeProvider extends AzureGenericProvider {
  private readonly sessions = new RealtimeSessions();
  private readonly turns = new AgenticRunQueue('Azure Realtime turn cancelled');

  protected override getFingerprintOperation() {
    return 'realtime';
  }

  override getFingerprintConfig(context?: {
    conversationId?: unknown;
    promptConfig?: OpenAiRealtimeOptions;
  }) {
    return {
      ...super.getFingerprintConfig(),
      maintainContext: usesRealtimeSession(
        context?.conversationId,
        context?.promptConfig?.maintainContext ??
          (this.config as OpenAiRealtimeOptions).maintainContext,
      ),
    };
  }

  override async callApi(
    prompt: string,
    context?: CallApiContextParams,
    callApiOptions?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    const key = realtimeConversationKey(
      context,
      (this.config as OpenAiRealtimeOptions).maintainContext,
    );
    // Preserve submission order even when one turn needs asynchronous auth initialization.
    return this.turns.run(key, callApiOptions?.abortSignal, () =>
      this.callTurn(key, prompt, context, callApiOptions),
    );
  }

  private async callTurn(
    key: string | undefined,
    prompt: string,
    context?: CallApiContextParams,
    callApiOptions?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    const promptConfig = context?.prompt?.config as OpenAiRealtimeOptions | undefined;
    const effectiveConfig = {
      ...this.config,
      ...promptConfig,
    } as OpenAiRealtimeOptions & { apiKeyEnvar?: string };
    const promptApiKey =
      promptConfig?.apiKey ??
      (promptConfig?.apiKeyEnvar
        ? (getProviderEnvString(this.env, promptConfig.apiKeyEnvar) ??
          getEnvString(promptConfig.apiKeyEnvar))
        : undefined);
    const promptEndpoint =
      promptConfig?.apiBaseUrl !== undefined || promptConfig?.apiHost !== undefined;
    if (promptEndpoint && !promptApiKey?.trim()) {
      throwConfigurationError(
        'A prompt-level Azure realtime endpoint requires its own apiKey or apiKeyEnvar.',
      );
    }
    const effectiveApiKey = promptApiKey ?? this.getApiKey();

    if (promptApiKey && !promptEndpoint) {
      // A prompt-level API key can stand in for provider credentials, but keep a trace of
      // provider-auth failures so a later rejection isn't a dead end for debugging.
      await this.ensureInitialized().catch((err) => {
        logger.debug(
          '[AzureRealtime] Provider auth initialization failed; relying on prompt-level API key',
          { error: err instanceof Error ? err.message : String(err) },
        );
      });
    } else if (!promptEndpoint) {
      await this.ensureInitialized();
    }

    const promptHost = promptConfig?.apiHost?.replace(/\/+$/, '');
    const configuredHost = effectiveConfig.apiHost?.replace(/\/+$/, '');
    const ensureHttpScheme = (host?: string): string | undefined =>
      host ? (/^https?:\/\//i.test(host) ? host : `https://${host}`) : undefined;
    const baseUrl =
      promptConfig?.apiBaseUrl?.replace(/\/+$/, '') ??
      ensureHttpScheme(promptHost) ??
      effectiveConfig.apiBaseUrl?.replace(/\/+$/, '') ??
      ensureHttpScheme(configuredHost) ??
      this.getApiBaseUrl();
    if (!baseUrl) {
      throwConfigurationError('Azure API host or base URL must be set for realtime deployments.');
    }

    const bearerToken = this.authHeaders?.Authorization?.replace(/^Bearer\s+/i, '');
    const inheritedAuthHeaders = effectiveApiKey
      ? Object.fromEntries(
          Object.entries(this.authHeaders ?? {}).filter(
            ([key]) => key.toLowerCase() !== 'authorization' && key.toLowerCase() !== 'api-key',
          ),
        )
      : this.authHeaders;
    const realtimeBaseUrl = getAzureRealtimeBaseUrl(baseUrl);
    const realtimeUrl = new URL(realtimeBaseUrl);
    const realtimeConfig: OpenAiRealtimeOptions = {
      ...effectiveConfig,
      apiHost:
        realtimeUrl.protocol === 'https:'
          ? `${realtimeUrl.host}${realtimeUrl.pathname.replace(/\/v1$/i, '')}`
          : undefined,
      apiBaseUrl: realtimeBaseUrl,
      apiKey: effectiveApiKey ?? bearerToken,
      azureApiKeyAuth: Boolean(effectiveApiKey),
      maintainContext: Boolean(key),
      headers: {
        // Custom headers can carry credentials under arbitrary names.
        ...(!promptEndpoint && inheritedAuthHeaders),
        ...(promptEndpoint ? promptConfig?.headers : effectiveConfig.headers),
        ...(effectiveApiKey ? { 'api-key': effectiveApiKey } : {}),
      },
    };

    const delegate = new OpenAiRealtimeProvider(
      this.deploymentName,
      { config: realtimeConfig, env: this.env },
      key ? this.sessions : undefined,
    );
    const result = await delegate.callApi(prompt, context, callApiOptions).finally(() => {
      if (!key) {
        delegate.cleanup();
      }
    });
    return this.applyAzurePricing(result, effectiveConfig);
  }

  private applyAzurePricing(
    result: ProviderResponse,
    config: OpenAiRealtimeOptions,
  ): ProviderResponse {
    const reportedUsageEvents = result.metadata?.usageEvents;
    const usageEvents: any[] =
      Array.isArray(reportedUsageEvents) && reportedUsageEvents.length > 0
        ? reportedUsageEvents
        : result.metadata?.usage
          ? [result.metadata.usage]
          : [];
    const costForUsageEvents = usageEvents.reduce<number | undefined>((total, usage) => {
      const inputDetails =
        usage?.prompt_tokens_details ?? usage?.input_tokens_details ?? usage?.input_token_details;
      const outputDetails =
        usage?.completion_tokens_details ??
        usage?.output_tokens_details ??
        usage?.output_token_details;
      const usageCost = calculateAzureCost(
        this.deploymentName,
        config,
        usage?.prompt_tokens ?? usage?.input_tokens,
        usage?.completion_tokens ?? usage?.output_tokens,
        getOpenAICacheReadInputTokens(usage),
        inputDetails?.audio_tokens,
        outputDetails?.audio_tokens,
        inputDetails?.image_tokens,
        inputDetails?.cached_tokens_details?.audio_tokens,
        inputDetails?.cached_tokens_details?.image_tokens,
        outputDetails?.image_tokens,
      );

      return typeof total === 'number' && typeof usageCost === 'number'
        ? total + usageCost
        : undefined;
    }, 0);
    const cost =
      usageEvents.length > 0
        ? costForUsageEvents
        : calculateAzureCost(
            this.deploymentName,
            config,
            result.tokenUsage?.prompt,
            result.tokenUsage?.completion,
            result.tokenUsage?.cached,
          );
    const tokenUsage =
      result.tokenUsage ?? (usageEvents.length ? sumRealtimeUsage(usageEvents) : undefined);
    const missingUsage =
      Array.isArray(reportedUsageEvents) && usageEvents.length < (tokenUsage?.numRequests ?? 0);

    return { ...result, tokenUsage, cost: missingUsage ? undefined : cost };
  }

  cleanup(): void {
    this.sessions.cleanup();
  }

  async shutdown(): Promise<void> {
    this.cleanup();
  }
}
