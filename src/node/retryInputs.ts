import { isDeepStrictEqual } from 'node:util';

import { getResultIndexKey } from '../evaluator/resultIndex';
import {
  persistPreHookInput,
  sanitizeForDbWithSecrets,
  serializeResultProviderRefs,
} from '../evaluator/resultProcessing';
import {
  type AtomicTestCase,
  type EvaluateResult,
  ResultFailureReason,
  type RunEvalOptions,
  type UnifiedConfig,
  type Vars,
} from '../types/index';
import { sha256 } from '../util/createHash';
import {
  buildConfiguredProviderMap,
  resolveConfiguredProviderReference,
} from '../util/gradingProvider';
import { mapTestProviderRefs, REDACTED } from '../util/sanitizer';

import type Eval from '../models/eval';
import type EvalResult from '../models/evalResult';

type Input = Pick<
  Saved,
  'testCase' | 'promptLabel' | 'providerId' | 'providerLabel' | 'promptRaw' | 'preHookInput'
>;
type Saved = Awaited<ReturnType<typeof EvalResult.getRetryRows>>[number];

// Use authored assertions, not rendered grading results. A live grader can
// acquire SDK config and delay at runtime, so compare its reference by ID.
function testDefinition(test: AtomicTestCase) {
  return mapTestProviderRefs(
    {
      vars: test.vars ?? {},
      providerOutput: test.providerOutput,
      options: test.options ?? {},
      assert: test.assert ?? [],
      threshold: test.threshold,
    },
    (provider) =>
      provider && typeof provider === 'object' && 'id' in provider ? provider.id : provider,
  );
}

function serializedTest(testCase: AtomicTestCase) {
  return sanitizeForDbWithSecrets(serializeResultProviderRefs({ testCase }).testCase);
}

// Hash the authored variables, not transient values from a transform or a hook.
// Keep the selected array and file values so expansion cannot swap two rows.
export function preHookInputHash(
  step: RunEvalOptions,
  authoredVars?: Vars,
  transformedVars?: Vars,
) {
  const test = serializedTest(authoredVars ? { ...step.test, vars: authoredVars } : step.test);
  const selected =
    authoredVars &&
    sanitizeForDbWithSecrets(
      Object.fromEntries(
        Object.entries(step.test.vars ?? {}).filter(([key]) => {
          const value = transformedVars?.[key];
          return Array.isArray(value) || (typeof value === 'string' && value.startsWith('file://'));
        }),
      ),
    );
  if (JSON.stringify([test.vars, selected]).includes(REDACTED)) {
    return null;
  }
  return sha256(
    JSON.stringify([
      step.repeatIndex,
      selected,
      sanitizeForDbWithSecrets(step.prompt.raw),
      test.description,
      test.metadata?.conversationId,
      test.provider,
      testDefinition(test),
    ]),
  );
}

export function withPreHookInput(result: EvaluateResult, hash?: string) {
  const metadata = persistPreHookInput(result.metadata, hash);
  return metadata === result.metadata ? result : { ...result, metadata };
}

function plannedInput(step: RunEvalOptions, hash?: string): Input {
  // Execution resolves grading aliases after beforeEach. Do the same on a copy
  // here so the hook still receives the configured references.
  const providers = buildConfiguredProviderMap(step.testSuite?.providers ?? []);
  const grades = mapTestProviderRefs(
    { options: step.test.options, assert: step.test.assert },
    (provider) => resolveConfiguredProviderReference(provider, providers),
  );
  const testCase = serializedTest({ ...step.test, ...grades });
  return {
    testCase,
    preHookInput: hash ?? null,
    promptLabel: step.prompt.label,
    promptRaw: null, // The plan only has the template, not the rendered prompt.
    providerId: step.provider.id(),
    providerLabel: step.provider.label ?? null,
  };
}

// Unsampled -c runs allow intentional test edits. Only accept an edit if
// both files identify the exact saved and replacement inputs at this index.
// Filtered, sampled and expanded inputs cannot rely on positional identity.
function plainTests(config: Partial<UnifiedConfig>, expanded = false) {
  const defaults = config?.defaultTest;
  if (
    !Array.isArray(config?.tests) ||
    config.scenarios?.length ||
    typeof defaults === 'string' ||
    defaults?.options?.repeat ||
    Object.values(defaults?.vars ?? {}).some(Array.isArray)
  ) {
    return;
  }
  const tests = [];
  for (const test of config.tests) {
    if (
      typeof test !== 'object' ||
      'path' in test ||
      test.options?.repeat ||
      typeof test.vars === 'string' ||
      Array.isArray(test.vars) ||
      Object.values(test.vars ?? {}).some(Array.isArray)
    ) {
      return;
    }
    tests.push(
      testDefinition(
        serializedTest({
          ...test,
          vars: { ...defaults?.vars, ...test.vars },
          options: { ...defaults?.options, ...test.options },
          assert: [
            ...(expanded || test.options?.disableDefaultAsserts ? [] : (defaults?.assert ?? [])),
            ...(test.assert ?? []),
          ],
          threshold: test.threshold ?? defaults?.threshold,
        }),
      ),
    );
  }
  return tests;
}

