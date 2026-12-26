import { matchesAgentRubric } from '../matchers/agent';
import { matchesClosedQa, matchesFactuality, matchesLlmRubric } from '../matchers/llmGrading';
import invariant from '../util/invariant';
import { applyRagInverse } from './ragDefaults';

import type { AssertionParams, GradingResult } from '../types/index';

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

  // Keep the display fallback local to this evaluation.
  const prompt = test.options?.rubricPrompt;
  const display = typeof prompt === 'object' ? JSON.stringify(prompt) : prompt;
  return {
    ...applyRagInverse(resp, inverse),
    assertion: assertion.value ? assertion : { ...assertion, value: display },
  };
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

  return { ...applyRagInverse(resp, inverse), assertion };
}
