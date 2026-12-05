import logger from '../logger';
import { DEFAULT_WEB_SEARCH_PROMPT } from '../prompts/grading';
import { getDefaultWebSearchProvider } from '../providers/defaults';
import { hasWebSearchCapability } from '../providers/webSearchUtils';
import { extractFirstJsonObject } from '../util/json';
import { callProviderWithContext, getGradingProvider } from './providers';
import { loadRubricPrompt, renderLlmRubricPrompt } from './rubric';
import { graderFail, tryParse } from './shared';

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

  if (resp.error || !resp.output) {
    // A provider that errored gave no verdict to invert on; `graderFail` tags it
    // so not-search-rubric never flips a transport failure into a pass.
    return {
      ...graderFail(
        `Search rubric evaluation failed: ${resp.error || 'No output'}`,
        resp.tokenUsage,
      ),
      assertion,
    };
  }

  try {
    const result = extractFirstJsonObject(String(resp.output)) as {
      pass?: boolean;
      score?: number;
      reason?: string;
      searchResults?: unknown;
    };

    if (typeof result.pass !== 'boolean') {
      throw new Error('Missing boolean search verdict');
    }

    // Apply threshold if specified
    let pass = result.pass;
    const score = typeof result.score === 'number' ? result.score : pass ? 1 : 0;

    if (assertion?.threshold !== undefined) {
      pass = pass && score >= assertion.threshold;
    }

    return {
      pass,
      score,
      reason: result.reason || 'No reason provided',
      tokensUsed: resp.tokenUsage,
      assertion,
      metadata: {
        searchResults: result.searchResults || [],
        searchProvider: searchProvider.id(),
      },
    };
  } catch {
    logger.warn('[search-rubric] Could not parse a grading verdict from provider response');

    return {
      pass: false,
      score: 0,
      reason: 'Search rubric evaluation failed: Expected a JSON object with a boolean "pass" field',
      tokensUsed: resp.tokenUsage,
      assertion,
      metadata: { graderError: true },
    };
  }
}
