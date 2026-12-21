import { describe, expect, it } from 'vitest';
import { runAssertion } from '../../src/assertions/index';

import type { Assertion } from '../../src/types/index';

function grade(
  type: Assertion['type'],
  finishReason?: string,
  value: Assertion['value'] = '{{expected}}',
) {
  return runAssertion({
    assertion: { type, value },
    test: { vars: { expected: 'StOp' } },
    providerResponse: { finishReason },
  });
}

describe('finish reason', () => {
  it.each([
    ['finish-reason', 'sToP', true, 1],
    ['not-finish-reason', 'sToP', false, 0],
    ['not-finish-reason', 'length', true, 1],
    ['not-finish-reason', undefined, true, 1],
  ] as const)('%s compares the rendered value to %s', async (type, reason, pass, score) => {
    expect(await grade(type, reason)).toMatchObject({ pass, score });
  });

  it('reports the rendered expectation and the provider reason', async () => {
    expect(await grade('finish-reason', 'length')).toMatchObject({
      pass: false,
      score: 0,
      reason: 'Expected finish reason "StOp" but got "length"',
    });
  });

  it('reports a missing provider reason', async () => {
    expect(await grade('finish-reason')).toMatchObject({
      pass: false,
      score: 0,
      reason: expect.stringContaining('did not supply'),
    });
  });

  it('rejects a non-string expectation', async () => {
    await expect(grade('finish-reason', 'stop', 42)).rejects.toThrow('must have a string value');
  });
});
