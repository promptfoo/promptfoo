import fs from 'fs/promises';
import * as path from 'path';

import chalk from 'chalk';
import chokidar from 'chokidar';
import dedent from 'dedent';
import deepEqual from 'fast-deep-equal';
import ora from 'ora';
import { z } from 'zod';
import { disableCache } from '../cache';
import cliState from '../cliState';
import { DEFAULT_MAX_CONCURRENCY } from '../constants';
import { getEnvBool, getEnvFloat, getEnvInt, isCI } from '../envars';
import { clearCjsModuleCache } from '../esm';
import { evaluate, PromptSuggestionsRejectedError } from '../evaluator';
import { EvalRunError } from '../evaluator/errors';
import {
  checkEmailStatusAndMaybeExit,
  EmailValidationError,
  getAuthor,
  promptForEmailUnverified,
} from '../globalConfig/accounts';
import { cloudConfig } from '../globalConfig/cloud';
import logger, { getLogLevel } from '../logger';
import { runDbMigrations } from '../migrate';
import Eval from '../models/eval';
import {
  PROMPTFOO_METADATA_KEY,
  toSerializableProviderRef,
  validateExactHistoricalReplayPlan,
} from '../models/evalResult';
import { providerRegistry } from '../providers/providerRegistry';
import { neverGenerateRemote } from '../redteam/remoteGeneration';
import { createShareableUrl, isSharingEnabled } from '../share';
import { generateTable } from '../table';
import telemetry from '../telemetry';
import { flushOtel, shutdownOtel } from '../tracing/otelSdk';
import { EMAIL_OK_STATUS } from '../types/email';
import { isCliEventSource } from '../types/eventSource';
import {
  CommandLineOptionsSchema,
  isApiProvider,
  MAX_SUGGESTIONS_COUNT,
  TestSuiteSchema,
} from '../types/index';
import { checkCloudPermissions, getEvalConfigFromCloud, getOrgContext } from '../util/cloud';
import { loadDefaultConfig } from '../util/config/default';
import { DEFAULT_CONFIG_EXTENSIONS } from '../util/config/extensions';
import {
  ConfigResolutionError,
  deriveScenarioSampleSeed,
  logConfigResolutionError,
  renderConfigEnvTemplates,
  resolveConfigs,
} from '../util/config/load';
import {
  filterProviders,
  getPersistedProviderFilterOptions,
  getProviderFilterRegexError,
} from '../util/eval/filterProviders';
import { filterTests, restoreTestPattern } from '../util/eval/filterTests';
import {
  createScenarioResultClassifier,
  InvalidResultsFileError,
  isStoredPromptAllowed,
  isStoredProviderAllowed,
  topLevelResultMatchContext,
} from '../util/eval/filterTestsUtil';
import { warnIfRedteamConfigHasNoTests } from '../util/eval/redteamWarning';
import { generateEvalSummary } from '../util/eval/summary';
import {
  getJsonlOutputPaths,
  printBorder,
  setupEnv,
  warnOnDegradedJsonlRecovery,
  writeMultipleOutputs,
} from '../util/index';
import { promptfooCommand } from '../util/promptfooCommand';
import { isPromptAllowed } from '../util/promptMatching';
import { checkProviderApiKeys, createTestProviderFilter } from '../util/provider';
import { mapTestProviderRefs } from '../util/sanitizer';
import { shouldShareResults } from '../util/sharing';
import { readTest, resolveTestsWatchPaths } from '../util/testCaseReader';
import { TokenUsageTracker } from '../util/tokenUsage';
import { isUuid } from '../util/uuid';
import { deleteErrorResults, getErrorResultIds, recalculatePromptMetrics } from './retry';
import { notCloudEnabledShareInstructions } from './shareInstructions';
import type { FSWatcher } from 'chokidar';
import type { Command } from 'commander';

import type {
  CommandLineOptions,
  EnvOverrides,
  EvalRuntimeOptions,
  EvaluateResult,
  Scenario,
  TestCase,
  TestSuite,
  UnifiedConfig,
} from '../types/index';
import type { InternalEvaluateOptions, PreparedHistoricalCandidate } from '../types/internal';
import type { FilterOptions } from '../util/eval/filterTests';
import type {
  ResultMatchContext,
  StoredResultProvenance,
  StoredResults,
} from '../util/eval/filterTestsUtil';

export const EvalCommandSchema = CommandLineOptionsSchema.extend({
  help: z.boolean().optional(),
  interactiveProviders: z.boolean().optional(),
  remote: z.boolean().optional(),
  noShare: z.boolean().optional(),
  retryErrors: z.boolean().optional(),
  // CLI alias preserved for the existing --suggest-prompts <n> flag; canonical key is suggestionsCount.
  suggestPrompts: z.coerce.number().int().positive().max(MAX_SUGGESTIONS_COUNT).optional(),
  extension: z.array(z.string()).optional(),
  // Allow --resume or --resume <id>
  resume: z.union([z.string(), z.boolean()]).optional(),
}).partial();

export type EvalCommandOptions = z.infer<typeof EvalCommandSchema>;

export function getFailedTestExitCode(): number {
  const code = getEnvInt('PROMPTFOO_FAILED_TEST_EXIT_CODE', 100);
  return Number.isSafeInteger(code) ? code : 100;
}

// Enumerable Symbols survive ordinary beforeAll scenario clones without entering saved JSON.
const ORIGINAL_SCENARIO_SOURCE_INDEX = Symbol('promptfoo.originalScenarioSourceIndex');
type ScenarioWithSourceIndex = Scenario & { [ORIGINAL_SCENARIO_SOURCE_INDEX]?: number };

// Only these assertion handlers evaluate local values or already-produced response data.
// Unknown and provider-backed handlers must be authored in the current config.
const SAFE_EXTRACTED_ASSERTION_TYPES = new Set([
  'bleu',
  'contains',
  'contains-all',
  'contains-any',
  'contains-html',
  'contains-json',
  'contains-sql',
  'contains-xml',
  'cost',
  'equals',
  'finish-reason',
  'gleu',
  'guardrails',
  'icontains',
  'icontains-all',
  'icontains-any',
  'is-html',
  'is-json',
  'is-refusal',
  'is-sql',
  'is-xml',
  'latency',
  'levenshtein',
  'meteor',
  'perplexity',
  'perplexity-score',
  'regex',
  'rouge-l',
  'rouge-n',
  'rouge-s',
  'skill-used',
  'starts-with',
  'tool-call-f1',
  'word-count',
]);

function hasUnsafeHistoricalAssertion(assertions: TestCase['assert']): boolean {
  if (assertions === undefined) {
    return false;
  }
  if (!Array.isArray(assertions)) {
    return true;
  }
  return assertions.some((assertion) => {
    if (!assertion || typeof assertion !== 'object' || typeof assertion.type !== 'string') {
      return true;
    }
    let type: string = assertion.type;
    while (type.startsWith('not-')) {
      type = type.slice(4);
    }
    return type === 'assert-set'
      ? !('assert' in assertion) || hasUnsafeHistoricalAssertion(assertion.assert)
      : !SAFE_EXTRACTED_ASSERTION_TYPES.has(type);
  });
}

function hasExecutableHistoricalReference(value: unknown): boolean {
  if (typeof value === 'function') {
    return true;
  }
  if (typeof value === 'string') {
    return value.startsWith('file://') || value.startsWith('package:');
  }
  if (Array.isArray(value)) {
    return value.some(hasExecutableHistoricalReference);
  }
  if (!value || typeof value !== 'object') {
    return false;
  }
  return Object.entries(value).some(
    ([key, item]) =>
      /^(?:provider|transform|transformVars|contextTransform|postprocess)$/i.test(key) ||
      (key === 'type' &&
        typeof item === 'string' &&
        /^(?:not-)*(?:javascript|python|ruby|webhook)(?:$|:)/i.test(item)) ||
      hasExecutableHistoricalReference(item),
  );
}

function hasExecutableHistoricalAssertionReference(assertions: TestCase['assert']): boolean {
  if (!Array.isArray(assertions)) {
    return false;
  }
  return assertions.some((assertion) => {
    if (!assertion || typeof assertion !== 'object' || typeof assertion.type !== 'string') {
      return false;
    }
    let type: string = assertion.type;
    while (type.startsWith('not-')) {
      type = type.slice(4);
    }
    if (type === 'assert-set') {
      return 'assert' in assertion && hasExecutableHistoricalAssertionReference(assertion.assert);
    }
    if (type === 'is-json' || type === 'contains-json') {
      const value = 'value' in assertion ? assertion.value : undefined;
      const assertionConfig = Object.fromEntries(
        Object.entries(assertion).filter(([key]) => key !== 'value'),
      );
      return (
        hasExecutableHistoricalReference(assertionConfig) || hasExecutableHistoricalValue(value)
      );
    }
    return hasExecutableHistoricalReference(assertion);
  });
}

function hasExecutableHistoricalValue(value: unknown): boolean {
  if (typeof value === 'string') {
    return value.startsWith('file://') || value.startsWith('package:');
  }
  if (Array.isArray(value)) {
    return value.some(hasExecutableHistoricalValue);
  }
  return Boolean(
    value && typeof value === 'object' && Object.values(value).some(hasExecutableHistoricalValue),
  );
}

function assertSafeExtractedHistoricalTest(
  test: TestCase,
  currentPreparedVars?: NonNullable<TestCase['vars']>,
): void {
  const untrustedVars = Object.fromEntries(
    Object.entries(test.vars ?? {}).filter(
      ([key]) => !currentPreparedVars || !Object.hasOwn(currentPreparedVars, key),
    ),
  );
  if (
    test.assertScoringFunction !== undefined ||
    hasUnsafeHistoricalAssertion(test.assert) ||
    hasExecutableHistoricalAssertionReference(test.assert) ||
    hasExecutableHistoricalReference(test.options) ||
    hasExecutableHistoricalValue(untrustedVars)
  ) {
    throw new Error(
      'An extracted historical case contains executable or provider references. Declare the case in the current config before replaying it.',
    );
  }
}

function bindCurrentPreparedVars(
  test: TestCase,
  result: EvaluateResult | undefined,
  signatures: PreparedHistoricalCandidate[],
): NonNullable<TestCase['vars']> | undefined {
  const matches = signatures.filter(({ test: current }) =>
    Object.entries(current.vars ?? {}).every(
      ([key, value]) => deepEqual(test.vars?.[key], value) && deepEqual(result?.vars?.[key], value),
    ),
  );
  return matches.length > 0 &&
    matches.every(({ test: current }) => deepEqual(current.vars, matches[0].test.vars))
    ? matches[0].test.vars
    : undefined;
}

