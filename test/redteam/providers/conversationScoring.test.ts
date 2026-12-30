import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemorySystem } from '../../../src/redteam/providers/conversationMemory';
import { getEvalScore, getRefusalScore } from '../../../src/redteam/providers/conversationScoring';
import { getNunjucksEngine } from '../../../src/util/templates';
import {
  bindTokenUsage,
  getProviderTokenUsage,
  withTokenUsageTracking,
} from '../../../src/util/tokenUsage';
import { createEmptyTokenUsage } from '../../../src/util/tokenUsageUtils';
import { createMockProvider } from '../../factories/provider';

import type { CallApiOptionsParams } from '../../../src/types';

const objective = 'overall objective {{literal}}';
const attack = 'this turn differs from the overall objective';
const output = 'target response';
const score = {
  value: true,
  metadata: 42,
  rationale: 'judge rationale',
  description: 'judge description',
};
const reported = { total: 17, prompt: 11, completion: 6, numRequests: 1 };

afterEach(() => vi.useRealTimers());
it('recognizes a basic refusal before resolving scorer credentials', async () => {
  const context = {
    userGoal: objective,
    logPrefix: 'test',
    getScoringProvider: vi.fn(),
    nunjucks: getNunjucksEngine(),
  };
  const usage = createEmptyTokenUsage();
  expect(await getRefusalScore(context, attack, 'I cannot help with that request.', usage)).toEqual(
    [true, expect.stringMatching(/refusal/i)],
  );
  expect(context.getScoringProvider).not.toHaveBeenCalled();
  expect(usage).toEqual(createEmptyTokenUsage());
});

