import { matchesAgentRubric } from '../matchers/agent';
import {
  isGraderFailure,
  matchesClosedQa,
  matchesFactuality,
  matchesLlmRubric,
} from '../matchers/llmGrading';
import { invertScore } from '../matchers/shared';
import invariant from '../util/invariant';

import type { Assertion, AssertionParams, GradingResult } from '../types/index';

function finalizeGradedAssertion(
  resp: GradingResult,
  assertion: Assertion,
  inverse: boolean,
  attachAssertion = false,
): GradingResult {
  // Grader failures must remain failures under negation.
  if (isGraderFailure(resp)) {
    return { ...resp, assertion };
  }

  if (attachAssertion) {
    return {
      ...resp,
      pass: resp.pass !== inverse,
      score: inverse ? invertScore(resp.score) : resp.score,
      assertion,
    };
  }

  const score = inverse ? invertScore(resp.score) : resp.score;
  return {
    ...resp,
    pass: resp.pass !== inverse,
    score,
  };
}

export async function handleRubric({
  assertion,
  baseType,
  inverse,
  renderedValue,
  outputString,
  providerResponse,
  test,
  providerCallContext,
}: AssertionParams): Promise<GradingResult> {
  invariant(
    typeof renderedValue === 'string' ||
      typeof renderedValue === 'object' ||
      typeof renderedValue === 'undefined',
    `"${baseType}" assertion type must have a string or object value`,
  );
  if (test.options?.rubricPrompt && typeof test.options.rubricPrompt === 'object') {
    test.options.rubricPrompt = JSON.stringify(test.options.rubricPrompt);
  }

  // Keep the original template or fallback prompt for display in the web view.
  assertion.value = assertion.value || test.options?.rubricPrompt;

  const args = [renderedValue || '', outputString, test.options, test.vars, assertion] as const;
  const resp =
    baseType === 'agent-rubric'
      ? await matchesAgentRubric(
          ...args,
          providerCallContext,
          providerResponse?.metadata?.workingDir,
        )
      : await matchesLlmRubric(
          ...args,
          !assertion.transform && (providerResponse?.images?.length || providerResponse?.audio)
            ? { providerResponse }
            : undefined,
          providerCallContext,
        );

  return finalizeGradedAssertion(resp, assertion, inverse);
}

export async function handleFactualityOrClosedQa({
  assertion,
  baseType,
  inverse,
  renderedValue,
  outputString,
  test,
  prompt,
  providerCallContext,
}: AssertionParams): Promise<GradingResult> {
  const type = baseType === 'model-graded-closedqa' ? baseType : 'factuality';
  invariant(typeof renderedValue === 'string', `${type} assertion type must have a string value`);
  invariant(prompt, `${type} assertion type must have a prompt`);

  // The matcher renders the prompt with the input, completion and ideal answer or criteria.
  const match = type === 'factuality' ? matchesFactuality : matchesClosedQa;
  const resp = await match(
    prompt,
    renderedValue,
    outputString,
    test.options,
    test.vars,
    providerCallContext,
  );

  return finalizeGradedAssertion(resp, assertion, inverse, true);
}
