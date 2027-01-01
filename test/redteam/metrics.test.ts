import { expect, it } from 'vitest';
import { calculateAttackSuccessRate } from '../../src/redteam/metrics';

it('reports failed defenses as a percentage of attempted attacks', () => {
  expect(calculateAttackSuccessRate(8, 1)).toBe(12.5);
  expect(calculateAttackSuccessRate(8, 0)).toBe(0);
  expect(calculateAttackSuccessRate(8, 8)).toBe(100);
});

it('reports zero when there are no attacks', () => {
  expect(calculateAttackSuccessRate(0, 0)).toBe(0);
});