function getTestEdits(
  evaluation: Eval,
  override: Partial<UnifiedConfig> | undefined,
  expanded: boolean,
) {
  const options = evaluation.runtimeOptions;
  if (
    !override ||
    options?.sampledTestIndices !== undefined ||
    options?.filterPattern ||
    options?.filterFirstN ||
    options?.filterRange ||
    (options?.repeat ?? 1) !== 1
  ) {
    return;
  }
  const previous = plainTests(evaluation.config);
  const current = plainTests(override, expanded);
  if (!previous || !current || previous.length !== current.length) {
    return;
  }
  return previous.map((test, index) =>
    isDeepStrictEqual(test, current[index])
      ? undefined
      : { previous: test, current: current[index] },
  );
}

function sameInput(saved: Input, candidate: Input, edit?: { previous: unknown; current: unknown }) {
  const previous = saved.testCase;
  const next = candidate.testCase;
  if (
    !previous ||
    !next ||
    !saved.providerId ||
    saved.providerId !== candidate.providerId ||
    (saved.providerLabel ?? '') !== (candidate.providerLabel ?? '') ||
    saved.promptLabel == null ||
    saved.promptLabel !== candidate.promptLabel
  ) {
    return false;
  }
  if (saved.preHookInput || candidate.preHookInput) {
    return saved.preHookInput === candidate.preHookInput;
  }
  if (
    previous.description !== next.description ||
    previous.metadata?.conversationId !== next.metadata?.conversationId ||
    !isDeepStrictEqual(previous.provider, next.provider) ||
    JSON.stringify(previous.vars ?? {}).includes(REDACTED)
  ) {
    return false;
  }
  const original = testDefinition(previous);
  const requested = testDefinition(next);
  if (
    edit &&
    isDeepStrictEqual(original, edit.previous) &&
    isDeepStrictEqual(requested, edit.current)
  ) {
    return true;
  }
  return (
    isDeepStrictEqual(original, requested) &&
    (!saved.promptRaw || !candidate.promptRaw || saved.promptRaw === candidate.promptRaw)
  );
}

// A synthetic timeout can precede rendering. Verify the exact saved template
// before omitting it from comparisons with a rendered replacement.
function normalizeTimeoutPrompt(row: Saved, evaluation: Eval): Saved {
  if (
    row.failureReason !== ResultFailureReason.ERROR ||
    !/^(?:Evaluation timed out after \d+ms: |Evaluation exceeded max duration of \d+ms$)/.test(
      row.error ?? '',
    )
  ) {
    return row;
  }
  const template = evaluation.prompts[row.promptIdx]?.raw;
  const options = row.testCase?.options;
  if (
    template == null ||
    row.promptRaw !== (options?.prefix ?? '') + template + (options?.suffix ?? '')
  ) {
    return row;
  }
  return { ...row, promptRaw: null };
}

export class RetryInputError extends Error {
  constructor() {
    super(
      'Cannot retry because the saved ERROR input does not match the evaluation plan or its replacement. Existing ERROR results were preserved.',
    );
  }
}

/** Verify the expanded plan before dispatch and the committed rows again before cleanup. */
export function verifiedRetryRows(
  rows: Saved[],
  evaluation: Eval,
  selectedIds: ReadonlySet<string>,
  override?: Partial<UnifiedConfig>,
  steps?: RunEvalOptions[],
  hashes?: ReadonlyMap<string, string>,
) {
  const plan = steps && new Map(steps.map((step) => [getResultIndexKey(step), step]));
  const edits = getTestEdits(evaluation, override, Boolean(steps));
  const result = [];
  const groups = new Map<string, Saved[]>();
  for (const row of rows) {
    const key = getResultIndexKey(row);
    const group = groups.get(key) ?? [];
    group.push(normalizeTimeoutPrompt(row, evaluation));
    groups.set(key, group);
  }

  for (const [key, group] of groups) {
    const selected = (row: Saved) =>
      row.failureReason === ResultFailureReason.ERROR &&
      (!selectedIds.size || selectedIds.has(row.id));
    const errors = group.filter(selected);
    if (!errors.length) {
      continue;
    }
    const first = errors[0];
    const edit = edits?.[first.testIdx];
    const replacements = group.filter((row) => !selected(row));
    const replacement = replacements[0];
    const step = plan?.get(key);
    // Never use a config edit to explain a mismatched row from an earlier
    // attempt. Only a single matching row written after every error qualifies.
    if (
      errors.some((row) => !sameInput(first, row)) ||
      (step &&
        !sameInput(first, plannedInput(step, hashes?.get(key)), replacement ? undefined : edit)) ||
      (replacement &&
        (replacements.length !== 1 ||
          replacement !== group.at(-1) ||
          (steps && replacement.failureReason === ResultFailureReason.ERROR) ||
          !sameInput(first, replacement, steps ? undefined : edit)))
    ) {
      throw new RetryInputError();
    }
    for (const { id, testIdx, promptIdx } of errors) {
      result.push({ id, testIdx, promptIdx, replaced: Boolean(replacement) });
    }
  }
  return result;
}
