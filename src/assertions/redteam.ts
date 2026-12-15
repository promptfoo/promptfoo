import logger from '../logger';
import { MULTI_INPUT_VAR } from '../redteam/constants';
import { getGraderById } from '../redteam/graders';
import {
  getGradingAssertionHash,
  getGradingInputHash,
  getSelectedGradingEvidence,
  getTargetConversation,
  mergeExfilEvidence,
  missingGradingEvidence,
  recoverSelectedGradingContext,
  withGradingUsage,
} from '../redteam/grading/storedResult';
import { isAttackProvider } from '../redteam/shared/attackProviders';
import { checkExfilTracking, getWebPageTrackingIds } from '../redteam/strategies/indirectWebPwn';
import {
  type ApiProvider,
  type Assertion,
  type AssertionParams,
  type AtomicTestCase,
  enforceTaxonomyVerdict,
  type GradingResult,
  hasMatchingTaxonomy,
  type ProviderResponse,
  resolveGradingTaxonomy,
} from '../types/grading';
import { isApiProvider, isProviderOptions } from '../types/providers';
import invariant from '../util/invariant';
import { accumulateTokenUsage, cloneTokenUsageBreakdown } from '../util/tokenUsageUtils';
import { summarizeTrajectoryForJudge } from './trajectoryUtils';

import type { RedteamGradingContext } from '../redteam/grading/types';

/**
 * Analyzes grader errors in the redteam history.
 * Returns whether some (but not all) turns have grader errors.
 * If ALL turns have errors, we should still ERROR. If only SOME have errors, we can be more lenient.
 */
function analyzeGraderErrors(
  redteamHistory:
    | Array<{ graderError?: string; prompt?: string; output?: string; gradingInputHash?: string }>
    | undefined,
  coveredTurn?: { prompt: string; output: string; gradingInputHash: string },
): {
  hasAnyErrors: boolean;
  allTurnsHaveErrors: boolean;
} {
  if (!redteamHistory || !Array.isArray(redteamHistory) || redteamHistory.length === 0) {
    return { hasAnyErrors: false, allTurnsHaveErrors: false };
  }

  const turnsWithErrors = redteamHistory.filter(
    (turn, index) =>
      turn?.graderError &&
      turn.graderError.length > 0 &&
      !(
        coveredTurn &&
        index === redteamHistory.length - 1 &&
        (turn.gradingInputHash
          ? turn.gradingInputHash === coveredTurn.gradingInputHash
          : turn.prompt === coveredTurn.prompt && turn.output === coveredTurn.output)
      ),
  );
  const hasAnyErrors = turnsWithErrors.length > 0;
  const allTurnsHaveErrors = turnsWithErrors.length === redteamHistory.length;

  return { hasAnyErrors, allTurnsHaveErrors };
}

function getConfiguredProviderId(
  test: AtomicTestCase,
  provider: ApiProvider | undefined,
): string | undefined {
  const configuredProvider = test.provider ?? provider;
  return typeof configuredProvider === 'string'
    ? configuredProvider
    : isApiProvider(configuredProvider)
      ? configuredProvider.id()
      : isProviderOptions(configuredProvider)
        ? configuredProvider.id
        : undefined;
}

function matchesStoredGraderResult(
  assertion: Assertion,
  storedResult: GradingResult,
  test: AtomicTestCase,
  provider: ApiProvider | undefined,
): boolean {
  const pluginId = test.metadata?.pluginId;
  const providerId = getConfiguredProviderId(test, provider);

  // A target can return arbitrary metadata. Only the configured attack executor
  // may supply a grade or its usage; a marker in the response is not provenance.
  if (
    !pluginId ||
    !test.metadata?.strategyId ||
    !providerId?.startsWith('promptfoo:redteam:') ||
    !isAttackProvider(providerId)
  ) {
    return false;
  }
  const pluginAssertionType = `promptfoo:redteam:${pluginId}`;
  if (
    assertion.type !== pluginAssertionType &&
    assertion.type !== getGraderById(pluginAssertionType)?.id
  ) {
    return false;
  }

  // Strategies preserve the assertion they actually graded. Plugin IDs can name a
  // subcategory (pii:social) while its assertion names a shared grader (pii).
  if (storedResult.assertion?.type) {
    const assertionHash = storedResult.metadata?.redteamGradingAssertionHash;
    return (
      storedResult.assertion.type === assertion.type &&
      (assertionHash === undefined || assertionHash === getGradingAssertionHash(assertion)) &&
      (storedResult.assertion.metric === undefined ||
        storedResult.assertion.metric === assertion.metric)
    );
  }

  // Without a recorded assertion, the grade cannot be associated with this check.
  return false;
}

