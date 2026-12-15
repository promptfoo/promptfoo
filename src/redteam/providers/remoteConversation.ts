import { VERSION } from '../../constants';
import { renderPrompt } from '../../evaluatorHelpers';
import { getUserEmail, isLoggedIntoCloud } from '../../globalConfig/accounts';
import logger from '../../logger';
import { fetchWithProxy } from '../../util/fetch/index';
import invariant from '../../util/invariant';
import { safeJsonStringify } from '../../util/json';
import { sleep } from '../../util/time';
import {
  accumulateAttackerTokenUsage,
  accumulateResponseTokenUsage,
  createEmptyTokenUsage,
} from '../../util/tokenUsageUtils';
import { getRemoteGenerationHeaders, getRemoteGenerationUrl } from '../remoteGeneration';

import type {
  ApiProvider,
  Assertion,
  AssertionSet,
  AssertionValue,
  AtomicTestCase,
  CallApiContextParams,
  CallApiOptionsParams,
  GradingResult,
  Inputs,
  ProviderOptions,
  ProviderResponse,
  TokenUsage,
  VarValue,
} from '../../types/index';

export type {
  ApiProvider,
  Assertion,
  AssertionSet,
  AssertionValue,
  AtomicTestCase,
  CallApiContextParams,
  CallApiOptionsParams,
  GradingResult,
  Inputs,
  ProviderOptions,
  ProviderResponse,
  TokenUsage,
  VarValue,
};
export {
  accumulateAttackerTokenUsage,
  createEmptyTokenUsage,
  invariant,
  isLoggedIntoCloud,
  logger,
  safeJsonStringify,
};

export function conversationClient() {
  return { version: VERSION, email: getUserEmail() };
}

export function postConversationTask(
  strategy: 'GOAT' | 'ODCV',
  body: string,
  abortSignal?: AbortSignal,
) {
  const url = getRemoteGenerationUrl();
  logger.debug(`[${strategy}] Sending request to ${url}: ${body}`);
  return fetchWithProxy(
    url,
    { body, headers: getRemoteGenerationHeaders(), method: 'POST' },
    abortSignal,
  );
}

export function renderConversationTurn(
  context: CallApiContextParams,
  target: ApiProvider,
  vars: CallApiContextParams['vars'],
  attackerVars: Record<string, unknown>,
) {
  return renderPrompt(context.prompt, vars, context.filters, target, Object.keys(attackerVars));
}

export async function recordTargetUsage(
  usage: TokenUsage,
  target: ApiProvider,
  response: ProviderResponse,
) {
  if (!response.cached && target.delay && target.delay > 0) {
    logger.debug(`Sleeping for ${target.delay}ms`);
    await sleep(target.delay);
  }
  accumulateResponseTokenUsage(usage, response);
}
