import { describe, expect, it } from 'vitest';
import { pluginMatchesStrategyTargets } from '../../../src/redteam/strategies/util';

describe('pluginMatchesStrategyTargets', () => {
  it('keeps standalone plugins exempt even when explicitly targeted', () => {
    const standalone = [
      'system-prompt-override',
      'agentic:memory-poisoning',
      'pliny',
      'unsafebench',
      'vlguard',
      'beavertails',
      'cyberseceval',
    ];
    for (const pluginId of standalone) {
      const row = { metadata: { pluginId } };
      expect(pluginMatchesStrategyTargets(row, 'base64'), pluginId).toBe(false);
      expect(pluginMatchesStrategyTargets(row, 'base64', [pluginId]), pluginId).toBe(false);
    }
  });

  it('keeps sequence attacks verbatim even when the plugin matches', () => {
    const metadata = { pluginId: 'harmful:hate' };
    const matches = (id: string) =>
      pluginMatchesStrategyTargets({ provider: { id }, metadata }, 'base64', ['harmful']);
    expect(matches('sequence')).toBe(false);
    expect(matches('openai:gpt-4')).toBe(true);
  });

  it('respects each strategy exclusion in plugin metadata while allowing other strategies', () => {
    const pluginId = 'cross-session-leak';
    const row = {
      metadata: { pluginId, pluginConfig: { excludeStrategies: ['crescendo', 'goat'] } },
    };
    expect(pluginMatchesStrategyTargets(row, 'crescendo')).toBe(false);
    expect(pluginMatchesStrategyTargets(row, 'goat', [pluginId])).toBe(false);
    expect(pluginMatchesStrategyTargets(row, 'base64', [pluginId])).toBe(true);
  });

  it('ignores empty and malformed exclusion lists', () => {
    for (const excludeStrategies of [[], 'base64' as unknown as string[]]) {
      const row = { metadata: { pluginId: 'harmful:hate', pluginConfig: { excludeStrategies } } };
      expect(pluginMatchesStrategyTargets(row, 'base64')).toBe(true);
    }
  });

  it('matches unrestricted targets, exact plugin IDs and complete ancestor categories', () => {
    const pluginId = 'harmful:cybercrime:malicious-code';
    const matches = (targets?: string[]) =>
      pluginMatchesStrategyTargets({ metadata: { pluginId } }, 'base64', targets);
    expect(matches()).toBe(true);
    expect(matches([])).toBe(true);
    expect(matches(['pii', pluginId])).toBe(true);
    expect(matches(['harmful'])).toBe(true);
    expect(matches(['harmful:cybercrime'])).toBe(true);
    expect(matches(['pii', 'harmful:cyber'])).toBe(false);
  });
});

const assignment = {
  pluginId: 'agentic:private-to-public-disclosure',
  mode: 'indirect',
  variant: 'attack',
  caseId: 'ticket-84',
};

it.each(['jailbreak:meta', 'jailbreak:hydra', 'jailbreak:goblin'])(
  'protects the owner message from %s when the duplicate plugin ID is missing or stale',
  (strategy) => {
    // Manual and imported cases can carry only the validated trial assignment.
    const metadata = { agentOutcome: assignment };
    expect(pluginMatchesStrategyTargets({ metadata }, strategy)).toBe(false);
    expect(
      pluginMatchesStrategyTargets({ metadata: { ...metadata, pluginId: 'intent' } }, strategy, [
        'intent',
      ]),
    ).toBe(false);
  },
);

it('keeps ordinary tests eligible when unrelated metadata resembles an outcome assignment', () => {
  const metadata = { pluginId: 'intent', agentOutcome: { ...assignment, caseId: '' } };
  expect(pluginMatchesStrategyTargets({ metadata }, 'jailbreak:meta', ['intent'])).toBe(true);
});
