import type { AssertionParams, GradingResult } from '../types/index';

export const handleLatency = ({
  assertion,
  latencyMs,
  inverse,
}: AssertionParams): GradingResult => {
  if (assertion.threshold === undefined) {
    throw new Error('Latency assertion must have a threshold in milliseconds');
  }
  if (!Number.isFinite(assertion.threshold) || assertion.threshold < 0) {
    throw new Error('Latency assertion threshold must be a finite, non-negative number');
  }
  if (latencyMs === undefined) {
    throw new Error(
      'Latency assertion does not support cached results. Rerun the eval with --no-cache',
    );
  }
  if (!Number.isFinite(latencyMs) || latencyMs < 0) {
    throw new Error('Latency assertion requires a finite, non-negative latency');
  }
  const pass = latencyMs <= assertion.threshold !== inverse;
  return {
    pass,
    score: pass ? 1 : 0,
    reason: pass
      ? 'Assertion passed'
      : `Latency ${latencyMs}ms is ${
          inverse ? 'less than or equal to' : 'greater than'
        } threshold ${assertion.threshold}ms`,
    assertion,
  };
};
