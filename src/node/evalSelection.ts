import { excludedProviderIdentities } from '../util/eval/filterProviders';
import {
  buildConfiguredProviderMap,
  resolveRuntimeGradingProviderReferences,
} from '../util/gradingProvider';
import invariant from '../util/invariant';
import {
  callableSources,
  getProviderPromptOverride,
  isPromptAllowed,
  promptContentId,
} from '../util/promptMatching';
import { createTestProviderFilter } from '../util/provider';

import type { EvalRuntimeOptions, TestCase, TestSuite, UnifiedConfig } from '../types/index';

function selectEligibleProviders(
  testSuite: TestSuite,
  isProviderAllowed: ReturnType<typeof createTestProviderFilter>,
) {
  type Restrictions = Pick<TestCase, 'providers' | 'prompts'>;
  const defaultTest = typeof testSuite.defaultTest === 'object' ? testSuite.defaultTest : undefined;
  const restrictions: Restrictions[] = testSuite.tests?.length
    ? [...testSuite.tests]
    : testSuite.scenarios
      ? []
      : [{}];
  for (const scenario of testSuite.scenarios ?? []) {
    for (const data of scenario.config) {
      for (const test of scenario.tests ?? [{}]) {
        const { providers, prompts } = { ...data, ...test };
        restrictions.push({ providers, prompts });
      }
    }
  }
  return testSuite.providers.filter((provider) => {
    const allowedPrompts =
      getProviderPromptOverride(provider, testSuite.providerPromptMap) ?? provider.prompts;
    const prompts = testSuite.prompts.filter((prompt) => isPromptAllowed(prompt, allowedPrompts));
    return (
      prompts.length > 0 &&
      restrictions.some(
        (test) =>
          isProviderAllowed(provider, test.providers ?? defaultTest?.providers) &&
          prompts.some((prompt) => isPromptAllowed(prompt, test.prompts ?? defaultTest?.prompts)),
      )
    );
  });
}

function resolveGraders(
  testSuite: TestSuite,
  configuredProviders: TestSuite['providers'],
  used?: Set<TestSuite['providers'][number]>,
) {
  const providerMap = buildConfiguredProviderMap([...configuredProviders, ...testSuite.providers]);
  function withGraders<T extends Partial<TestCase>>(test: T): T {
    const copy = { ...test };
    if (
      test === testSuite.defaultTest &&
      !testSuite.extensions?.length &&
      !testSuite.scenarios?.length &&
      testSuite.tests?.length &&
      testSuite.tests.every((row) => row.options?.disableDefaultAsserts)
    ) {
      delete copy.assert;
    }
    resolveRuntimeGradingProviderReferences(copy, providerMap, used);
    return copy;
  }
  return {
    ...testSuite,
    tests: testSuite.tests?.map(withGraders),
    defaultTest:
      testSuite.defaultTest && typeof testSuite.defaultTest === 'object'
        ? withGraders(testSuite.defaultTest)
        : testSuite.defaultTest,
    scenarios: testSuite.scenarios?.map((scenario) => ({
      ...scenario,
      config: scenario.config.map(withGraders),
      tests: scenario.tests?.map(withGraders),
    })),
  };
}

