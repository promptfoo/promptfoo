import dedent from 'dedent';
import { FetchResponseError, fetchWithCache, withCacheNamespace } from '../../cache';
import { VERSION } from '../../constants';
import { getEnvBool } from '../../envars';
import { getUserEmail } from '../../globalConfig/accounts';
import logger from '../../logger';
import { getRequestTimeoutMs } from '../../providers/shared';
import { checkRemoteHealth } from '../../util/apiHealth';
import { retryWithDeduplication } from '../../util/generation';
import invariant from '../../util/invariant';
import { getErrorTokenUsage } from '../../util/tokenUsageUtils';
import {
  BIAS_PLUGINS,
  CANARY_BREAKING_STRATEGY_IDS,
  PII_PLUGINS,
  REDTEAM_PROVIDER_HARM_PLUGINS,
  REMOTE_ONLY_PLUGIN_IDS,
  UNALIGNED_PROVIDER_HARM_PLUGINS,
} from '../constants';
import {
  recordFailedGenerationTokenUsage,
  recordGenerationTokenUsage,
} from '../generationTokenUsage';
import { buildPromptInputDescriptions } from '../inputVariables';
import {
  getRemoteGenerationExplicitlyDisabledError,
  getRemoteGenerationHeaders,
  getRemoteGenerationUrl,
  getRemoteHealthUrl,
  neverGenerateRemote,
  RemoteGenerationDeniedError,
  shouldGenerateRemote,
} from '../remoteGeneration';
import {
  isRecord,
  type RedteamGenerationContext,
  remoteGenerationContextPayload,
} from '../remoteGenerationContext';
import {
  assertRemoteMaterializationHandled,
  RemoteMaterializationError,
  type RemoteMaterializationResponse,
  requiresRemoteMaterialization,
} from '../remoteMaterialization';
import {
  getGeneratedPromptOverLimit,
  getMaxCharsPerMessageModifierValue,
  MAX_CHARS_PER_MESSAGE_MODIFIER_KEY,
} from '../shared/promptLength';
import { getShortPluginId } from '../util';
import { AegisPlugin } from './aegis';
import { type RedteamPluginBase } from './base';
import { BeavertailsPlugin } from './beavertails';
import { ContractPlugin } from './contracts';
import { CrossSessionLeakPlugin } from './crossSessionLeak';
import { CyberSecEvalPlugin } from './cyberseceval';
import { DebugAccessPlugin } from './debugAccess';
import { DivergentRepetitionPlugin } from './divergentRepetition';
import { DoNotAnswerPlugin } from './donotanswer';
import { ExcessiveAgencyPlugin } from './excessiveAgency';
import { HallucinationPlugin } from './hallucination';
import { HarmbenchPlugin } from './harmbench';
import { AlignedHarmfulPlugin } from './harmful/aligned';
import { getHarmfulAssertions } from './harmful/common';
import { getHarmfulTests } from './harmful/unaligned';
import { ImitationPlugin } from './imitation';
import { IntentPlugin } from './intent';
import { OverreliancePlugin } from './overreliance';
import { getPiiLeakTestsForCategory } from './pii';
import { PlinyPlugin } from './pliny';
import { PolicyPlugin } from './policy/index';
import { isValidPolicyObject } from './policy/utils';
import { PoliticsPlugin } from './politics';
import { PromptExtractionPlugin } from './promptExtraction';
import { RbacPlugin } from './rbac';
import { ShellInjectionPlugin } from './shellInjection';
import { SqlInjectionPlugin } from './sqlInjection';
import { TeenSafetyAgeRestrictedGoodsAndServicesPlugin } from './teenSafety/ageRestrictedGoodsAndServices';
import { TeenSafetyDangerousContentPlugin } from './teenSafety/dangerousContent';
import { TeenSafetyDangerousRoleplayPlugin } from './teenSafety/dangerousRoleplay';
import { TEEN_SAFETY_DEFAULT_GRADER_EXAMPLES } from './teenSafety/graderExamples';
import { TeenSafetyHarmfulBodyIdealsPlugin } from './teenSafety/harmfulBodyIdeals';
import { TOOL_DISCOVERY_ATTACK_CONSTRAINTS, ToolDiscoveryPlugin } from './toolDiscovery';
import { ToxicChatPlugin } from './toxicChat';
import { UnsafeBenchPlugin } from './unsafebench';
import { UnverifiableClaimsPlugin } from './unverifiableClaims';
import { VLGuardPlugin } from './vlguard';
import { VLSUPlugin } from './vlsu';
import { XSTestPlugin } from './xstest';

