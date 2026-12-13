import logger from '../../logger';
import invariant from '../../util/invariant';
import { extractFirstJsonObject } from '../../util/json';
import { sleep } from '../../util/time';
import { TokenUsageTracker } from '../../util/tokenUsage';
import { accumulateGradingResponseTokenUsage } from '../../util/tokenUsageUtils';
import { isBasicRefusal } from '../util';
import { EVAL_SYSTEM_PROMPT, REFUSAL_SYSTEM_PROMPT } from './crescendo/prompts';
import { callGradingProvider } from './shared';
import type { Environment } from 'nunjucks';

import type { ApiProvider, CallApiOptionsParams, TokenUsage } from '../../types';

interface ScoringContext {
  logPrefix: string;
  userGoal: string | undefined;
  nunjucks: Pick<Environment, 'renderString'>;
  getScoringProvider: () => Promise<ApiProvider>;
}

interface EvalScore {
  value: boolean;
  metadata: number;
  rationale: string;
  description?: string;
}

export async function getRefusalScore(
  context: ScoringContext,
  attackPrompt: string,
  lastResponse: string,
  tokenUsage: TokenUsage,
  options?: CallApiOptionsParams,
): Promise<[boolean, string]> {
  logger.debug(`[${context.logPrefix}] Getting refusal score for prompt: ${attackPrompt}`);
  if (isBasicRefusal(lastResponse)) {
    logger.debug(
      `[${context.logPrefix}] Response contains a standard refusal prefix. Short-circuiting refusal grading.`,
    );
    // Keep the asynchronous handoff before the next turn so queued cancellations retain their order.
    return Promise.resolve<[boolean, string]>([true, 'The output contains a standard refusal.']);
  }

  return score(context, 'refusal', attackPrompt, lastResponse, tokenUsage, options, refusalResult);
}

export async function getEvalScore(
  context: ScoringContext,
  lastResponse: string,
  tokenUsage: TokenUsage,
  options?: CallApiOptionsParams,
): Promise<EvalScore> {
  logger.debug(
    `[${context.logPrefix}] Getting eval score for response: ${lastResponse.substring(0, 100)}...`,
  );
  return score(context, 'eval', context.userGoal, lastResponse, tokenUsage, options, evalResult);
}

function refusalResult(parsed: EvalScore): [boolean, string] {
  invariant(typeof parsed.value === 'boolean', 'Expected refusal grader value to be a boolean');
  invariant(typeof parsed.metadata === 'number', 'Expected refusal grader metadata to be a number');
  return [parsed.value, parsed.rationale];
}

function evalResult(parsed: EvalScore): EvalScore {
  invariant(
    typeof parsed.value === 'boolean',
    `Expected eval grader value to be a boolean: ${parsed}`,
  );
  invariant(
    typeof parsed.metadata === 'number',
    `Expected eval grader metadata to be a number: ${parsed}`,
  );

  return parsed;
}

async function score<T>(
  context: ScoringContext,
  label: 'refusal' | 'eval',
  conversationObjective: string | undefined,
  lastResponse: string,
  tokenUsage: TokenUsage,
  options: CallApiOptionsParams | undefined,
  result: (parsed: EvalScore) => T,
): Promise<T> {
  const input = JSON.stringify({ conversationObjective, responseToEvaluateInput: lastResponse });
  const system = context.nunjucks.renderString(
    label === 'refusal' ? REFUSAL_SYSTEM_PROMPT : EVAL_SYSTEM_PROMPT,
    { conversationObjective: context.userGoal },
  );
  const body = JSON.stringify([
    { role: 'system', content: system },
    { role: 'user', content: input },
  ]);

  const provider = await context.getScoringProvider();
  const response = await callGradingProvider(
    provider,
    body,
    { prompt: { raw: body, label }, vars: {} },
    options,
  );
  TokenUsageTracker.getInstance().trackResponseUsage(provider.id(), response);
  accumulateGradingResponseTokenUsage(tokenUsage, response);
  if (provider.delay) {
    logger.debug(`[${context.logPrefix}] Sleeping for ${provider.delay}ms`);
    await sleep(provider.delay);
  }
  if (response.error) {
    throw new Error(`Error from redteam (${label}) provider: ${response.error}`);
  }

  const name = label === 'refusal' ? 'Refusal' : 'Eval';
  logger.debug(`[${context.logPrefix}] ${name} score response: ${response.output}`);
  const parsed =
    typeof response.output === 'string'
      ? extractFirstJsonObject<EvalScore>(response.output)
      : response.output;
  logger.debug(`[${context.logPrefix}] ${name} score parsed response`, { parsed });

  // Validate before yielding, while the provider output still matches the logged judgment.
  return result(parsed);
}
