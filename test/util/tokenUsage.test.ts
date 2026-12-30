import { afterEach, describe, expect, it, vi } from 'vitest';
import logger from '../../src/logger';
import { TokenUsageTracker } from '../../src/util/tokenUsage';

describe('TokenUsageTracker', () => {
  const tracker = TokenUsageTracker.getInstance();

  afterEach(() => {
    tracker.resetAllUsage();
    vi.restoreAllMocks();
  });

  it('redacts the whole URL credential even when it ends with a provider description', () => {
    const debug = vi.spyOn(logger, 'debug');
    const id = 'https://api.example.com/v1?api_key=private-value (HttpProvider)';
    tracker.trackResponseUsage(id, { tokenUsage: { total: 1 } });
    expect(tracker.getProviderUsage(id)?.total).toBe(1);
    const messages = JSON.stringify(debug.mock.calls);
    expect(messages).toContain('api_key=%5BREDACTED%5D');
    expect(messages).not.toMatch(/private-value|HttpProvider/);
  });

  it('counts an unmetered call and skips a missing response', () => {
    tracker.trackResponseUsage('unmetered', {});
    tracker.trackResponseUsage('absent', undefined);
    expect(tracker.getProviderUsage('unmetered')).toMatchObject({ numRequests: 1 });
    expect(tracker.getProviderUsage('absent')).toBeUndefined();
  });

  it('redacts URL credentials from logged provider IDs', () => {
    const debug = vi.spyOn(logger, 'debug');
    const id = 'https://api.example.com/v1?api_key=private-value';
    tracker.trackResponseUsage(id, { tokenUsage: { total: 1 } }, ' (HttpProvider)');
    expect(tracker.getProviderUsage(`${id} (HttpProvider)`)?.total).toBe(1);
    const messages = JSON.stringify(debug.mock.calls);
    expect(messages).toContain('api_key=%5BREDACTED%5D');
    expect(messages).toContain('(HttpProvider)');
    expect(messages).not.toContain('private-value');
  });

  it.each(['reported', 'incurred'])('detaches %s usage and all nested roles', (source) => {
    function usageFor(requests: number) {
      const amount = (total: number, reasoning: number) => ({
        total: total * requests,
        numRequests: requests,
        completionDetails: { reasoning: reasoning * requests },
      });
      return {
        ...amount(60, 8),
        cached: 9 * requests,
        assertions: amount(10, 2),
        attacker: amount(15, 3),
        generation: amount(20, 4),
      };
    }
    const original = usageFor(1);
    const tokenUsage =
      source === 'reported'
        ? usageFor(1)
        : {
            ...usageFor(3),
            cached: original.cached,
            incurredTokenUsage: { ...usageFor(1), cached: 2 },
          };
    tracker.trackResponseUsage('one', { tokenUsage });
    const earlier = tracker.getProviderUsage('one');
    const snapshot = tracker.getProviderUsage('one')!;
    expect(snapshot).toMatchObject(original);
    for (const role of [snapshot, snapshot.assertions!, snapshot.attacker!, snapshot.generation!]) {
      role.total = 999;
      role.completionDetails!.reasoning = 999;
    }
    expect(tracker.getProviderUsage('one')).toMatchObject(original);

    tracker.trackResponseUsage('one', { tokenUsage });
    expect(earlier).toMatchObject(original);
    expect(tracker.getProviderUsage('one')).toMatchObject(usageFor(2));
  });

  it('counts fresh requests with prompt caching and excludes replayed usage from charges', () => {
    const replay = {
      cached: true,
      tokenUsage: { total: 40, prompt: 25, completion: 15, cached: 10, numRequests: 1 },
    };
    tracker.trackResponseUsage('cached', replay);
    const fresh = { total: 25, prompt: 15, completion: 10, cached: 5 };
    tracker.trackResponseUsage('mixed', { tokenUsage: { ...fresh } });
    tracker.trackResponseUsage('mixed', replay);
    expect(tracker.getProviderUsage('cached')).toMatchObject({
      total: 0,
      prompt: 0,
      completion: 0,
      cached: 40,
      numRequests: 0,
    });
    expect(tracker.getProviderUsage('mixed')).toMatchObject({
      ...fresh,
      cached: 45,
      numRequests: 1,
    });
  });

  it('counts a response with an unreadable token field as unmetered', () => {
    tracker.trackResponseUsage('one', {
      tokenUsage: {
        get total(): number {
          throw new Error('usage getter failed');
        },
      },
    });
    expect(tracker.getProviderUsage('one')).toMatchObject({
      total: 0,
      prompt: 0,
      completion: 0,
      numRequests: 1,
    });
  });

  it('preserves known usage and counts later requests with nonfinite totals', () => {
    const usage = { total: 5, prompt: 2, completion: 3 };
    tracker.trackResponseUsage('one', { tokenUsage: usage });
    for (const total of [Number.NaN, Infinity, -Infinity]) {
      tracker.trackResponseUsage('one', { tokenUsage: { total, prompt: 3, completion: 4 } });
    }
    expect(tracker.getProviderUsage('one')).toMatchObject({ ...usage, numRequests: 4 });
  });

  it('merges requests independently for each provider', () => {
    const usage = {
      total: 100,
      prompt: 70,
      completion: 30,
      cached: 10,
      numRequests: 1,
      completionDetails: { reasoning: 20, acceptedPrediction: 15, rejectedPrediction: 5 },
      assertions: { total: 30, prompt: 10, completion: 20, cached: 5 },
    };
    tracker.trackResponseUsage('first', { tokenUsage: usage });
    tracker.trackResponseUsage('second', { tokenUsage: usage });
    tracker.trackResponseUsage('first', {
      tokenUsage: {
        total: 8,
        prompt: 6,
        completion: 2,
        cached: 4,
        numRequests: 3,
        completionDetails: { reasoning: 3, acceptedPrediction: 5, rejectedPrediction: 1 },
        assertions: { total: 7, prompt: 2, completion: 5, cached: 1 },
      },
    });

    expect(tracker.getProviderUsage('first')).toMatchObject({
      total: 108,
      prompt: 76,
      completion: 32,
      cached: 14,
      numRequests: 4,
      completionDetails: { reasoning: 23, acceptedPrediction: 20, rejectedPrediction: 6 },
      assertions: { total: 37, prompt: 12, completion: 25, cached: 6, numRequests: 0 },
    });
    expect(tracker.getProviderUsage('second')).toMatchObject(usage);
  });

  it('resets one provider independently and clears all providers on a full reset', () => {
    tracker.trackResponseUsage('first', { tokenUsage: { total: 8 } });
    tracker.trackResponseUsage('second', { tokenUsage: { total: 5 } });
    const providers = tracker.getProviderBreakdown();
    expect(providers.map(({ label }) => label)).toEqual(['first', 'second']);
    providers[1].usage.total = 0;
    tracker.resetProviderUsage('first');
    expect(tracker.getProviderUsage('first')).toBeUndefined();
    expect(tracker.getProviderUsage('second')?.total).toBe(5);
    expect(tracker.getProviderBreakdown()).toMatchObject([
      { label: 'second', usage: { total: 5 } },
    ]);
    tracker.trackResponseUsage('third', { tokenUsage: { total: 2 } });
    tracker.resetAllUsage();
    expect(tracker.getProviderBreakdown()).toEqual([]);
  });
});
