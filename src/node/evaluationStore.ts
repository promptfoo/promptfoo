import EvalResult, { asEvaluateResult } from '../models/evalResult';

import type { EvaluationStore } from '../evaluator/runtime';
import type Eval from '../models/eval';
import type { CompletedPrompt, EvaluateResult } from '../types/index';

export class EvalEvaluationStore implements EvaluationStore<Eval, EvalResult> {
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

  appendResult(result: EvaluateResult): Promise<void> {
    return this.evaluation.addResult(result);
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

  readErrorIndexRows() {
    return EvalResult.getErrorIndexRows(this.id);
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

  setMatrixValuesFingerprint(fingerprint: string | undefined): void {
    this.evaluation.runtimeOptions ??= {};
    if (fingerprint === undefined) {
      delete this.evaluation.runtimeOptions.matrixValuesFingerprint;
    } else {
      this.evaluation.runtimeOptions.matrixValuesFingerprint = fingerprint;
    }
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