function intersectHistoricalSelectors<T>(
  columns: T[],
  stored: string[] | undefined,
  current: string[] | undefined,
  isAllowed: (column: T, refs: string[] | undefined) => boolean,
  refsForColumn: (column: T) => Array<string | undefined>,
): string[] | undefined {
  if (!Array.isArray(stored)) {
    return current;
  }
  if (!Array.isArray(current)) {
    return stored;
  }

  const allowed = columns.map((column) => isAllowed(column, stored) && isAllowed(column, current));
  const representsIntersection = (refs: string[]) =>
    columns.every((column, index) => isAllowed(column, refs) === allowed[index]);
  if (representsIntersection(stored)) {
    return stored;
  }
  if (representsIntersection(current)) {
    return current;
  }

  // A wildcard and a label/ID may overlap. Materialize only current columns that
  // both selectors allow, and verify that each ref cannot admit an excluded column.
  const refs: string[] = [];
  for (const [index, column] of columns.entries()) {
    if (!allowed[index] || isAllowed(column, refs)) {
      continue;
    }
    const safeRef = refsForColumn(column).find(
      (ref) =>
        ref &&
        columns.every(
          (candidate, candidateIndex) => allowed[candidateIndex] || !isAllowed(candidate, [ref]),
        ),
    );
    if (!safeRef) {
      throw new Error(
        'Could not safely preserve the current routing for an extracted historical case. Use distinct provider/prompt IDs or labels, or declare the case in the current config.',
      );
    }
    refs.push(safeRef);
  }
  if (!representsIntersection(refs)) {
    throw new Error(
      'Could not safely preserve the current routing for an extracted historical case. Use distinct provider/prompt IDs or labels, or declare the case in the current config.',
    );
  }
  return refs;
}

function historicalTargetIdentity(provider: TestCase['provider']) {
  if (!provider) {
    return undefined;
  }
  const id =
    typeof provider === 'string'
      ? provider
      : typeof provider.id === 'function'
        ? provider.id()
        : provider.id;
  if (typeof id !== 'string' || !id) {
    return undefined;
  }
  const label = typeof provider === 'object' ? provider.label : undefined;
  return { id, ...(typeof label === 'string' && label ? { label } : {}) };
}

function hasCurrentSingularOverride(
  source: PreparedHistoricalCandidate['source'],
  suite: TestSuite,
) {
  if (source.kind === 'top-level') {
    return suite.tests?.[source.testIndex]?.provider !== undefined;
  }
  const scenario = suite.scenarios?.[source.scenarioIndex];
  return scenario?.tests?.[source.testIndex]?.provider !== undefined;
}

function bindCurrentSyntheticTarget(
  result: EvaluateResult | undefined,
  candidates: PreparedHistoricalCandidate[],
  suite: TestSuite,
  currentVariantProvider?: TestCase['provider'],
): PreparedHistoricalCandidate | undefined {
  const singularSources = new Map(
    candidates
      .filter((candidate) => hasCurrentSingularOverride(candidate.source, suite))
      .map((candidate) => [JSON.stringify(candidate.source), candidate]),
  );
  if (singularSources.size === 0 && result?.testCase?.provider === undefined) {
    return undefined;
  }
  const matchesStored = (provider: TestCase['provider']) =>
    matchesCurrentSyntheticProvider(result, provider);
  const matching = [...singularSources.values()].filter((candidate) => {
    return matchesStored(candidate.test.provider);
  });
  const defaultProvider =
    typeof suite.defaultTest === 'object' ? suite.defaultTest.provider : undefined;
  const matchesVariant = matchesStored(currentVariantProvider);
  const matchesDefault = matchesStored(defaultProvider);
  if (matching.length === 0 && (matchesVariant || matchesDefault)) {
    return undefined;
  }
  if (matching.length !== 1 || matchesVariant || matchesDefault) {
    throw new Error(
      'Could not safely bind an extracted historical case to one current singular provider. Declare the generated case in the current config or use distinct source tests.',
    );
  }
  return matching[0];
}

function matchesCurrentSyntheticProvider(
  result: EvaluateResult | undefined,
  provider: TestCase['provider'],
): boolean {
  if (!isApiProvider(provider)) {
    return false;
  }
  const stored = historicalTargetIdentity(result?.testCase?.provider);
  const current = historicalTargetIdentity(provider);
  return Boolean(
    stored &&
      current &&
      stored.id === current.id &&
      (!stored.label || !current.label || stored.label === current.label),
  );
}