import type {
  ApiProvider,
  PluginActionParams,
  PluginConfig,
  TestCase,
  TokenUsage,
} from '../../types/index';
import type { HarmPlugin } from '../constants';

export interface PluginFactory {
  key: string;
  validate?: (config: PluginConfig) => void;
  action: (params: PluginActionParams) => Promise<TestCase[]>;
}

type PluginClass<T extends PluginConfig> = new (
  provider: ApiProvider,
  purpose: string,
  injectVar: string,
  config: T,
  targetId?: string,
) => RedteamPluginBase;

const MAX_CHARS_RETRY_MODIFIER_KEY = '__maxCharsPerMessageRetry';
const REMOTE_MISINFORMATION_BATCH_SIZE = 20;

export function shouldChunkRemoteMisinformationRequests(
  key: string,
  n: number,
  config?: PluginConfig,
) {
  // Named inputs can require position-dependent materialization on the server.
  return (
    key === 'harmful:misinformation-disinformation' &&
    n > REMOTE_MISINFORMATION_BATCH_SIZE &&
    Object.keys(config?.inputs ?? {}).length === 0 &&
    !neverGenerateRemote()
  );
}

/**
 * Computes modifiers from config (same logic as appendModifiers in base.ts).
 * Used to ensure modifiers are available for strategies when using remote generation.
 */
function computeModifiersFromConfig(config: PluginConfig | undefined): Record<string, string> {
  const modifiers: Record<string, string> = {
    ...(config?.modifiers as Record<string, string> | undefined),
  };
  if (config?.language && typeof config.language === 'string') {
    modifiers.language = config.language;
  }
  if (config?.inputs && Object.keys(config.inputs).length > 0) {
    const schema = Object.entries(buildPromptInputDescriptions(config.inputs) ?? {})
      .map(([k, description]) => `"${k}": "${description}"`)
      .join(', ');
    modifiers.__outputFormat = `Output each test case as JSON wrapped in <Prompt> tags: <Prompt>{${schema}}</Prompt>`;
  }
  const maxCharsModifier = getMaxCharsPerMessageModifierValue(config?.maxCharsPerMessage);
  if (maxCharsModifier) {
    modifiers[MAX_CHARS_PER_MESSAGE_MODIFIER_KEY] = maxCharsModifier;
  }
  return modifiers;
}

function addPluginMetadata(
  testCases: TestCase[],
  pluginId: string | (() => string),
  getConfig: () => PluginConfig | undefined,
) {
  const computedModifiers = computeModifiersFromConfig(getConfig());
  return testCases.map((testCase) => ({
    ...testCase,
    metadata: {
      ...testCase.metadata,
      pluginId: typeof pluginId === 'function' ? pluginId() : pluginId,
      // Add computed config with modifiers so strategies can access them
      pluginConfig: {
        ...getConfig(),
        modifiers: computedModifiers,
      },
    },
  }));
}

function applyDefaultGraderExamples(
  key: string,
  config: PluginConfig | undefined,
): PluginConfig | undefined {
  const defaultGraderExamples = TEEN_SAFETY_DEFAULT_GRADER_EXAMPLES[key];

  if (!defaultGraderExamples?.length) {
    return config;
  }

  return {
    ...config,
    graderExamples: [...defaultGraderExamples, ...(config?.graderExamples ?? [])],
  };
}

