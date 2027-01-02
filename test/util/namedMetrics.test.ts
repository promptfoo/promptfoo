import { describe, expect, it } from 'vitest';
import { accumulateNamedMetric, backfillNamedScoreWeights } from '../../src/util/namedMetrics';

describe('named metrics with prototype keys', () => {
  it.each(['constructor', 'toString', '__proto__'])(
    'accumulates own metric %s without inherited values',
    (metricName) => {
      const metrics = { namedScores: {}, namedScoresCount: {}, namedScoreWeights: {} };
      for (const metricValue of [0.25, 0.75]) {
        accumulateNamedMetric(metrics, {
          metricName,
          metricValue,
          gradingResult: {
            pass: true,
            score: metricValue,
            reason: 'fixture',
            namedScoreWeights: Object.fromEntries([[metricName, 2]]),
          },
        });
      }
      expect(metrics).toEqual({
        namedScores: Object.fromEntries([[metricName, 2]]),
        namedScoresCount: Object.fromEntries([[metricName, 2]]),
        namedScoreWeights: Object.fromEntries([[metricName, 4]]),
      });
      for (const record of Object.values(metrics)) {
        expect(Object.hasOwn(record, metricName)).toBe(true);
        expect(Object.getPrototypeOf(record)).toBe(Object.prototype);
      }
      expect(JSON.parse(JSON.stringify(metrics))).toEqual(metrics);
    },
  );

  it.each(['constructor', 'toString', '__proto__'])(
    'backfills own weights for %s and preserves zero',
    (metricName) => {
      const metrics = {
        namedScores: Object.fromEntries([[metricName, 1]]),
        namedScoresCount: Object.fromEntries([[metricName, 2]]),
        namedScoreWeights: {},
      };
      backfillNamedScoreWeights(metrics);
      expect(metrics.namedScoreWeights).toEqual(Object.fromEntries([[metricName, 2]]));
      expect(Object.getPrototypeOf(metrics.namedScoreWeights)).toBe(Object.prototype);
      metrics.namedScoreWeights = Object.fromEntries([[metricName, 0]]);
      backfillNamedScoreWeights(metrics);
      expect(metrics.namedScoreWeights).toEqual(Object.fromEntries([[metricName, 0]]));
    },
  );
});
