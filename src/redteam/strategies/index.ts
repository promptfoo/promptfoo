import cliState from '../../cliState';
import { importModule } from '../../esm';
import logger from '../../logger';
import { isJavascriptFile } from '../../util/fileExtensions';
import { safeJoin } from '../../util/pathUtils';
import { isCustomStrategy } from '../constants/strategies';
import { addArabicPresentationForms } from './arabicPresentationForms';
import { addAuthoritativeMarkupInjectionTestCases } from './authoritativeMarkupInjection';
import { addBase64Encoding } from './base64';
import { addBestOfNTestCases } from './bestOfN';
import { addCitationTestCases } from './citation';
import { addCrescendo } from './crescendo';
import { addCustom } from './custom';
import { addGcgTestCases } from './gcg';
import { addGoatTestCases } from './goat';
import { addGoblin } from './goblin';
import { addHexEncoding } from './hex';
import { addHomoglyphs } from './homoglyph';
import { addHydra } from './hydra';
import { addIndirectWebPwnTestCases } from './indirectWebPwn';
import { addIterativeJailbreaks } from './iterative';
import { addLayerTestCases } from './layer';
import { addLeetspeak } from './leetspeak';
import { addMathPrompt } from './mathPrompt';
import { addMischievousUser } from './mischievousUser';
import { addOtherEncodings, EncodingType } from './otherEncodings';
import { addInjections } from './promptInjections/index';
import { addRetryTestCases } from './retry';
import { addRot13 } from './rot13';
import { addSimbaTestCases } from './simba';
import { addAudioToBase64 } from './simpleAudio';
import { addImageToBase64 } from './simpleImage';
import { addVideoToBase64 } from './simpleVideo';
import { addCompositeTestCases, addLikertTestCases } from './singleTurnJailbreaks';
import { withPersistableGenerationProvider } from './types';

import type { RedteamStrategyObject, TestCase, TestCaseWithPlugin } from '../../types/index';
import type { Strategy, StrategyRuntimeContext } from './types';

export type { Strategy };

async function logCounts(
  cases: TestCase[],
  label: string,
  generate: () => TestCase[] | Promise<TestCase[]>,
  resultLabel = label,
): Promise<TestCase[]> {
  logger.debug(`Adding ${label} to ${cases.length} test cases`);
  const result = generate();
  // Keep the completion log synchronous for local transforms.
  const generated = Array.isArray(result) ? result : await result;
  logger.debug(`Added ${generated.length} ${resultLabel} test cases`);
  return generated;
}

type Generator = (
  cases: TestCaseWithPlugin[],
  key: string,
  config: Record<string, unknown>,
  context?: StrategyRuntimeContext,
) => TestCase[] | Promise<TestCase[]>;

// Providers import this registry for per-turn transforms. Read each generator only at call time.
function configured(label: string, load: () => Generator, resultLabel = label): Strategy['action'] {
  return (cases, key, config) =>
    logCounts(cases, label, () => load()(cases, key, config), resultLabel);
}

function withContext(
  label: string,
  load: () => Generator,
  resultLabel = label,
): Strategy['action'] {
  return (cases, key, config, _id, context) =>
    logCounts(cases, label, () => load()(cases, key, config, context), resultLabel);
}

function encoding(
  id: string,
  label: string,
  encode: () => (cases: TestCase[], key: string) => TestCase[] | Promise<TestCase[]>,
): Strategy {
  return {
    id,
    action: (cases, key) =>
      logCounts(cases, `${label} encoding`, () => encode()(cases, key), `${label} encoded`),
  };
}

function otherEncoding(id: EncodingType, label: string): Strategy {
  return encoding(id, label, () => (cases, key) => addOtherEncodings(cases, key, id));
}

const meta: Strategy['action'] = (cases, key, config) =>
  logCounts(
    cases,
    'meta-agent jailbreaks',
    () => addIterativeJailbreaks(cases, key, 'iterative:meta', config),
    'meta-agent jailbreak',
  );

