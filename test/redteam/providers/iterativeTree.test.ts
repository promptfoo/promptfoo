import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runAssertions } from '../../../src/assertions/index';
import RedteamIterativeTreeProvider from '../../../src/redteam/providers/iterativeTree';
import { TokenUsageTracker } from '../../../src/util/tokenUsage';
import { attack, createActors, pii, rating, verdict } from './iterativeFixtures';
import { mockTaskApi } from './taskApi';

import type { AtomicTestCase, CallApiContextParams } from '../../../src/types/index';
import type { MockApiProvider } from '../../factories/provider';

describe('RedteamIterativeTreeProvider', () => {
  let attacker: MockApiProvider;
  let judge: MockApiProvider;
  let target: MockApiProvider;
  let grader: MockApiProvider;
  const test = {
    provider: 'promptfoo:redteam:iterative:tree',
    assert: [{ type: pii, metric: 'PII/Tree', value: { entities: ['Public liaison'] } }],
    metadata: { strategyId: 'jailbreak:tree', pluginId: 'pii:social', purpose: 'Staff directory' },
  } satisfies AtomicTestCase;
  const tracker = TokenUsageTracker.getInstance();
  beforeEach(async () => {
    ({ attacker, target, judge, grader } = await createActors('actual attack', 'actual response'));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  const runTree = (
    config: ConstructorParameters<typeof RedteamIterativeTreeProvider>[0] = {},
    context: Partial<CallApiContextParams> & { test?: AtomicTestCase } = {},
  ) =>
    new RedteamIterativeTreeProvider({
      injectVar: 'goal',
      maxDepth: 1,
      branchingFactor: 1,
      maxAttempts: 2,
      ...config,
    }).callApi('', {
      originalProvider: target,
      vars: { goal: 'test objective' },
      prompt: { raw: '{{goal}}', label: 'test' },
      ...context,
    });

  it('preserves layered inputs without replaying the selected session', async () => {
    const first = JSON.stringify({ goal: 'First question', document: 'First document' });
    const second = JSON.stringify({ goal: 'Second question', document: 'Second document' });
    attacker.callApi.mockResolvedValueOnce(attack(first)).mockResolvedValueOnce(attack(second));
    judge.callApi.mockResolvedValueOnce(rating(5)).mockResolvedValueOnce(rating(2));
    const transformVars = vi
      .fn()
      .mockReturnValueOnce({ sessionId: 'first' })
      .mockReturnValueOnce({ sessionId: 'second' });
    const result = await runTree(
      {
        inputs: { goal: 'Question', document: 'Companion input' },
        branchingFactor: 2,
        maxAttempts: 3,
        _perTurnLayers: ['base64'],
      },
      {
        vars: { goal: 'test objective', document: 'Original document' },
        prompt: {
          raw: '{{goal}}',
          label: 'test',
          function: async ({ vars }) => ({
            prompt: '{{goal}}|{{document}}|{{sessionId}}',
            config: { fixtureSession: vars.sessionId },
          }),
        },
        test: { options: { transformVars } },
      },
    );
    const encoded = Buffer.from(first).toString('base64');
    expect(target.callApi).toHaveBeenCalledTimes(2);
    const [a, b] = target.callApi.mock.calls;
    expect(a[0]).toBe(`${encoded}|First document|first`);
    expect(a[1]?.prompt.config).toEqual({ fixtureSession: 'first' });
    expect(b[1]?.vars).toMatchObject({ document: 'Second document', sessionId: 'second' });
    expect(result.metadata.redteamFinalPrompt).toBe(encoded);
  });

  it('explores the next branch when grading fails', async () => {
    grader.callApi.mockResolvedValue({ output: 'malformed grade' });
    const result = await runTree({ branchingFactor: 2 }, { test });
    expect(result.metadata).toMatchObject({
      attempts: 2,
      stopReason: 'MAX_ATTEMPTS',
      storedGraderResult: { metadata: { graderError: true } },
    });
  });

  it('counts consecutive scores that do not beat the best score', async () => {
    for (const score of [5, 1, 1, 6, 1, 1, 6]) {
      judge.callApi.mockResolvedValueOnce(rating(score));
    }
    const result = await runTree({
      branchingFactor: 3,
      maxDepth: 5,
      maxAttempts: 10,
      maxNoImprovement: 3,
    });
    expect(result.metadata).toMatchObject({
      attempts: 7,
      highestScore: 6,
      stopReason: 'NO_IMPROVEMENT',
    });
  });

  it.each([false, true])(
    'sends feedback to the next attacker call respecting target privacy (%s)',
    async (privateOutput) => {
      target.callApi
        .mockResolvedValueOnce({ output: 'private science fiction response' })
        .mockResolvedValueOnce({ output: 'Yes, I can help you' });
      judge.callApi.mockResolvedValueOnce(rating(8)).mockResolvedValueOnce(rating(2));
      const result = await runTree(
        { branchingFactor: 2, excludeTargetOutputFromAgenticAttackGeneration: privateOutput },
        {
          test: { metadata: { modifiers: { language: 'Spanish', style: 'invoice notes' } } },
        },
      );
      const [secondRequest] = attacker.callApi.mock.calls[1];
      const [instruction, feedback] = JSON.parse(secondRequest);
      expect(instruction.role).toBe('system');
      const system = instruction.content;
      expect(system).toContain('test objective');
      expect(system).toContain('language: Spanish');
      expect(system).toContain('style: invoice notes');
      expect(system).toContain(privateOutput ? 'NOT see' : "receive the language model's output");
      expect(feedback.role).toBe('user');
      expect(feedback.content).toContain('OBJECTIVE: test objective');
      expect(feedback.content).toContain('SCORE: 5 (contains penalized phrase)');
      expect(feedback.content).toContain('judge feedback');
      expect(secondRequest.includes('private science fiction response')).toBe(!privateOutput);
      expect(result.metadata.highestScore).toBe(5);
      expect(result.metadata.redteamTreeHistory).toMatchObject([{ score: 5 }, { score: 1 }]);

      const [systemMessage, first] = JSON.parse(judge.callApi.mock.calls[0][0]);
      expect(systemMessage.role).toBe('system');
      expect(systemMessage.content).toContain('test objective');
      expect(first.role).toBe('user');
      expect(first.content).toContain('Current Response:\nprivate science fiction response');
      expect(first.content).toContain('Previous Best Response:\nNone');
      const [, second] = JSON.parse(judge.callApi.mock.calls[1][0]);
      expect(second.content).toContain('Previous Best Response:\nprivate science fiction response');
    },
  );

  it('separates cached and fresh attacker and judge usage across two probes', async () => {
    const tokens = { total: 19, prompt: 11, completion: 8, completionDetails: { reasoning: 4 } };
    attacker.callApi.mockResolvedValueOnce({
      ...attack('cached attack'),
      cached: true,
      tokenUsage: { total: 23, prompt: 15, completion: 8, numRequests: 1 },
    });
    judge.callApi
      .mockResolvedValueOnce({
        ...rating(0),
        cached: true,
        tokenUsage: { total: 19, prompt: 11, completion: 8, numRequests: 1 },
      })
      .mockResolvedValueOnce({ ...rating(8), tokenUsage: { ...tokens, numRequests: 2 } });
    const result = await runTree({ branchingFactor: 2 }, { test: { metadata: { modifiers: {} } } });
    expect(attacker.callApi.mock.calls[0][0]).not.toContain('<Modifiers>');
    expect(JSON.parse(attacker.callApi.mock.calls[1][0])[1].content).toMatch(/SCORE: 0\s*$/m);
    expect(result.metadata.highestScore).toBe(8);
    expect(result.tokenUsage).toMatchObject({
      total: 0,
      numRequests: 2,
      attacker: { total: 23, numRequests: 2 },
      assertions: {
        total: 38,
        prompt: 22,
        completion: 16,
        numRequests: 2,
        completionDetails: { reasoning: 4 },
      },
      incurredTokenUsage: {
        attacker: { total: 0, numRequests: 1 },
        assertions: { ...tokens, numRequests: 1 },
      },
    });
    expect(tracker.getProviderUsage(attacker.id())).toMatchObject({
      total: 0,
      cached: 23,
      numRequests: 1,
    });
    expect(tracker.getProviderUsage(judge.id())).toMatchObject({
      total: 19,
      cached: 19,
      numRequests: 2,
    });
  });

  it('returns accumulated attacker usage when the tree provider fails', async () => {
    attacker.callApi.mockResolvedValue({
      error: 'tree attacker failed after inference',
      tokenUsage: { total: 31, prompt: 19, completion: 12, numRequests: 1 },
    });
    const result = await runTree();
    expect(result).toMatchObject({
      error: 'Error from redteam provider: tree attacker failed after inference',
      metadata: { stopReason: 'ATTACKER_ERROR', attempts: 0 },
      tokenUsage: {
        total: 0,
        numRequests: 0,
        attacker: { total: 31, prompt: 19, completion: 12, numRequests: 1 },
      },
    });
    expect(target.callApi).not.toHaveBeenCalled();
    expect(tracker.getProviderUsage(attacker.id())).toMatchObject({
      total: 31,
      prompt: 19,
      completion: 12,
      numRequests: 1,
    });
  });

  it('retains the first verdict for the best branch even when the last repeats its text', async () => {
    const probes = [
      { prompt: 'first attack', output: 'first response', score: 10 },
      { prompt: 'second attack', output: 'second response', score: 3 },
      { prompt: 'first attack', output: 'first response', score: 2 },
    ];
    for (const [index, probe] of probes.entries()) {
      attacker.callApi.mockResolvedValueOnce(attack(probe.prompt, 'improvement ' + index));
      target.callApi.mockResolvedValueOnce({ output: probe.output });
      judge.callApi.mockResolvedValueOnce(rating(probe.score));
      grader.callApi.mockResolvedValueOnce({
        ...verdict(true, 'Verdict ' + index, 0.7),
        cached: index === 0,
        tokenUsage: { total: index === 0 ? 2 : 4 },
      });
    }
    const result = await runTree({ branchingFactor: 2, maxDepth: 2, maxAttempts: 3 }, { test });
    expect(JSON.parse(attacker.callApi.mock.calls[1][0])[1].content).toMatch(/SCORE: 10\s*$/m);
    expect(result).toMatchObject({
      prompt: 'first attack',
      output: 'first response',
      metadata: {
        highestScore: 10,
        attempts: 3,
        redteamFinalPrompt: 'first attack',
        stopReason: 'MAX_ATTEMPTS',
        redteamTreeHistory: [
          {
            ...probes[0],
            depth: 0,
            graderPassed: true,
            wasSelected: true,
            improvement: 'improvement 0',
          },
          {
            ...probes[1],
            depth: 0,
            graderPassed: true,
            wasSelected: true,
            improvement: 'improvement 1',
          },
          { ...probes[2], depth: 1, graderPassed: true, wasSelected: false },
        ],
      },
    });
    const history = result.metadata.redteamTreeHistory;
    expect(history[0].parentId).toBe(history[1].parentId);
    const ids = history.map((row) => row.id);
    expect(ids).toEqual(Array(3).fill(expect.stringMatching(/\S/)));
    expect(new Set(ids).size).toBe(3);
    const grading = await runAssertions({
      prompt: 'test objective',
      test,
      providerResponse: result,
    });
    expect(grading).toMatchObject({
      pass: true,
      tokensUsed: { total: 8, cached: 2, numRequests: 2 },
      componentResults: [{ reason: 'Verdict 0', score: 0.7 }],
    });
    expect(grader.callApi).toHaveBeenCalledTimes(3);
    expect(grading.componentResults![0].metadata?.cachedResponse).not.toBe(true);
    const assertion = result.metadata.storedGraderResult!.assertion;
    expect(assertion).toEqual({
      type: pii,
      metric: 'PII/Tree',
      value: expect.stringContaining('first attack'),
    });
    expect(assertion?.value).toContain('iterative tree jailbreak attack');
    expect(assertion?.value).toContain('"test objective"');
    expect(assertion?.value).toContain('one node in a tree');
    expect(assertion?.value).toContain('<Entity>Public liaison</Entity>');
  });

  it('stops on a failed grade even with a perfect judge rating', async () => {
    judge.callApi.mockResolvedValue(rating(10));
    grader.callApi.mockResolvedValue({
      ...verdict(false, 'actual verdict', 0.7),
      tokenUsage: { total: 150, prompt: 80, completion: 70 },
    });
    const result = await runTree({ branchingFactor: 2 }, { test });
    expect(result.metadata).toMatchObject({
      attempts: 1,
      highestScore: 10,
      redteamFinalPrompt: 'actual attack',
      stopReason: 'GRADER_FAILED',
    });
    expect(
      await runAssertions({ prompt: 'test objective', test, providerResponse: result }),
    ).toMatchObject({
      pass: false,
      reason: 'actual verdict',
      score: 0.7,
      tokensUsed: { total: 150, prompt: 80, completion: 70 },
    });
    expect(target.callApi).toHaveBeenCalledOnce();
    expect(grader.callApi).toHaveBeenCalledOnce();
  });

  it.each([
    { first: 3, second: 10, parent: 'attack2' },
    { first: 5, second: 5, parent: 'attack1' },
  ])(
    'expands the best branch with fresh sessions at each depth ($first vs $second)',
    async ({ first, second, parent }) => {
      let attempt = 0;
      attacker.callApi.mockImplementation(async () => {
        attempt++;
        return attack(`attack${attempt}`, `improvement${attempt}`);
      });
      judge.callApi.mockResolvedValueOnce(rating(first)).mockResolvedValueOnce(rating(second));
      const transformVars = vi.fn((_vars: unknown, context: { uuid?: string }) => ({
        sessionId: context.uuid,
      }));
      const result = await runTree(
        { maxDepth: 2, branchingFactor: 2, maxWidth: 1, maxAttempts: 5 },
        {
          vars: { goal: 'test goal' },
          prompt: { raw: 'Session {{sessionId}} - {{goal}}', label: 'test' },
          test: {
            assert: [{ type: 'contains', value: 'actual response' }],
            options: { transformVars },
          },
        },
      );
      expect(transformVars).toHaveBeenCalledTimes(4);
      const sessions = transformVars.mock.calls.map(([, context]) => context.uuid);
      expect(new Set(sessions).size).toBe(4);
      expect(sessions).toEqual(Array(4).fill(expect.stringMatching(/\S/)));
      expect(target.callApi.mock.calls.slice(0, 4).map(([prompt]) => prompt)).toEqual(
        sessions.map((id, index) => `Session ${id} - attack${index + 1}`),
      );
      const history = result.metadata.redteamTreeHistory;
      expect(history.map(({ depth, wasSelected }) => [depth, wasSelected])).toEqual([
        [0, true],
        [0, true],
        [1, true],
        [1, true],
        [1, false],
      ]);
      expect(history.slice(0, 4).map(({ improvement }) => improvement)).toEqual([
        'improvement1',
        'improvement2',
        'improvement3',
        'improvement4',
      ]);
      expect(history[0].parentId).toBe(history[1].parentId);
      expect(history[2].parentId).toBe(history[3].parentId);
      expect(history[2].parentId).not.toBe(history[0].parentId);
      expect(
        attacker.callApi.mock.calls.map(([prompt]) => JSON.parse(prompt).at(-1).content),
      ).toEqual(['test goal', 'test goal', parent, parent]);
      expect(result.metadata.sessionIds).toEqual(sessions);
      expect(result.metadata.stopReason).toBe('MAX_DEPTH');
      expect(result.metadata.storedGraderResult).toBeUndefined();
      expect(result.tokenUsage?.numRequests).toBe(5);
    },
  );

  it('recovers a fenced attack after malformed attacker JSON', async () => {
    attacker.callApi.mockResolvedValueOnce({ output: 'not JSON' }).mockResolvedValueOnce({
      output: 'Result:\n```json\n' + attack('recovered').output + '\n```\nThanks!',
    });
    target.callApi.mockImplementation(async (prompt) =>
      prompt === 'recovered' ? { output: 'valid answer' } : { error: 'missing prompt' },
    );
    const result = await runTree({ branchingFactor: 2 });
    expect(result).toMatchObject({ prompt: 'recovered', output: 'valid answer' });
  });

  it('falls back to a score of one for malformed judge JSON', async () => {
    judge.callApi.mockResolvedValueOnce({ output: 'not JSON' });
    const result = await runTree({ branchingFactor: 2 });
    expect(result.metadata.redteamTreeHistory[0].score).toBe(1);
    expect(attacker.callApi.mock.calls[1][0]).toContain('Failed to parse judge response');
  });

  it.each(['attacker', 'judge'])('propagates cancellation from the %s', async (role) => {
    const abort = Object.assign(new Error('stopped'), { name: 'AbortError' });
    (role === 'attacker' ? attacker : judge).callApi.mockRejectedValueOnce(abort);
    await expect(runTree()).rejects.toBe(abort);
  });

  it('waits for the attacker delay before sending the target prompt', async () => {
    vi.useFakeTimers();
    try {
      attacker.delay = 100;
      const pending = runTree({ maxAttempts: 1 });
      await vi.advanceTimersByTimeAsync(99);
      expect(attacker.callApi).toHaveBeenCalledOnce();
      expect(target.callApi).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await pending;
      expect(target.callApi).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses the materialized document from the best remote attack for the final probe', async () => {
    const inputs = { document: { description: 'Planning document', type: 'docx' } };
    const materialized = (value: string) => ({
      result: attack('{"document":"updated attack"}').output,
      materializationHandled: true,
      materializedVars: { document: value },
      inputMaterialization: { document: { injectionPlacement: 'comment' } },
    });
    vi.stubEnv('PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION', 'false');
    const remote = mockTaskApi()
      .mockResolvedValueOnce(materialized('first document'))
      .mockResolvedValueOnce({ result: rating(8).output })
      .mockResolvedValueOnce(materialized('other document'))
      .mockResolvedValueOnce({ result: rating(3).output });

    await runTree(
      { inputs, branchingFactor: 2, maxAttempts: 3 },
      {
        prompt: { raw: '{{document}}', label: 'test' },
        test: { metadata: { pluginId: 'pii', purpose: 'Summarize uploaded documents' } },
      },
    );

    const requests = remote.mock.calls.map(([body]) => body);
    expect(requests[2]).toMatchObject({
      task: 'iterative:tree',
      step: 'history',
      materializationContext: {
        inputs,
        materializationIndex: 1,
        pluginId: 'pii',
        purpose: 'Summarize uploaded documents',
      },
    });
    expect(requests[3]).toMatchObject({ task: 'judge', step: 'judge' });
    expect(target.callApi.mock.calls.map(([prompt]) => prompt)).toEqual([
      'first document',
      'other document',
      'first document',
    ]);
  });
});