function createExactHistoricalSelector({
  filters,
  scenarioSourceIndices,
  initialScenarios,
  basePath,
}: {
  filters: FilterOptions;
  scenarioSourceIndices?: number[];
  initialScenarios?: Scenario[];
  basePath?: string;
}): NonNullable<InternalEvaluateOptions['exactHistoricalSelection']>['select'] {
  const originalIndexByScenario = new WeakMap<Scenario, number>();
  initialScenarios?.forEach((scenario, index) => {
    const sourceIndex = scenarioSourceIndices?.[index] ?? index;
    originalIndexByScenario.set(scenario, sourceIndex);
    if (Object.isExtensible(scenario)) {
      (scenario as ScenarioWithSourceIndex)[ORIGINAL_SCENARIO_SOURCE_INDEX] = sourceIndex;
    }
  });
  return async (candidates, suite, preparedSyntheticSignatures) => {
    const isCurrentProviderAllowed = createTestProviderFilter(suite.providers, true);
    const resultLoadCache = new Map<string, Promise<StoredResults | undefined>>();
    const topCandidates: PreparedHistoricalCandidate[] = [];
    const scenarioCandidates = new Map<string, PreparedHistoricalCandidate[]>();
    for (const candidate of candidates) {
      if (candidate.source.kind === 'top-level') {
        topCandidates.push(candidate);
      } else {
        const key = `${candidate.source.scenarioIndex}:${candidate.source.variantIndex}`;
        const group = scenarioCandidates.get(key) ?? [];
        group.push(candidate);
        scenarioCandidates.set(key, group);
      }
    }
    const groups: Array<{
      scenario: Scenario;
      candidates: PreparedHistoricalCandidate[];
      scenarioIndex: number;
      variantIndex: number;
      globalOffset: number;
    }> = [];
    let globalOffset = 0;
    for (const [scenarioIndex, scenario] of (suite.scenarios ?? []).entries()) {
      for (const [variantIndex, variant] of scenario.config.entries()) {
        const groupCandidates = scenarioCandidates.get(`${scenarioIndex}:${variantIndex}`) ?? [];
        groups.push({
          scenario: {
            ...scenario,
            config: [variant],
            tests: groupCandidates.map((candidate) => candidate.test),
          },
          candidates: groupCandidates,
          scenarioIndex,
          variantIndex,
          globalOffset: globalOffset++,
        });
      }
    }
    // The variant provider is one current target shared by its authored tests, not
    // one singular override per test. Resolve only that current provider once per
    // group before classifying generated historical rows.
    for (const group of groups) {
      const variant = group.scenario.config[0];
      if (variant.provider && !isApiProvider(variant.provider)) {
        const loaded = await readTest(
          { provider: variant.provider },
          basePath ?? suite.basePath,
          false,
          suite.env,
        );
        group.scenario.config[0] = { ...variant, provider: loaded.provider };
      }
    }
    const preparedSuite: TestSuite = {
      ...suite,
      tests: topCandidates.map((candidate) => candidate.test),
      scenarios: groups.map((group) => group.scenario),
    };
    const expansionContext = {
      basePath,
      varExpansionDisabled: getEnvBool('PROMPTFOO_DISABLE_VAR_EXPANSION'),
    };
    const syntheticVarsByGroup = new Map<string, Array<NonNullable<TestCase['vars']>>>();
    for (const signature of preparedSyntheticSignatures ?? []) {
      if (signature.source.kind !== 'scenario') {
        continue;
      }
      const key = `${signature.source.scenarioIndex}:${signature.source.variantIndex}`;
      const vars = syntheticVarsByGroup.get(key) ?? [];
      vars.push(signature.test.vars ?? {});
      syntheticVarsByGroup.set(key, vars);
    }
    const currentScenarioClassifiers = groups.map((group) =>
      createScenarioResultClassifier(preparedSuite, group.scenario, group.globalOffset, {
        ...expansionContext,
        ...(preparedSyntheticSignatures && group.candidates.length === 0
          ? {
              preparedSyntheticVars:
                syntheticVarsByGroup.get(`${group.scenarioIndex}:${group.variantIndex}`) ?? [],
            }
          : {}),
      }),
    );
    const ambiguousLegacyOriginCache = new WeakMap<
      EvaluateResult,
      Map<StoredResultProvenance | undefined, boolean>
    >();
    const warnedAmbiguousLegacyRows = new WeakSet<EvaluateResult>();
    let ambiguousLegacyRowCount = 0;
    const isAmbiguousLegacyOrigin = (
      result: EvaluateResult,
      provenance?: StoredResultProvenance,
    ) => {
      const cached = ambiguousLegacyOriginCache.get(result)?.get(provenance);
      if (cached !== undefined) {
        return cached;
      }
      const origin = result.metadata?.[PROMPTFOO_METADATA_KEY]?.evalOrigin;
      const conversationId = result.testCase?.metadata?.conversationId;
      if (
        origin === 'scenario' ||
        origin === 'top-level' ||
        provenance?.hasScenarios === false ||
        conversationId == null ||
        (typeof conversationId === 'string' && /^__scenario_\d+__$/.test(conversationId))
      ) {
        return false;
      }
      // Old custom IDs do not establish whether a row ran at top level or in a
      // scenario. If a current scenario also claims it, neither route is safe.
      const ambiguous = currentScenarioClassifiers.some((classifier) =>
        classifier.matchesAny(result, provenance),
      );
      if (ambiguous && !warnedAmbiguousLegacyRows.has(result)) {
        warnedAmbiguousLegacyRows.add(result);
        ambiguousLegacyRowCount++;
      }
      const byProvenance = ambiguousLegacyOriginCache.get(result) ?? new Map();
      byProvenance.set(provenance, ambiguous);
      ambiguousLegacyOriginCache.set(result, byProvenance);
      return ambiguous;
    };

    const selectGroup = async (
      groupCandidates: PreparedHistoricalCandidate[],
      groupSuite: TestSuite,
      resultContext: ResultMatchContext,
      groupFilters: FilterOptions,
      extractedSource: PreparedHistoricalCandidate['source'],
      currentSelectors: Pick<TestCase, 'providers' | 'prompts' | 'providerOutput'>,
      currentSyntheticProvider?: TestCase['provider'],
    ): Promise<PreparedHistoricalCandidate[]> => {
      const byTest = new Map(groupCandidates.map((candidate) => [candidate.test, candidate]));
      const originalByCopy = new WeakMap<object, PreparedHistoricalCandidate>();
      const resultByExtractedTest = new WeakMap<TestCase, EvaluateResult>();
      const defaultMetadata =
        typeof suite.defaultTest === 'object' ? suite.defaultTest.metadata : undefined;
      const metadataKeysByTest = new Map(
        groupCandidates.map((candidate) => [
          candidate.test,
          new Set([
            ...Object.keys(defaultMetadata ?? {}),
            ...Object.keys(candidate.test.metadata ?? {}),
          ]),
        ]),
      );
      const context: ResultMatchContext = {
        ...resultContext,
        resultLoadCache,
        includesResult: (result, provenance) =>
          !isAmbiguousLegacyOrigin(result, provenance) &&
          resultContext.includesResult(result, provenance),
        shouldExtractResult: (result) => {
          if (resultContext.shouldExtractResult?.(result) === false) {
            return false;
          }
          // A changed, non-deterministic current transform may no longer yield the saved
          // value. Do not turn that authored result into a new test with old transformed vars.
          if (
            groupCandidates.some(
              (candidate) =>
                (candidate.test.options?.transformVars ||
                  (typeof suite.defaultTest === 'object' &&
                    suite.defaultTest.options?.transformVars)) &&
                Object.keys(result.testCase?.metadata ?? {}).every((key) =>
                  metadataKeysByTest.get(candidate.test)?.has(key),
                ) &&
                resultContext.matchesTest(
                  result,
                  // This is only an authored-origin check. A changed target must
                  // not turn a stale transformed row into a providerless new test.
                  { ...candidate.test, vars: result.vars, provider: undefined },
                  candidate.test,
                ),
            )
          ) {
            return false;
          }
          const currentTarget = bindCurrentSyntheticTarget(
            result,
            groupCandidates,
            suite,
            currentSyntheticProvider,
          );
          if (
            !currentTarget &&
            currentSyntheticProvider &&
            !matchesCurrentSyntheticProvider(result, currentSyntheticProvider)
          ) {
            return false;
          }
          const providerAllowed = isStoredProviderAllowed(
            result,
            currentTarget?.test.providers ?? currentSelectors.providers,
            suite.providers,
          );
          const promptAllowed = isStoredPromptAllowed(
            result,
            currentTarget?.test.prompts ?? currentSelectors.prompts,
          );
          return providerAllowed && promptAllowed;
        },
        bindMatchedTest: (copy, authored) => {
          const candidate = byTest.get(authored);
          if (candidate) {
            originalByCopy.set(copy, candidate);
          }
          resultContext.bindMatchedTest?.(copy, authored);
        },
        authoredTestFor: (test) =>
          originalByCopy.get(test)?.test ?? resultContext.authoredTestFor?.(test),
        bindExtractedTest: (test, result) => {
          resultByExtractedTest.set(test, result);
          resultContext.bindExtractedTest?.(test, result);
        },
        extractedIdentityFor: (test) =>
          JSON.stringify(
            historicalTargetIdentity(resultByExtractedTest.get(test)?.testCase?.provider),
          ),
      };
      const selected = await filterTests(groupSuite, {
        ...groupFilters,
        resultMatchContext: context,
      });
      return selected.map((test) => {
        const original = byTest.get(test) ?? originalByCopy.get(test);
        if (original) {
          return { ...original, test };
        }
        // Extracted historical cases are already prepared; never execute a saved transform.
        const { transformVars: _historicalTransform, ...options } = test.options ?? {};
        const requiresCurrentPreparedVars =
          preparedSyntheticSignatures !== undefined &&
          groupCandidates.length === 0 &&
          extractedSource.kind === 'scenario';
        const currentPreparedVars =
          requiresCurrentPreparedVars && extractedSource.kind === 'scenario'
            ? bindCurrentPreparedVars(
                test,
                resultByExtractedTest.get(test),
                (preparedSyntheticSignatures ?? []).filter(
                  (signature) =>
                    signature.source.kind === 'scenario' &&
                    signature.source.scenarioIndex === extractedSource.scenarioIndex &&
                    signature.source.variantIndex === extractedSource.variantIndex,
                ),
              )
            : undefined;
        if (requiresCurrentPreparedVars && !currentPreparedVars) {
          throw new Error(
            'Could not safely bind an extracted historical case to the current prepared scenario variables.',
          );
        }
        const reboundTest = currentPreparedVars
          ? { ...test, vars: { ...test.vars, ...currentPreparedVars } }
          : test;
        assertSafeExtractedHistoricalTest({ ...reboundTest, options }, currentPreparedVars);
        const currentTarget = bindCurrentSyntheticTarget(
          resultByExtractedTest.get(test),
          groupCandidates,
          suite,
          currentSyntheticProvider,
        );
        if (
          !currentTarget &&
          currentSyntheticProvider &&
          !matchesCurrentSyntheticProvider(
            resultByExtractedTest.get(test),
            currentSyntheticProvider,
          )
        ) {
          throw new Error(
            'Could not safely bind an extracted historical case to the current scenario provider.',
          );
        }
        return {
          source: currentTarget?.source ?? extractedSource,
          test: {
            ...reboundTest,
            options,
            ...((currentTarget?.test.providerOutput ?? currentSelectors.providerOutput) !==
              undefined && {
              providerOutput: currentTarget?.test.providerOutput ?? currentSelectors.providerOutput,
            }),
            ...((currentTarget || currentSyntheticProvider) && {
              provider: currentTarget?.test.provider ?? currentSyntheticProvider,
            }),
            providers: intersectHistoricalSelectors(
              suite.providers,
              test.providers,
              currentTarget?.test.providers ?? currentSelectors.providers,
              isCurrentProviderAllowed,
              (provider) => [provider.label, provider.id()],
            ),
            prompts: intersectHistoricalSelectors(
              suite.prompts,
              test.prompts,
              currentTarget?.test.prompts ?? currentSelectors.prompts,
              isPromptAllowed,
              (prompt) => [prompt.id, prompt.label],
            ),
          },
        };
      });
    };

    const selectedTop = await selectGroup(
      topCandidates,
      { ...preparedSuite, tests: topCandidates.map((candidate) => candidate.test) },
      topLevelResultMatchContext(preparedSuite, expansionContext),
      { ...filters, range: suite.scenarios?.length ? undefined : filters.range },
      { kind: 'top-level', testIndex: -1 },
      typeof suite.defaultTest === 'object' ? suite.defaultTest : {},
    );
    const selectedScenarios: PreparedHistoricalCandidate[] = [];
    for (const [groupIndex, group] of groups.entries()) {
      const classifier = currentScenarioClassifiers[groupIndex];
      const seed = filters.sampleSeed;
      selectedScenarios.push(
        ...(await selectGroup(
          group.candidates,
          { ...group.scenario, providers: suite.providers, prompts: suite.prompts },
          classifier.forVariant(0),
          {
            ...filters,
            range: undefined,
            sampleSeed:
              seed === undefined
                ? undefined
                : deriveScenarioSampleSeed(
                    seed,
                    (suite.scenarios![group.scenarioIndex] as ScenarioWithSourceIndex)[
                      ORIGINAL_SCENARIO_SOURCE_INDEX
                    ] ??
                      originalIndexByScenario.get(suite.scenarios![group.scenarioIndex]) ??
                      scenarioSourceIndices?.[group.scenarioIndex] ??
                      group.scenarioIndex,
                  ),
            inheritedMetadata: {
              ...(typeof suite.defaultTest === 'object' ? suite.defaultTest.metadata : undefined),
              ...group.scenario.config[0].metadata,
            },
          },
          {
            kind: 'scenario',
            scenarioIndex: group.scenarioIndex,
            variantIndex: group.variantIndex,
            testIndex: -1,
          },
          {
            providerOutput:
              group.scenario.config[0].providerOutput ??
              (typeof suite.defaultTest === 'object'
                ? suite.defaultTest.providerOutput
                : undefined),
            providers:
              group.scenario.config[0].providers ??
              (typeof suite.defaultTest === 'object' ? suite.defaultTest.providers : undefined),
            prompts:
              group.scenario.config[0].prompts ??
              (typeof suite.defaultTest === 'object' ? suite.defaultTest.prompts : undefined),
          },
          group.scenario.config[0].provider,
        )),
      );
    }
    if (ambiguousLegacyRowCount > 0) {
      logger.warn(
        `[exact historical selection] Skipped ${ambiguousLegacyRowCount} legacy result row(s) with ambiguous top-level/scenario origin. Run a fresh evaluation to record their origin before replay.`,
      );
    }
    return [...selectedTop, ...selectedScenarios];
  };
}

function runtimeTagsForEval(
  cmdObj: Partial<CommandLineOptions & Command>,
  commandLineOptions: Record<string, any> | undefined,
): Record<string, string> | undefined {
  const tags = {
    ...(commandLineOptions?.tags || {}),
    ...(cmdObj.tags || {}),
  };

  return Object.keys(tags).length > 0 ? tags : undefined;
}

async function resolveReplayConfigs(
  evalRecord: Eval,
  action: 'resuming' | 'retrying errors for',
): Promise<Awaited<ReturnType<typeof resolveConfigs>>> {
  const providerFilterOptions = getPersistedProviderFilterOptions(
    evalRecord.runtimeOptions?.providerFilter,
  );
  const providerFilter = providerFilterOptions.filterProviders;

  // Validate the stored pattern up front so a regex failure is attributed to the filter,
  // while unrelated resolution errors (missing prompt files, provider load failures)
  // propagate unchanged with their original class and stack.
  const regexError = providerFilter ? getProviderFilterRegexError(providerFilter) : undefined;
  if (providerFilter && regexError) {
    throw new ConfigResolutionError(
      `Could not apply stored provider filter "${providerFilter}" while ${action} evaluation ${evalRecord.id}: ${regexError}. The evaluation was not changed.`,
    );
  }

  let replayConfig = evalRecord.config;
  if (replayConfig.tracing?.provider) {
    const renderedReplayConfig = renderConfigEnvTemplates(replayConfig);
    replayConfig = {
      ...replayConfig,
      ...(renderedReplayConfig.env && { env: renderedReplayConfig.env }),
      tracing: renderedReplayConfig.tracing,
    };
  }

  const configs = await resolveConfigs(providerFilterOptions, replayConfig);
  await restoreTestPattern(configs.testSuite, evalRecord.runtimeOptions?.filterPattern);
  // The original run filtered twice: raw configs in resolveConfigs, then instantiated
  // providers by live id()/label below in doEval. Replay both stages so the resumed
  // provider set matches the original even when an instantiated id or label diverges
  // from its raw config reference.
  configs.testSuite.providers = filterProviders(configs.testSuite.providers, providerFilter);
  return configs;
}

// Compatibility export for existing source consumers.
export { EvalRunError } from '../evaluator/errors';