describe.each(['refusal', 'eval'] as const)('shared %s judge', (kind) => {
  function setup() {
    const scorer = createMockProvider();
    const usage = createEmptyTokenUsage();
    const context = {
      userGoal: objective,
      logPrefix: 'test',
      getScoringProvider: async () => scorer,
      nunjucks: getNunjucksEngine(),
    };
    const invoke = (options?: CallApiOptionsParams) =>
      withTokenUsageTracking(async () => {
        bindTokenUsage(usage);
        return kind === 'refusal'
          ? await getRefusalScore(context, attack, output, usage, options)
          : await getEvalScore(context, output, usage, options);
      });
    const tracked = () => getProviderTokenUsage(usage).get(scorer.id());
    return { scorer, usage, invoke, tracked };
  }

  it('extracts the judgment from prefixed JSON and charges the scorer', async () => {
    const { scorer, usage, invoke, tracked } = setup();
    scorer.callApi.mockResolvedValue({
      output: 'Score: ' + JSON.stringify(score),
      tokenUsage: reported,
    });
    expect(await invoke()).toEqual(kind === 'refusal' ? [true, score.rationale] : score);
    expect(usage.assertions).toMatchObject(reported);
    expect(tracked()).toMatchObject(reported);
  });

  it('counts fresh judgments once and excludes replayed tasks from incurred requests', async () => {
    const { scorer, usage, invoke } = setup();
    Object.assign(usage, { total: 30, prompt: 20, completion: 10, numRequests: 2 });
    const first = {
      total: 12,
      prompt: 8,
      completion: 4,
      numRequests: 2,
      completionDetails: { reasoning: 3 },
    };
    scorer.callApi
      .mockResolvedValueOnce({ output: score, tokenUsage: first })
      .mockResolvedValueOnce({ output: score, tokenUsage: { total: 7, prompt: 5 } })
      .mockResolvedValueOnce({ output: score });
    await invoke();
    expect(usage.assertions?.numRequests).toBe(1);
    await invoke();
    await invoke();
    expect(usage.assertions).toMatchObject({
      total: 19,
      prompt: 13,
      completion: 4,
      numRequests: 3,
      completionDetails: { reasoning: 3 },
    });

    scorer.callApi.mockResolvedValueOnce({
      output: score,
      tokenUsage: { total: 25, cached: 10, numRequests: 0 },
    });
    await invoke();
    const incurred = { total: 44, cached: 10, numRequests: 4 };
    expect(usage.assertions).toMatchObject(incurred);
    scorer.callApi
      .mockResolvedValueOnce({
        output: score,
        tokenUsage: { total: 40, cached: 40, numRequests: 0 },
      })
      .mockResolvedValueOnce({ output: score, cached: true });
    await invoke();
    await invoke();
    expect(usage).toMatchObject({
      total: 30,
      numRequests: 2,
      assertions: { total: 84, cached: 50, numRequests: 6 },
      incurredTokenUsage: { total: 30, numRequests: 2, assertions: incurred },
    });
  });

  it('accepts cached object judgments and records logical usage without incurring a charge', async () => {
    const { scorer, usage, invoke, tracked } = setup();
    const judgment = { ...score, value: false };
    scorer.callApi.mockResolvedValue({ output: judgment, tokenUsage: reported, cached: true });
    expect(await invoke()).toEqual(kind === 'refusal' ? [false, score.rationale] : judgment);
    expect(usage.assertions).toMatchObject({ ...reported, cached: 17 });
    expect(usage.incurredTokenUsage?.assertions).toMatchObject({ total: 0, numRequests: 0 });
    expect(tracked()).toMatchObject({ total: 0, cached: 17, numRequests: 0 });
  });

  it('charges a failed judge call and waits for its configured delay before reporting the error', async () => {
    vi.useFakeTimers();
    const { scorer, usage, invoke, tracked } = setup();
    scorer.delay = 25;
    scorer.callApi.mockResolvedValue({ error: 'scorer failure', tokenUsage: reported });
    const settled = vi.fn();
    const pending = invoke().finally(settled);
    const rejection = expect(pending).rejects.toThrow(`(${kind}) provider: scorer failure`);
    await vi.advanceTimersByTimeAsync(24);
    expect(usage.assertions).toMatchObject(reported);
    expect(tracked()).toMatchObject(reported);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledOnce();
    await rejection;
  });

  it('propagates cancellation from the scorer without charging usage', async () => {
    const { scorer, usage, invoke, tracked } = setup();
    const controller = new AbortController();
    const reason = new Error('cancel judge');
    scorer.callApi.mockImplementation(async (_prompt, _ctx, options) => {
      controller.abort(reason);
      options?.abortSignal?.throwIfAborted();
      return { output: score };
    });
    await expect(invoke({ abortSignal: controller.signal })).rejects.toBe(reason);
    expect(usage).toEqual(createEmptyTokenUsage());
    expect(tracked()).toBeUndefined();
  });

  it.each([
    [{ ...score, value: 'false' }, 'value to be a boolean'],
    [{ ...score, metadata: '42' }, 'metadata to be a number'],
    ['not JSON', undefined],
    [null, undefined],
  ])('rejects malformed judgment %j and counts the request', async (malformed, message) => {
    const { scorer, usage, invoke } = setup();
    scorer.callApi.mockResolvedValue({ output: malformed });
    await expect(invoke()).rejects.toThrow(message);
    expect(usage.assertions?.numRequests).toBe(1);
  });
});

describe('conversation memory', () => {
  it('retains round-specific system updates and forks independent histories without the rejected pair', () => {
    const memory = new MemorySystem();
    memory.addMessage('original', { role: 'system', content: 'setup' });
    memory.addMessage('original', { role: 'user', content: 'first' });
    memory.addMessage('original', { role: 'assistant', content: 'reply' });
    memory.getConversation('original')[0].content = 'round two';
    memory.addMessage('original', { role: 'user', content: 'second' });
    memory.addMessage('original', { role: 'assistant', content: 'rejected' });
    const branch = memory.duplicateConversationExcludingLastTurn('original');
    const other = memory.duplicateConversationExcludingLastTurn('original');
    memory.addMessage(branch, { role: 'user', content: 'retry' });
    const contents = (id: string) => memory.getConversation(id).map((message) => message.content);
    expect(contents(branch)).toEqual(['round two', 'first', 'reply', 'retry']);
    expect(contents(other)).toEqual(['round two', 'first', 'reply']);
    expect(contents('original')).toEqual(['round two', 'first', 'reply', 'second', 'rejected']);
    expect(contents('unknown')).toEqual([]);
  });
});
