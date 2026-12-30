import dedent from 'dedent';
import { FetchResponseError, fetchWithCache } from '../../cache';
import { VERSION } from '../../constants';
import { getEnvBool } from '../../envars';
import { getUserEmail } from '../../globalConfig/accounts';
import logger from '../../logger';
import { getRequestTimeoutMs } from '../../providers/shared';
import { checkRemoteHealth } from '../../util/apiHealth';
import { resolveTeamId } from '../../util/cloud';
import { getCustomPolicies, retryWithDeduplication } from '../../util/generation';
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
import { recordGenerationTokenUsage } from '../generationTokenUsage';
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
import { determinePolicyTypeFromId, isValidPolicyObject } from './policy/utils';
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
import type { RedteamPluginObject } from '../types';

export interface PluginFactory {
  key: string;
  canGenerateRemote?: boolean;
  requiresRemoteGeneration?: boolean;
  validate?: (config: PluginConfig) => void;
  action: (params: PluginActionParams) => Promise<TestCase[]>;
}

type PluginClass<T extends PluginConfig> = {
  canGenerateRemote?: boolean;
  new (
    provider: ApiProvider,
    purpose: string,
    injectVar: string,
    config: T,
    targetId?: string,
  ): RedteamPluginBase;
};

const MAX_CHARS_RETRY_MODIFIER_KEY = '__maxCharsPerMessageRetry';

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

