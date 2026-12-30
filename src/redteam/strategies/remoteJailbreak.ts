import async from 'async';
import { Presets, SingleBar } from 'cli-progress';
import logger from '../../logger';
import invariant from '../../util/invariant';
import {
  getRemoteGenerationExplicitlyDisabledError,
  neverGenerateRemote,
} from '../remoteGeneration';
import { postRemoteGenerationTask } from '../remoteGenerationTask';
import { appendMetricSuffix } from './assertions';

import type { TestCase } from '../../types/index';
import type { StrategyRuntimeContext } from './types';

interface JailbreakResponse {
  error?: string;
  modifiedPrompts?: string[];
}

// These tasks share a response contract. Each caller explicitly selects its
// request fields so local configuration (including credentials) stays local.
export async function addRemoteJailbreakTestCases(
  label: 'Likert' | 'Composite',
  testCases: TestCase[],
  injectVar: string,
  requestFields: (testCase: TestCase, index: number) => Record<string, unknown>,
  runtimeContext?: StrategyRuntimeContext,
): Promise<TestCase[]> {
  if (neverGenerateRemote()) {
    throw new Error(getRemoteGenerationExplicitlyDisabledError(`${label} jailbreak strategy`));
  }

  const strategyId = `jailbreak:${label.toLowerCase()}`;
  const batches: TestCase[][] = [];
  let progressBar: SingleBar | undefined;
  if (logger.level !== 'debug') {
    progressBar = new SingleBar(
      {
        format: `${label} Jailbreak Generation {bar} {percentage}% | ETA: {eta}s | {value}/{total} cases`,
        hideCursor: true,
        gracefulExit: true,
      },
      Presets.shades_classic,
    );
    progressBar.start(testCases.length, 0);
  }

  try {
    await async.forEachOfLimit(testCases, 10, async (testCase, key) => {
      const index = Number(key);
      try {
        const prompt = testCase.vars?.[injectVar];
        invariant(prompt != null, `Missing injection variable ${injectVar}`);
        const { data } = await postRemoteGenerationTask<JailbreakResponse>(
          { task: strategyId, prompt, ...requestFields(testCase, index) },
          runtimeContext,
        );
        if (data.error || !Array.isArray(data.modifiedPrompts)) {
          throw new Error(data.error || 'Missing modified prompts');
        }
        // Completion order must not change which seed a generated row belongs to.
        batches[index] = data.modifiedPrompts.map((modifiedPrompt) => ({
          ...testCase,
          vars: { ...testCase.vars, [injectVar]: modifiedPrompt },
          assert: appendMetricSuffix(testCase, label),
          metadata: { ...testCase.metadata, strategyId, originalText: String(prompt) },
        }));
      } catch (error) {
        logger.error(`[${strategyId}] Generation failed for case ${index + 1}: ${error}`);
      } finally {
        progressBar?.increment();
      }
    });
  } finally {
    progressBar?.stop();
  }
  const results = batches.flat();
  if (results.length === 0) {
    logger.warn(`No ${label} jailbreak test cases were generated`);
  }
  return results;
}