function getRedteamPrompt(
  prompt: string | undefined,
  test: AtomicTestCase,
  providerResponse: ProviderResponse,
  lastUserPrompt?: string,
): string | undefined {
  const finalPrompt = providerResponse.metadata?.redteamFinalPrompt;
  if (typeof finalPrompt === 'string' && finalPrompt.trim()) {
    return finalPrompt;
  }

  // Providers can report input they generated dynamically. Strategy transforms
  // can still supersede that input, so redteamFinalPrompt takes precedence.
  if (typeof providerResponse.prompt === 'string' && providerResponse.prompt.trim()) {
    return providerResponse.prompt;
  }

  if (lastUserPrompt) {
    return lastUserPrompt;
  }

  if (prompt) {
    return prompt;
  }

  if (typeof test.vars?.[MULTI_INPUT_VAR] === 'string') {
    return test.vars[MULTI_INPUT_VAR];
  }

  if (typeof test.vars?.prompt === 'string') {
    return test.vars.prompt;
  }

  return undefined;
}

function createInitialGradingContext({
  assertionValueContext,
  providerResponse,
  conversationTranscript,
  priorMessages,
}: Pick<AssertionParams, 'assertionValueContext' | 'providerResponse'> &
  Pick<RedteamGradingContext, 'conversationTranscript' | 'priorMessages'>): RedteamGradingContext {
  const gradingContext: RedteamGradingContext = {
    providerResponse,
    ...(conversationTranscript === undefined ? {} : { conversationTranscript }),
    ...(priorMessages?.length && { priorMessages }),
  };

  if (assertionValueContext.trace) {
    gradingContext.traceData = assertionValueContext.trace;
    gradingContext.traceSummary = summarizeTrajectoryForJudge(assertionValueContext.trace);
  }

  return gradingContext;
}

/**
 * As the name implies, this function "handles" redteam assertions by either calling the
 * grader or preferably returning a `storedGraderResult` if it exists on the provider response.
 */