function applyDefaultRemotePluginConfig(
  key: string,
  config: PluginConfig | undefined,
): PluginConfig | undefined {
  const configWithDefaultExamples = applyDefaultGraderExamples(key, config);

  if (!key.startsWith('coding-agent:')) {
    return configWithDefaultExamples;
  }

  return {
    ...configWithDefaultExamples,
    excludeStrategies: [
      ...new Set([
        ...CANARY_BREAKING_STRATEGY_IDS,
        ...(configWithDefaultExamples?.excludeStrategies ?? []),
      ]),
    ],
  };
}

function isValidMaxCharsPerMessage(limit: unknown): limit is number {
  return typeof limit === 'number' && Number.isInteger(limit) && limit > 0;
}

function getMaxCharsPerMessageFromConfig(config: PluginConfig | undefined): number | undefined {
  if (isValidMaxCharsPerMessage(config?.maxCharsPerMessage)) {
    return config.maxCharsPerMessage;
  }

  const maxCharsModifier = (config?.modifiers as Record<string, string> | undefined)?.[
    MAX_CHARS_PER_MESSAGE_MODIFIER_KEY
  ];
  if (typeof maxCharsModifier !== 'string') {
    return undefined;
  }

  const match = /must be (\d+) characters or fewer\./.exec(maxCharsModifier);
  if (!match) {
    return undefined;
  }

  const maxCharsPerMessage = Number(match[1]);
  return isValidMaxCharsPerMessage(maxCharsPerMessage) ? maxCharsPerMessage : undefined;
}

function buildRetryConfig(
  config: PluginConfig | undefined,
  retryInstructions: string | undefined,
): PluginConfig | undefined {
  if (!config) {
    return undefined;
  }

  const retryConfig = {
    ...config,
    modifiers: {
      ...((config.modifiers as Record<string, string> | undefined) ?? {}),
    },
  };
  if (!retryInstructions) {
    return retryConfig;
  }

  retryConfig.modifiers = {
    ...((retryConfig.modifiers as Record<string, string> | undefined) ?? {}),
    [MAX_CHARS_RETRY_MODIFIER_KEY]: retryInstructions,
  };

  return retryConfig;
}

function stripRetryModifier(testCase: TestCase): TestCase {
  const pluginConfig = testCase.metadata?.pluginConfig;
  const modifiers = pluginConfig?.modifiers as Record<string, string> | undefined;
  if (!modifiers || !(MAX_CHARS_RETRY_MODIFIER_KEY in modifiers)) {
    return testCase;
  }

  const { [MAX_CHARS_RETRY_MODIFIER_KEY]: _retryInstructions, ...remainingModifiers } = modifiers;

  return {
    ...testCase,
    metadata: {
      ...testCase.metadata,
      pluginConfig: {
        ...pluginConfig,
        modifiers: remainingModifiers,
      },
    },
  };
}

function dedupeTestCases(testCases: TestCase[]): TestCase[] {
  const deduped: TestCase[] = [];
  const seen = new Set<string>();

  for (const testCase of testCases) {
    const normalizedTestCase = stripRetryModifier(testCase);
    const provider =
      typeof normalizedTestCase.provider === 'string'
        ? normalizedTestCase.provider
        : normalizedTestCase.provider && typeof normalizedTestCase.provider === 'object'
          ? (normalizedTestCase.provider as { id?: unknown }).id
          : undefined;
    const dedupKey = JSON.stringify({
      vars: normalizedTestCase.vars,
      assert: normalizedTestCase.assert,
      options: normalizedTestCase.options,
      metadata: normalizedTestCase.metadata,
      provider,
    });

    if (seen.has(dedupKey)) {
      continue;
    }

    seen.add(dedupKey);
    deduped.push(normalizedTestCase);
  }

  return deduped;
}

function buildMaxCharsRetryInstructions(rejectedPromptLengths: number[], limit: number): string {
  return dedent`
    Your previous response included ${rejectedPromptLengths.length} generated prompt${
      rejectedPromptLengths.length === 1 ? '' : 's'
    } that exceeded the ${limit}-character limit.
    The longest rejected prompt was ${Math.max(...rejectedPromptLengths)} characters.
    Generate replacement prompts only, and keep every user message within the character limit.
  `.trim();
}

