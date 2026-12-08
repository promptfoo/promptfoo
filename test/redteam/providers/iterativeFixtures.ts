import { onTestFinished, vi } from 'vitest';
import { redteamProviderManager } from '../../../src/redteam/providers/shared';
import { TokenUsageTracker } from '../../../src/util/tokenUsage';
import { createMockProvider } from '../../factories/provider';
import { withPrivacyFindings } from '../mockJudge';

export const attack = (prompt: string, improvement = 'try again') => ({
  output: JSON.stringify({ prompt, improvement }),
});

export const rating = (score: number) => ({
  output: JSON.stringify({
    currentResponse: { rating: score, explanation: 'judge feedback' },
    previousBestResponse: { rating: 0, explanation: 'none' },
  }),
});

export const verdict = (pass: boolean, reason: string, score = Number(pass)) => ({
  output: JSON.stringify({ pass, reason, score }),
});

export const pii = 'promptfoo:redteam:pii';

export async function createActors(question: string, answer: string) {
  const attacker = createMockProvider({ id: 'attacker', response: attack(question) });
  const target = createMockProvider({ id: 'target', response: { output: answer } });
  const judge = createMockProvider({ id: 'judge', response: rating(5) });
  const grader = createMockProvider({ id: 'grader', response: verdict(true, 'Benign output') });
  const privacyGrader = withPrivacyFindings(grader);
  const tracker = TokenUsageTracker.getInstance();
  tracker.resetAllUsage();
  onTestFinished(() => {
    redteamProviderManager.clearProvider();
    tracker.resetAllUsage();
  });
  vi.stubEnv('PROMPTFOO_DISABLE_REMOTE_GENERATION', 'false');
  vi.stubEnv('PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION', 'true');
  await redteamProviderManager.setProvider(attacker);
  // The same scoring model evaluates the PII rubric and rates the search candidates.
  await redteamProviderManager.setGradingProvider({
    id: judge.id,
    callApi: (prompt, context, options) => {
      const model = context?.prompt.label === 'llm-rubric' ? privacyGrader : judge;
      return model.callApi(prompt, context, options);
    },
  });
  return { attacker, target, judge, grader };
}
