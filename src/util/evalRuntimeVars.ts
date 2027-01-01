/**
 * Reserved keys for eval-step runtime vars. `EvalRuntimeVars` below is keyed by
 * this tuple, so adding a new key to `getEvalRuntimeVars` in `runEval.ts` fails to
 * type-check until the key is added here too — keeping the omit list and the
 * producer in lockstep.
 */
const EVAL_RUNTIME_VAR_KEYS = ['__evalId', '__evalStepId', '__repeatIndex'] as const;
export type EvalRuntimeVars = Partial<
  Record<(typeof EVAL_RUNTIME_VAR_KEYS)[number], string | number>
>;

/**
 * Returns a copy of `vars` without the reserved `__eval*` runtime vars. They are
 * merged into an eval step's vars so prompts and providers can reference them,
 * but must not reach the persisted `EvaluateResult.vars` or assertion/grader
 * inputs: they are positional per-step identifiers that would pollute stored
 * results and — being `_`-prefixed — get restored onto re-run `test.vars` by
 * `--filter-*` re-runs. The input is not mutated; it is shared by reference
 * with the provider call context.
 */
export function omitEvalRuntimeVars<T extends Record<string, unknown>>(vars: T): T {
  // Keep non-serialized metadata needed by assertion and grader providers.
  const result: Record<string, unknown> = { ...vars };
  for (const key of EVAL_RUNTIME_VAR_KEYS) {
    delete result[key];
  }
  return result as T;
}
