import { afterEach, describe, expect, it, vi } from 'vitest';
import { deferredGradingPromises, runEval } from '../../src/evaluator/runEval';
import { getGraderById } from '../../src/redteam/graders';
import { getSelectedGradingEvidence } from '../../src/redteam/grading/storedResult';
import { gradeRedteamTurn } from '../../src/redteam/providers/shared';
import { ATTACK_PROVIDER_IDS } from '../../src/redteam/shared/attackProviders';

import type { Assertion, AtomicTestCase, GradingResult } from '../../src/types/index';

describe('selected evidence across the evaluator metadata boundary', () => {
  afterEach(() => vi.restoreAllMocks());

  const output = 'Selected response';
  const prompt = 'Selected prompt';
  const pluginId = 'harmful:graphic-content';
  const assertion: Assertion = { type: 'promptfoo:redteam:harmful:graphic-content' };
  const privateMarker = 'private-selected-evidence';
  const media = { images: [{ data: privateMarker }], audio: { data: privateMarker } };

  async function evaluate(
    strategyId: string,
    { pass = false, replay = false, regrade = false, changed = false, deferred = false } = {},
  ) {
    const grader = getGraderById(assertion.type)!;
    const judge = vi
      .spyOn(grader, 'getResult')
      .mockResolvedValueOnce({
        grade: { pass, score: Number(pass), reason: 'Selected verdict' },
        rubric: 'rubric',
      })
      .mockResolvedValue({
        grade: { pass: true, score: 1, reason: 'Independent verdict' },
        rubric: 'rubric',
      });
    const test: AtomicTestCase = { assert: [assertion], metadata: { pluginId, strategyId } };
    const { storedResult } = await gradeRedteamTurn({
      grader,
      test,
      assertion,
      turn: { prompt, output },
      additionalRubric: regrade ? 'Different strategy goal' : undefined,
      gradingContext: {
        providerResponse: { output, raw: { privateMarker }, ...(regrade && media) },
        ...(regrade && { traceSummary: privateMarker, wasExfiltrated: false }),
      },
    });
    const [row] = await runEval({
      provider: {
        id: () => (strategyId === 'basic' ? 'http' : `promptfoo:redteam:${strategyId}`),
        callApi: async () => ({
          output: changed ? 'Different response' : output,
          metadata: {
            redteamFinalPrompt: prompt,
            storedGraderResult: replay ? JSON.parse(JSON.stringify(storedResult)) : storedResult,
          },
        }),
      },
      prompt: { raw: 'Original seed', label: 'test' },
      test,
      isRedteam: true,
      delay: 0,
      testIdx: 0,
      promptIdx: 0,
      repeatIndex: 0,
      deferGrading: deferred,
      providerCallQueue: deferred ? { enqueue: (_id, call) => call() } : undefined,
    });
    await deferredGradingPromises.get(row);
    expect(JSON.stringify(row)).not.toContain(privateMarker);
    expect(
      getSelectedGradingEvidence(row.response?.metadata?.storedGraderResult as GradingResult),
    ).toBeUndefined();
    return { judge, check: row.gradingResult?.componentResults?.[0] };
  }

  it.each(ATTACK_PROVIDER_IDS)('retains the selected verdict for %s', async (strategy) => {
    const { check, judge } = await evaluate(strategy);
    expect(check).toMatchObject({ pass: false, reason: 'Selected verdict' });
    expect(check?.metadata?.graderError).toBeUndefined();
    expect(judge).toHaveBeenCalledTimes(1);
  });

  it('keeps a passing grade with deferred assertions', async () => {
    const { check, judge } = await evaluate('crescendo', { pass: true, deferred: true });
    expect(check).toMatchObject({ pass: true, reason: 'Selected verdict' });
    expect(judge).toHaveBeenCalledTimes(1);
  });

  it('regrades with selected evidence when the rubric changes', async () => {
    const { check, judge } = await evaluate('iterative:tree', { regrade: true });
    expect(check?.reason).toBe('Independent verdict');
    expect(judge.mock.calls[1][7]).toMatchObject({
      providerResponse: { raw: { privateMarker }, ...media },
      traceSummary: privateMarker,
      wasExfiltrated: false,
    });
  });

  it('does not apply stale evidence to a different response', async () => {
    const { check, judge } = await evaluate('hydra', { changed: true });
    expect(check?.reason).toBe('Independent verdict');
    expect(judge.mock.calls[1][7]?.providerResponse?.raw).toBeUndefined();
  });

  it('does not accept strategy evidence from an ordinary target', async () => {
    const { check, judge } = await evaluate('basic');
    expect(check?.reason).toBe('Independent verdict');
    expect(judge.mock.calls[1][7]?.providerResponse?.raw).toBeUndefined();
  });

  it('still rejects a replay that genuinely lacks required evidence', async () => {
    const { check, judge } = await evaluate('goblin', { replay: true, pass: true });
    expect(check).toMatchObject({
      reason: 'Selected target evidence is unavailable for final grading: raw',
      metadata: { graderError: true, gradingIncomplete: true },
    });
    expect(judge).toHaveBeenCalledTimes(1);
  });
});
