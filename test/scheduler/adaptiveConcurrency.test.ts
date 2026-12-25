import { describe, expect, it } from 'vitest';
import { AdaptiveConcurrency } from '../../src/scheduler/adaptiveConcurrency';

describe('AdaptiveConcurrency', () => {
  it('halves capacity on successive limits, rounding down to a floor of one', () => {
    const capacity = new AdaptiveConcurrency(10);
    expect(capacity.recordRateLimit()).toEqual({
      previous: 10,
      current: 5,
      changed: true,
      reason: 'ratelimit',
    });
    expect(capacity.recordRateLimit().current).toBe(2);
    expect(capacity.recordRateLimit().current).toBe(1);
    expect(capacity.recordRateLimit()).toMatchObject({ current: 1, changed: false });
  });

  it('recovers from one every five consecutive successes and stops at initial capacity', () => {
    const capacity = new AdaptiveConcurrency(10);
    capacity.recordRateLimit();
    capacity.recordRateLimit();
    capacity.recordSuccess();
    expect(capacity.recordRateLimit().current).toBe(1);

    const increases = [];
    for (let success = 1; success <= 30; success++) {
      const change = capacity.recordSuccess();
      if (change.changed) {
        expect(change.reason).toBe('recovery');
        increases.push([success, change.previous, change.current]);
      }
    }
    expect(increases).toEqual([
      [5, 1, 2],
      [10, 2, 3],
      [15, 3, 5],
      [20, 5, 8],
      [25, 8, 10],
    ]);
    expect(capacity.getCurrent()).toBe(10);
  });

  it.each([
    { min: 0, floor: 1 },
    { min: 2, floor: 2 },
    { min: 8, floor: 3 },
  ])(
    'bounds the configured minimum $min to $floor for both forms of throttling',
    ({ min, floor }) => {
      const capacity = new AdaptiveConcurrency(3, min);
      expect(capacity.recordApproachingLimit(0).current).toBe(floor);
      expect(capacity.recordApproachingLimit(0)).toMatchObject({ current: floor, changed: false });
      const reactive = new AdaptiveConcurrency(3, min);
      expect(reactive.recordRateLimit().current).toBe(floor);
      expect(reactive.recordRateLimit()).toMatchObject({ current: floor, changed: false });
    },
  );

  it.each([
    [0.15, 10],
    [0.1, 10],
    [0.0999999, 5],
    [0.075, 5],
    [0.05, 4],
    [0, 2],
    [-0.01, 2],
  ])('allows %s remaining quota to use %s slots', (remaining, current) => {
    const capacity = new AdaptiveConcurrency(10);
    expect(capacity.recordApproachingLimit(remaining)).toEqual({
      previous: 10,
      current,
      changed: current !== 10,
      reason: 'proactive',
    });
    expect(capacity.getCurrent()).toBe(current);
  });
});
