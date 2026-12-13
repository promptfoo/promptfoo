import async from 'async';
import { Presets, SingleBar } from 'cli-progress';
import logger from '../../logger';
import invariant from '../../util/invariant';
import {
  getRemoteGenerationExplicitlyDisabledError,
  neverGenerateRemote,
} from '../remoteGeneration';
import { remoteGenerationContextPayload } from '../remoteGenerationContext';
import { postRemoteGenerationTask } from '../remoteGenerationTask';
import { appendMetricSuffix } from './assertions';

import type { TestCase } from '../../types/index';
import type { Inputs } from '../../types/shared';
import type { StrategyRuntimeContext } from './types';

type Task = 'jailbreak:likert' | 'jailbreak:composite';

interface GenerationResponse {
  error?: string;
  modifiedPrompts?: string[];
}

// Only these task fields may leave the client. Strategy config can include provider credentials.
function taskPayload(
  task: Task,
  testCase: TestCase,
  injectVar: string,
  index: number | string,
  config: Record<string, unknown>,
) {
  if (task === 'jailbreak:likert') {
    return {
      task,
      prompt: testCase.vars![injectVar],
      index,
      plugin: testCase.metadata?.plugins?.join(',') ?? testCase.metadata?.pluginId,
      ...remoteGenerationContextPayload(config.targetId),
    };
  }

  const inputs: Inputs | undefined = testCase.metadata?.pluginConfig?.inputs;
  return {
    task,
    prompt: testCase.vars![injectVar],
    ...(config.n ? { n: config.n } : undefined),
    ...(config.modelFamily ? { modelFamily: config.modelFamily } : undefined),
    ...(inputs && { inputs }),
    ...(config.techniques ? { techniques: config.techniques } : undefined),
    ...(config.evasions ? { evasions: config.evasions } : undefined),
    ...remoteGenerationContextPayload(config.targetId),
    ...(config.alwaysIncludeTechniques
      ? { alwaysIncludeTechniques: config.alwaysIncludeTechniques }
      : undefined),
    ...(config.compositionOrder ? { compositionOrder: config.compositionOrder } : undefined),
    ...(config.combinationMode ? { combinationMode: config.combinationMode } : undefined),
    ...(config.includeEvasionGuidance != null && {
      includeEvasionGuidance: config.includeEvasionGuidance,
    }),
    ...(config.evasionGuidance ? { evasionGuidance: config.evasionGuidance } : undefined),
    ...(config.targetContext ? { targetContext: config.targetContext } : undefined),
  };
}

async function generatePrompts(
  task: Task,
  name: string,
  testCases: TestCase[],
  injectVar: string,
  config: Record<string, unknown>,
  runtimeContext?: StrategyRuntimeContext,
): Promise<TestCase[]> {
  let progressBar: SingleBar | undefined;
  try {
    let results: TestCase[] = [];
    if (logger.level !== 'debug') {
      progressBar = new SingleBar(
        {
          format: `${name} Jailbreak Generation {bar} {percentage}% | ETA: {eta}s | {value}/{total} cases`,
          hideCursor: true,
          gracefulExit: true,
        },
        Presets.shades_classic,
      );
      progressBar.start(testCases.length, 0);
    }

    await async.forEachOfLimit(testCases, 10, async (testCase, index) => {
      logger.debug(`[${name}] Processing test case: ${JSON.stringify(testCase)}`);
      invariant(
        testCase.vars,
        `${name}: testCase.vars is required, but got ${JSON.stringify(testCase)}`,
      );

      const { data } = await postRemoteGenerationTask<GenerationResponse>(
        taskPayload(task, testCase, injectVar, index, config),
        runtimeContext,
      );
      const caseNumber = Number(index) + 1;
      logger.debug(
        `Got ${name} jailbreak generation result for case ${caseNumber}: ${JSON.stringify(data)}`,
      );
      if (data.error || !data.modifiedPrompts) {
        logger.error(`[${task}] Error in ${name} generation: ${data.error}`);
        logger.debug(`[${task}] Response: ${JSON.stringify(data)}`);
        return;
      }

      // Preserve completion order, including when the caller caps the number of results.
      const variants = data.modifiedPrompts.map((modifiedPrompt) => {
        const originalText = String(testCase.vars![injectVar]);
        return {
          ...testCase,
          vars: { ...testCase.vars, [injectVar]: modifiedPrompt },
          assert: appendMetricSuffix(testCase, name),
          metadata: { ...testCase.metadata, strategyId: task, originalText },
        };
      });
      results = results.concat(variants);

      if (progressBar) {
        progressBar.increment(1);
      } else {
        logger.debug(`Processed case ${caseNumber} of ${testCases.length}`);
      }
    });
    progressBar?.stop();
    return results;
  } catch (error) {
    progressBar?.stop();
    logger.error(`Error in ${name} generation: ${error}`);
    return [];
  }
}

async function addTestCases(
  task: Task,
  testCases: TestCase[],
  injectVar: string,
  config: Record<string, unknown>,
  runtimeContext?: StrategyRuntimeContext,
): Promise<TestCase[]> {
  const name = task === 'jailbreak:likert' ? 'Likert' : 'Composite';
  if (neverGenerateRemote()) {
    throw new Error(getRemoteGenerationExplicitlyDisabledError(`${name} jailbreak strategy`));
  }

  const results = await generatePrompts(task, name, testCases, injectVar, config, runtimeContext);
  if (results.length === 0) {
    logger.warn(`No ${name} jailbreak test cases were generated`);
  }
  return results;
}

export const addLikertTestCases = addTestCases.bind(null, 'jailbreak:likert');
export const addCompositeTestCases = addTestCases.bind(null, 'jailbreak:composite');