export function applyTestSelection(
  testSuite: TestSuite,
  config: Partial<UnifiedConfig>,
  prepareTestSuite: (suite: TestSuite) => TestSuite,
  providerSourceIndices?: number[],
) {
  const originalProviders = testSuite.providers;
  const originalPrompts = testSuite.prompts;
  const originalTests = testSuite.tests;
  const testConfigs = config.tests;
  const testsBySource =
    Array.isArray(testConfigs) && originalTests
      ? new Map(originalTests.map((test, index) => [test, testConfigs[index]]))
      : undefined;
  const isProviderAllowed = createTestProviderFilter(originalProviders, true);
  testSuite = prepareTestSuite(testSuite);
  // beforeAll may rewrite prompt routing. Keep explicit selections until then.
  if (!testSuite.extensions?.length) {
    testSuite.providers = selectEligibleProviders(testSuite, isProviderAllowed);
  }
  // Removing a selector's runtime owner must not promote another provider's adapter alias.
  const used = new Set(testSuite.providers);
  excludedProviderIdentities.set(testSuite.providers, [
    ...(excludedProviderIdentities.get(originalProviders) ?? []),
    ...originalProviders.filter((p) => !used.has(p)).map((p) => ({ id: p.id(), label: p.label })),
  ]);
  // Persist source references, never the credentials expanded from provider files.
  const configs = config.providers;
  invariant(Array.isArray(configs), 'Expected provider references.');
  const sources = providerSourceIndices ?? configs.map((_, index) => index);
  if (sources.length !== originalProviders.length) {
    throw new Error('Could not preserve the selected provider configurations.');
  }
  // Replay validates each restriction, including defaults overridden by a test.
  // Keep empty lists explicit so pruning never broadens a restriction.
  type Source = Extract<UnifiedConfig['tests'], unknown[]>[number] | UnifiedConfig['defaultTest'];
  function forReplay<T extends Source>(test: T): T {
    if (!test || typeof test !== 'object' || !('providers' in test) || !test.providers) {
      return test;
    }
    const providers = test.providers.filter((ref) =>
      testSuite.providers.some((provider) => isProviderAllowed(provider, [ref])),
    );
    return { ...test, providers };
  }
  const selectedTests = testsBySource
    ? testSuite.tests?.map((test) => forReplay(testsBySource.get(test)!))
    : testConfigs;
  // Resolve grading with the complete lookup. Only generation targets become columns.
  const resolvedSuite = resolveGraders(testSuite, originalProviders, used);
  // Replay expands each retained file in full, including unselected siblings.
  const selectedSources = new Set(sources.filter((_, index) => used.has(originalProviders[index])));
  const savedProviders = originalProviders.filter((_, index) =>
    selectedSources.has(sources[index]),
  );
  // Preserve the requested column order as well as subsets on replay.
  function positions<T>(source: T[], selected: T[]) {
    if (source.length === selected.length && source.every((item, i) => item === selected[i])) {
      return undefined;
    }
    const indices = new Map(source.map((item, index) => [item, index]));
    return selected.map((item) => {
      const index = indices.get(item);
      invariant(index !== undefined, 'Could not preserve the selected evaluation inputs.');
      return index;
    });
  }
  const generationProviderIndices = positions(savedProviders, testSuite.providers);
  const promptIndices = positions(originalPrompts, testSuite.prompts);
  config = {
    ...config,
    providers: configs.filter((_, index) => selectedSources.has(index)),
    tests: selectedTests,
    defaultTest: forReplay(config.defaultTest),
    scenarios: config.scenarios?.map((scenario) =>
      typeof scenario === 'string'
        ? scenario
        : {
            ...scenario,
            config: scenario.config.map(forReplay),
            tests: scenario.tests?.map(forReplay),
          },
    ),
    // Applying a saved range again could remove every selected row on retry.
    evaluateOptions: config.evaluateOptions && {
      ...config.evaluateOptions,
      filterRange: undefined,
    },
    commandLineOptions: config.commandLineOptions && {
      ...config.commandLineOptions,
      filterRange: undefined,
    },
  };
  const selection =
    promptIndices || generationProviderIndices
      ? {
          promptIndices,
          generationProviderIndices,
          promptContentIds: promptIndices && testSuite.prompts.map(promptContentId),
          callableSources:
            promptIndices &&
            testSuite.prompts.map((p) => (p.function && callableSources.get(p.function)) ?? null),
        }
      : undefined;
  // Authorize only executed providers and graders. Keep file-expanded secrets local.
  const permissionProviders = originalProviders.flatMap((provider, index) => {
    if (!used.has(provider)) {
      return [];
    }
    const ref = configs[sources[index]];
    if (typeof ref !== 'string' || !ref.startsWith('file://')) {
      return [ref];
    }
    const linkedTargetId = provider.config?.linkedTargetId;
    return [
      {
        id: provider.id(),
        label: provider.label,
        ...(linkedTargetId && { config: { linkedTargetId } }),
      },
    ];
  });
  return { testSuite: resolvedSuite, config, selection, permissionProviders };
}

export function restoreEvalSelection(
  testSuite: TestSuite,
  runtimeOptions: EvalRuntimeOptions | undefined,
): TestSuite {
  const selection = runtimeOptions?.selection;
  if (!selection) {
    return testSuite;
  }
  const { prompts, providers } = testSuite;
  function select<T>(items: T[], indices: number[] | undefined): T[] {
    return (
      indices?.map((index) => {
        const item = items[index];
        invariant(
          item !== undefined,
          'Cannot replay evaluation because a selected prompt or provider is missing.',
        );
        return item;
      }) ?? items
    );
  }
  const selected = {
    ...testSuite,
    prompts: select(prompts, selection.promptIndices),
    providers: select(providers, selection.generationProviderIndices),
  };
  return selection.generationProviderIndices ? resolveGraders(selected, providers) : selected;
}
