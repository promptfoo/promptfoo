import { afterEach, describe, expect, it, vi } from 'vitest';
import logger from '../../src/logger';
import { TokenUsageTracker } from '../../src/util/tokenUsage';

describe('TokenUsageTracker', () => {
  const tracker = TokenUsageTracker.getInstance();

  afterEach(() => {
    tracker.cleanup();
    vi.restoreAllMocks();
  });

  it.each(['trackUsage', 'trackResponseUsage'] as const)(
    'redacts URL credentials from provider IDs logged by %s',
    (method) => {
      const debug = vi.spyOn(logger, 'debug');
      const id = 'https://api.example.com/v1?api_key=private-value (HttpProvider)';
      if (method === 'trackUsage') {
        tracker.trackUsage(id, { total: 1 });
      } else {
        tracker.trackResponseUsage(id, { tokenUsage: { total: 1 } });
      }
      const messages = JSON.stringify(debug.mock.calls);
      expect(messages).toContain('api_key=%5BREDACTED%5D');
      expect(messages).toContain('(HttpProvider)');
      expect(messages).not.toContain('private-value');
    },
  );

  it('counts an unmetered call and skips a missing response', () => {
    tracker.trackUsage('unmetered', undefined);
    tracker.trackResponseUsage('absent', undefined);
    expect(tracker.getProviderUsage('unmetered')).toMatchObject({ numRequests: 1 });
    expect(tracker.getProviderUsage('absent')).toBeUndefined();
  });

  it('detaches snapshots of every logical and incurred role from edits and later updates', () => {
    const amount = (total: number, reasoning: number) => ({
      total,
      completionDetails: { reasoning },
    });
    const original = {
      ...amount(100, 20),
      assertions: amount(30, 5),
      attacker: amount(40, 6),
      generation: amount(50, 7),
      incurredTokenUsage: {
        ...amount(60, 8),
        assertions: amount(10, 2),
        attacker: amount(15, 3),
        generation: amount(20, 4),
      },
    };
    tracker.trackUsage('one', structuredClone(original));
    const earlier = tracker.getProviderUsage('one');
    const snapshot = tracker.getProviderUsage('one')!;
    expect(snapshot).toMatchObject(original);
    for (const usage of [snapshot, snapshot.incurredTokenUsage!]) {
      for (const role of [usage, usage.assertions!, usage.attacker!, usage.generation!]) {
        role.total = 999;
        role.completionDetails!.reasoning = 999;
      }
    }
    expect(tracker.getProviderUsage('one')).toMatchObject(original);
    expect(tracker.getTotalUsage()).toMatchObject(original);

    tracker.trackUsage('one', structuredClone(original));
    const doubled = {
      ...amount(200, 40),
      assertions: amount(60, 10),
      attacker: amount(80, 12),
      generation: amount(100, 14),
      incurredTokenUsage: {
        ...amount(120, 16),
        assertions: amount(20, 4),
        attacker: amount(30, 6),
        generation: amount(40, 8),
      },
    };
    expect(earlier).toMatchObject(original);
    expect(tracker.getProviderUsage('one')).toMatchObject(doubled);
    expect(tracker.getTotalUsage()).toMatchObject(doubled);
  });

  it('counts fresh requests with prompt caching and excludes replayed usage from charges', () => {
    const replay = {
      cached: true,
      tokenUsage: { total: 40, prompt: 25, completion: 15, cached: 10, numRequests: 1 },
    };
    tracker.trackResponseUsage('cached', replay);
    tracker.trackResponseUsage('mixed', {
      tokenUsage: { total: 25, prompt: 15, completion: 10, cached: 5 },
    });
    tracker.trackResponseUsage('mixed', replay);
    expect(tracker.getProviderUsage('cached')).toMatchObject({
      total: 0,
      prompt: 0,
      completion: 0,
      cached: 40,
      numRequests: 0,
    });
    expect(tracker.getProviderUsage('mixed')).toMatchObject({
      total: 25,
      prompt: 15,
      completion: 10,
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

  it('merges requests by provider and across providers', () => {
    const usage = {
      total: 100,
      prompt: 70,
      completion: 30,
      cached: 10,
      numRequests: 1,
      completionDetails: { reasoning: 20, acceptedPrediction: 15, rejectedPrediction: 5 },
      assertions: { total: 30, prompt: 10, completion: 20, cached: 5 },
    };
    tracker.trackUsage('first', usage);
    tracker.trackUsage('second', usage);
    tracker.trackUsage('first', {
      total: 8,
      prompt: 6,
      completion: 2,
      cached: 4,
      numRequests: 3,
      completionDetails: { reasoning: 3, acceptedPrediction: 5, rejectedPrediction: 1 },
      assertions: { total: 7, prompt: 2, completion: 5, cached: 1 },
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
    expect(tracker.getTotalUsage()).toMatchObject({
      total: 208,
      prompt: 146,
      completion: 62,
      cached: 24,
      numRequests: 5,
      completionDetails: { reasoning: 43, acceptedPrediction: 35, rejectedPrediction: 11 },
      assertions: { total: 67, prompt: 22, completion: 45, cached: 11, numRequests: 0 },
    });
  });

  it('resets one provider independently and clears all providers on a full reset', () => {
    tracker.trackUsage('first', { total: 8 });
    tracker.trackUsage('second', { total: 5 });
    expect(tracker.getProviderIds()).toEqual(['first', 'second']);
    tracker.resetProviderUsage('first');
    expect(tracker.getProviderUsage('first')).toBeUndefined();
    expect(tracker.getProviderUsage('second')?.total).toBe(5);
    expect(tracker.getProviderIds()).toEqual(['second']);
    tracker.trackUsage('third', { total: 2 });
    tracker.resetAllUsage();
    expect(tracker.getProviderIds()).toEqual([]);
  });
});
