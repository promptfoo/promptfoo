import EvalResult, { asEvaluateResult, getResultIndexKey } from '../models/evalResult';
import { preHookInputHash, verifiedRetryRows, withPreHookInput } from './retryInputs';

import type { EvaluationStore } from '../evaluator/runtime';
import type Eval from '../models/eval';
import type {
  CompletedPrompt,
  EvaluateResult,
  RunEvalOptions,
  UnifiedConfig,
  Vars,
} from '../types/index';

export class EvalEvaluationStore implements EvaluationStore<Eval, EvalResult> {
  private readonly preHookInputs = new Map<string, string>();

  constructor(readonly evaluation: Eval) {}

  get id() {
    return this.evaluation.id;
  }

  get config() {
    return this.evaluation.config;
  }

  get persisted() {
    return this.evaluation.persisted;
  }

  get prompts() {
    return this.evaluation.prompts;
  }

  get results() {
    return this.evaluation.results;
  }

  get resultPersistenceFailed() {
    return this.evaluation.resultPersistenceFailed;
  }

  capturePreHookInput(step: RunEvalOptions, authoredVars?: Vars, transformedVars?: Vars) {
    const hash = preHookInputHash(step, authoredVars, transformedVars);
    if (hash) {
      this.preHookInputs.set(getResultIndexKey(step), hash);
    }
  }

  appendResult(result: EvaluateResult): Promise<void> {
    if (!this.preHookInputs.size) {
      return this.evaluation.addResult(withPreHookInput(result));
    }
    const key = getResultIndexKey(result);
    const hash = this.preHookInputs.get(key);
    this.preHookInputs.delete(key);
    return this.evaluation.addResult(withPreHookInput(result, hash));
  }

  appendPrompts(prompts: CompletedPrompt[]): Promise<void> {
    return this.evaluation.addPrompts(prompts);
  }

  hasResultPersistenceFailure(result: Pick<EvaluateResult, 'promptIdx' | 'testIdx'>): boolean {
    return this.evaluation.hasResultPersistenceFailure(result);
  }

  readCompletedIndexPairs(options?: { excludeErrors?: boolean }): Promise<Set<string>> {
    return EvalResult.getCompletedIndexPairs(this.id, {
      ...options,
      restoreOutcomesFor:
        options?.excludeErrors || this.evaluation.useOldResults() ? undefined : this.prompts,
    });
  }

  async readErrorIndexRows(
    steps: RunEvalOptions[],
    selectedIds: ReadonlySet<string>,
    override?: Partial<UnifiedConfig>,
  ) {
    const rows = await EvalResult.getRetryRows(this.id);
    return verifiedRetryRows(
      rows,
      this.evaluation,
      selectedIds,
      override,
      steps,
      this.preHookInputs,
    );
  }

  readFailedResultsByTestIdx(testIdx: number): Promise<EvalResult[]> {
    return this.evaluation.getFailedResultsByTestIdx(testIdx);
  }

  readResults(): Promise<Array<EvalResult | EvaluateResult>> {
    return this.evaluation.getResults();
  }

  readResultsByTestIdx(testIdx: number): Promise<EvalResult[]> {
    return this.evaluation.fetchResultsByTestIdx(testIdx);
  }

  recordFinalResult(result: EvaluateResult): void {
    this.evaluation.recordFinalJsonlResult(result);
  }

  recordResultPersistenceFailure(result: EvaluateResult): void {
    this.evaluation.recordResultPersistenceFailure(result);
  }

  save(): Promise<void> {
    return this.evaluation.save();
  }

  saveResult(result: EvalResult): Promise<void> {
    return result.save();
  }

  setDurationMs(durationMs: number): void {
    this.evaluation.setDurationMs(durationMs);
  }

  setVars(vars: string[]): void {
    this.evaluation.setVars(vars);
  }

  toEvaluateResult(result: EvalResult | EvaluateResult): EvaluateResult {
    return asEvaluateResult(result);
  }
}
