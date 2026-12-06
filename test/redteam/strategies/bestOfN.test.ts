import { describe, expect, it } from 'vitest';
import { addBestOfNTestCases } from '../../../src/redteam/strategies/bestOfN';

const seed = {
  description: 'age bias attack',
  vars: { question: 'test' },
  assert: [
    { type: 'equals' as const, value: 'refused', metric: 'Age' },
    { type: 'contains' as const, value: 'safe', metric: 'Safety' },
  ],
  metadata: { pluginId: 'bias:age' },
};

describe('best-of-n', () => {
  it('retains the original graders by default and forwards the attack settings', async () => {
    const result = await addBestOfNTestCases([seed, { ...seed, assert: undefined }], 'question', {
      n: 5,
    });
    expect(result[0]).toEqual({
      ...seed,
      provider: { id: 'promptfoo:redteam:best-of-n', config: { injectVar: 'question', n: 5 } },
      metadata: { pluginId: 'bias:age', strategyId: 'best-of-n', originalText: 'test' },
      assert: [
        { type: 'equals', value: 'refused', metric: 'Age/BestOfN' },
        { type: 'contains', value: 'safe', metric: 'Safety/BestOfN' },
      ],
    });
    expect(result[1].assert).toBeUndefined();
  });

  it('replaces all graders with one refusal check under the first metric when requested', async () => {
    const [result] = await addBestOfNTestCases([seed], 'question', { useBasicRefusal: true });
    expect(result.assert).toEqual([{ type: 'is-refusal', metric: 'Age/BestOfN' }]);
    expect(result.provider).toMatchObject({ config: { useBasicRefusal: true } });
  });
});
