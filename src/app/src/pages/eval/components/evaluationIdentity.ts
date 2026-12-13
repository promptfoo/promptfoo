import {
  EVALUATION_IDENTITY_FIELDS,
  identityRecord,
  resolveEvaluationIdentity,
} from '@promptfoo/util/evaluationIdentity';
import { findProviderConfig, type ProviderDef } from './providerConfig';
import type { EvaluateTableOutput } from '@promptfoo/types';

// Preserve the keys used by saved gallery and table preferences.
export const IDENTITY_FIELDS = EVALUATION_IDENTITY_FIELDS.map(
  ({ key, label }) =>
    ({
      key: key === 'agentHarness' ? 'agent' : key === 'modelName' ? 'model' : key,
      label,
    }) as const,
);

export type EvaluationIdentity = Record<(typeof IDENTITY_FIELDS)[number]['key'], string>;

export function record(value: unknown): Record<string, unknown> {
  return identityRecord(value);
}

/** Identity belongs to each result, not shared test variables. Replays can retain
 * their original target in response.metadata.evaluationTarget. Never parse a label.
 */
export function getEvaluationIdentity(
  output: EvaluateTableOutput | undefined,
  provider: string,
  providers: ProviderDef[] | undefined,
  index: number,
): EvaluationIdentity {
  const match = findProviderConfig(provider, providers, index);
  const { agentHarness, modelName, ...identity } = resolveEvaluationIdentity({
    provider: {
      id: match.config?.id || output?.provider || provider,
      label: match.config?.label || provider,
      config: match.config?.config,
    },
    metadata: output?.metadata,
    responseMetadata: output?.response?.metadata,
  });
  return {
    ...identity,
    agent: agentHarness,
    model: modelName,
  };
}

export function identityColumnId(index: number, key: keyof EvaluationIdentity): string {
  return `Run ${index + 1} ${key}`;
}