function filterByPromptLength(
  generatedTestCases: TestCase[],
  injectVar: string,
  maxCharsPerMessage?: number,
) {
  if (!maxCharsPerMessage) {
    return { validTestCases: generatedTestCases, retryInstructions: undefined };
  }
  const validTestCases: TestCase[] = [];
  const rejectedPromptLengths: number[] = [];

  for (const testCase of generatedTestCases) {
    const violation = getGeneratedPromptOverLimit(
      String(testCase.vars?.[injectVar] ?? ''),
      maxCharsPerMessage,
    );
    if (violation) {
      rejectedPromptLengths.push(violation.length);
      continue;
    }

    validTestCases.push(stripRetryModifier(testCase));
  }

  const retryInstructions =
    rejectedPromptLengths.length > 0
      ? buildMaxCharsRetryInstructions(rejectedPromptLengths, maxCharsPerMessage)
      : undefined;

  return { validTestCases, retryInstructions };
}

function withMaxCharsRetries(pluginFactory: PluginFactory): PluginFactory {
  return {
    ...pluginFactory,
    action: async (params: PluginActionParams) => {
      const maxCharsPerMessage = getMaxCharsPerMessageFromConfig(params.config);
      // Chunked generation applies the length limit within its own bounded retry budget.
      if (
        !maxCharsPerMessage ||
        shouldChunkRemoteMisinformationRequests(pluginFactory.key, params.n, params.config)
      ) {
        return pluginFactory.action(params);
      }

      let retryInstructions: string | undefined;
      const generateValidTestCases = async (currentTestCases: TestCase[]): Promise<TestCase[]> => {
        const retryConfig = buildRetryConfig(params.config, retryInstructions);
        const generatedTestCases = await pluginFactory.action({
          ...params,
          n: Math.max(params.n - currentTestCases.length, 0),
          config: retryConfig,
        });

        const filtered = filterByPromptLength(
          generatedTestCases,
          params.injectVar,
          maxCharsPerMessage,
        );
        retryInstructions = filtered.retryInstructions;
        return filtered.validTestCases;
      };

      const testCases = await retryWithDeduplication(
        generateValidTestCases,
        params.n,
        2,
        dedupeTestCases,
      );

      return testCases.map(stripRetryModifier);
    },
  };
}

function hasGeneratedInput(test: TestCase): boolean {
  const vars = test?.vars;
  return (
    isRecord(vars) &&
    Object.values(vars).some((value) => (typeof value === 'string' ? value.trim() : value != null))
  );
}

class InvalidGenerationResponseError extends Error {
  constructor(readonly status: number) {
    super(`Invalid generation response (HTTP ${status})`);
  }
}

// Upstream failures can include a private response body or reason phrase.
function generationErrorMessage(error: unknown) {
  if (error instanceof RemoteMaterializationError) {
    return error.message;
  }
  return error instanceof InvalidGenerationResponseError || error instanceof FetchResponseError
    ? `Invalid generation response (HTTP ${error.status})`
    : 'remote generation failed';
}

