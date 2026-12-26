import * as path from 'path';

import * as cache from './cache';
import cliState from './cliState';
import { evaluate as doEvaluate } from './evaluator';
import { getAuthor } from './globalConfig/accounts';
import logger from './logger';
import { runDbMigrations } from './migrate';
import Eval from './models/eval';
import { toSerializableProviderRef } from './models/evalResult';
import { processPrompts } from './prompts/index';
import { loadApiProviders, resolveProvider } from './providers/index';
import { providerRegistry } from './providers/providerRegistry';
import { createShareableUrl, isSharingEnabled } from './share';
import { isApiProvider } from './types/providers';
import { isTransformFunction } from './types/transform';
import { maybeLoadFromExternalFile } from './util/file';
import {
  buildConfiguredProviderMap,
  isProviderTypeMap,
  resolveConfiguredProviderReference,
} from './util/gradingProvider';
import { readFilters, warnOnDegradedJsonlRecovery, writeMultipleOutputs } from './util/index';
import { readTests } from './util/testCaseReader';
import { getTransformLabel, TRANSFORM_KEYS } from './util/transform';

import type {
  EnvOverrides,
  EvaluateTestSuite,
  GradingConfig,
  Scenario,
  TestCase,
  TestSuite,
  UnifiedConfig,
} from './types/index';
import type { InternalEvaluateOptions } from './types/internal';
import type { ApiProvider } from './types/providers';

/**
 * Shallow-clone a test case so the caller can swap in resolved ApiProvider
 * instances on `options.provider` / `assert[].provider` without leaking those
 * mutations back to the input. The input may alias the unified config written
 * to the Eval record, and a live SDK client (e.g. Bedrock's BedrockRuntime,
 * Anthropic's client) holds circular references that break drizzle's JSON
 * serialization on `evalRecord.save()`. Fixes #8687.
 *
 * Detaches only `options` and `assert[]`. Other reference fields (`provider`,
 * `vars`, `metadata`, `providerOutput`) remain aliased — callers must reassign
 * those by reference rather than mutating in place. `assert-set` children are
 * not deep-cloned because the resolve loop skips `assert-set`; if that ever
 * changes, extend this helper.
 */