function failEvalRun(
  message: string,
  isCliInvocation: boolean,
  options: { logForCli?: () => void; cliFallback?: Eval } = {},
): Eval {
  if (isCliInvocation) {
    (options.logForCli ?? (() => logger.error(chalk.red(message))))();
    process.exitCode = 1;
    // Preserve a real Eval (e.g. a just-completed run flagged for a follow-up
    // failure like watch-mode setup) so downstream summaries don't misreport.
    return options.cliFallback ?? new Eval({}, { persisted: false });
  }

  throw new EvalRunError(message);
}

function handleRecoverableWatchError(error: unknown): boolean {
  if (error instanceof ConfigResolutionError) {
    logConfigResolutionError(error);
    return true;
  }
  if (error instanceof EmailValidationError) {
    // Account helpers already render these user-facing failures.
    return true;
  }
  if (error instanceof EvalRunError || error instanceof PromptSuggestionsRejectedError) {
    logger.error(error.message);
    return true;
  }
  return false;
}

/**
 * Keep the CLI alive for as long as watch mode is watching.
 *
 * `main()` resolves as soon as the eval command's action handler returns, and its
 * `finally` then runs `shutdownGracefully()`, which closes the database and the HTTP
 * dispatcher and calls `process.exit()` 100ms later. Returning while a watcher is still
 * running therefore tore down everything a re-run needs and killed the process before
 * chokidar could report a single change. Long-running commands avoid this by not
 * resolving until they are done -- `startServer()` does exactly this -- so watch mode
 * does the same and settles only once the watcher is closed.
 *
 * Signal handlers are removed as soon as one fires, so a second Ctrl-C falls back to
 * Node's default behaviour and terminates immediately.
 */
function watchUntilTerminated(watcher: FSWatcher): Promise<void> {
  const signals = ['SIGINT', 'SIGTERM'] as const;
  return new Promise<void>((resolve) => {
    const onSignal = () => {
      for (const signal of signals) {
        process.removeListener(signal, onSignal);
      }
      logger.info('Stopping watch mode...');
      // Settle regardless: a watcher that fails to close must not wedge the CLI.
      watcher
        .close()
        .catch((error) =>
          logger.warn(
            `Error closing file watcher: ${error instanceof Error ? error.message : error}`,
          ),
        )
        .finally(resolve);
    };

    for (const signal of signals) {
      process.on(signal, onSignal);
    }
  });
}

/** How long a CLI eval waits for provider and tracing cleanup after SIGTERM before it ends. */
export const SIGTERM_CLEANUP_TIMEOUT_MS = 3_000;

async function cleanupOnSigterm(): Promise<void> {
  // Flush buffered spans first, then keep tracing open for calls that settle during the drain.
  await flushOtel();
  try {
    await providerRegistry.shutdownForProcess();
  } catch (error) {
    logger.debug('Provider cleanup failed during SIGTERM', { error });
  }
  await shutdownOtel();
}

/** CLI evals own process termination. Library hosts keep their own SIGTERM policy. */
export function terminateOnSigterm(): () => void {
  const onSigterm = async () => {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, SIGTERM_CLEANUP_TIMEOUT_MS);
    });
    try {
      await Promise.race([cleanupOnSigterm(), timeout]);
    } finally {
      clearTimeout(timer);
      process.removeAllListeners('SIGTERM');
      process.kill(process.pid, 'SIGTERM');
    }
  };
  process.once('SIGTERM', onSigterm);
  return () => process.removeListener('SIGTERM', onSigterm);
}

function resolveSuggestionOptions(
  cmdObj: Partial<CommandLineOptions & Command>,
  commandLineOptions: Record<string, any> | undefined,
  evaluateOptions: InternalEvaluateOptions,
): Pick<InternalEvaluateOptions, 'generateSuggestions' | 'suggestionsCount'> {
  const { suggestPrompts } = cmdObj as EvalCommandOptions;

  // --suggest-prompts is itself an enable signal — passing a count opts in even
  // if some other source explicitly set generateSuggestions=false.
  if (suggestPrompts !== undefined) {
    return { generateSuggestions: true, suggestionsCount: suggestPrompts };
  }

  const explicitGenerate =
    cmdObj.generateSuggestions ??
    commandLineOptions?.generateSuggestions ??
    evaluateOptions.generateSuggestions;

  if (explicitGenerate !== true) {
    // Return explicit false so Object.assign clears any truthy default already on options.
    return explicitGenerate === false ? { generateSuggestions: false } : {};
  }

  // Read cmdObj.suggestionsCount too: doEval is exported and non-Commander
  // callers may pass the canonical key directly instead of the suggestPrompts CLI alias.
  const suggestionsCount =
    cmdObj.suggestionsCount ??
    commandLineOptions?.suggestionsCount ??
    evaluateOptions.suggestionsCount;
  return suggestionsCount === undefined
    ? { generateSuggestions: true }
    : { generateSuggestions: true, suggestionsCount };
}

export function showRedteamProviderLabelMissingWarning(testSuite: TestSuite) {
  const hasProviderWithoutLabel = testSuite.providers.some((p) => !p.label);
  if (hasProviderWithoutLabel) {
    logger.warn(
      dedent`
      ${chalk.bold.yellow('Warning')}: Your target (provider) does not have a label specified.

      Labels are used to uniquely identify redteam targets. Please set a meaningful and unique label (e.g., 'helpdesk-search-agent') for your targets/providers in your redteam config.

      Provider ID will be used as a fallback if no label is specified.
      `,
    );
  }
}

export async function doEval(
  cmdObj: Partial<CommandLineOptions & Command>,
  defaultConfig: Partial<UnifiedConfig>,
  defaultConfigPath: string | undefined,
  evaluateOptions: InternalEvaluateOptions,
  useEnvironmentDelay = false,
): Promise<Eval> {
  const envFileOverrides = isCliEventSource(evaluateOptions) ? undefined : {};
  setupEnv(cmdObj.envPath, { processEnv: envFileOverrides });
  return cliState.withEnvFileOverrides(envFileOverrides, () =>
    doEvalWithEnv(
      cmdObj,
      defaultConfig,
      defaultConfigPath,
      evaluateOptions,
      envFileOverrides,
      useEnvironmentDelay,
    ),
  );
}

