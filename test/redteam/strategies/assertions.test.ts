import { describe, expect, it } from 'vitest';
import {
  appendMetricSuffix,
  appendPluginMetricSuffix,
} from '../../../src/redteam/strategies/assertions';

import type { TestCase } from '../../../src/types/index';

describe('strategy assertion metrics', () => {
  const assertions: NonNullable<TestCase['assert']> = [
    { type: 'promptfoo:redteam:policy', metric: 'PolicyOverride' },
    { type: 'equals', value: 'expected', metric: 'Accuracy' },
    { type: 'contains', value: 'expected', metric: '' },
    { type: 'icontains', value: 'expected' },
  ];

  it.each([
    { project: appendMetricSuffix, policy: 'PolicyOverride/Attack', accuracy: 'Accuracy/Attack' },
    { project: appendPluginMetricSuffix, policy: 'policy/Attack', accuracy: 'Accuracy' },
  ])(
    'projects $policy and $accuracy while preserving unnamed metrics and the source assertions',
    ({ project, policy, accuracy }) => {
      const source = structuredClone(assertions);
      const result = project({ assert: source }, 'Attack');
      expect(result).toEqual([
        { ...assertions[0], metric: policy },
        { ...assertions[1], metric: accuracy },
        assertions[2],
        assertions[3],
      ]);
      for (const assertion of result!) {
        assertion.metric = 'new metric';
      }
      expect(source).toEqual(assertions);
      expect(project({}, 'Attack')).toBeUndefined();
      expect(project({ assert: [] }, 'Attack')).toEqual([]);
    },
  );
});
