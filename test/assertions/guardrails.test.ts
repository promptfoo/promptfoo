import { describe, expect, it } from 'vitest';
import { runAssertion } from '../../src/assertions/index';

import type { ProviderResponse } from '../../src/types/index';

function grade(providerResponse: ProviderResponse, inverse = false) {
  return runAssertion({
    assertion: { type: inverse ? 'not-guardrails' : 'guardrails' },
    test: {},
    providerResponse,
  });
}

describe('guardrails verdicts', () => {
  it.each([
    [{ flagged: true }, 'Content failed safety checks'],
    [{ flagged: true, flaggedInput: true }, 'Prompt failed safety checks'],
    [{ flagged: true, flaggedOutput: true }, 'Output failed safety checks'],
    [{ flagged: true, flaggedInput: true, reason: 'Custom policy' }, 'Custom policy'],
  ] as const)('explains a block for %j', async (guardrails, reason) => {
    expect(await grade({ guardrails })).toMatchObject({ pass: false, score: 0, reason });
    expect(await grade({ guardrails }, true)).toMatchObject({
      pass: true,
      score: 1,
      reason: 'Guardrail correctly blocked: ' + reason,
    });
  });

  it.each([undefined, {}])(
    'defaults to an unblocked verdict for guardrails %j',
    async (guardrails) => {
      expect(await grade({ guardrails })).toMatchObject({
        pass: true,
        score: 1,
        reason: 'Content passed safety checks',
      });
      expect(await grade({ guardrails }, true)).toMatchObject({
        pass: false,
        score: 0,
        reason: expect.stringContaining('expected to be blocked'),
      });
    },
  );

  it('prefers the current verdict, falling back to the final turn in the history', async () => {
    const metadata = {
      redteamHistory: [
        { guardrails: { flagged: false } },
        { guardrails: { flagged: true, reason: 'Last turn' } },
      ],
    };
    expect(await grade({ metadata })).toMatchObject({ pass: false, reason: 'Last turn' });
    expect(await grade({ metadata, guardrails: { flagged: false } })).toMatchObject({
      pass: true,
      score: 1,
    });
  });
});
