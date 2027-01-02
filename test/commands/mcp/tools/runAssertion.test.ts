import { describe, expect, it } from 'vitest';
import { mcpSession } from '../session';

describe('run_assertion', () => {
  const session = mcpSession();
  const output = 'answer';

  it('preserves binary grading when passing a rubric to the evaluator', async () => {
    const assertion = {
      type: 'not-llm-rubric',
      gradingMode: 'binary',
      value: 'Matches the request',
      provider: 'echo',
    };
    const data = await session.call('run_assertion', { output, assertion });
    expect(data.assertion.gradingMode).toBe('binary');
    expect(data.result).toMatchObject({ pass: false, score: 0 });
    expect(data.result.componentResults[0].metadata.graderError).toBe(true);
  });

  it.each([
    ['cost', 0, true],
    ['cost', 0.01, true],
    ['cost', 0.025, false],
    ['not-cost', 0.025, true],
  ] as const)('grades %s with a provider cost of %s', async (type, cost, pass) => {
    const assertion = { type, threshold: 0.01 };
    const data = await session.call('run_assertion', { output, assertion, cost });
    expect(data).toMatchObject({ input: { cost }, result: { pass }, evaluation: { passed: pass } });
  });

  it.each(['cost', 'not-cost'])('rejects a missing cost for %s', async (type) => {
    const assertion = { type, threshold: 0.01 };
    const message = await session.error('run_assertion', { output, assertion });
    expect(message).toContain('top-level cost');
  });

  it('rejects a negative provider cost', async () => {
    const assertion = { type: 'cost', threshold: 0.01 };
    expect(await session.error('run_assertion', { output, assertion, cost: -1 })).toContain('cost');
  });

  it('records a zero-weight cost metric without changing its weight', async () => {
    const assertion = { type: 'cost', weight: 0, metric: 'inference_cost' };
    const data = await session.call('run_assertion', { output, assertion, cost: 0.025 });
    expect(data).toMatchObject({
      assertion: { weight: 0 },
      result: { pass: true, namedScores: { inference_cost: 0.025 } },
    });
  });

  it('does not require cost for content checks', async () => {
    const assertion = { type: 'equals', value: output };
    const data = await session.call('run_assertion', { output, assertion });
    expect(data.result.pass).toBe(true);
  });
});