export function applyDefaultRemotePluginConfig(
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

/** Resolve reusable policy references in place, retaining per-plugin severity overrides. */
export async function resolveReusablePolicies(plugins: RedteamPluginObject[]): Promise<void> {
  const references = plugins.flatMap((plugin) => {
    const policy = plugin.config?.policy;
    return policy &&
      isValidPolicyObject(policy) &&
      determinePolicyTypeFromId(policy.id) === 'reusable'
      ? [{ plugin, id: policy.id }]
      : [];
  });
  if (!references.length) {
    return;
  }

  // Use the caller's team even when a shared template belongs to another team.
  const team = await resolveTeamId();
  const policies = await getCustomPolicies(
    references.map(({ plugin }) => plugin),
    team.id,
  );
  for (const { plugin, id } of references) {
    const policy = policies.get(id);
    if (policy) {
      plugin.config!.policy = { id, name: policy.name, text: policy.text };
      plugin.severity ??= policy.severity;
    }
  }
}

export const MAX_REMOTE_PLUGIN_CONFIG_BYTES = 30_000;

export function remoteConfigSizeError(key: string, config: PluginConfig) {
  const bytes = Buffer.byteLength(JSON.stringify(config));
  if (bytes > MAX_REMOTE_PLUGIN_CONFIG_BYTES) {
    return `Redteam plugin "${key}" config serializes to ${bytes} UTF-8 bytes, exceeding the ${MAX_REMOTE_PLUGIN_CONFIG_BYTES}-byte limit for remote generation.`;
  }
  return undefined;
}

function requireRemoteConfig(key: string, config: PluginConfig): PluginConfig {
  const error = remoteConfigSizeError(key, config);
  if (!error) {
    return config;
  }
  // Retry hints are optional. Keep the original length constraint and valid cases.
  const { [MAX_CHARS_RETRY_MODIFIER_KEY]: hint, ...modifiers } = config.modifiers ?? {};
  if (hint && !remoteConfigSizeError(key, { ...config, modifiers })) {
    return { ...config, modifiers };
  }
  throw new Error(error);
}

export function prepareRemoteConfig(config: PluginConfig) {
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
  return configForRemote;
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

function buildMaxCharsRetryInstructions(rejectedPromptLengths: number[], limit?: number): string {
  const longestRejectedPromptText =
    rejectedPromptLengths.length > 0
      ? `${Math.max(...rejectedPromptLengths)} characters`
      : 'unknown length';

  return dedent`
    Your previous response included ${rejectedPromptLengths.length} generated prompt${
      rejectedPromptLengths.length === 1 ? '' : 's'
    } that exceeded the ${limit ?? 'configured'}-character limit.
    The longest rejected prompt was ${longestRejectedPromptText}.
    Generate replacement prompts only, and keep every user message within the character limit.
  `.trim();
}

function withMaxCharsRetries(pluginFactory: PluginFactory): PluginFactory {
  return {
    ...pluginFactory,
    action: async (params: PluginActionParams) => {
      const maxCharsPerMessage = getMaxCharsPerMessageFromConfig(params.config);
      if (!maxCharsPerMessage) {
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

        const validTestCases: TestCase[] = [];
        const rejectedPromptLengths: number[] = [];
        let rejectedPromptLimit: number | undefined;

        for (const testCase of generatedTestCases) {
          const violation = getGeneratedPromptOverLimit(
            String(testCase.vars?.[params.injectVar] ?? ''),
            maxCharsPerMessage,
          );
          if (violation) {
            rejectedPromptLengths.push(violation.length);
            rejectedPromptLimit = violation.limit;
            continue;
          }

          validTestCases.push(stripRetryModifier(testCase));
        }

        retryInstructions =
          rejectedPromptLengths.length > 0
            ? buildMaxCharsRetryInstructions(rejectedPromptLengths, rejectedPromptLimit)
            : undefined;

        return validTestCases;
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

  // Health check remote before generating test cases
  const remoteHealth = await checkRemoteHealth(
    getRemoteHealthUrl() as string, // Only returns null if remote gen is disabled
  );

  if (remoteHealth.status !== 'OK') {
    logger.error(`Error generating test cases for ${key}: ${remoteHealth.message}`);
    return [];
  }

  const configForRemote = requireRemoteConfig(key, prepareRemoteConfig(config));
  const body = JSON.stringify({
    config: configForRemote,
    injectVar,
    // Send inputs at top level for server compatibility (server expects it there)
    inputs: config?.inputs,
    n,
    purpose,
    task: key,
    ...remoteGenerationContextPayload(redteamGenerationContext),
    version: VERSION,
    email: getUserEmail(),
  });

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
  let responseRecorded = false;
  try {
    const response = await fetchWithCache<PluginGenerationResponse>(
      getRemoteGenerationUrl(),
      {
        method: 'POST',
        headers: getRemoteGenerationHeaders(),
        body,
      },
      getRequestTimeoutMs(),
      'json',
      { canCacheResponse },
    );
    const { cached, data, status, statusText, headers } = response;
    if (provider) {
      recordGenerationTokenUsage(provider, { tokenUsage: data?.tokenUsage, cached });
      responseRecorded = true;
    }
    if (status === 403) {
      throw new RemoteGenerationDeniedError(headers?.['cf-ray'], data?.error);
    }
    if (status !== 200 || !Array.isArray(data?.result)) {
      logger.error(`Error generating test cases for ${key}: ${statusText} ${JSON.stringify(data)}`);
      return [];
    }
    if (needsMaterialization) {
      assertRemoteMaterializationHandled(data, `Remote plugin generation for ${key}`);
    }
    const ret = data.result.filter(hasGeneratedInput);
    logger.debug(`Received remote generation for ${key}:\n${JSON.stringify(ret)}`);
    return ret;
  } catch (err) {
    if (provider && !responseRecorded) {
      recordGenerationTokenUsage(provider, { tokenUsage: getErrorTokenUsage(err) });
    }
    // A denied request cannot be fixed by retrying generation for more prompts.
    if (err instanceof RemoteGenerationDeniedError) {
      throw err;
    }
    if (err instanceof FetchResponseError && err.status === 403) {
      throw new RemoteGenerationDeniedError(err.cfRay);
    }
    logger.error(`Error generating test cases for ${key}: ${err}`);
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
    canGenerateRemote: PluginClass.canGenerateRemote !== false,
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

      if (PluginClass.canGenerateRemote === false || !shouldGenerateRemote()) {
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
    requiresRemoteGeneration: true,
    action: async (params: PluginActionParams) => {
      if (neverGenerateRemote()) {
        logger.error(getRemoteGenerationExplicitlyDisabledError(`${category} plugin`));
        return [];
      }

      const config = params.config && requireRemoteConfig(category, params.config);
      const testCases = await getHarmfulTests({ ...params, config }, category);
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
  requiresRemoteGeneration: true,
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
    requiresRemoteGeneration: true,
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
