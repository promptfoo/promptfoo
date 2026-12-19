import { describe, expect, it } from 'vitest';
import { handleFinishReason } from '../../src/assertions/finishReason';
import { runAssertion } from '../../src/assertions/index';

import type { Assertion, AssertionParams } from '../../src/types/index';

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

  it.each([
    ['stop', 'end_turn'],
    ['length', 'max_tokens'],
    ['length', 'max_output_tokens'],
    ['length', 'model_context_window_exceeded'],
    ['tool_calls', 'tool_use'],
    [' End_Turn ', 'stop'],
  ])('matches %s and %s after normalization', (value, finishReason) => {
    const params = {
      assertion: { type: 'finish-reason', value },
      providerResponse: { finishReason },
    } as AssertionParams;
    expect(handleFinishReason(params).pass).toBe(true);
    expect(handleFinishReason({ ...params, inverse: true }).pass).toBe(false);
  });

  it.each([
    ['tool_use', 'Expected finish reason "stop" but got "tool_use"'],
    ['   ', 'Provider did not supply stop/finish reason'],
  ])('explains a mismatched reason %j', (finishReason, reason) => {
    const result = handleFinishReason({
      assertion: { type: 'finish-reason', value: 'stop' },
      providerResponse: { finishReason },
    } as AssertionParams);
    expect(result).toMatchObject({ pass: false, reason });
  });
});