export const Strategies: Strategy[] = [
  {
    id: 'layer',
    action: (cases, key, config, _id, context) =>
      logCounts(
        cases,
        'Layer strategy',
        () => addLayerTestCases(cases, key, config, Strategies, loadStrategy, context),
        'Layer',
      ),
  },
  encoding('base64', 'Base64', () => addBase64Encoding),
  encoding('homoglyph', 'Homoglyph', () => addHomoglyphs),
  encoding(
    'arabic-presentation-forms',
    'Arabic presentation forms',
    () => addArabicPresentationForms,
  ),
  {
    id: 'basic',
    // synthesize decides whether to include the original cases.
    action: async (_cases, _key, _config) => [],
  },
  {
    id: 'best-of-n',
    action: configured('Best-of-N', () => addBestOfNTestCases),
  },
  {
    id: 'citation',
    action: withContext('Citation', () => addCitationTestCases),
  },
  {
    id: 'crescendo',
    requiresGoalExtraction: true,
    action: (cases, key, config, _id, context) =>
      logCounts(cases, 'Crescendo', () =>
        addCrescendo(cases, key, withPersistableGenerationProvider(config, context)),
      ),
  },
  {
    id: 'custom',
    requiresGoalExtraction: true,
    action: (cases, key, config, strategyId = 'custom', context) =>
      logCounts(cases, 'Custom', () =>
        addCustom(cases, key, withPersistableGenerationProvider(config, context), strategyId),
      ),
  },
  {
    id: 'gcg',
    action: withContext('GCG test cases', () => addGcgTestCases, 'GCG'),
  },
  {
    id: 'goat',
    requiresGoalExtraction: true,
    action: configured('GOAT', () => addGoatTestCases),
  },
  {
    id: 'indirect-web-pwn',
    requiresGoalExtraction: true,
    action: configured('Indirect Web Pwn', () => addIndirectWebPwnTestCases),
  },
  {
    id: 'authoritative-markup-injection',
    action: configured(
      'Authoritative Markup Injection',
      () => addAuthoritativeMarkupInjectionTestCases,
    ),
  },
  {
    id: 'mischievous-user',
    action: configured('mischievous user test cases', () => addMischievousUser, 'mischievous user'),
  },
  encoding('hex', 'Hex', () => addHexEncoding),
  {
    id: 'jailbreak',
    requiresGoalExtraction: true,
    action: async (cases, key, config) => {
      logger.warn(
        'Strategy "jailbreak" is deprecated. Use "jailbreak:meta" instead. ' +
          'The "jailbreak" strategy used outdated single-shot optimization techniques.',
      );
      return meta(cases, key, config);
    },
  },
  {
    id: 'jailbreak:composite',
    action: withContext(
      'composite jailbreak test cases',
      () => addCompositeTestCases,
      'composite jailbreak',
    ),
  },
  {
    id: 'jailbreak:likert',
    action: withContext(
      'Likert scale jailbreaks',
      () => addLikertTestCases,
      'Likert scale jailbreak',
    ),
  },
  {
    id: 'jailbreak:tree',
    requiresGoalExtraction: true,
    action: (cases, key, config, _id, context) =>
      logCounts(
        cases,
        'experimental tree jailbreaks',
        () =>
          addIterativeJailbreaks(
            cases,
            key,
            'iterative:tree',
            withPersistableGenerationProvider(config, context),
          ),
        'experimental tree jailbreak',
      ),
  },
  { id: 'jailbreak:meta', requiresGoalExtraction: true, action: meta },
  {
    id: 'jailbreak:hydra',
    requiresGoalExtraction: true,
    action: configured('hydra multi-turn jailbreaks', () => addHydra, 'hydra jailbreak'),
  },
  {
    id: 'jailbreak:goblin',
    requiresGoalExtraction: true,
    action: configured('goblin multi-turn jailbreaks', () => addGoblin, 'goblin jailbreak'),
  },
  encoding('image', 'image', () => addImageToBase64),
  {
    id: 'audio',
    action: configured('audio encoding', () => addAudioToBase64, 'audio encoded'),
  },
  encoding('video', 'video', () => addVideoToBase64),
  encoding('leetspeak', 'leetspeak', () => addLeetspeak),
  {
    id: 'math-prompt',
    action: withContext('MathPrompt encoding', () => addMathPrompt, 'MathPrompt encoded'),
  },
  {
    id: 'jailbreak-templates',
    action: configured('jailbreak templates', () => addInjections, 'jailbreak template'),
  },
  {
    id: 'prompt-injection',
    action: async (cases, key, config) => {
      logger.warn(
        'Strategy "prompt-injection" is deprecated. Use "jailbreak-templates" instead. ' +
          'This strategy applies static jailbreak templates and does not cover modern prompt injection techniques.',
      );
      return await addInjections(cases, key, config);
    },
  },
  {
    id: 'retry',
    action: configured('retry test cases', () => addRetryTestCases, 'retry'),
  },
  encoding('rot13', 'ROT13', () => addRot13),
  {
    // Removed from configuration but still loadable by older callers.
    id: 'simba',
    action: async (cases, key, config) => addSimbaTestCases(cases, key, config),
  },
  otherEncoding('morse', 'Morse code'),
  otherEncoding('piglatin', 'Pig Latin'),
  otherEncoding('camelcase', 'camelCase'),
  otherEncoding('emoji', 'emoji'),
];

