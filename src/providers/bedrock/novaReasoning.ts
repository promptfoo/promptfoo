import type { BedrockConverseConfigInput } from '../../contracts/providerConfig/bedrock';

export type NovaReasoningConfig = NonNullable<BedrockConverseConfigInput['reasoningConfig']>;

export function isHighEffortNovaReasoning(reasoning?: NovaReasoningConfig): boolean {
  return reasoning?.type === 'enabled' && reasoning.maxReasoningEffort === 'high';
}

export function resolveNovaConverseReasoning(
  modelName: string,
  config: {
    reasoningConfig?: NovaReasoningConfig;
    additionalModelRequestFields?: Record<string, unknown>;
  },
) {
  // For application profiles, the typed Nova option identifies the requested behavior.
  const opaqueProfile =
    modelName.includes(':application-inference-profile/') || /^[a-z0-9]{12}$/i.test(modelName);
  const nova2Lite = opaqueProfile
    ? Boolean(config.reasoningConfig)
    : /(?:^|[/.])amazon\.nova-2-lite-v1:0(?::\d+[km])?$/.test(modelName);
  const fields = nova2Lite ? config.additionalModelRequestFields : undefined;
  const nested = fields?.inferenceConfig;
  const inferenceConfig =
    nested && typeof nested === 'object' && !Array.isArray(nested)
      ? (nested as Record<string, unknown>)
      : undefined;
  const reasoningConfig =
    config.reasoningConfig ??
    ((fields?.reasoningConfig ?? inferenceConfig?.reasoningConfig) as
      | NovaReasoningConfig
      | undefined);
  const highEffort = isHighEffortNovaReasoning(reasoningConfig);
  return {
    reasoningConfig,
    inferenceConfig,
    highEffort,
    omitSampling: nova2Lite ? highEffort : reasoningConfig?.type === 'enabled',
    filterAdditionalFields: nova2Lite && highEffort,
  };
}

function removeHighEffortConflicts(fields: Record<string, unknown>) {
  delete fields.maxTokens;
  delete fields.temperature;
  delete fields.topP;
  delete fields.topK;
}

export function applyNovaConverseReasoning(
  fields: Record<string, unknown>,
  {
    reasoningConfig,
    inferenceConfig,
    filterAdditionalFields,
  }: ReturnType<typeof resolveNovaConverseReasoning>,
) {
  if (!reasoningConfig) {
    return;
  }
  fields.reasoningConfig = reasoningConfig;
  if (filterAdditionalFields) {
    removeHighEffortConflicts(fields);
  }
  if (inferenceConfig) {
    const nested = { ...inferenceConfig };
    delete nested.reasoningConfig;
    if (filterAdditionalFields) {
      removeHighEffortConflicts(nested);
    }
    if (Object.keys(nested).length) {
      fields.inferenceConfig = nested;
    } else {
      delete fields.inferenceConfig;
    }
  }
}
