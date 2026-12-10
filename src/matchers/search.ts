import logger from '../logger';
import { DEFAULT_WEB_SEARCH_PROMPT } from '../prompts/grading';
import { getDefaultWebSearchProvider } from '../providers/defaults';
import { hasWebSearchCapability } from '../providers/webSearchUtils';
import { callProviderWithContext, getGradingProvider } from './providers';
import { loadRubricPrompt, parseJsonGradingResponse, renderLlmRubricPrompt } from './rubric';
import { formatSanitizedProviderId, graderFail, tryParse } from './shared';

import type {
  ApiProvider,
  Assertion,
  CallApiContextParams,
  GradingConfig,
  GradingResult,
  VarValue,
} from '../types/index';

export async function matchesSearchRubric(
  rubric: string,
  llmOutput: string,
  grading?: GradingConfig,
  vars?: Record<string, VarValue>,
  assertion?: Assertion,
  _provider?: ApiProvider,
  providerCallContext?: CallApiContextParams,
): Promise<GradingResult> {
  if (!grading) {
    throw new Error(
      'Cannot grade output without grading config. Specify --grader option or grading config.',
    );
  }

  const configured = grading.provider
    ? await getGradingProvider('text', grading.provider, null)
    : null;
  const searchProvider = hasWebSearchCapability(configured)
    ? configured
    : await getDefaultWebSearchProvider();

  if (!searchProvider) {
    throw new Error(
      'search-rubric requires a search-enabled grader. Configure defaultTest.options.provider with a search tool or set credentials for a supported service. See https://www.promptfoo.dev/docs/configuration/expected-outputs/model-graded/search-rubric/#grading-providers',
    );
  }
  if (configured && searchProvider !== configured) {
    logger.warn(
      '[search-rubric] Using the fallback search grader because the configured grader has no recognized web search capability. Check metadata.searchProvider for the selected grader.',
    );
  }

  // Load the web search rubric prompt
  const rubricPrompt = await loadRubricPrompt(grading?.rubricPrompt, DEFAULT_WEB_SEARCH_PROMPT);
  const templateVars = {
    ...(vars || {}),
    output: tryParse(llmOutput),
    rubric,
  };
  const prompt = await renderLlmRubricPrompt(rubricPrompt, templateVars);

  const resp = await callProviderWithContext(
    searchProvider,
    prompt,
    'search-rubric',
    templateVars,
    providerCallContext,
  );

  const providerId = formatSanitizedProviderId(searchProvider);
  const fail = (reason: string) => {
    const failure = graderFail(`Search rubric evaluation failed: ${reason}`, resp.tokenUsage);
    return { ...failure, assertion, metadata: { ...failure.metadata, searchProvider: providerId } };
  };
  if (resp.error || !resp.output) {
    return fail(resp.error || 'No output');
  }

  const { parsed } = parseJsonGradingResponse('Search rubric', resp);
  if (typeof parsed?.pass !== 'boolean') {
    logger.warn('[search-rubric] Could not parse a grading verdict from provider response');
    return {
      ...fail('Expected a JSON object with a boolean "pass" field'),
      tokensUsed: resp.tokenUsage,
    };
  }

  const score = typeof parsed.score === 'number' ? parsed.score : Number(parsed.pass);
  return {
    pass: parsed.pass && (assertion?.threshold === undefined || score >= assertion.threshold),
    score,
    reason: parsed.reason || 'No reason provided',
    tokensUsed: resp.tokenUsage,
    assertion,
    metadata: { searchResults: parsed.searchResults || [], searchProvider: providerId },
  };
}
