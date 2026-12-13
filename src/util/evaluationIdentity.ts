/** Browser-safe identity fields shared by result persistence and the viewer. */
export const EVALUATION_IDENTITY_FIELDS = [
  { key: 'modelFamily', label: 'Model family' },
  { key: 'providerLabel', label: 'Provider label' },
  { key: 'agentHarness', label: 'Agent harness' },
  { key: 'modelGeneration', label: 'Model generation' },
  { key: 'modelName', label: 'Model name' },
  { key: 'reasoningEffort', label: 'Reasoning effort' },
  { key: 'modelId', label: 'Model ID' },
  { key: 'providerId', label: 'Provider ID' },
] as const;

export const MODEL_FAMILIES = [
  'GPT',
  'Claude',
  'Gemini',
  'Qwen',
  'Llama',
  'DeepSeek',
  'Grok',
] as const;

export const MODEL_FILTER_FIELDS = [
  'modelFamily',
  'modelGeneration',
  'modelName',
  'reasoningEffort',
  'agentHarness',
] as const;

export type EvaluationIdentity = Record<(typeof EVALUATION_IDENTITY_FIELDS)[number]['key'], string>;

export function identityRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function text(...values: unknown[]): string {
  return values.find((value): value is string => typeof value === 'string' && !!value.trim()) || '';
}

export function evaluationMetadataLabel(key: string): string {
  return (
    EVALUATION_IDENTITY_FIELDS.find((field) => field.key === key)?.label ||
    (key === 'description' ? 'Description' : key)
  );
}

/** Do not infer a model from a user-editable provider label. */
export function resolveEvaluationIdentity(input: {
  provider?: unknown;
  metadata?: unknown;
  responseMetadata?: unknown;
}): EvaluationIdentity {
  const provider = identityRecord(input.provider);
  const config = identityRecord(provider.config);
  const metadata = identityRecord(input.metadata);
  const target = {
    ...identityRecord(config.evaluationTarget),
    ...identityRecord(metadata.evaluationTarget),
    ...identityRecord(identityRecord(input.responseMetadata).evaluationTarget),
  };
  const providerId = text(target.providerId, metadata.providerId, provider.id);
  const inferredAgent = providerId.startsWith('openai:codex-sdk')
    ? 'Codex'
    : providerId.startsWith('anthropic:claude-agent-sdk')
      ? 'Claude Code'
      : '';
  const modelId = text(
    target.modelId,
    target.model,
    metadata.modelId,
    config.model,
    config.modelName,
    config.model_name,
  );
  // Only normalize the named GPT variants we know. Unknown model IDs retain their spelling.
  const namedGpt = /^gpt-(\d+(?:\.\d+)?)[ -](luna|terra|sol|astra)$/i.exec(modelId);
  const formattedModel = namedGpt
    ? `GPT-${namedGpt[1]} ${namedGpt[2][0].toUpperCase()}${namedGpt[2].slice(1).toLowerCase()}`
    : modelId;
  const modelName = text(target.modelName, metadata.modelName, formattedModel);
  const generation = /^gpt-(\d+(?:\.\d+)?)(?:[ -]|$)/i.exec(modelId || modelName);
  const agentHarness = text(
    target.agentHarness,
    target.agent,
    metadata.agentHarness,
    config.agentHarness,
    config.agent,
    inferredAgent,
  );
  return {
    modelFamily: text(
      target.modelFamily,
      metadata.modelFamily,
      config.modelFamily,
      MODEL_FAMILIES.find((family) =>
        [modelId, modelName].some((model) =>
          model.toLowerCase().startsWith(`${family.toLowerCase()}-`),
        ),
      ),
    ),
    providerId,
    providerLabel: text(target.providerLabel, metadata.providerLabel, provider.label, providerId),
    agentHarness: /^codex$/i.test(agentHarness)
      ? 'Codex'
      : /^claude[ -]code$/i.test(agentHarness)
        ? 'Claude Code'
        : agentHarness,
    modelId,
    modelName,
    modelGeneration: text(
      target.modelGeneration,
      metadata.modelGeneration,
      generation && `GPT-${generation[1]}`,
    ),
    reasoningEffort: text(
      target.reasoningEffort,
      metadata.reasoningEffort,
      config.model_reasoning_effort,
      config.reasoning_effort,
      config.reasoningEffort,
      identityRecord(config.reasoning).effort,
    ).toLowerCase(),
  };
}

/** Promote agent identity into queryable result metadata, including failed and replayed runs. */
export function withEvaluationIdentityMetadata(input: {
  provider?: unknown;
  metadata?: Record<string, unknown>;
  response?: { metadata?: unknown };
  testCase?: { description?: string };
}): Record<string, unknown> | undefined {
  const identity = resolveEvaluationIdentity({
    ...input,
    responseMetadata: input.response?.metadata,
  });
  const target =
    identityRecord(input.response?.metadata).evaluationTarget ||
    input.metadata?.evaluationTarget ||
    identityRecord(identityRecord(input.provider).config).evaluationTarget;
  // Ordinary non-agent evaluations keep their existing metadata shape.
  if (!identity.agentHarness && !target && !input.metadata?.modelName) {
    return input.metadata;
  }
  return {
    ...input.metadata,
    ...Object.fromEntries(Object.entries(identity).filter(([, value]) => value !== '')),
    ...(input.testCase?.description ? { description: input.testCase.description } : {}),
  };
}

export function isEvaluationIdentityFilter(filter: unknown): boolean {
  const value = identityRecord(filter);
  return (
    value.type === 'metadata' &&
    EVALUATION_IDENTITY_FIELDS.some(({ key }) => key === value.field) &&
    ['equals', 'contains', 'not_contains', 'exists'].includes(String(value.operator)) &&
    (value.operator === 'exists' ||
      typeof value.value === 'string' ||
      typeof value.value === 'number')
  );
}

export function hasEvaluationIdentityFilter(filters: string[] | undefined): boolean {
  return (
    filters?.some((filter) => {
      try {
        return isEvaluationIdentityFilter(JSON.parse(filter));
      } catch {
        return false;
      }
    }) ?? false
  );
}
