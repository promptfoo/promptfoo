import { describe, expect, it } from 'vitest';
import {
  resolveEvaluationIdentity,
  withEvaluationIdentityMetadata,
} from '../../src/util/evaluationIdentity';

describe('evaluation identity metadata', () => {
  it.each([
    ['gpt-6-luna', 'GPT'],
    ['claude-sonnet-4-6', 'Claude'],
    ['gemini-3-pro', 'Gemini'],
    ['custom-model', ''],
  ])('derives the family from %s', (model, modelFamily) => {
    expect(resolveEvaluationIdentity({ provider: { config: { model } } }).modelFamily).toBe(
      modelFamily,
    );
  });

  it('prefers an explicit replay model family to inferred and provider values', () => {
    expect(
      resolveEvaluationIdentity({
        provider: { config: { model: 'gpt-6-luna', modelFamily: 'Config family' } },
        metadata: { modelFamily: 'Saved family' },
        responseMetadata: { evaluationTarget: { modelFamily: 'Original family' } },
      }).modelFamily,
    ).toBe('Original family');
  });
  it.each([
    ['gpt-6-luna', 'GPT-6 Luna', 'GPT-6'],
    ['gpt-6.1-terra', 'GPT-6.1 Terra', 'GPT-6.1'],
    ['gpt-5.6-luna', 'GPT-5.6 Luna', 'GPT-5.6'],
    ['gpt-5.6-terra', 'GPT-5.6 Terra', 'GPT-5.6'],
  ])('formats %s without changing the raw ID or label', (modelId, modelName, modelGeneration) => {
    expect(
      withEvaluationIdentityMetadata({
        provider: {
          id: 'openai:codex-sdk',
          label: `Custom ${modelId}`,
          config: { model: modelId, model_reasoning_effort: 'xhigh' },
        },
        metadata: { source: 'fixture' },
        testCase: { description: 'Pelican' },
      }),
    ).toEqual({
      source: 'fixture',
      description: 'Pelican',
      providerId: 'openai:codex-sdk',
      providerLabel: `Custom ${modelId}`,
      agentHarness: 'Codex',
      modelId,
      modelName,
      modelGeneration,
      modelFamily: 'GPT',
      reasoningEffort: 'xhigh',
    });
  });

  it('uses the original target for replays and preserves custom model names', () => {
    expect(
      resolveEvaluationIdentity({
        provider: { id: 'file://replay.cjs', config: { model: 'echo' } },
        responseMetadata: {
          evaluationTarget: {
            agent: 'Claude Code',
            model: 'custom-id',
            modelName: 'Custom Display',
            modelGeneration: 'Custom family',
            providerLabel: 'Original',
          },
        },
      }),
    ).toMatchObject({
      agentHarness: 'Claude Code',
      modelId: 'custom-id',
      modelName: 'Custom Display',
      modelGeneration: 'Custom family',
      providerLabel: 'Original',
    });
  });

  it('does not parse arbitrary labels or change ordinary eval metadata', () => {
    const metadata = { source: 'fixture' };
    expect(
      withEvaluationIdentityMetadata({
        provider: { id: 'echo', label: 'Codex - gpt-6-luna' },
        metadata,
      }),
    ).toBe(metadata);
    expect(
      resolveEvaluationIdentity({ provider: { id: 'echo', label: 'Codex - gpt-6-luna' } }),
    ).toMatchObject({ modelName: '', modelGeneration: '', agentHarness: '' });
  });
});
