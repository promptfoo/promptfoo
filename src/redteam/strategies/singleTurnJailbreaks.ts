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
    inputs,
    n: config.n || undefined,
    modelFamily: config.modelFamily || undefined,
    techniques: config.techniques || undefined,
    evasions: config.evasions || undefined,
    alwaysIncludeTechniques: config.alwaysIncludeTechniques || undefined,
    compositionOrder: config.compositionOrder || undefined,
    combinationMode: config.combinationMode || undefined,
    includeEvasionGuidance: config.includeEvasionGuidance ?? undefined,
    evasionGuidance: config.evasionGuidance || undefined,
    targetContext: config.targetContext || undefined,
    ...remoteGenerationContextPayload(config.targetId),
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
    const results: TestCase[] = [];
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
      invariant(testCase.vars, `${name}: testCase.vars is required`);

      const { data } = await postRemoteGenerationTask<GenerationResponse>(
        taskPayload(task, testCase, injectVar, index, config),
        runtimeContext,
      );
      const caseNumber = Number(index) + 1;
      if (data.error || !Array.isArray(data.modifiedPrompts)) {
        logger.error(`[${task}] Case ${caseNumber}: ${data.error || 'Expected modified prompts'}`);
        return;
      }

      // Preserve completion order, including when the caller caps the number of results.
      const originalText = String(testCase.vars[injectVar]);
      for (const modifiedPrompt of data.modifiedPrompts) {
        results.push({
          ...testCase,
          vars: { ...testCase.vars, [injectVar]: modifiedPrompt },
          assert: appendMetricSuffix(testCase, name),
          metadata: { ...testCase.metadata, strategyId: task, originalText },
        });
      }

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
