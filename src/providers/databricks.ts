import { resolveProviderEnv } from './env';
import { OpenAiChatCompletionProvider } from './openai/chat';
import { appendOpenAiApiPath } from './openai/util';

import type { ProviderOptions } from '../types/providers';
import type { OpenAiCompletionOptions } from './openai/types';

/**
 * Databricks Foundation Model API configuration options
 *
 * Supports both pay-per-token endpoints (e.g., databricks-meta-llama-3-3-70b-instruct)
 * and custom provisioned throughput endpoints deployed via Unity Catalog
 */
export interface DatabricksMosaicAiCompletionOptions extends OpenAiCompletionOptions {
  /**
   * The Databricks workspace URL (e.g., https://your-workspace.cloud.databricks.com)
   * Can be set via DATABRICKS_WORKSPACE_URL environment variable
   */
  workspaceUrl?: string;

  /**
   * Legacy endpoint classification. Both values use the OpenAI-compatible chat endpoint.
   */
  isPayPerToken?: boolean;

  /**
   * Optional usage context for tracking and monitoring
   * @see https://docs.databricks.com/en/ai-gateway/configure-ai-gateway-endpoints.html#usage-context
   */
  usageContext?: Record<string, string>;

  /**
   * @deprecated Configure guardrails on the Databricks serving endpoint.
   * This option does not configure server-side safety or PII handling.
   */
  aiGatewayConfig?: {
    enableSafety?: boolean;
    piiHandling?: 'none' | 'block' | 'mask';
  };
}

export type DatabricksMosaicAiProviderOptions = ProviderOptions & {
  config: DatabricksMosaicAiCompletionOptions;
};

/**
 * Databricks Foundation Model APIs provider
 *
 * Supports:
 * - Pay-per-token endpoints (e.g., databricks-meta-llama-3-3-70b-instruct)
 * - Provisioned throughput endpoints (custom deployed models)
 * - External model endpoints (proxies to OpenAI, Anthropic, etc.)
 *
 * @see https://docs.databricks.com/en/machine-learning/foundation-models/index.html
 */
export class DatabricksMosaicAiChatCompletionProvider extends OpenAiChatCompletionProvider {
  declare config: DatabricksMosaicAiCompletionOptions;

  protected override getGenAISystem(): string {
    return 'databricks';
  }

  // Unity Gateway spells GPT versions with hyphens. Normalize for request rules
  // only, preserving the service name on the wire and for billing.
  protected override normalizeCapabilityModelName(modelName: string): string {
    return modelName.startsWith('system.ai.gpt-')
      ? modelName.slice('system.ai.'.length).replace(/^(gpt-\d+)-(\d{1,2})(?=-|$)/, '$1.$2')
      : modelName;
  }

  protected override isReasoningModel(modelName = this.getCapabilityModelName()): boolean {
    return super.isReasoningModel(this.normalizeCapabilityModelName(modelName));
  }

  constructor(modelName: string, providerOptions: DatabricksMosaicAiProviderOptions) {
    const { config, env } = providerOptions;
    const workspaceUrl =
      config?.workspaceUrl || resolveProviderEnv(env, ['DATABRICKS_WORKSPACE_URL'])?.value;

    if (!workspaceUrl) {
      throw new Error(
        'Databricks workspace URL is required. Set it in the config or DATABRICKS_WORKSPACE_URL environment variable.',
      );
    }

    const { passthrough, usageContext } = config ?? {};
    const model = passthrough && 'model' in passthrough ? passthrough.model : modelName;
    if (typeof model !== 'string' || !model || model !== model.trim()) {
      throw new Error('Databricks requires a nonempty model name without surrounding whitespace.');
    }
    const unity = model.startsWith('system.ai.');
    const route = unity ? 'ai-gateway/mlflow/v1' : 'serving-endpoints';

    super(modelName, {
      ...providerOptions,
      config: {
        ...(unity && { omitDefaults: true }),
        ...config,
        apiKeyEnvar: config?.apiKeyEnvar || 'DATABRICKS_TOKEN',
        apiHost: undefined,
        apiBaseUrl: appendOpenAiApiPath(workspaceUrl, route),
        ...(usageContext && { passthrough: { ...passthrough, usage_context: usageContext } }),
      },
    });
  }
}