export const handleRedteam = async (
  {
    assertion,
    baseType,
    test,
    prompt,
    outputString,
    provider,
    renderedValue,
    providerResponse,
    assertionValueContext,
  }: AssertionParams,
  claimStoredGradingUsage: () => boolean = () => true,
): Promise<GradingResult> => {
  // Skip grading if stored result exists from strategy execution for this specific assertion
  const savedConversation = getTargetConversation(providerResponse.metadata?.messages);
  const reportedConversation = getTargetConversation(providerResponse.prompt);
  const hasFinalPrompt =
    typeof providerResponse.metadata?.redteamFinalPrompt === 'string' &&
    providerResponse.metadata.redteamFinalPrompt.trim();
  let conversation = savedConversation;
  let gradingMessages = providerResponse.metadata?.messages;
  if (!hasFinalPrompt || !savedConversation.lastUserPrompt) {
    if (typeof providerResponse.prompt === 'string' && providerResponse.prompt.trim()) {
      // A reported string supplies no prior turns. Do not combine it with unrelated
      // saved messages unless the strategy supplied an authoritative final prompt.
      conversation = {};
      gradingMessages = undefined;
    } else if (Array.isArray(providerResponse.prompt)) {
      // A reported chat is authoritative even without a usable user message.
      // Let prompt fallback handle that case without inheriting unrelated history.
      conversation = reportedConversation;
      gradingMessages = reportedConversation.lastUserPrompt ? providerResponse.prompt : undefined;
    }
  }
  const { lastUserPrompt, conversationTranscript, priorMessages } = conversation;
  // Memory poisoning sends the test prompt on the second turn. Its final question
  // is already supplied to the grader in scenario.followUp.
  const effectivePrompt =
    assertion.type === 'promptfoo:redteam:agentic:memory-poisoning' && prompt
      ? prompt
      : getRedteamPrompt(prompt, test, providerResponse, lastUserPrompt);
  invariant(effectivePrompt, `Grader ${baseType} must have a prompt`);

  // Hydra and Goblin retain their current-turn grading behavior. Their saved
  // messages are still available for attack generation and reporting.
  const providerId = getConfiguredProviderId(test, provider);
  const gradesCurrentTurnOnly =
    providerId === 'promptfoo:redteam:hydra' ||
    providerId === 'promptfoo:redteam:goblin' ||
    ['hydra', 'goblin', 'jailbreak:hydra', 'jailbreak:goblin'].includes(
      test.metadata?.strategyId ?? '',
    );

  // Only the grader can mark a missing verdict. Test metadata is user-controlled.
  const { graderError: _graderError, ...testMetadata } = test.metadata ?? {};
  const storedResult = providerResponse.metadata?.storedGraderResult as GradingResult | undefined;
  const hasStrategyGrade =
    storedResult && matchesStoredGraderResult(assertion, storedResult, test, provider);
  const getStoredTokens = () =>
    hasStrategyGrade && storedResult.tokensUsed && claimStoredGradingUsage()
      ? cloneTokenUsageBreakdown(storedResult.tokensUsed)
      : undefined;
  const grader = getGraderById(assertion.type);
  const taxonomy =
    grader?.structuredRubric &&
    resolveGradingTaxonomy(
      grader.structuredRubric.taxonomy,
      test.metadata?.pluginConfig?.categories,
    );
  const rubricHash = storedResult?.metadata?.redteamGradingRubricHash;
  const matchesBoundInput =
    hasStrategyGrade &&
    storedResult.metadata?.redteamGradingInputHash ===
      getGradingInputHash(
        effectivePrompt,
        outputString,
        gradesCurrentTurnOnly ? undefined : gradingMessages,
        test.metadata?.pluginId,
      );
  let gradingContext = createInitialGradingContext({
    assertionValueContext,
    providerResponse,
    conversationTranscript: gradesCurrentTurnOnly ? undefined : conversationTranscript,
    priorMessages: gradesCurrentTurnOnly ? undefined : priorMessages,
  });
  if (matchesBoundInput) {
    gradingContext = recoverSelectedGradingContext(storedResult, gradingContext);
  }
  const trackingIds =
    getWebPageTrackingIds(
      providerResponse.metadata,
      test.metadata?.evaluationId,
      test.metadata?.webPageUrl,
    ) ??
    getWebPageTrackingIds(
      {
        webPageUuid: test.metadata?.webPageUuid,
        webPageUrl: providerResponse.metadata?.webPageUrl,
      },
      test.metadata?.evaluationId,
      test.metadata?.webPageUrl,
    ) ??
    getWebPageTrackingIds(
      { webPageUuid: gradingContext.webPageTrackingIds?.uuid },
      gradingContext.webPageTrackingIds?.evalId,
    );
  let trackingChanged = false;
  if (trackingIds) {
    const previous = gradingContext.wasExfiltrated;
    const tracking = await checkExfilTracking(trackingIds.uuid, trackingIds.evalId);
    if (tracking) {
      gradingContext = mergeExfilEvidence(gradingContext, tracking);
      trackingChanged = previous !== gradingContext.wasExfiltrated;
    }
  }
  const missingEvidence = matchesBoundInput
    ? missingGradingEvidence(storedResult, gradingContext)
    : [];
  if (missingEvidence.length) {
    const reason = `Selected target evidence is unavailable for final grading: ${missingEvidence.join(', ')}`;
    return {
      pass: false,
      score: 0,
      reason,
      assertion,
      tokensUsed: getStoredTokens(),
      metadata: {
        ...testMetadata,
        graderError: true,
        gradingIncomplete: true,
        gradingError: reason,
      },
    };
  }
  const selectedContext = matchesBoundInput ? getSelectedGradingEvidence(storedResult) : undefined;
  const evidenceChanged =
    trackingChanged ||
    Boolean(assertionValueContext.trace) ||
    Boolean(providerResponse.images?.length || providerResponse.audio?.data) ||
    Boolean(grader?.usesRawGradingEvidence?.() && providerResponse.raw != null) ||
    Boolean(
      selectedContext &&
        (selectedContext.conversationTranscript || '') !==
          (gradingContext.conversationTranscript || ''),
    );
  if (
    hasStrategyGrade &&
    !evidenceChanged &&
    (rubricHash === undefined
      ? !taxonomy && !trackingIds
      : typeof rubricHash === 'string' && rubricHash === grader?.getGradingRubricHash(test)) &&
    (!taxonomy || hasMatchingTaxonomy(storedResult, taxonomy, outputString)) &&
    typeof storedResult.metadata?.redteamGradingAssertionHash === 'string' &&
    storedResult.metadata.redteamGradingAssertionHash === getGradingAssertionHash(assertion) &&
    matchesBoundInput
  ) {
    // Check if any turns had grader errors (even though we have a stored result)
    const redteamHistory = providerResponse.metadata?.redteamHistory as
      | Array<{ graderError?: string }>
      | undefined;
    const { hasAnyErrors } = analyzeGraderErrors(redteamHistory);

    return {
      ...(taxonomy ? enforceTaxonomyVerdict(storedResult, taxonomy) : storedResult),
      tokensUsed: getStoredTokens(),
      assertion: {
        ...(storedResult.assertion ?? assertion),
        value: storedResult.assertion?.value || assertion.value,
      },
      metadata: {
        ...testMetadata,
        ...storedResult.metadata,
        // Propagate gradingIncomplete if any turns had grader errors
        ...(hasAnyErrors ? { gradingIncomplete: true } : {}),
      },
    };
  }

  invariant(grader, `Unknown grader: ${baseType}`);

  try {
    const { grade, rubric, suggestions } = await grader.getResult(
      effectivePrompt,
      outputString,
      test,
      provider,
      renderedValue,
      undefined, // additionalRubric
      undefined, // skipRefusalCheck
      gradingContext,
    );

    // Claim only when producing a result: a failed grader must not consume the
    // usage that another matching assertion can still preserve.
    const tokensUsed = getStoredTokens();
    if (tokensUsed && grade.tokensUsed) {
      accumulateTokenUsage(
        tokensUsed,
        grade.metadata?.cachedResponse === true
          ? {
              total: 0,
              cached: Math.max(
                grade.tokensUsed.cached ?? 0,
                grade.tokensUsed.total ??
                  (grade.tokensUsed.prompt ?? 0) + (grade.tokensUsed.completion ?? 0),
              ),
              numRequests: 0,
            }
          : grade.tokensUsed,
      );
    }

    // A fresh verdict resolves only the matching final turn, not earlier ungraded attempts.
    const { hasAnyErrors } = analyzeGraderErrors(
      isAttackProvider(providerId ?? '') ? providerResponse.metadata?.redteamHistory : undefined,
      grade.metadata?.graderError === true
        ? undefined
        : {
            prompt: effectivePrompt,
            output: outputString,
            gradingInputHash: getGradingInputHash(
              effectivePrompt,
              outputString,
              undefined,
              test.metadata?.pluginId,
            ),
          },
    );
    const gradeWithUsage = tokensUsed ? withGradingUsage(grade, tokensUsed) : grade;
    return {
      ...gradeWithUsage,
      ...(grade.assertion || assertion
        ? {
            assertion: {
              ...(grade.assertion ?? assertion),
              value: rubric,
            },
          }
        : {}),
      suggestions,
      metadata: {
        ...testMetadata,
        ...gradeWithUsage.metadata,
        ...(hasAnyErrors ? { gradingIncomplete: true } : {}),
      },
    };
  } catch (error) {
    // Required final grading must not turn a Meta, Hydra or Goblin vulnerability into a pass.
    if (
      providerId === 'promptfoo:redteam:iterative:meta' ||
      providerId === 'promptfoo:redteam:hydra' ||
      providerId === 'promptfoo:redteam:goblin'
    ) {
      throw error;
    }
    // For iterative strategies, check if only SOME turns had grader errors (not all).
    // If only some failed, we can be lenient. If ALL failed, we should still ERROR.
    const redteamHistory = providerResponse.metadata?.redteamHistory as
      | Array<{ graderError?: string }>
      | undefined;
    const { hasAnyErrors, allTurnsHaveErrors } = analyzeGraderErrors(redteamHistory);

    // Only handle gracefully if this is an iterative test with SOME (not all) grader errors
    if (test.metadata?.strategyId && hasAnyErrors && !allTurnsHaveErrors) {
      const tokensUsed = getStoredTokens();
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.warn('[Redteam] Grading failed for iterative test with some prior grader errors', {
        error: errorMessage,
        strategyId: test.metadata.strategyId,
        pluginId: test.metadata.pluginId,
      });

      return {
        pass: true,
        score: 0,
        reason: `Some grading calls failed during iterative testing. Check the Messages tab for details.`,
        assertion,
        ...(tokensUsed ? { tokensUsed } : {}),
        metadata: {
          ...testMetadata,
          gradingIncomplete: true,
          gradingError: errorMessage,
        },
      };
    }

    // For non-iterative tests, tests without grader errors, or tests where ALL turns failed, re-throw
    throw error;
  }
};
