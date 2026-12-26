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
  const name = label === 'Likert' ? label : 'composite';

  async function generate() {
    let progressBar: SingleBar | undefined;
    try {
      const concurrency = 10;
      const batches: TestCase[][] = [];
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

      await async.forEachOfLimit(testCases, concurrency, async (testCase, index) => {
        logger.debug(`[${label}] Processing test case: ${JSON.stringify(testCase)}`);
        invariant(
          testCase.vars,
          `${label}: testCase.vars is required, but got ${JSON.stringify(testCase)}`,
        );

        const { data } = await postRemoteGenerationTask<JailbreakResponse>(
          {
            task: strategyId,
            prompt: testCase.vars[injectVar],
            ...requestFields(testCase, Number(index)),
          },
          runtimeContext,
        );

        logger.debug(
          `Got ${name} jailbreak generation result for case ${Number(index) + 1}: ${JSON.stringify(data)}`,
        );
        if (data.error || !data.modifiedPrompts) {
          logger.error(`[${strategyId}] Error in ${name} generation: ${data.error}}`);
          logger.debug(`[${strategyId}] Response: ${JSON.stringify(data)}`);
          return;
        }

        const variants = data.modifiedPrompts.map((modifiedPrompt: string) => {
          const originalText = String(testCase.vars![injectVar]);
          return {
            ...testCase,
            vars: {
              ...testCase.vars,
              [injectVar]: modifiedPrompt,
            },
            assert: appendMetricSuffix(testCase, label),
            metadata: {
              ...testCase.metadata,
              strategyId,
              originalText,
            },
          };
        });

        batches.push(variants);

        if (progressBar) {
          progressBar.increment(1);
        } else {
          logger.debug(`Processed case ${Number(index) + 1} of ${testCases.length}`);
        }
      });

      progressBar?.stop();
      return batches.flat();
    } catch (error) {
      progressBar?.stop();
      logger.error(`Error in ${name} generation: ${error}`);
      return [];
    }
  }

  const results = await generate();
  if (results.length === 0) {
    logger.warn(`No ${name} jailbreak test cases were generated`);
  }
  return results;
}
