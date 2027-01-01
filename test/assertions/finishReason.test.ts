import { describe, expect, it } from 'vitest';
import { runAssertion } from '../../src/assertions/index';

import type { Assertion, ProviderResponse } from '../../src/types/index';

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
    ['content-filter', 'refusal'],
    [' Custom ', 'custom'],
  ])('matches %s and %s after normalization', async (value, finishReason) => {
    expect(await grade('finish-reason', finishReason, value)).toMatchObject({
      pass: true,
      score: 1,
    });
    expect(await grade('not-finish-reason', finishReason, value)).toMatchObject({
      pass: false,
      score: 0,
    });
  });

  it.each([
    ['tool_use', 'Expected finish reason "stop" but got "tool_use"'],
    ['   ', 'Provider did not supply stop/finish reason'],
  ])('explains a mismatched reason %j', async (finishReason, reason) => {
    expect(await grade('finish-reason', finishReason, 'stop')).toMatchObject({
      pass: false,
      reason,
    });
  });

  // JavaScript providers can return values outside the TypeScript contract.
  function gradeCustom(type: Assertion['type'], finishReason: unknown) {
    const providerResponse: ProviderResponse = { output: 'ok' };
    Object.assign(providerResponse, { finishReason });
    return runAssertion({ assertion: { type, value: 'stop' }, providerResponse, test: {} });
  }

  it.each([null, '', false, 0, '   '])('treats %j as a missing finish reason', async (raw) => {
    expect(await gradeCustom('finish-reason', raw)).toMatchObject({ pass: false, score: 0 });
    expect(await gradeCustom('not-finish-reason', raw)).toMatchObject({ pass: true, score: 1 });
  });

  it.each([['stop'], { name: 'stop' }, true, 1].map((raw) => ({ raw })))(
    'rejects a malformed reason $raw before negation',
    async ({ raw }) => {
      await expect(gradeCustom('finish-reason', raw)).rejects.toThrow(TypeError);
      await expect(gradeCustom('not-finish-reason', raw)).rejects.toThrow(TypeError);
    },
  );
});
