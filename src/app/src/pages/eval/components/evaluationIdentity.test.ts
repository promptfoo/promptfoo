import { describe, expect, it } from 'vitest';
import { getEvaluationIdentity } from './evaluationIdentity';
import type { EvaluateTableOutput } from '@promptfoo/types';

describe('evaluation identity', () => {
  const providers = [
    {
      id: 'openai:codex-sdk',
      label: 'Fast experiment',
      config: { model: 'model-a', model_reasoning_effort: 'low' },
    },
    {
      id: 'openai:codex-sdk',
      label: 'Deep experiment',
      config: { model: 'model-b', model_reasoning_effort: 'xhigh' },
    },
  ];
  it('matches a provider label instead of assigning the first model to every column', () => {
    expect(getEvaluationIdentity(undefined, 'Deep experiment', providers, 0)).toEqual({
      agent: 'Codex',
      model: 'model-b',
      modelId: 'model-b',
      modelGeneration: '',
      modelFamily: '',
      reasoningEffort: 'xhigh',
      providerId: 'openai:codex-sdk',
      providerLabel: 'Deep experiment',
    });
  });
  it('preserves the originating agent on a replay result', () => {
    const output: EvaluateTableOutput = {
      id: 'replay',
      cost: 0,
      failureReason: 0,
      latencyMs: 0,
      namedScores: {},
      pass: true,
      prompt: '',
      score: 1,
      testCase: {},
      text: '',
      response: {
        output: 'Archive',
        metadata: {
          evaluationTarget: {
            agent: 'Codex',
            model: 'original-model',
            reasoningEffort: 'xhigh',
            providerId: 'openai:codex-sdk',
            providerLabel: 'Original target',
          },
        },
      },
    };
    expect(
      getEvaluationIdentity(output, 'Archive', [{ id: 'file://replay.cjs', label: 'Archive' }], 0),
    ).toEqual({
      agent: 'Codex',
      model: 'original-model',
      modelId: 'original-model',
      modelGeneration: '',
      modelFamily: '',
      reasoningEffort: 'xhigh',
      providerId: 'openai:codex-sdk',
      providerLabel: 'Original target',
    });
  });
  it('does not invent model or agent identities by parsing a custom display label', () => {
    expect(getEvaluationIdentity(undefined, 'Codex - mystery-model (high)', [], 0)).toMatchObject({
      agent: '',
      model: '',
      reasoningEffort: '',
    });
  });
});
