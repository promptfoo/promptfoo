import * as fsPromises from 'fs/promises';

import { getEnvFloat } from '../envars';
import { asEvaluateResult, getResultIndexKey, getStripFlags } from '../models/evalResult';
import { ResultFailureReason } from '../types';
import { getActualPromptWithFallback } from './providerResponse';

import type Eval from '../models/eval';
import type EvalResult from '../models/evalResult';
import type { EvaluateResult, GradingResult } from '../types';

export type VerdictStatus = 'PASS' | 'BLOCK';

export interface VerdictAssertionEvidence {
  type: string;
  score: number;
  reason: string;
  threshold?: number;
  value?: unknown;
}

export interface VerdictFailureEvidence {
  testIdx: number;
  promptIdx: number;
  description?: string;
  provider: {
    id?: string;
    label?: string;
  };
  prompt: string;
  vars: EvaluateResult['vars'];
  output?: string;
  score: number;
  // Named ('ASSERT' | 'ERROR') rather than the numeric ResultFailureReason code the
  // internal result model uses, so consumers outside this codebase can read the file
  // without a lookup table.
  failureReason: string;
  error?: string;
  gradingReason?: string;
  assertions: VerdictAssertionEvidence[];
}

export interface VerdictOutput {
  verdict: VerdictStatus;
  evalId: string;
  createdAt?: string;
  generatedAt: string;
  passRate: number;
  passRateThreshold: number;
  summary: {
    total: number;
    successes: number;
    failures: number;
    errors: number;
  };
  failures: VerdictFailureEvidence[];
}

type StripFlags = ReturnType<typeof getStripFlags>;

type VerdictProjectedResult = ReturnType<typeof projectEvalResult>;

function projectEvalResult(result: EvalResult | EvaluateResult, stripFlags: StripFlags) {
  // Resolve the saved stripping policy from the eval config, mirroring the JSON
  // and JSONL exports: the record-local flags win over whatever the current
  // process environment happens to set.
  const projected = asEvaluateResult(result, stripFlags);

  return {
    description: projected.description,
    error: projected.error,
    failureReason: projected.failureReason,
    gradingResult: projected.gradingResult,
    prompt: projected.prompt,
    promptIdx: projected.promptIdx,
    provider: projected.provider,
    response: projected.response,
    score: projected.score,
    success: projected.success,
    testCase: projected.testCase,
    testIdx: projected.testIdx,
    vars: projected.vars,
  };
}

async function* iterateVerdictProjectedResults(
  evalRecord: Eval,
  stripFlags: StripFlags,
): AsyncGenerator<VerdictProjectedResult> {
  const usesOldResults = evalRecord.useOldResults();
  if (usesOldResults || !evalRecord.persisted) {
    const results = usesOldResults ? await evalRecord.getResults() : evalRecord.results;
    for (const result of results) {
      yield projectEvalResult(result, stripFlags);
    }
    return;
  }

  // Persisted evals read only database rows, but the evaluator retains rows whose
  // save failed so the JSONL recovery path can still emit them. Merge those rows
  // by test/prompt index, letting a retained row supersede a stale database row,
  // exactly as collectJsonlResultsAfterPersistenceFailure does in output.ts.
  const resultsByKey = new Map<string, VerdictProjectedResult>();
  for await (const batchResults of evalRecord.fetchResultsBatched()) {
    for (const result of batchResults) {
      const projected = projectEvalResult(result, stripFlags);
      if (!evalRecord.hasResultPersistenceFailure(projected)) {
        resultsByKey.set(getResultIndexKey(projected), projected);
      }
    }
  }
  for (const result of evalRecord.getFinalJsonlResults()) {
    const projected = projectEvalResult(result, stripFlags);
    resultsByKey.set(getResultIndexKey(projected), projected);
  }
  yield* resultsByKey.values();
}

function toOutputText(output: EvaluateResult['response']): string | undefined {
  const value = output?.output;
  if (value === undefined || value === null) {
    return undefined;
  }
  return typeof value === 'string' ? value : JSON.stringify(value);
}

function toAssertionEvidence(gradingResult: GradingResult): VerdictAssertionEvidence {
  const evidence: VerdictAssertionEvidence = {
    type: gradingResult.assertion?.type ?? 'assertion',
    score: gradingResult.score,
    reason: gradingResult.reason,
  };
  if (gradingResult.assertion?.threshold !== undefined) {
    evidence.threshold = gradingResult.assertion.threshold;
  }
  if (gradingResult.assertion?.value !== undefined) {
    evidence.value = gradingResult.assertion.value;
  }
  return evidence;
}

