import { isDeepStrictEqual } from 'node:util';

import { getResultIndexKey } from '../evaluator/resultIndex';
import {
  sanitizeForDbWithSecrets,
  serializeResultProviderRefs,
} from '../evaluator/resultProcessing';
import { ResultFailureReason, type RunEvalOptions, type UnifiedConfig } from '../types/index';
import { REDACTED } from '../util/sanitizer';

import type Eval from '../models/eval';
import type EvalResult from '../models/evalResult';

type Input = Pick<Saved, 'testCase' | 'promptLabel' | 'providerId' | 'providerLabel'>;
type Saved = Awaited<ReturnType<typeof EvalResult.getRetryRows>>[number];

function plannedInput(step: RunEvalOptions): Input {
  const { testCase } = serializeResultProviderRefs({ testCase: step.test });
  return {
    testCase: sanitizeForDbWithSecrets(testCase),
    promptLabel: step.prompt.label,
    providerId: step.provider.id(),
    providerLabel: step.provider.label ?? null,
  };
}

// Unsampled -c runs allow intentional test edits. Only accept an edit if
// both files identify the exact saved and replacement inputs at this index.
// Filtered, sampled and expanded inputs cannot rely on positional identity.
function plainTests(config?: Partial<UnifiedConfig>) {
  const defaults = config?.defaultTest;
  if (
    !Array.isArray(config?.tests) ||
    config.scenarios?.length ||
    (typeof defaults === 'object' && defaults?.vars && Object.keys(defaults.vars).length)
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
    tests.push(test.vars ?? {});
  }
  return tests;
}

function getVariableEdits(evaluation: Eval, override?: Partial<UnifiedConfig>) {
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
  const current = plainTests(override);
  if (!previous || !current || previous.length !== current.length) {
    return;
  }
  return previous.map((vars, index) => ({ previous: vars, current: current[index] }));
}

function sameInput(saved: Input, candidate: Input, edit?: { previous: unknown; current: unknown }) {
  const previous = saved.testCase;
  const next = candidate.testCase;
  return Boolean(
    previous &&
      next &&
      saved.providerId &&
      saved.providerId === candidate.providerId &&
      (saved.providerLabel ?? '') === (candidate.providerLabel ?? '') &&
      saved.promptLabel != null &&
      saved.promptLabel === candidate.promptLabel &&
      previous.description === next.description &&
      previous.metadata?.conversationId === next.metadata?.conversationId &&
      isDeepStrictEqual(previous.provider, next.provider) &&
      previous.options?.prefix === next.options?.prefix &&
      previous.options?.suffix === next.options?.suffix &&
      !JSON.stringify(previous.vars ?? {}).includes(REDACTED) &&
      (isDeepStrictEqual(previous.vars ?? {}, next.vars ?? {}) ||
        (edit &&
          isDeepStrictEqual(previous.vars ?? {}, edit.previous) &&
          isDeepStrictEqual(next.vars ?? {}, edit.current))),
  );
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
) {
  const plan = steps && new Map(steps.map((step) => [getResultIndexKey(step), step]));
  const edits = getVariableEdits(evaluation, override);
  const result = [];
  const groups = new Map<string, Saved[]>();
  for (const row of rows) {
    const key = getResultIndexKey(row);
    const group = groups.get(key) ?? [];
    group.push(row);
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
      (step && !sameInput(first, plannedInput(step), replacement ? undefined : edit)) ||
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