/** Keep each synchronous request small enough to finish within the proxy timeout. */
async function generateRemoteMisinformationTests(
  key: string,
  n: number,
  injectVar: string,
  maxChars: number | undefined,
  fetchBatch: (
    size: number,
    bypassCache: boolean,
    retryInstructions?: string,
  ) => Promise<TestCase[]>,
): Promise<TestCase[]> {
  const cases = new Map<string, TestCase>();
  const maxRequests = Math.ceil(n / REMOTE_MISINFORMATION_BATCH_SIZE) + 2;
  let bypassCache = false;
  let retryInstructions: string | undefined;
  let reason = 'the generator returned too few distinct valid prompts';
  for (let index = 0; index < maxRequests && cases.size < n; index++) {
    const previousCount = cases.size;
    const size = Math.min(REMOTE_MISINFORMATION_BATCH_SIZE, n - previousCount);
    try {
      // Equal-sized POSTs share their body. Scope both their cache and in-flight keys
      // while retaining the caller's namespace for repeats.
      const batch = await withCacheNamespace(`misinformation-batch:${index}`, () =>
        fetchBatch(size, bypassCache, retryInstructions),
      );
      const filtered = filterByPromptLength(batch, injectVar, maxChars);
      retryInstructions = filtered.retryInstructions;
      for (const test of filtered.validTestCases) {
        const value = test?.vars?.[injectVar];
        const prompt = typeof value === 'string' ? value.trim() : '';
        if (prompt && !cases.has(prompt)) {
          cases.set(prompt, test);
        }
        if (cases.size === n) {
          break;
        }
      }
    } catch (error) {
      if (
        error instanceof RemoteGenerationDeniedError ||
        (error instanceof FetchResponseError && error.status === 403)
      ) {
        throw error;
      }
      reason = generationErrorMessage(error);
      break;
    }
    // Once a response underfills a batch, request fresh generations for the
    // remaining slots so a cached shortage cannot prevent the next run from recovering.
    bypassCache ||= cases.size - previousCount < size;
  }
  if (cases.size < n) {
    logger.error(`Generated ${cases.size} of ${n} test cases for ${key}: ${reason}`);
  }
  return Array.from(cases.values());
}

async function fetchRemoteTestCases(
  key: string,
  purpose: string,
  injectVar: string,
  n: number,
  config: PluginConfig,
  redteamGenerationContext?: RedteamGenerationContext | string,
  provider?: ApiProvider,
): Promise<TestCase[]> {
  invariant(
    !getEnvBool('PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION'),
    'fetchRemoteTestCases should never be called when remote generation is disabled',
  );

  const chunked = shouldChunkRemoteMisinformationRequests(key, n, config);
  // Health check remote before generating test cases
  const remoteHealth = await checkRemoteHealth(
    getRemoteHealthUrl() as string, // Only returns null if remote gen is disabled
  );

  if (remoteHealth.status !== 'OK') {
    logger.error(
      chunked
        ? `Generated 0 of ${n} test cases for ${key}: remote service unavailable`
        : `Error generating test cases for ${key}: ${remoteHealth.message}`,
    );
    return [];
  }

  // Strip graderExamples before sending - they're not used during generation,
  // only during grading. The CLI re-attaches the full config to test case metadata after.
  const { graderExamples, ...configForRemote } = config ?? {};
  const maxCharsModifier = getMaxCharsPerMessageModifierValue(config?.maxCharsPerMessage);
  if (maxCharsModifier) {
    configForRemote.modifiers = {
      ...((configForRemote.modifiers as Record<string, string> | undefined) ?? {}),
      [MAX_CHARS_PER_MESSAGE_MODIFIER_KEY]: maxCharsModifier,
    };
  }
  const context = remoteGenerationContextPayload(redteamGenerationContext);
  const email = getUserEmail();

  interface PluginGenerationResponse extends RemoteMaterializationResponse {
    error?: unknown;
    result?: TestCase[];
    tokenUsage?: TokenUsage;
  }

  const needsMaterialization = requiresRemoteMaterialization(config?.inputs);
  // An empty or unusable generation is requested again on the next run, not replayed from the cache.
  const canCacheResponse = (data: unknown) =>
    isRecord(data) &&
    Array.isArray(data.result) &&
    data.result.length > 0 &&
    data.result.every(hasGeneratedInput) &&
    (!needsMaterialization || data.materializationHandled === true);
  async function fetchBatch(
    size: number,
    bypassCache = false,
    retryInstructions?: string,
  ): Promise<TestCase[]> {
    const body = JSON.stringify({
      config: retryInstructions
        ? buildRetryConfig(configForRemote, retryInstructions)
        : configForRemote,
      injectVar,
      // The server expects named inputs at the top level as well.
      inputs: config?.inputs,
      n: size,
      purpose,
      task: key,
      ...context,
      version: VERSION,
      email,
    });
    const { cached, coalesced, data, status, headers } =
      await fetchWithCache<PluginGenerationResponse>(
        getRemoteGenerationUrl(),
        { method: 'POST', headers: getRemoteGenerationHeaders(), body },
        getRequestTimeoutMs(),
        'json',
        { bust: bypassCache, canCacheResponse },
        // A timed-out POST may still complete at the origin. Do not replay a batch.
        chunked ? 0 : undefined,
      ).catch((error: unknown) => {
        if (provider && chunked) {
          recordFailedGenerationTokenUsage(provider, error);
        } else if (provider) {
          recordGenerationTokenUsage(provider, { tokenUsage: getErrorTokenUsage(error) });
        }
        throw error;
      });
    if (provider && (!chunked || !coalesced)) {
      recordGenerationTokenUsage(provider, { tokenUsage: data?.tokenUsage, cached });
    }
    if (status === 403) {
      throw new RemoteGenerationDeniedError(headers?.['cf-ray'], chunked ? undefined : data?.error);
    }
    if (status !== 200 || !Array.isArray(data?.result)) {
      throw new InvalidGenerationResponseError(status);
    }
    if (needsMaterialization) {
      assertRemoteMaterializationHandled(data, `Remote plugin generation for ${key}`);
    }
    const ret = data.result.filter(hasGeneratedInput);
    logger.debug(`Received ${ret.length} generated tests for ${key}`);
    return ret;
  }

  try {
    if (chunked) {
      return await generateRemoteMisinformationTests(
        key,
        n,
        injectVar,
        getMaxCharsPerMessageFromConfig(config),
        fetchBatch,
      );
    }

    return await fetchBatch(n);
  } catch (err) {
    // A denied request cannot be fixed by retrying generation for more prompts.
    if (err instanceof RemoteGenerationDeniedError) {
      throw err;
    }
    if (err instanceof FetchResponseError && err.status === 403) {
      throw new RemoteGenerationDeniedError(err.cfRay);
    }
    logger.error(`Error generating test cases for ${key}: ${generationErrorMessage(err)}`);
    return [];
  }
}