async function doEvalWithEnv(
  cmdObj: Partial<CommandLineOptions & Command>,
  defaultConfig: Partial<UnifiedConfig>,
  defaultConfigPath: string | undefined,
  evaluateOptions: InternalEvaluateOptions,
  envFileOverrides: EnvOverrides | undefined,
  useEnvironmentDelay: boolean,
): Promise<Eval> {
  const isCliInvocation = isCliEventSource(evaluateOptions);
  const inputCommand = cmdObj;
  const initialEnvFileOverrides = envFileOverrides && { ...envFileOverrides };

  const configArgs = Array.isArray(cmdObj.config)
    ? cmdObj.config
    : typeof cmdObj.config === 'string'
      ? [cmdObj.config]
      : [];
  const uuidConfigArgs = configArgs.filter((configArg) => isUuid(configArg));

  if (configArgs.length > 1 && uuidConfigArgs.length > 0) {
    throw new Error(
      'Cloud config UUID mode supports exactly one -c value. Use: promptfoo eval -c <cloud-config-uuid>',
    );
  }

  if (configArgs.length === 1 && uuidConfigArgs.length === 1) {
    const cloudConfigId = uuidConfigArgs[0];
    if (cmdObj.watch) {
      throw new Error(
        '--watch is not supported when using a cloud config UUID with -c. Use a local config file path for watch mode.',
      );
    }

    try {
      defaultConfig = await getEvalConfigFromCloud(cloudConfigId);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(
        `Failed to load cloud eval config "${cloudConfigId}". ${reason}. Cloud UUID inputs do not fall back to local file paths. Check authentication and that the UUID exists.`,
      );
    }

    cmdObj.config = undefined;
    defaultConfigPath = undefined;
  }

  // Set once watch mode starts watching; awaited before doEval returns so the CLI does
  // not shut down underneath the watcher.
  let watchTermination: Promise<void> | undefined;

  const runEvaluationWithEnv = async (
    runEnv: EnvOverrides,
    envFileOverrides: EnvOverrides | undefined,
    cmdObj: Partial<CommandLineOptions & Command>,
    defaultConfig: Partial<UnifiedConfig>,
    evaluateOptions: InternalEvaluateOptions,
    initialization?: boolean,
  ) => {
    const startTime = Date.now();
    let config: Partial<UnifiedConfig>;
    let testSuite: TestSuite;
    let _basePath: string | undefined;
    let commandLineOptions: Record<string, any> | undefined;
    let testSources: Awaited<ReturnType<typeof resolveConfigs>>['testSources'];
    let deferredScenarioSourceIndices: number[] | undefined;
    telemetry.record('command_used', {
      name: 'eval - started',
      watch: Boolean(cmdObj.watch),
      // Only set when redteam is enabled for sure, because we don't know if config is loaded yet
      ...(Boolean(defaultConfig.redteam) && { isRedteam: true }),
    });

    if (cmdObj.write) {
      await runDbMigrations();
    }

    // Reload default config - because it may have changed.
    if (defaultConfigPath) {
      const configDir = path.dirname(defaultConfigPath);
      const configName = path.basename(defaultConfigPath, path.extname(defaultConfigPath));
      const { defaultConfig: newDefaultConfig } = await loadDefaultConfig(configDir, configName);
      defaultConfig = newDefaultConfig;
    }

    if (cmdObj.config !== undefined) {
      // Normalize to an array up front (Commander's variadic --config already yields one) so
      // the directory resolution below — and the array operations on cmdObj.config later in
      // this function — stay safe regardless of the caller's input shape.
      const configPaths: string[] = Array.isArray(cmdObj.config) ? cmdObj.config : [cmdObj.config];
      // Rebuild the list in iteration order: combineConfigs() applies configs in array order
      // (later entries override earlier ones), so a directory entry must resolve in place
      // rather than be appended (e.g. `--config base.yaml dir/ override.yaml`).
      const resolvedConfigPaths: string[] = [];
      const configlessDirs: string[] = [];
      const noConfigHint = `Looked for promptfooconfig.{${DEFAULT_CONFIG_EXTENSIONS.join(',')}}. Run "${promptfooCommand('init')}" or pass --config path/to/promptfooconfig.yaml.`;
      for (const configPath of configPaths) {
        const configStats = await fs.stat(configPath).catch(() => undefined);
        if (!configStats?.isDirectory()) {
          resolvedConfigPaths.push(configPath);
          continue;
        }
        const { defaultConfig: dirConfig, defaultConfigPath: newConfigPath } =
          await loadDefaultConfig(configPath);
        if (newConfigPath) {
          resolvedConfigPaths.push(newConfigPath);
          defaultConfig = { ...defaultConfig, ...dirConfig };
        } else {
          // Drop the directory from the list: leaving it in would surface later as a
          // confusing "Unsupported configuration file format" error from readConfig().
          configlessDirs.push(configPath);
          logger.warn(`No configuration file found in directory: ${configPath}. ${noConfigHint}`);
        }
      }

      if (configlessDirs.length > 0 && resolvedConfigPaths.length === 0) {
        return failEvalRun(
          `No configuration file found in ${configlessDirs.join(', ')}. ${noConfigHint}`,
          isCliInvocation,
        );
      }
      cmdObj.config = resolvedConfigPaths;
      if (initialization) {
        inputCommand.config = resolvedConfigPaths;
      }
    }

    // Check for conflicting options
    const resumeRaw = (cmdObj as any).resume as string | boolean | undefined;
    const retryErrors = cmdObj.retryErrors;

    if (resumeRaw && retryErrors) {
      return failEvalRun(
        'Cannot use --resume and --retry-errors together. Please use one or the other.',
        isCliInvocation,
      );
    }

    const hasRuntimeTags = Boolean(cmdObj.tags && Object.keys(cmdObj.tags).length > 0);
    if (resumeRaw && hasRuntimeTags) {
      return failEvalRun(
        'Cannot use --tag with --resume. Resumed evaluations keep their original tags.',
        isCliInvocation,
      );
    }
    if (retryErrors && hasRuntimeTags) {
      return failEvalRun(
        'Cannot use --tag with --retry-errors. Retried evaluations keep their original tags.',
        isCliInvocation,
      );
    }

    // If resuming, load config from existing eval and avoid CLI filters that could change indices
    let resumeEval: Eval | undefined;
    let retryErrorResultIds: string[] | undefined;
    const resumeId =
      resumeRaw === true || resumeRaw === undefined ? 'latest' : (resumeRaw as string);
    if (resumeRaw) {
      // Check if --no-write is set with --resume
      if (cmdObj.write === false) {
        return failEvalRun(
          'Cannot use --resume with --no-write. Resume functionality requires database persistence.',
          isCliInvocation,
        );
      }
      resumeEval = resumeId === 'latest' ? await Eval.latest() : await Eval.findById(resumeId);
      if (!resumeEval) {
        const message = `Could not find evaluation to resume: ${resumeId}`;
        return failEvalRun(message, isCliInvocation, {
          logForCli: () => logger.error(message),
        });
      }
      if (
        resumeEval.runtimeOptions?.exactHistoricalReplayRequired &&
        resumeEval.runtimeOptions.exactHistoricalReplay === undefined
      ) {
        return failEvalRun(
          'This evaluation requires a prepared exact historical replay plan that was not saved. Start a fresh evaluation.',
          isCliInvocation,
        );
      }
      if (resumeEval.runtimeOptions?.exactHistoricalReplay !== undefined) {
        validateExactHistoricalReplayPlan(resumeEval.runtimeOptions.exactHistoricalReplay);
      }
      logger.info(chalk.cyan(`Resuming evaluation ${resumeEval.id}...`));
      // Use the saved config as our base to ensure identical test ordering
      ({
        config,
        testSuite,
        basePath: _basePath,
        commandLineOptions,
      } = await resolveReplayConfigs(resumeEval, 'resuming'));
    } else if (retryErrors) {
      // Check if --no-write is set with --retry-errors
      if (cmdObj.write === false) {
        return failEvalRun(
          'Cannot use --retry-errors with --no-write. Retry functionality requires database persistence.',
          isCliInvocation,
        );
      }

      logger.info('🔄 Retrying ERROR results from latest evaluation...');

      // Find the latest evaluation
      const latestEval = await Eval.latest();
      if (!latestEval) {
        const message = 'No previous evaluation found to retry errors from';
        return failEvalRun(message, isCliInvocation, {
          logForCli: () => logger.error(message),
        });
      }
      if (
        latestEval.runtimeOptions?.exactHistoricalReplayRequired &&
        latestEval.runtimeOptions.exactHistoricalReplay === undefined
      ) {
        return failEvalRun(
          'This evaluation requires a prepared exact historical replay plan that was not saved. Start a fresh evaluation.',
          isCliInvocation,
        );
      }
      if (latestEval.runtimeOptions?.exactHistoricalReplay !== undefined) {
        validateExactHistoricalReplayPlan(latestEval.runtimeOptions.exactHistoricalReplay);
      }

      // Get all ERROR result IDs - capture BEFORE retry so we know what to delete on success
      retryErrorResultIds = await getErrorResultIds(latestEval.id);
      if (retryErrorResultIds.length === 0) {
        logger.info('✅ No ERROR results found in the latest evaluation');
        return latestEval;
      }

      logger.info(`Found ${retryErrorResultIds.length} ERROR results to retry`);

      // Keep each old error until its replacement is saved.
      logger.info(
        `🔄 Running evaluation with resume mode to retry ${retryErrorResultIds.length} test cases...`,
      );

      // Set up for resume mode
      resumeEval = latestEval;

      // Use the saved config as our base to ensure identical test ordering
      ({
        config,
        testSuite,
        basePath: _basePath,
        commandLineOptions,
      } = await resolveReplayConfigs(resumeEval, 'retrying errors for'));
    } else {
      ({
        config,
        testSuite,
        basePath: _basePath,
        commandLineOptions,
        testSources,
        deferredScenarioSourceIndices,
      } = await resolveConfigs(cmdObj, defaultConfig));
    }

    // Clean up the providers this run loaded once no evaluation is using them.
    await providerRegistry.cleanupWhenIdle(testSuite.providers, evaluateOptions.abortSignal);
    if (!resumeEval && isCliInvocation && cmdObj.write === undefined) {
      cmdObj.write = commandLineOptions?.write ?? true;
      if (cmdObj.write) {
        await runDbMigrations();
      }
    }
    // Fill the active scope in place; replacing runEnv would leave it empty.
    Object.assign(runEnv, testSuite.env);
    cliState.basePath = _basePath;
    if (commandLineOptions?.safeMode) {
      cliState.safeMode = true;
    }

    const describeReplayAction = (isRetryErrors: boolean | undefined) =>
      isRetryErrors ? 'retrying errors for' : 'resuming';

    const persistedProviderFilterOptions = resumeEval
      ? getPersistedProviderFilterOptions(resumeEval.runtimeOptions?.providerFilter)
      : {};
    const persistedProviderFilter = persistedProviderFilterOptions.filterProviders;
    const cliProviderFilter = cmdObj.filterProviders || cmdObj.filterTargets;
    if (resumeEval && cliProviderFilter && cliProviderFilter !== persistedProviderFilter) {
      logger.warn(
        `Ignoring --filter-providers/--filter-targets "${cliProviderFilter}": ${describeReplayAction(retryErrors)} evaluation ${resumeEval.id} with stored provider filter ${persistedProviderFilter ? `"${persistedProviderFilter}"` : '(none)'} to preserve test indices.`,
      );
    }
    if (resumeEval && persistedProviderFilter && testSuite.providers.length === 0) {
      return failEvalRun(
        `Stored provider filter "${persistedProviderFilter}" matched no providers while ${describeReplayAction(retryErrors)} evaluation ${resumeEval.id}. The evaluation was not changed.`,
        isCliInvocation,
      );
    }

    // Phase 2: Load environment from config files if not already set via CLI
    if ((!cmdObj.envPath || cmdObj.envPath.length === 0) && commandLineOptions?.envPath) {
      logger.debug(`Loading additional environment from config: ${commandLineOptions.envPath}`);
      setupEnv(commandLineOptions.envPath, { processEnv: envFileOverrides });
    }

    warnIfRedteamConfigHasNoTests(config, testSuite);

    // TODO(faizan): Crazy condition to see when we run the example redteam config.
    // Remove this once we have a better way to track this.
    if (
      config.redteam &&
      Array.isArray(config.providers) &&
      config.providers.length > 0 &&
      typeof config.providers[0] === 'object' &&
      config.providers[0].id === 'http'
    ) {
      const maybeUrl: unknown = (config.providers[0] as any)?.config?.url;
      if (typeof maybeUrl === 'string' && maybeUrl.includes('promptfoo.app')) {
        telemetry.record('feature_used', {
          feature: 'redteam_run_with_example',
        });
      }
    }

    // Ensure evaluateOptions from the config file are applied. Pin eventSource
    // to the caller's value — a config file must not be able to flip a library
    // run into CLI semantics (process.exitCode mutation, SIGINT handlers).
    if (config.evaluateOptions) {
      evaluateOptions = {
        ...evaluateOptions,
        ...config.evaluateOptions,
        eventSource: evaluateOptions.eventSource,
        generationEventId: evaluateOptions.generationEventId,
        generationTokenUsage: evaluateOptions.generationTokenUsage,
      };
    }

    // Resume and error retries must preserve the original expansion and cache settings.
    let repeat: number;
    let cache: boolean | undefined;
    let maxConcurrency: number;
    let delay: number;
    if (resumeEval) {
      const persisted = (resumeEval?.runtimeOptions ||
        config.evaluateOptions ||
        {}) as InternalEvaluateOptions;
      repeat =
        Number.isSafeInteger(persisted.repeat || 0) && (persisted.repeat as number) > 0
          ? (persisted.repeat as number)
          : 1;
      cache = persisted.cache ?? true;
      maxConcurrency = (persisted.maxConcurrency as number | undefined) ?? DEFAULT_MAX_CONCURRENCY;
      delay = (persisted.delay as number | undefined) ?? 0;
    } else {
      // Misc settings with proper CLI vs config priority
      // CLI values explicitly provided by user should override config, but defaults should not
      const iterations =
        cmdObj.repeat ?? commandLineOptions?.repeat ?? evaluateOptions.repeat ?? Number.NaN;
      repeat = Number.isSafeInteger(iterations) && iterations > 0 ? iterations : 1;
      cache = cmdObj.cache ?? commandLineOptions?.cache ?? evaluateOptions.cache ?? true;
      maxConcurrency =
        cmdObj.maxConcurrency ??
        commandLineOptions?.maxConcurrency ??
        evaluateOptions.maxConcurrency ??
        DEFAULT_MAX_CONCURRENCY;
      // Read the CLI default after the selected config and env files are in scope.
      delay =
        cmdObj.delay ??
        commandLineOptions?.delay ??
        evaluateOptions.delay ??
        (useEnvironmentDelay ? getEnvInt('PROMPTFOO_DELAY_MS', 0) : 0);
    }

    if (cache === false) {
      logger.info('Cache is disabled.');
      disableCache();
    }

    // Propagate maxConcurrency to cliState for providers (e.g., Python worker pool)
    // Check if maxConcurrency was explicitly set (not using DEFAULT_MAX_CONCURRENCY)
    // For resume mode, include persisted value as "explicit", with fallback to config when
    // runtimeOptions are missing (e.g., older evals that didn't persist runtimeOptions)
    const explicitMaxConcurrency = resumeEval
      ? ((resumeEval?.runtimeOptions as InternalEvaluateOptions | undefined)?.maxConcurrency ??
        cmdObj.maxConcurrency ??
        commandLineOptions?.maxConcurrency ??
        evaluateOptions.maxConcurrency)
      : (cmdObj.maxConcurrency ??
        commandLineOptions?.maxConcurrency ??
        evaluateOptions.maxConcurrency);

    if (delay > 0) {
      maxConcurrency = 1;
      // Also limit Python workers to 1 when delay is set (no point having more workers than concurrency)
      cliState.maxConcurrency = 1;
      logger.info(
        `Running at concurrency=1 because ${delay}ms delay was requested between API calls`,
      );
    } else if (explicitMaxConcurrency !== undefined) {
      cliState.maxConcurrency = explicitMaxConcurrency;
    }

    const hasScenarios = Boolean(testSuite.scenarios?.length);
    const canSynthesizeImplicitDefaultTest = testSuite.scenarios === undefined;
    const explicitTestCountBeforeFiltering = testSuite.tests?.length;
    const resumeRuntimeOptions = resumeEval?.runtimeOptions as InternalEvaluateOptions | undefined;
    const persistedFilterRange =
      typeof resumeRuntimeOptions?.filterRange === 'string'
        ? resumeRuntimeOptions.filterRange
        : undefined;
    const resumeConfigFilterRange = commandLineOptions?.filterRange ?? evaluateOptions.filterRange;
    const resumeFilterRange = persistedFilterRange ?? resumeConfigFilterRange;
    if (resumeEval && cmdObj.filterRange && cmdObj.filterRange !== resumeFilterRange) {
      logger.warn(
        `Ignoring --filter-range ${cmdObj.filterRange}: resuming ${resumeEval.id} with stored range ${resumeFilterRange ?? '(none)'} to preserve test indices.`,
      );
    }
    const filterRange = resumeEval
      ? resumeFilterRange
      : (cmdObj.filterRange ?? commandLineOptions?.filterRange ?? evaluateOptions.filterRange);
    const filterFirstN = cmdObj.filterFirstN ?? commandLineOptions?.filterFirstN;
    const filterSample = cmdObj.filterSample ?? commandLineOptions?.filterSample;
    const filterSampleSeed = cmdObj.filterSampleSeed ?? commandLineOptions?.filterSampleSeed;
    const filterMetadataExact =
      cmdObj.filterMetadataExact ?? commandLineOptions?.filterMetadataExact;
    const deferExactHistoricalSelection =
      !resumeEval &&
      filterMetadataExact !== undefined &&
      Boolean(cmdObj.filterFailing || cmdObj.filterFailingOnly || cmdObj.filterErrorsOnly);
    const hasActiveTestFilter =
      filterRange !== undefined ||
      cmdObj.filterFailing !== undefined ||
      cmdObj.filterFailingOnly !== undefined ||
      cmdObj.filterErrorsOnly !== undefined ||
      filterFirstN !== undefined ||
      cmdObj.filterMetadata !== undefined ||
      filterMetadataExact !== undefined ||
      cmdObj.filterPattern !== undefined ||
      filterSample !== undefined;
    const shouldApplyFiltersToImplicitDefaultTest =
      hasActiveTestFilter && canSynthesizeImplicitDefaultTest && !testSuite.tests?.length;
    const sourceTests = testSuite.tests ?? [];
    const sourceConfigs = Array.isArray(config.tests) ? config.tests : [];

    // Apply filtering only when not resuming, to preserve test indices
    if (!resumeEval) {
      if (shouldApplyFiltersToImplicitDefaultTest) {
        const defaultMetadata =
          typeof testSuite.defaultTest === 'object' ? testSuite.defaultTest?.metadata : undefined;
        testSuite.tests = defaultMetadata ? [{ metadata: defaultMetadata }] : [{}];
      }
      const filterOptions: FilterOptions = {
        failing: deferExactHistoricalSelection ? undefined : cmdObj.filterFailing,
        failingOnly: deferExactHistoricalSelection ? undefined : cmdObj.filterFailingOnly,
        errorsOnly: deferExactHistoricalSelection ? undefined : cmdObj.filterErrorsOnly,
        firstN: deferExactHistoricalSelection ? undefined : filterFirstN,
        metadata: cmdObj.filterMetadata,
        metadataExact: filterMetadataExact,
        inheritedMetadata:
          typeof testSuite.defaultTest === 'object' ? testSuite.defaultTest.metadata : undefined,
        pattern: deferExactHistoricalSelection ? undefined : cmdObj.filterPattern,
        range: hasScenarios || deferExactHistoricalSelection ? undefined : filterRange,
        sample: deferExactHistoricalSelection ? undefined : filterSample,
        sampleSeed: filterSampleSeed,
        resultMatchContext:
          !deferExactHistoricalSelection &&
          filterMetadataExact !== undefined &&
          (cmdObj.filterFailing || cmdObj.filterFailingOnly || cmdObj.filterErrorsOnly)
            ? topLevelResultMatchContext(testSuite, {
                basePath: cliState.basePath,
                varExpansionDisabled: getEnvBool('PROMPTFOO_DISABLE_VAR_EXPANSION'),
              })
            : undefined,
      };
      testSuite.tests = await filterTests(testSuite, filterOptions);
      const shouldSuppressImplicitDefaultTest =
        testSuite.tests.length === 0 &&
        ((explicitTestCountBeforeFiltering ?? 0) > 0 || shouldApplyFiltersToImplicitDefaultTest);
      if (!hasScenarios && shouldSuppressImplicitDefaultTest) {
        testSuite.scenarios = [];
      }
    }

    if (
      !neverGenerateRemote() &&
      config.redteam &&
      config.redteam.plugins &&
      config.redteam.plugins.length > 0 &&
      testSuite.tests &&
      testSuite.tests.length > 0
    ) {
      let hasValidEmail = false;
      while (!hasValidEmail) {
        const { emailNeedsValidation } = await promptForEmailUnverified();
        const res = await checkEmailStatusAndMaybeExit({ validate: emailNeedsValidation });
        hasValidEmail = res === EMAIL_OK_STATUS;
      }
    }

    if (!resumeEval) {
      testSuite.providers = filterProviders(
        testSuite.providers,
        cmdObj.filterProviders || cmdObj.filterTargets,
      );
    }

    // Check for missing API keys after provider filtering
    const missingApiKeys = checkProviderApiKeys(testSuite.providers, { useDescriptions: true });

    if (missingApiKeys.size > 0) {
      const missingKeysMessage = `Missing required API keys: ${Array.from(missingApiKeys.entries())
        .map(([envVar, providerDescriptions]) => `${envVar} (${providerDescriptions.join(', ')})`)
        .join('; ')}`;
      return failEvalRun(missingKeysMessage, isCliInvocation, {
        logForCli: () => {
          for (const [envVar, providerDescriptions] of missingApiKeys) {
            logger.error(chalk.red(`  ✗ Missing ${envVar} (${providerDescriptions.join(', ')})`));
          }
          logger.error('');
          logger.error(`To fix, set the environment variable or use ${chalk.bold('--env-file')}:`);
          for (const envVar of missingApiKeys.keys()) {
            logger.error(`    export ${envVar}=your-api-key-here`);
          }
          logger.error('');
        },
      });
    }

    await checkCloudPermissions(config as UnifiedConfig);

    const providerFilter = resumeEval ? persistedProviderFilter : cliProviderFilter;

    // Strip orchestration keys from config-supplied options. Only the normalized
    // provider filter is persisted; saved-column restoration is set at the call site.
    const {
      providerFilter: _ignoredProviderFilter,
      restorePromptColumns: _ignoredRestorePromptColumns,
      ...safeEvaluateOptions
    } = evaluateOptions as InternalEvaluateOptions & { providerFilter?: unknown };
    const options: InternalEvaluateOptions = {
      ...safeEvaluateOptions,
      showProgressBar:
        getLogLevel() === 'debug'
          ? false
          : cmdObj.progressBar === undefined
            ? evaluateOptions.showProgressBar === undefined
              ? true
              : evaluateOptions.showProgressBar
            : cmdObj.progressBar !== false,
      repeat,
      delay: !Number.isNaN(delay) && delay > 0 ? delay : undefined,
      filterRange,
      maxConcurrency,
      cache,
    };

    if (!resumeEval && cmdObj.grader) {
      if (typeof testSuite.defaultTest === 'string') {
        testSuite.defaultTest = {};
      }
      testSuite.defaultTest = testSuite.defaultTest || {};
      testSuite.defaultTest.options = testSuite.defaultTest.options || {};
      testSuite.defaultTest.options.provider = cmdObj.grader;
      // Also update cliState.config so redteam providers can access the grader
      if (cliState.config) {
        // Normalize string shorthand to object
        if (typeof cliState.config.defaultTest === 'string') {
          cliState.config.defaultTest = {};
        }
        cliState.config.defaultTest = cliState.config.defaultTest || {};
        cliState.config.defaultTest.options = cliState.config.defaultTest.options || {};
        cliState.config.defaultTest.options.provider = testSuite.defaultTest.options.provider;
      }
    }
    if (!resumeEval && cmdObj.var) {
      if (typeof testSuite.defaultTest === 'string') {
        testSuite.defaultTest = {};
      }
      testSuite.defaultTest = testSuite.defaultTest || {};
      testSuite.defaultTest.vars = { ...testSuite.defaultTest.vars, ...cmdObj.var };

      // Resume resolves the test suite again from the saved config.
      const savedDefaultTest =
        typeof config.defaultTest === 'object' ? config.defaultTest : undefined;
      config.defaultTest = {
        ...savedDefaultTest,
        vars: { ...savedDefaultTest?.vars, ...cmdObj.var },
      };
    }
    const runtimeTags = resumeEval ? undefined : runtimeTagsForEval(cmdObj, commandLineOptions);
    if (runtimeTags) {
      // config.tags is the persisted sink (Eval.create reads it); cliState.config
      // is the same object reference, and nothing reads testSuite.tags.
      config.tags = { ...(config.tags || {}), ...runtimeTags };
    }
    if (!resumeEval) {
      Object.assign(options, resolveSuggestionOptions(cmdObj, commandLineOptions, options));
    }

    const testSuiteSchema = TestSuiteSchema.safeParse(testSuite);
    if (!testSuiteSchema.success) {
      logger.warn(
        chalk.yellow(dedent`
      TestSuite Schema Validation Error:

        ${z.prettifyError(testSuiteSchema.error)}

      Please review your promptfooconfig.yaml configuration.`),
      );
    }

    const { exactHistoricalSelection: _ephemeralHistoricalSelection, ...persistableOptions } =
      options;
    const runtimeOptions: EvalRuntimeOptions = {
      ...persistableOptions,
      ...(providerFilter ? { providerFilter } : {}),
      ...(deferExactHistoricalSelection && cmdObj.write
        ? { exactHistoricalReplayRequired: true }
        : {}),
      ...(filterMetadataExact !== undefined && !hasScenarios ? { filterRange: undefined } : {}),
      providerSelectorMode: 'runtime-first',
      ...(filterMetadataExact === undefined
        ? { filterFirstN, filterPattern: cmdObj.filterPattern || undefined }
        : {}),
    };

    if (!resumeEval && config.metadata && 'generationAccounting' in config.metadata) {
      const { generationAccounting: _staleGenerationAccounting, ...metadata } = config.metadata;
      config = { ...config, metadata };
    }

    if (!resumeEval && evaluateOptions.generationTokenUsage) {
      config = {
        ...config,
        metadata: {
          ...(config.metadata ?? {}),
          generationAccounting: {
            id: evaluateOptions.generationEventId,
            tokenUsage: evaluateOptions.generationTokenUsage,
          },
        },
      };
    }

    // Create or load eval record
    const author = getAuthor();
    const sourceIndexByTest = new Map<(typeof sourceTests)[number], number>();
    if (!resumeEval && filterMetadataExact !== undefined) {
      for (const [index, test] of sourceTests.entries()) {
        if (!sourceIndexByTest.has(test)) {
          sourceIndexByTest.set(test, index);
        }
      }
    }
    const savedConfig =
      !resumeEval && filterMetadataExact !== undefined
        ? {
            ...config,
            tests: (testSuite.tests ?? []).map((test) => {
              let sourceIndex = sourceIndexByTest.get(test) ?? -1;
              if (sourceIndex < 0) {
                const copiedSourceIndices = sourceTests.flatMap((source, index) =>
                  Object.keys(source).filter((key) => key !== 'vars').length ===
                    Object.keys(test).filter((key) => key !== 'vars').length &&
                  Object.entries(source).every(
                    ([key, value]) =>
                      key === 'vars' || Object.is((test as Record<string, unknown>)[key], value),
                  ) &&
                  Object.entries(source.vars ?? {}).every(
                    ([key, value]) => test.vars?.[key] === value,
                  )
                    ? [index]
                    : [],
                );
                sourceIndex = copiedSourceIndices.length === 1 ? copiedSourceIndices[0] : -1;
              }
              const sourceConfig = sourceConfigs[sourceIndex];
              return sourceConfig && typeof sourceConfig === 'object'
                ? { ...sourceConfig, vars: test.vars }
                : mapTestProviderRefs(test, toSerializableProviderRef);
            }),
            ...(testSuite.scenarios?.length === 0 ? { scenarios: [] } : {}),
            commandLineOptions: {
              ...config.commandLineOptions,
              filterMetadataExact: undefined,
              filterSample: undefined,
              filterSampleSeed: undefined,
              ...(hasScenarios ? {} : { filterRange: undefined }),
            },
            ...(!hasScenarios && config.evaluateOptions
              ? { evaluateOptions: { ...config.evaluateOptions, filterRange: undefined } }
              : {}),
          }
        : config;
    const evalRecord = resumeEval
      ? resumeEval
      : cmdObj.write
        ? await Eval.create(savedConfig, testSuite.prompts, { author, runtimeOptions })
        : new Eval(savedConfig, { author, runtimeOptions });

    // Graceful pause support via Ctrl+C (only when writing to database)
    const abortController = new AbortController();

    let paused = false;
    let sigintHandler: NodeJS.SignalsListener | undefined;
    let forceExitTimeout: NodeJS.Timeout | undefined;

    const cleanupHandler = () => {
      if (sigintHandler) {
        process.removeListener('SIGINT', sigintHandler);
        sigintHandler = undefined;
      }
      if (forceExitTimeout) {
        clearTimeout(forceExitTimeout);
        forceExitTimeout = undefined;
      }
    };

    // Pause/resume SIGINT behavior is CLI policy. Reusable callers should own cancellation.
    if (isCliInvocation && cmdObj.write !== false) {
      sigintHandler = () => {
        // Atomic check-and-set to handle rapid successive SIGINTs safely
        const wasPaused = paused;
        paused = true;

        if (wasPaused) {
          // Second Ctrl+C: immediate force exit
          // Clear the timeout to avoid resource leak
          if (forceExitTimeout) {
            clearTimeout(forceExitTimeout);
            forceExitTimeout = undefined;
          }
          // Skip closeDbIfOpen() - it could block on WAL checkpoint, defeating the escape hatch
          // Database will recover on next run via WAL replay
          logger.warn('Force exiting...');
          process.exit(130);
        }

        logger.info(chalk.yellow('Pausing evaluation... Press Ctrl+C again to force exit.'));
        abortController.abort();

        // Set a timeout for force exit if evaluate() hangs after abort signal
        // Note: This covers the evaluation phase only. Shutdown (telemetry/logger)
        // is covered by main.ts signal handling.
        forceExitTimeout = setTimeout(() => {
          // Skip closeDbIfOpen() - could block, defeating the timeout
          logger.warn('Evaluation shutdown timed out, force exiting...');
          process.exit(130);
        }, 10000).unref();
      };

      // Use process.on instead of process.once to handle second Ctrl+C
      process.on('SIGINT', sigintHandler);
    }

    // Run the evaluation!!!!!!
    let ret;
    if (resumeEval) {
      cliState.resume = true;
      cliState.retryMode = Boolean(retryErrorResultIds);
      cliState._retryErrorResultIds = retryErrorResultIds;
    }
    try {
      if (resumeRaw && !evalRecord.useOldResults()) {
        // Older evals lack this counter. Recover it without recalculating other metrics.
        const missingCacheCounts = evalRecord.prompts.map(({ metrics }) =>
          metrics && metrics.testCacheHitCount === undefined ? { metrics, count: 0 } : undefined,
        );
        if (missingCacheCounts.some(Boolean)) {
          for await (const batch of evalRecord.fetchResultsBatched()) {
            for (const result of batch) {
              const pending = missingCacheCounts[result.promptIdx];
              if (pending && result.response?.cached) {
                pending.count++;
              }
            }
          }
          // Publish only after every batch succeeds; a failed read must not leave partial counts.
          for (const pending of missingCacheCounts) {
            if (pending) {
              pending.metrics.testCacheHitCount = pending.count;
            }
          }
        }
      }

      ret = await evaluate(testSuite, evalRecord, {
        ...options,
        ...(deferExactHistoricalSelection && {
          exactHistoricalSelection: {
            writeEnabled: cmdObj.write !== false,
            eligible: async (candidates: PreparedHistoricalCandidate[], suite: TestSuite) => {
              const eligible = await filterTests(
                { ...suite, tests: candidates.map((candidate) => candidate.test) },
                {
                  metadata: cmdObj.filterMetadata,
                  metadataExact: filterMetadataExact,
                  inheritedMetadata:
                    typeof suite.defaultTest === 'object' ? suite.defaultTest.metadata : undefined,
                },
              );
              const selected = new Set(eligible);
              return candidates.filter((candidate) => selected.has(candidate.test));
            },
            select: createExactHistoricalSelector({
              filters: {
                failing: cmdObj.filterFailing,
                failingOnly: cmdObj.filterFailingOnly,
                errorsOnly: cmdObj.filterErrorsOnly,
                metadata: cmdObj.filterMetadata,
                metadataExact: filterMetadataExact,
                inheritedMetadata:
                  typeof testSuite.defaultTest === 'object'
                    ? testSuite.defaultTest.metadata
                    : undefined,
                pattern: cmdObj.filterPattern,
                range: filterRange,
                firstN: filterFirstN,
                sample: filterSample,
                sampleSeed: filterSampleSeed,
              },
              scenarioSourceIndices: deferredScenarioSourceIndices,
              initialScenarios: testSuite.scenarios,
              basePath: cliState.basePath,
            }),
          },
        }),
        restorePromptColumns: Boolean(resumeEval),
        filterRange:
          hasScenarios || resumeEval || deferExactHistoricalSelection ? filterRange : undefined,
        abortSignal: evaluateOptions.abortSignal,
        pauseSignal: isCliInvocation && cmdObj.write !== false ? abortController.signal : undefined,
        isRedteam: Boolean(config.redteam),
      });

      // Paused retries still need their original error rows.
      if (retryErrors && cliState._retryErrorResultIds && !paused) {
        try {
          await deleteErrorResults(cliState._retryErrorResultIds, ret);
          await recalculatePromptMetrics(ret);
        } catch (cleanupError) {
          logger.warn('Could not finish retry cleanup', { error: cleanupError });
        }
      }
    } finally {
      cleanupHandler(); // Always cleanup, even if evaluate() throws
      if (resumeEval) {
        delete cliState._retryErrorResultIds;
        cliState.retryMode = false;
        cliState.resume = false;
      }
    }

    // If paused, print minimal guidance and skip the rest of the reporting
    if (paused && cmdObj.write !== false) {
      printBorder();
      logger.info(`${chalk.yellow('⏸')} Evaluation paused. ID: ${chalk.cyan(evalRecord.id)}`);
      logger.info(`» Resume with: ${chalk.green.bold('promptfoo eval --resume ' + evalRecord.id)}`);
      printBorder();
      return ret;
    }

    // Persisted evals can reload results later. No-write evals only have the
    // in-memory results left for table and output rendering.
    if (evalRecord.persisted) {
      evalRecord.clearResults();
    }

    // Determine sharing using shared utility (DRY - same logic as retry command)
    const wantsToShare = shouldShareResults({
      cliShare: cmdObj.share,
      cliNoShare: cmdObj.noShare,
      configShare: commandLineOptions?.share,
      configSharing: config.sharing,
    });
    const hasExplicitDisable =
      cmdObj.share === false || cmdObj.noShare === true || getEnvBool('PROMPTFOO_DISABLE_SHARING');

    const canShareEval = isSharingEnabled(evalRecord);

    logger.debug(`Wants to share: ${wantsToShare}`);
    logger.debug(`Can share eval: ${canShareEval}`);

    // Start sharing in background (don't await yet) - this allows us to show results immediately
    const willShare = wantsToShare && canShareEval;
    let sharePromise: Promise<string | null> | null = null;
    if (willShare) {
      // Start the share operation in background with silent mode (no progress bar)
      sharePromise = createShareableUrl(evalRecord, { silent: true });
    }

    const { successes, failures, errors, cacheHits, tokenUsage } = evalRecord.getStats();
    const totalTests = successes + failures + errors;
    const passRate = (successes / totalTests) * 100;

    // Output results table immediately (before share completes)
    if (cmdObj.table && getLogLevel() !== 'debug' && totalTests < 500) {
      const table = await evalRecord.getTable();
      // Output CLI table
      const outputTable = generateTable(
        table,
        cmdObj.tableCellMaxLength ?? commandLineOptions?.tableCellMaxLength,
      );

      logger.info('\n' + outputTable);
      if (table.body.length > 25) {
        const rowsLeft = table.body.length - 25;
        logger.info(`... ${rowsLeft} more row${rowsLeft === 1 ? '' : 's'} not shown ...\n`);
      }
    } else if (failures !== 0) {
      logger.debug(
        `At least one evaluation failure occurred. This might be caused by the underlying call to the provider, or a test failure. Context: \n${JSON.stringify(
          evalRecord.prompts,
        )}`,
      );
    }

    if (totalTests >= 500) {
      logger.info('Skipping table output because there are more than 500 tests.');
    }

    // Replay can redirect reports, but existing JSONL streams also need final grading.
    const requested = resumeEval ? cmdObj.output?.filter(Boolean) : undefined;
    const paths = requested?.length
      ? [...new Set([...getJsonlOutputPaths(config.outputPath), ...requested])]
      : [config.outputPath]
          .flat()
          .filter((p): p is string => typeof p === 'string' && p.length > 0);

    const isRedteam = Boolean(config.redteam);
    const duration = Math.round((Date.now() - startTime) / 1000);
    const tracker = TokenUsageTracker.getInstance();

    // Check if scan was aborted due to target error (efficient DB query, not loading all results)
    const targetErrorStatus = await evalRecord.findTargetErrorStatus();
    const repeatStability = resumeEval
      ? await evalRecord.getRepeatStability()
      : await evalRecord.getObservedRepeatStability();

    // Generate and display summary immediately (before share completes)
    const summaryLines = generateEvalSummary({
      evalId: evalRecord.id,
      isRedteam,
      writeToDatabase: cmdObj.write !== false,
      shareableUrl: null, // Not available yet if sharing in background
      wantsToShare,
      hasExplicitDisable,
      cloudEnabled: cloudConfig.isEnabled(),
      activelySharing: willShare,
      tokenUsage,
      successes,
      failures,
      errors,
      cacheHits,
      duration,
      maxConcurrency,
      tracker,
      targetErrorStatus,
      repeatStability,
    });

    const showShareInstructions = cmdObj.write && wantsToShare && !canShareEval;
    for (const [index, line] of summaryLines.entries()) {
      logger.info(line);
      if (index === 0 && showShareInstructions) {
        notCloudEnabledShareInstructions();
      }
    }

    // Now wait for share to complete and show spinner (as the last output)
    let shareableUrl: string | null = null;
    if (sharePromise != null) {
      // Determine org context for spinner text
      const orgContext = await getOrgContext();
      const orgSuffix = orgContext
        ? ` to ${orgContext.organizationName}${orgContext.teamName ? ` > ${orgContext.teamName}` : ''}`
        : '';

      // Only show spinner in TTY (not CI)
      if (process.stdout.isTTY && !isCI()) {
        const spinner = ora({
          text: `Sharing${orgSuffix}...`,
          prefixText: chalk.dim('»'),
          spinner: 'dots',
        }).start();

        try {
          shareableUrl = await sharePromise;
          if (shareableUrl) {
            evalRecord.shared = true;
            spinner.succeed(shareableUrl);
          } else {
            spinner.fail(chalk.red('Share failed'));
          }
        } catch (error) {
          spinner.fail(chalk.red('Share failed'));
          logger.debug(`Share error: ${error}`);
        }
      } else {
        // CI mode - just await and log result
        try {
          shareableUrl = await sharePromise;
          if (shareableUrl) {
            evalRecord.shared = true;
            logger.info(`${chalk.dim('»')} ${chalk.green('✓')} ${shareableUrl}`);
          }
        } catch (error) {
          logger.debug(`Share error: ${error}`);
        }
      }
    }

    logger.debug(`Shareable URL: ${shareableUrl}`);

    // Write outputs after share completes (so we can include shareableUrl)
    warnOnDegradedJsonlRecovery(evalRecord, paths);
    if (paths.length) {
      await writeMultipleOutputs(paths, evalRecord, shareableUrl);
      logger.info(chalk.yellow(`Writing output to ${paths.join(', ')}`));
    }

    telemetry.record('command_used', {
      name: 'eval',
      watch: Boolean(cmdObj.watch),
      duration: Math.round((Date.now() - startTime) / 1000),
      isRedteam,
    });

    if (cmdObj.watch && !resumeEval) {
      if (initialization) {
        const configPaths = (cmdObj.config || [defaultConfigPath]).filter(Boolean) as string[];
        if (!configPaths.length) {
          const message = `Could not locate config file(s) to watch. Pass --config path/to/promptfooconfig.yaml or run from a directory containing promptfooconfig.{${DEFAULT_CONFIG_EXTENSIONS.join(
            ',',
          )}}.`;
          return failEvalRun(message, isCliInvocation, {
            logForCli: () => logger.error(message),
            cliFallback: ret,
          });
        }
        const basePath = config.basePath ?? path.dirname(configPaths[0]);
        const promptPaths = Array.isArray(config.prompts)
          ? (config.prompts
              .map((p) => {
                if (typeof p === 'string' && p.startsWith('file://')) {
                  return path.resolve(basePath, p.slice('file://'.length));
                } else if (typeof p === 'object' && p.id && p.id.startsWith('file://')) {
                  return path.resolve(basePath, p.id.slice('file://'.length));
                }
                return null;
              })
              .filter(Boolean) as string[])
          : [];
        const providerPaths = Array.isArray(config.providers)
          ? (config.providers
              .map((p) =>
                typeof p === 'string' && p.startsWith('file://')
                  ? path.resolve(basePath, p.slice('file://'.length))
                  : null,
              )
              .filter(Boolean) as string[])
          : [];
        // `--tests`, and its `--vars` alias, replace the config's own tests entirely
        // (see resolveConfigs), so `config.tests` already holds the command-line value.
        const cliTests = cmdObj.tests || cmdObj.vars;
        const varPaths: string[] = [];
        if (cliTests) {
          // Preserve the released path bases: --tests uses CWD, while --vars uses
          // the config directory. --tests takes precedence when both are supplied.
          varPaths.push(
            ...resolveTestsWatchPaths(cliTests, cmdObj.tests ? process.cwd() : basePath),
          );
        } else {
          varPaths.push(...resolveTestsWatchPaths(config.tests, basePath));
          for (const source of testSources ?? []) {
            varPaths.push(...resolveTestsWatchPaths(source.tests, source.basePath));
          }
        }
        const watchPaths = Array.from(
          new Set([...configPaths, ...promptPaths, ...providerPaths, ...varPaths]),
        );
        // Editor saves must produce a change event even when CHOKIDAR_USEPOLLING is set.
        const watcher = chokidar.watch(watchPaths, {
          atomic: true,
          ignored: /^\./,
          persistent: true,
        });
        // Library callers own their own process lifetime, so only the CLI blocks here.
        if (isCliInvocation) {
          watchTermination = watchUntilTerminated(watcher);
        }

        watcher
          .on('change', async (path) => {
            printBorder();
            logger.info(`File change detected: ${path}`);
            printBorder();
            // Watch reruns have always reloaded CommonJS .js default configurations.
            clearCjsModuleCache();
            try {
              await runEvaluation();
            } catch (error) {
              if (handleRecoverableWatchError(error)) {
                return;
              }
              throw error;
            }
          })
          .on('error', (error) => logger.error(`Watcher error: ${error}`))
          .on('ready', () =>
            watchPaths.forEach((watchPath) =>
              logger.info(`Watching for file changes on ${watchPath} ...`),
            ),
          );
      }
    } else {
      const passRateThreshold = getEnvFloat('PROMPTFOO_PASS_RATE_THRESHOLD', 100);

      const belowThreshold =
        passRate < (Number.isFinite(passRateThreshold) ? passRateThreshold : 100);
      // An eval stopped because its target is unavailable did not run every test, so it
      // fails whatever the tests before the stop did.
      if (isCliInvocation && (belowThreshold || targetErrorStatus != null)) {
        if (belowThreshold && getEnvFloat('PROMPTFOO_PASS_RATE_THRESHOLD') !== undefined) {
          logger.info(
            chalk.white(
              `Pass rate ${chalk.red.bold(passRate.toFixed(2))}${chalk.red('%')} is below the threshold of ${chalk.red.bold(passRateThreshold)}${chalk.red('%')}`,
            ),
          );
        }
        process.exitCode = getFailedTestExitCode();
        // A run that failed its tests returns here, as it always has. A run stopped by its
        // target goes on to clean up its providers, as it did when it still exited with 0.
        if (targetErrorStatus == null) {
          return ret;
        }
      }
    }
    if (testSuite.redteam) {
      showRedteamProviderLabelMissingWarning(testSuite);
    }

    return ret;
  };

  const runEvaluation = async (initialization?: boolean) => {
    // Each watch run keeps its inputs, resolved environment and providers through cleanup.
    const runEnv: EnvOverrides = {};
    const runEnvFileOverrides =
      initialization || !initialEnvFileOverrides
        ? envFileOverrides
        : { ...initialEnvFileOverrides };
    const runCommand = { ...cmdObj };
    const runDefaults = { ...defaultConfig };
    const runOptions = { ...evaluateOptions };
    // Ending the process on SIGTERM is CLI policy too; library hosts keep control of their own.
    // Keep it until the whole run settles, including sharing and output files after evaluate().
    const removeSigtermHandler = isCliInvocation ? terminateOnSigterm() : undefined;
    try {
      return await cliState.withSafeMode(
        Boolean(runCommand.safeMode || runDefaults.commandLineOptions?.safeMode),
        () =>
          cliState.withConfig(undefined, () =>
            cliState.withBasePath(undefined, () =>
              cliState.withEnvFileOverrides(runEnvFileOverrides, () =>
                cliState.withEnv(runEnv, () =>
                  providerRegistry.withEvaluation(() =>
                    runEvaluationWithEnv(
                      runEnv,
                      runEnvFileOverrides,
                      runCommand,
                      runDefaults,
                      runOptions,
                      initialization,
                    ),
                  ),
                ),
              ),
            ),
          ),
      );
    } catch (error) {
      // Scenario filters run during config resolution, before ordinary test filters.
      if (error instanceof InvalidResultsFileError) {
        throw new ConfigResolutionError(error.message);
      }
      throw error;
    } finally {
      removeSigtermHandler?.();
    }
  };

  const result = await runEvaluation(true /* initialization */);
  if (watchTermination) {
    await watchTermination;
  }
  return result;
}
