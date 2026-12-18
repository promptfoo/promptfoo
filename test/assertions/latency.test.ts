import { describe, expect, it } from 'vitest';
import { handleLatency } from '../../src/assertions/latency';

import type { AssertionParams } from '../../src/types/index';

function params(overrides: Partial<AssertionParams>): AssertionParams {
  return {
    assertion: { type: 'latency', threshold: 100 },
    output: '',
    outputString: '',
    inverse: false,
    prompt: '',
    test: {},
    baseType: 'latency',
    assertionValueContext: { vars: {}, test: {}, prompt: '' },
    latencyMs: 50,
    ...overrides,
  } as AssertionParams;
}

describe('handleLatency', () => {
  it('passes when latency is within threshold and respects inverse', () => {
    expect(handleLatency(params({ latencyMs: 50 })).pass).toBe(true);
    expect(handleLatency(params({ latencyMs: 150 })).pass).toBe(false);
    expect(handleLatency(params({ latencyMs: 150, inverse: true })).pass).toBe(true);
  });

  it.each([NaN, Infinity, -Infinity, -1])(
    'rejects invalid threshold %s',
    (threshold) => {
      expect(() =>
        handleLatency(params({ assertion: { type: 'latency', threshold } })),
      ).toThrow('Latency assertion threshold must be a finite, non-negative number');
    },
  );

  it.each([NaN, Infinity, -1])('rejects invalid latencyMs %s', (latencyMs) => {
    expect(() => handleLatency(params({ latencyMs }))).toThrow(
      'Latency assertion requires a finite, non-negative latency',
    );
  });
});