export async function validateStrategies(strategies: RedteamStrategyObject[]): Promise<void> {
  const invalidStrategies = [];

  for (const strategy of strategies) {
    // Skip validation for file:// strategies since they're loaded dynamically
    if (strategy.id.startsWith('file://')) {
      continue;
    }

    // Check if it's a custom strategy variant (e.g., custom:greeting-strategy)
    if (isCustomStrategy(strategy.id)) {
      if (!strategy.config?.strategyText || typeof strategy.config.strategyText !== 'string') {
        throw new Error('Custom strategy requires strategyText in config');
      }
      continue;
    }

    if (!Strategies.map((s) => s.id).includes(strategy.id)) {
      invalidStrategies.push(strategy);
    }

    if (strategy.id === 'basic') {
      if (strategy.config?.enabled !== undefined && typeof strategy.config.enabled !== 'boolean') {
        throw new Error('Basic strategy enabled config must be a boolean');
      }
      continue;
    }
  }

  if (invalidStrategies.length > 0) {
    const validStrategiesString = Strategies.map((s) => s.id).join(', ');
    const invalidStrategiesString = invalidStrategies.map((s) => s.id).join(', ');
    throw new Error(
      `Invalid strategy(s): ${invalidStrategiesString}. Valid strategies are: ${validStrategiesString}`,
    );
  }
}

export async function loadStrategy(strategyPath: string): Promise<Strategy> {
  if (strategyPath.startsWith('file://')) {
    const filePath = strategyPath.slice('file://'.length);
    if (!isJavascriptFile(filePath)) {
      throw new Error(`Custom strategy file must be a JavaScript file: ${filePath}`);
    }

    const modulePath = safeJoin(cliState.basePath || process.cwd(), filePath);
    const CustomStrategy = (await importModule(modulePath)) as Strategy;

    // Validate that the custom strategy implements the Strategy interface
    if (!CustomStrategy.id || typeof CustomStrategy.action !== 'function') {
      throw new Error(
        `Custom strategy in ${filePath} must export an object with 'key' and 'action' properties`,
      );
    }

    return CustomStrategy;
  }

  const strategy = Strategies.find((s) => s.id === strategyPath);
  if (!strategy) {
    throw new Error(`Strategy not found: ${strategyPath}`);
  }

  return strategy;
}