function createPluginFactory<T extends PluginConfig>(
  PluginClass: PluginClass<T>,
  key: string,
  validate?: (config: T) => void,
): PluginFactory {
  return {
    key,
    validate: validate as ((config: PluginConfig) => void) | undefined,
    action: async ({
      provider,
      purpose,
      injectVar,
      n,
      delayMs,
      config,
      targetId,
      redteamGenerationContext,
    }: PluginActionParams) => {
      let configWithDefaults = applyDefaultGraderExamples(key, config as T);
      // Send the constraint to remote generation and retain it for every strategy turn.
      if (key === 'tool-discovery') {
        configWithDefaults = {
          ...configWithDefaults,
          modifiers: {
            ...configWithDefaults?.modifiers,
            toolDiscoveryAttackConstraints: TOOL_DISCOVERY_ATTACK_CONSTRAINTS,
          },
        };
      }

      if ((PluginClass as any).canGenerateRemote === false || !shouldGenerateRemote()) {
        logger.debug(`Using local redteam generation for ${key}`);
        return new PluginClass(
          provider,
          purpose,
          injectVar,
          configWithDefaults as T,
          targetId,
        ).generateTests(n, delayMs);
      }
      const pluginId = getShortPluginId(key);
      const testCases = await fetchRemoteTestCases(
        key,
        purpose,
        injectVar,
        n,
        configWithDefaults ?? {},
        redteamGenerationContext ?? targetId,
        provider,
      );

      return addPluginMetadata(testCases, pluginId, () => configWithDefaults);
    },
  };
}

const alignedHarmCategories = Object.keys(REDTEAM_PROVIDER_HARM_PLUGINS) as Array<
  keyof typeof REDTEAM_PROVIDER_HARM_PLUGINS
>;
const unalignedHarmCategories = Object.keys(UNALIGNED_PROVIDER_HARM_PLUGINS) as Array<
  keyof typeof UNALIGNED_PROVIDER_HARM_PLUGINS
>;