function cloneTestForResolve<T extends Pick<TestCase, 'options' | 'assert'>>(test: T): T {
  const cloned: T = { ...test };
  if (test.options) {
    cloned.options = { ...test.options };
  }
  if (test.assert) {
    cloned.assert = test.assert.map((assertion) => ({ ...assertion }));
  }
  return cloned;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function withSerializableProvider(record: Record<string, unknown>): Record<string, unknown> {
  if (!isApiProvider(record.provider) && !isProviderTypeMap(record.provider)) {
    return record;
  }
  return {
    ...record,
    provider: toSerializableProviderRef(record.provider, 'grader'),
  };
}

function createSerializableUnifiedConfig(
  testSuite: EvaluateTestSuite,
  prompts: TestSuite['prompts'],
): Partial<UnifiedConfig> {
  let replacedTransforms = false;

  // Assertions and test options can both carry live graders and inline transforms.
  // Keep a replay marker for functions that JSON.stringify would silently omit.
  function serializeGradingConfig(record: Record<string, unknown>) {
    const settings = withSerializableProvider(record);
    let copy: Record<string, unknown> | undefined;
    for (const key of TRANSFORM_KEYS) {
      const value = settings[key];
      if (isTransformFunction(value)) {
        copy ??= { ...settings };
        copy[key] = getTransformLabel(value);
        replacedTransforms = true;
      }
    }
    return copy ?? settings;
  }

  function serializeAssertion(assertion: unknown): unknown {
    if (!isRecord(assertion)) {
      return assertion;
    }
    const saved = serializeGradingConfig(assertion);
    return Array.isArray(assertion.assert)
      ? { ...saved, assert: assertion.assert.map(serializeAssertion) }
      : saved;
  }

  function serializeTest(test: unknown): unknown {
    if (!isRecord(test)) {
      return test;
    }
    let saved = withSerializableProvider(test);
    if (isRecord(test.options)) {
      const options = serializeGradingConfig(test.options);
      if (options !== test.options) {
        saved = { ...saved, options };
      }
    }
    return Array.isArray(test.assert)
      ? { ...saved, assert: test.assert.map(serializeAssertion) }
      : saved;
  }

  function serializeScenario(scenario: unknown): unknown {
    if (
      !isRecord(scenario) ||
      (!Array.isArray(scenario.tests) && !Array.isArray(scenario.config))
    ) {
      return scenario;
    }
    return {
      ...scenario,
      ...(Array.isArray(scenario.config) && { config: scenario.config.map(serializeTest) }),
      ...(Array.isArray(scenario.tests) && { tests: scenario.tests.map(serializeTest) }),
    };
  }

  const config = {
    ...testSuite,
    basePath: cliState.basePath,
    providers: toSerializableProviderRef(
      isApiProvider(testSuite.providers) ? [testSuite.providers] : testSuite.providers,
      'target',
    ),
    defaultTest: serializeTest(testSuite.defaultTest),
    tests: Array.isArray(testSuite.tests) ? testSuite.tests.map(serializeTest) : testSuite.tests,
    scenarios: Array.isArray(testSuite.scenarios)
      ? testSuite.scenarios.map(serializeScenario)
      : testSuite.scenarios,
    prompts,
  } as Partial<UnifiedConfig>;

  if (replacedTransforms && testSuite.writeLatestResults) {
    logger.warn(
      'Function-valued transform(s) in testSuite were replaced with "[inline function]" markers in the persisted config. Re-running the saved eval will not invoke them; use string expressions or file:// references if you need the config to round-trip.',
    );
  }

  return config;
}

async function resolveGradingProvider(
  provider: GradingConfig['provider'],
  providerMap: Record<string, ApiProvider>,
  context: { env?: EnvOverrides; basePath?: string },
): Promise<GradingConfig['provider']> {
  if (!isProviderTypeMap(provider)) {
    return isApiProvider(provider) ? provider : resolveProvider(provider, providerMap, context);
  }

  // A typed map can carry alternatives for assertion types that never run.
  // Reuse configured provider instances, but leave all other entries for
  // getGradingProvider() to instantiate only when its type is selected.
  return resolveConfiguredProviderReference(provider, providerMap);
}

async function createRuntimeTestSuite(
  testSuiteConfig: Omit<EvaluateTestSuite, 'author'>,
  loadedProviders: ApiProvider[],
): Promise<TestSuite> {
  const defaultTest =
    typeof testSuiteConfig.defaultTest === 'string' &&
    testSuiteConfig.defaultTest.startsWith('file://')
      ? await maybeLoadFromExternalFile(testSuiteConfig.defaultTest)
      : testSuiteConfig.defaultTest;

  return {
    ...testSuiteConfig,
    defaultTest: defaultTest as TestSuite['defaultTest'],
    scenarios: testSuiteConfig.scenarios as Scenario[],
    providers: loadedProviders,
    tests: await readTests(testSuiteConfig.tests, testSuiteConfig.basePath, testSuiteConfig.env),
    nunjucksFilters: await readFilters(
      testSuiteConfig.nunjucksFilters || {},
      testSuiteConfig.basePath,
    ),
    prompts: await processPrompts(testSuiteConfig.prompts, testSuiteConfig.basePath),
  };
}

async function resolveNestedProviders(
  testSuiteConfig: Omit<EvaluateTestSuite, 'author'>,
  constructedTestSuite: TestSuite,
  providerMap: Record<string, ApiProvider>,
): Promise<void> {
  if (typeof constructedTestSuite.defaultTest === 'object' && constructedTestSuite.defaultTest) {
    constructedTestSuite.defaultTest = cloneTestForResolve(constructedTestSuite.defaultTest);

    if (
      constructedTestSuite.defaultTest.provider &&
      !isApiProvider(constructedTestSuite.defaultTest.provider)
    ) {
      constructedTestSuite.defaultTest.provider = await resolveProvider(
        constructedTestSuite.defaultTest.provider,
        providerMap,
        { env: testSuiteConfig.env, basePath: cliState.basePath },
      );
    }
    if (
      constructedTestSuite.defaultTest.options?.provider &&
      !isApiProvider(constructedTestSuite.defaultTest.options.provider)
    ) {
      constructedTestSuite.defaultTest.options.provider = await resolveGradingProvider(
        constructedTestSuite.defaultTest.options.provider,
        providerMap,
        { env: testSuiteConfig.env, basePath: cliState.basePath },
      );
    }
  }

  constructedTestSuite.tests = (constructedTestSuite.tests || []).map(cloneTestForResolve);

  for (const test of constructedTestSuite.tests) {
    if (test.options?.provider && !isApiProvider(test.options.provider)) {
      test.options.provider = await resolveGradingProvider(test.options.provider, providerMap, {
        env: testSuiteConfig.env,
        basePath: cliState.basePath,
      });
    }
    for (const assertion of test.assert || []) {
      if (assertion.type === 'assert-set' || typeof assertion.provider === 'function') {
        continue;
      }
      if (assertion.provider && !isApiProvider(assertion.provider)) {
        assertion.provider = await resolveGradingProvider(assertion.provider, providerMap, {
          env: testSuiteConfig.env,
          basePath: cliState.basePath,
        });
      }
    }
  }
}

async function maybeShareEval(
  testSuiteConfig: Omit<EvaluateTestSuite, 'author'>,
  evalResult: Eval,
): Promise<void> {
  if (!testSuiteConfig.writeLatestResults || !testSuiteConfig.sharing) {
    return;
  }

  if (!isSharingEnabled(evalResult)) {
    logger.debug('Sharing requested but not enabled (check cloud config or sharing settings)');
    return;
  }

  try {
    const shareableUrl = await createShareableUrl(evalResult, { silent: true });
    if (shareableUrl) {
      evalResult.shareableUrl = shareableUrl;
      evalResult.shared = true;
      logger.debug(`Eval shared successfully: ${shareableUrl}`);
    }
  } catch (error) {
    logger.warn(`Failed to create shareable URL: ${error}`);
  }
}

export async function evaluateWithSource(
  testSuite: EvaluateTestSuite,
  options: InternalEvaluateOptions = {},
) {
  const { prompts: _prompts, providers: _providers, ...config } = testSuite;
  return cliState.withConfig(config, () =>
    cliState.withBasePath(path.resolve(testSuite.basePath ?? ''), () =>
      cliState.withEnv(testSuite.env ?? {}, () =>
        providerRegistry.withEvaluation(() => evaluateWithEnv(testSuite, options)),
      ),
    ),
  );
}

async function evaluateWithEnv(testSuite: EvaluateTestSuite, options: InternalEvaluateOptions) {
  const { author: suiteAuthor, ...testSuiteConfig } = testSuite;

  if (testSuiteConfig.writeLatestResults) {
    await runDbMigrations();
  }

  const loadedProviders = await loadApiProviders(testSuiteConfig.providers, {
    env: testSuiteConfig.env,
  });
  options.abortSignal?.throwIfAborted();
  const providerMap = buildConfiguredProviderMap(loadedProviders);
  const constructedTestSuite = await createRuntimeTestSuite(testSuiteConfig, loadedProviders);
  await resolveNestedProviders(testSuiteConfig, constructedTestSuite, providerMap);

  const unifiedConfig = createSerializableUnifiedConfig(
    testSuiteConfig,
    constructedTestSuite.prompts,
  );
  const author = getAuthor(suiteAuthor);
  const evalRecord = testSuiteConfig.writeLatestResults
    ? await Eval.create(unifiedConfig, constructedTestSuite.prompts, {
        author,
        runtimeOptions: {
          providerSelectorMode: 'runtime-first',
          repeat: options.repeat,
          filterRange: options.filterRange,
        },
      })
    : new Eval(unifiedConfig, { author });

  const ret = await cache.withCacheEnabled(options.cache === false ? false : undefined, () =>
    doEvaluate(constructedTestSuite, evalRecord, {
      isRedteam: Boolean(testSuiteConfig.redteam),
      ...options,
    }),
  );

  await maybeShareEval(testSuiteConfig, ret);
  if (testSuiteConfig.outputPath) {
    const outputPaths =
      typeof testSuiteConfig.outputPath === 'string'
        ? [testSuiteConfig.outputPath]
        : testSuiteConfig.outputPath;
    warnOnDegradedJsonlRecovery(evalRecord, outputPaths);
    // writeMultipleOutputs maps each path through writeOutput, so it covers the single-path
    // case too — matching the doEval call site in src/node/doEval.ts.
    if (outputPaths.length) {
      await writeMultipleOutputs(outputPaths, evalRecord, null);
    }
  }

  return ret;
}
