import { eq } from 'drizzle-orm';
import { getDb } from '../database';
import { evalResultsTable } from '../database/tables';
import { getResultIndexKey } from '../evaluator/resultIndex';
import EvalResult, { asEvaluateResult } from '../models/evalResult';
import {
  type CompletedPrompt,
  type EvaluateResult,
  isResultFailureReason,
  ResultFailureReason,
} from '../types/index';
import { updatePromptResultCounts } from '../util/eval/promptMetrics';

import type { EvaluationStore } from '../evaluator/runtime';
import type Eval from '../models/eval';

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

  async readCompletedIndexPairs(options?: { excludeErrors?: boolean }): Promise<Set<string>> {
    if (options?.excludeErrors || this.evaluation.useOldResults()) {
      return EvalResult.getCompletedIndexPairs(this.id, options);
    }

    // Rows commit separately from the periodic prompt metrics flush. Rebuild the
    // outcome counts from the same rows resume will skip, before any regrading.
    const { testIdx, promptIdx, success, failureReason } = evalResultsTable;
    const db = await getDb();
    const rows = await db
      .select({ testIdx, promptIdx, success, failureReason })
      .from(evalResultsTable)
      .where(eq(evalResultsTable.evalId, this.id));
    const completed = new Set<string>();
    const restored = new Set<number>();
    for (const row of rows) {
      completed.add(getResultIndexKey(row));
      const metrics = this.prompts[row.promptIdx]?.metrics;
      if (!metrics) {
        continue;
      }
      // Preserve saved totals for columns without any stored rows to count.
      if (!restored.has(row.promptIdx)) {
        restored.add(row.promptIdx);
        metrics.testPassCount = 0;
        metrics.testFailCount = 0;
        metrics.testErrorCount = 0;
      }
      updatePromptResultCounts(metrics, {
        success: row.success,
        failureReason: isResultFailureReason(row.failureReason)
          ? row.failureReason
          : ResultFailureReason.NONE,
      });
    }
    return completed;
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