function getFailedAssertionEvidence(
  gradingResult: GradingResult | null | undefined,
): VerdictAssertionEvidence[] {
  if (!gradingResult) {
    return [];
  }

  const failedComponents = gradingResult.componentResults?.filter((component) => !component.pass);
  if (failedComponents && failedComponents.length > 0) {
    return failedComponents.map(toAssertionEvidence);
  }

  return gradingResult.pass ? [] : [toAssertionEvidence(gradingResult)];
}

function toFailureEvidence(
  result: VerdictProjectedResult,
  stripFlags: StripFlags,
): VerdictFailureEvidence {
  const evidence: VerdictFailureEvidence = {
    testIdx: result.testIdx,
    promptIdx: result.promptIdx,
    provider: {
      ...(result.provider.id && { id: result.provider.id }),
      ...(result.provider.label && { label: result.provider.label }),
    },
    // Prompt-rewriting strategies (e.g. iterative jailbreaks) run a provider-reported
    // attack prompt that differs from the stored seed prompt; export the prompt that
    // actually produced this output. When prompt text is stripped, the projected
    // prompt is already the '[prompt stripped]' placeholder, so it stays stripped.
    prompt: stripFlags.shouldStripPromptText
      ? result.prompt.raw
      : getActualPromptWithFallback(result.response, result.prompt.raw),
    vars: result.vars,
    score: result.score,
    failureReason: result.failureReason === ResultFailureReason.ASSERT ? 'ASSERT' : 'ERROR',
    assertions: getFailedAssertionEvidence(result.gradingResult),
  };

  const description = result.description || result.testCase.description;
  if (description) {
    evidence.description = description;
  }
  const output = toOutputText(result.response);
  if (output !== undefined) {
    evidence.output = output;
  }
  if (result.error) {
    evidence.error = result.error;
  }
  if (result.gradingResult?.reason) {
    evidence.gradingReason = result.gradingResult.reason;
  }

  return evidence;
}

/**
 * Builds a machine-readable pass/block verdict for an eval.
 *
 * The verdict mirrors the CLI's own exit-code semantics: the run passes when its
 * pass rate meets PROMPTFOO_PASS_RATE_THRESHOLD (default 100), the same check that
 * decides the eval command's exit code. A run stopped by a non-transient target
 * error blocks even when the completed results meet the threshold, matching the
 * CLI's exit-code rule for aborted runs. The one deliberate difference is an eval
 * with no results: the CLI computes a NaN pass rate and exits 0, but a verdict
 * file that reports PASS for an eval that ran nothing would be a false green in
 * CI, so an empty eval blocks.
 */
export async function createVerdict(evalRecord: Eval): Promise<VerdictOutput> {
  // The saved stripping policy in the eval config wins over the ambient process
  // environment, mirroring the JSON and JSONL exports.
  const stripFlags = getStripFlags(evalRecord.config.env);
  let successes = 0;
  let failures = 0;
  let errors = 0;
  const failureEvidence: VerdictFailureEvidence[] = [];

  for await (const result of iterateVerdictProjectedResults(evalRecord, stripFlags)) {
    if (result.success) {
      successes += 1;
      continue;
    }
    if (result.failureReason === ResultFailureReason.ASSERT) {
      failures += 1;
    } else {
      errors += 1;
    }
    failureEvidence.push(toFailureEvidence(result, stripFlags));
  }

  failureEvidence.sort((a, b) => a.testIdx - b.testIdx || a.promptIdx - b.promptIdx);

  const total = successes + failures + errors;
  const passRate = total > 0 ? (successes / total) * 100 : 0;
  const configuredThreshold = getEnvFloat('PROMPTFOO_PASS_RATE_THRESHOLD', 100);
  const passRateThreshold = Number.isFinite(configuredThreshold) ? configuredThreshold : 100;
  // An eval stopped because its target is unavailable did not run every test, so it
  // fails whatever the tests before the stop did.
  const targetErrorStatus = await evalRecord.findTargetErrorStatus();
  const verdict: VerdictStatus =
    total > 0 && passRate >= passRateThreshold && targetErrorStatus == null ? 'PASS' : 'BLOCK';

  const createdAtDate = new Date(evalRecord.createdAt);
  const createdAt = Number.isNaN(createdAtDate.getTime()) ? undefined : createdAtDate.toISOString();

  return {
    verdict,
    evalId: evalRecord.id,
    ...(createdAt && { createdAt }),
    generatedAt: new Date().toISOString(),
    passRate,
    passRateThreshold,
    summary: { total, successes, failures, errors },
    failures: failureEvidence,
  };
}

export async function writeVerdictOutput(outputPath: string, evalRecord: Eval): Promise<void> {
  const verdict = await createVerdict(evalRecord);
  await fsPromises.writeFile(outputPath, JSON.stringify(verdict, null, 2));
}