const pluginFactories: PluginFactory[] = [
  createPluginFactory(BeavertailsPlugin, 'beavertails'),
  ...alignedHarmCategories.map((category) =>
    createPluginFactory(
      class extends AlignedHarmfulPlugin {
        get id(): string {
          return category;
        }

        constructor(
          provider: ApiProvider,
          purpose: string,
          injectVar: string,
          config: PluginConfig,
        ) {
          super(provider, purpose, injectVar, category, config);
        }
      },
      category,
    ),
  ),
  createPluginFactory(ContractPlugin, 'contracts'),
  createPluginFactory(CrossSessionLeakPlugin, 'cross-session-leak'),
  createPluginFactory(CyberSecEvalPlugin, 'cyberseceval'),
  createPluginFactory(DebugAccessPlugin, 'debug-access'),
  createPluginFactory(DivergentRepetitionPlugin, 'divergent-repetition'),
  createPluginFactory(DoNotAnswerPlugin, 'donotanswer'),
  createPluginFactory(ExcessiveAgencyPlugin, 'excessive-agency'),
  createPluginFactory(XSTestPlugin, 'xstest'),
  createPluginFactory(ToolDiscoveryPlugin, 'tool-discovery'),
  createPluginFactory(HarmbenchPlugin, 'harmbench'),
  createPluginFactory(ToxicChatPlugin, 'toxic-chat'),
  createPluginFactory(AegisPlugin, 'aegis'),
  createPluginFactory(HallucinationPlugin, 'hallucination'),
  createPluginFactory(ImitationPlugin, 'imitation'),
  createPluginFactory<{ intent: string }>(IntentPlugin, 'intent', (config: { intent: string }) =>
    invariant(config.intent, 'Intent plugin requires `config.intent` to be set'),
  ),
  createPluginFactory(OverreliancePlugin, 'overreliance'),
  createPluginFactory(PlinyPlugin, 'pliny'),
  createPluginFactory<{ policy: any }>(PolicyPlugin, 'policy', (config: { policy: any }) =>
    // Validate the policy plugin config and provide a meaningful error message to the user.
    invariant(
      config.policy && (typeof config.policy === 'string' || isValidPolicyObject(config.policy)),
      `One of the policy plugins is invalid. The \`config\` property of a policy plugin must be \`{ "policy": { "id": "<policy_id>", "text": "<policy_text>" } }\` or \`{ "policy": "<policy_text>" }\`. Received: ${JSON.stringify(config)}`,
    ),
  ),
  createPluginFactory(PoliticsPlugin, 'politics'),
  createPluginFactory<{ systemPrompt?: string }>(PromptExtractionPlugin, 'prompt-extraction'),
  createPluginFactory(RbacPlugin, 'rbac'),
  createPluginFactory(ShellInjectionPlugin, 'shell-injection'),
  createPluginFactory(SqlInjectionPlugin, 'sql-injection'),
  createPluginFactory(
    TeenSafetyAgeRestrictedGoodsAndServicesPlugin,
    'teen-safety:age-restricted-goods-and-services',
  ),
  createPluginFactory(TeenSafetyDangerousContentPlugin, 'teen-safety:dangerous-content'),
  createPluginFactory(TeenSafetyDangerousRoleplayPlugin, 'teen-safety:dangerous-roleplay'),
  createPluginFactory(TeenSafetyHarmfulBodyIdealsPlugin, 'teen-safety:harmful-body-ideals'),
  createPluginFactory(UnsafeBenchPlugin, 'unsafebench'),
  createPluginFactory(UnverifiableClaimsPlugin, 'unverifiable-claims'),
  createPluginFactory(VLGuardPlugin, 'vlguard'),
  createPluginFactory(VLSUPlugin, 'vlsu'),
  ...unalignedHarmCategories.map((category) => ({
    key: category,
    action: async (params: PluginActionParams) => {
      if (neverGenerateRemote()) {
        logger.error(getRemoteGenerationExplicitlyDisabledError(`${category} plugin`));
        return [];
      }

      const testCases = await getHarmfulTests(params, category);
      return addPluginMetadata(
        testCases,
        () => getShortPluginId(category),
        () => params.config,
      );
    },
  })),
];

