import path from 'node:path';

import { afterEach, expect, it, vi } from 'vitest';
import * as llmGrading from '../../src/matchers/llmGrading';

vi.mock('promptfoo', async () => ({
  assertions: (await import('../../src/assertions/index')).default,
}));
const { default: grade } = await import(
  path.resolve('examples/sequential-meeting-grader/grader.mjs')
);
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});
const context = (transcript = 'Alice sends the budget Tuesday.') => ({
  vars: { transcript },
  test: { options: { provider: 'openai:gpt-6-sol' } },
});
const result = (reason: string, score = 1, metadata = {}) => ({
  pass: score >= 0.5,
  score,
  reason,
  metadata,
  tokensUsed: { total: 15, prompt: 10, completion: 5, cached: 0, numRequests: 1 },
});
it.each(['false', 'true'])(
  'continues negative assessments with short-circuit mode %s',
  async (shortCircuit) => {
    vi.stubEnv('PROMPTFOO_SHORT_CIRCUIT_TEST_FAILURES', shortCircuit);
    const judge = vi
      .spyOn(llmGrading, 'matchesLlmRubric')
      .mockResolvedValueOnce(result('identified-error', 0))
      .mockResolvedValueOnce(result('severity-assessment', 0.3))
      .mockResolvedValueOnce(result('final-assessment', 0.8));
    const actual = await grade('summary', context());
    expect(judge).toHaveBeenCalledTimes(3);
    expect(judge.mock.calls[0][0]).toContain('Error identification:');
    expect(judge.mock.calls[1][0]).toContain('identified-error');
    expect(judge.mock.calls[2][0]).toContain('severity-assessment');
    expect(actual).toMatchObject({ pass: true, score: 0.8, tokensUsed: { total: 45 } });
    expect(actual.componentResults.map((r: { reason: string }) => r.reason)).toEqual([
      'identified-error',
      'severity-assessment',
      'final-assessment',
    ]);
  },
);
it('keeps transcript and generated Nunjucks syntax literal', async () => {
  vi.stubEnv('SEQUENTIAL_TEST_SECRET', 'fixture-secret-must-not-render');
  const literal = '{{ env.SEQUENTIAL_TEST_SECRET }}';
  const judge = vi.spyOn(llmGrading, 'matchesLlmRubric').mockResolvedValue(result(literal));
  await grade('summary', context(literal));
  for (const [rubric] of judge.mock.calls) {
    expect(rubric).toContain(literal);
    expect(rubric).not.toContain('fixture-secret-must-not-render');
  }
});
it('stops on a grader error and retains completed evidence and usage', async () => {
  const judge = vi
    .spyOn(llmGrading, 'matchesLlmRubric')
    .mockResolvedValueOnce(result('first'))
    .mockResolvedValueOnce(result('broken judge', 0, { graderError: true }));
  const actual = await grade('summary', context());
  expect(judge).toHaveBeenCalledTimes(2);
  expect(actual).toMatchObject({
    pass: false,
    metadata: { graderError: true },
    tokensUsed: { total: 30 },
  });
  expect(actual.componentResults).toHaveLength(2);
});
it.each([
  [false, false, true],
  [true, false, false],
  [true, true, true],
  [false, false, false],
])('accounts for cache provenance across phases: %j %j %j', async (...cached) => {
  const judge = vi.spyOn(llmGrading, 'matchesLlmRubric');
  for (const [index, fromCache] of cached.entries()) {
    judge.mockResolvedValueOnce(result(`phase-${index}`, 1, { cachedResponse: fromCache }));
  }
  const actual = await grade('summary', context());
  const cachedCount = cached.filter(Boolean).length;
  expect(actual.metadata.cachedResponse).toBe(cachedCount === 3);
  expect(actual.tokensUsed).toMatchObject({ total: 45, cached: cachedCount * 15 });
  expect(actual.tokensUsed.incurredTokenUsage?.total ?? actual.tokensUsed.total).toBe(
    (3 - cachedCount) * 15,
  );
});
