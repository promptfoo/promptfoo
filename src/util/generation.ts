import { STATUS_CODES } from 'node:http';

import logger from '../logger';
import { PoliciesById, type PolicyObject, RedteamPluginObject } from '../redteam/types';
import { getPoliciesFromCloud } from '../util/cloud';
import { isRateLimitOrQuotaMessage } from './fetch/errors';
import type { SingleBar } from 'cli-progress';

import type { ProviderResponse } from '../types/index';

// Providers may append raw response bodies, credentials or prompts to their errors.
// These messages also reach MCP clients, so report only the stage and a safe diagnostic.
export function checkGenerationError({ error, metadata }: ProviderResponse, action: string): void {
  if (!error) {
    return;
  }
  const status = metadata?.http?.status ?? Number(/^API error: ([45]\d\d)\b/.exec(error)?.[1]);
  if (Number.isInteger(status) && status >= 400 && status < 600 && status !== 429) {
    throw new Error(
      `Could not ${action}: API error: ${status} ${STATUS_CODES[status] ?? 'Request failed'}`,
    );
  }
  if (status === 429 || isRateLimitOrQuotaMessage(error)) {
    throw new Error(`Could not ${action}: rate limit or quota exceeded`);
  }
  throw new Error(
    `Could not ${action}: generation request failed. Check your model and credentials.`,
  );
}

export async function withGenerationProgress<T>(
  generate: (progressBar?: SingleBar) => Promise<T>,
): Promise<T> {
  if (logger.level === 'debug') {
    return generate();
  }
  const { SingleBar, Presets } = await import('cli-progress');
  const progressBar = new SingleBar({ gracefulExit: true }, Presets.shades_classic);
  try {
    return await generate(progressBar);
  } finally {
    progressBar.stop();
  }
}

/**
 * Retries an operation with deduplication until the target count is reached or max retries are exhausted.
 *
 * @param operation - A function that takes the current items and returns a Promise of new items.
 * @param targetCount - The desired number of unique items to collect.
 * @param maxConsecutiveRetries - Maximum number of consecutive retries allowed when no new items are found. Defaults to 2.
 * @param dedupFn - A function to deduplicate items. Defaults to using a Set for uniqueness.
 * @returns A Promise that resolves to an array of unique items.
 *
 * @typeParam T - The type of items being collected.
 */
export async function retryWithDeduplication<T>(
  operation: (currentItems: T[]) => Promise<T[]>,
  targetCount: number,
  maxConsecutiveRetries: number = 2,
  dedupFn: (items: T[]) => T[] = (items) =>
    Array.from(new Set(items.map((item) => JSON.stringify(item)))).map((item) => JSON.parse(item)),
): Promise<T[]> {
  const allItems: T[] = [];
  let consecutiveRetries = 0;

  while (allItems.length < targetCount && consecutiveRetries <= maxConsecutiveRetries) {
    const newItems = await operation(allItems);

    if (!Array.isArray(newItems)) {
      logger.warn('Operation returned non-iterable result. Skipping this iteration.');
      consecutiveRetries++;
      continue;
    }

    const uniqueNewItems = dedupFn([...allItems, ...newItems]).slice(allItems.length);
    allItems.push(...uniqueNewItems);

    logger.debug(`Added ${uniqueNewItems.length} unique items. Total: ${allItems.length}`);

    if (uniqueNewItems.length === 0) {
      consecutiveRetries++;
      logger.debug(`No new unique items. Consecutive retries: ${consecutiveRetries}`);
    } else {
      consecutiveRetries = 0;
    }
  }

  return allItems;
}

/** Sample without replacement. Counts below one or NaN return an empty array. */
export function sampleArray<T>(array: T[], n: number): T[] {
  logger.debug(`Sampling ${n} items from array of length ${array.length}`);
  if (!(n >= 1)) {
    return [];
  }
  // Fisher-Yates shuffle.
  const shuffled = array.slice();
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  return shuffled.slice(0, n);
}

/**
 * Given a list of custom policy plugins, fetches the policy texts and severities from Promptfoo Cloud.
 * Handles id deduplication and warning of missing policies.
 * @param policyPluginsWithRefs The list of custom policy plugins to fetch the policy texts for.
 * @param teamId The ID of the team to fetch policies from.
 * @returns A map of policy IDs to their texts and severities.
 */
export async function getCustomPolicies(
  policyPluginsWithRefs: RedteamPluginObject[],
  teamId: string,
): Promise<PoliciesById> {
  logger.debug(`Loading ${policyPluginsWithRefs.length} policies from Promptfoo Cloud`);

  // Get the unique policy ids
  const ids = Array.from(
    new Set(policyPluginsWithRefs.map((p) => (p.config!.policy! as PolicyObject).id)),
  );

  // Load
  const policiesById = await getPoliciesFromCloud(ids, teamId);

  // Log a warning if some policies are not found
  const notFoundPolicyIds = ids.filter((id) => !policiesById.get(id));
  if (notFoundPolicyIds.length > 0) {
    logger.warn(
      `Unable to resolve ${notFoundPolicyIds.length} policies: ${notFoundPolicyIds.join(', ')}`,
    );
  }

  return policiesById;
}