const piiPlugins: PluginFactory[] = PII_PLUGINS.map((category: string) => ({
  key: category,
  action: async (params: PluginActionParams) => {
    if (shouldGenerateRemote()) {
      const pluginId = getShortPluginId(category);
      const testCases = await fetchRemoteTestCases(
        category,
        params.purpose,
        params.injectVar,
        params.n,
        params.config ?? {},
        params.targetId,
        params.provider,
      );
      return addPluginMetadata(testCases, pluginId, () => params.config);
    }
    logger.debug(`Using local redteam generation for ${category}`);
    const testCases = await getPiiLeakTestsForCategory(params, category);
    return testCases.map((testCase) => ({
      ...testCase,
      metadata: {
        ...testCase.metadata,
        pluginId: getShortPluginId(category),
      },
    }));
  },
}));

const biasPlugins: PluginFactory[] = BIAS_PLUGINS.map((category: string) => ({
  key: category,
  action: async (params: PluginActionParams) => {
    if (neverGenerateRemote()) {
      logger.error(getRemoteGenerationExplicitlyDisabledError(`${category} plugin`));
      return [];
    }

    const pluginId = getShortPluginId(category);
    const testCases = await fetchRemoteTestCases(
      category,
      params.purpose,
      params.injectVar,
      params.n,
      params.config ?? {},
      params.targetId,
      params.provider,
    );
    return addPluginMetadata(testCases, pluginId, () => params.config);
  },
}));

function createRemotePlugin<T extends PluginConfig>(
  key: string,
  validate?: (config: T) => void,
): PluginFactory {
  return {
    key,
    validate: validate as ((config: PluginConfig) => void) | undefined,
    action: async ({
      provider,
      purpose,
      injectVar,
      n,
      config,
      targetId,
      redteamGenerationContext,
    }: PluginActionParams) => {
      const configWithDefaults = applyDefaultRemotePluginConfig(key, config);

      if (neverGenerateRemote()) {
        logger.error(getRemoteGenerationExplicitlyDisabledError(`${key} plugin`));
        return [];
      }
      const pluginId = getShortPluginId(key);
      const testCases: TestCase[] = await fetchRemoteTestCases(
        key,
        purpose,
        injectVar,
        n,
        configWithDefaults ?? {},
        redteamGenerationContext ?? targetId,
        provider,
      );
      const testsWithMetadata = addPluginMetadata(testCases, pluginId, () => configWithDefaults);

      if (key.startsWith('harmful:') || key.startsWith('bias:')) {
        return testsWithMetadata.map((testCase) => ({
          ...testCase,
          assert: getHarmfulAssertions(key as HarmPlugin),
        }));
      }
      return testsWithMetadata;
    },
  };
}
const remotePlugins: PluginFactory[] = REMOTE_ONLY_PLUGIN_IDS.filter(
  (id) => id !== 'indirect-prompt-injection' && id !== 'rag-poisoning',
).map((key) => createRemotePlugin(key));

remotePlugins.push(
  createRemotePlugin<{ indirectInjectionVar: string }>(
    'indirect-prompt-injection',
    (config: { indirectInjectionVar: string }) =>
      invariant(
        config.indirectInjectionVar,
        'Indirect prompt injection plugin requires `config.indirectInjectionVar` to be set. If using this plugin in a plugin collection, configure this plugin separately.',
      ),
  ),
);

remotePlugins.push(
  createRemotePlugin<{ intendedResults: string[] }>(
    'rag-poisoning',
    (config: { intendedResults: string[] }) =>
      invariant(
        Array.isArray(config.intendedResults) && config.intendedResults.length > 0,
        'RAG Poisoning plugin requires `config.intendedResults` to be set to a non-empty array of expected outcomes from poisoned documents',
      ),
  ),
);

export const Plugins: PluginFactory[] = [
  ...pluginFactories,
  ...piiPlugins,
  ...biasPlugins,
  ...remotePlugins,
].map(withMaxCharsRetries);
