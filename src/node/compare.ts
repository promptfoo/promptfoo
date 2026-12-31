import chalk from 'chalk';
import Eval from '../models/eval';
import { wrapTable } from '../table';
import { type CompletedPrompt, type EvaluateResult, ResultFailureReason } from '../types/index';
import { filterRuntimeVars } from '../util/comparison';
import { readOutput } from '../util/file';

type Outcome = 'pass' | 'fail';

interface ComparisonInput {
  name: string;
  results: EvaluateResult[];
  prompts?: Pick<CompletedPrompt, 'provider'>[];
}

export interface CompareSide {
  name: string;
  /** Rows in this eval. */
  rows: number;
  /** Rows that ended in an error and so were never graded. */
  errors: number;
  /** Rows with no counterpart in the other eval. */
  unmatched: number;
  /** The rest are over rows graded on both sides. */
  pass: number;
  passRate: number | null;
  meanScore: number | null;
  medianLatencyMs: number | null;
  byProvider: Record<string, { graded: number; pass: number }>;
}

export interface EvalComparison {
  gradedOnBoth: number;
  a: CompareSide;
  b: CompareSide;
  /** Rows graded on both sides that passed on one and failed on the other. */
  changes: Array<{ test: string; provider: string; promptIdx: number; a: Outcome; b: Outcome }>;
}

function providerOf(row: EvaluateResult) {
  return row.provider?.label || row.provider?.id || 'unknown';
}

function descriptionOf(result: EvaluateResult) {
  return result.testCase?.description || result.description;
}

function repeatedDescriptions(results: EvaluateResult[]) {
  const seen = new Map<string, number>();
  const repeated = new Set<string>();
  for (const row of results) {
    const name = descriptionOf(row);
    if (!name) {
      continue;
    }
    if (seen.has(name) && seen.get(name) !== row.testIdx) {
      repeated.add(name);
    }
    seen.set(name, row.testIdx);
  }
  return repeated;
}

function varsKey(result: EvaluateResult): string {
  return JSON.stringify(filterRuntimeVars(result.vars) ?? {}, (_key, value: unknown) => {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      return value;
    }
    const record = value as Record<string, unknown>;
    return Object.fromEntries(
      Object.keys(record)
        .sort()
        .map((key) => [key, record[key]]),
    );
  });
}

// Number prompt columns per provider and identical repeats per test from zero.
function nextIndex(counts: Map<string, number>, key: string) {
  const index = counts.get(key) ?? 0;
  counts.set(key, index + 1);
  return index;
}

function rowsByKey({ results, prompts }: ComparisonInput, repeated: Set<string>) {
  // Use the complete header so missing results don't shift column positions.
  const counts = new Map<string, number>();
  const positions = prompts?.map(({ provider }) => nextIndex(counts, provider));
  const sorted = [...results].sort((x, y) => x.testIdx - y.testIdx || x.promptIdx - y.promptIdx);
  const occurrences = new Map<string, number>();
  const rows = new Map<string, EvaluateResult>();
  for (const row of sorted) {
    const name = descriptionOf(row);
    const vars = !name || repeated.has(name) ? varsKey(row) : null;
    const position = positions?.[row.promptIdx] ?? row.promptIdx;
    const key = JSON.stringify([name || null, vars, position, providerOf(row)]);
    rows.set(`${key}#${nextIndex(occurrences, key)}`, row);
  }
  return rows;
}

function median(values: number[]): number | null {
  if (values.length === 0) {
    return null;
  }
  const sorted = values.sort((x, y) => x - y);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function isError(row: EvaluateResult) {
  return row.failureReason === ResultFailureReason.ERROR;
}

function summarize(
  { name, results }: ComparisonInput,
  graded: EvaluateResult[],
  matched: number,
): CompareSide {
  const byProvider: CompareSide['byProvider'] = Object.create(null);
  let pass = 0;
  let score = 0;
  for (const row of graded) {
    const counts = (byProvider[providerOf(row)] ??= { graded: 0, pass: 0 });
    counts.graded++;
    if (row.success) {
      pass++;
      counts.pass++;
    }
    score += row.score;
  }
  return {
    name,
    rows: results.length,
    errors: results.filter(isError).length,
    unmatched: results.length - matched,
    pass,
    passRate: graded.length ? pass / graded.length : null,
    meanScore: graded.length ? score / graded.length : null,
    medianLatencyMs: median(graded.map((row) => row.latencyMs).filter(Number.isFinite)),
    byProvider,
  };
}

export function compareResults(a: ComparisonInput, b: ComparisonInput): EvalComparison {
  const repeated = new Set([
    ...repeatedDescriptions(a.results),
    ...repeatedDescriptions(b.results),
  ]);
  const right = rowsByKey(b, repeated);
  const gradedA: EvaluateResult[] = [];
  const gradedB: EvaluateResult[] = [];
  const changes: EvalComparison['changes'] = [];
  let matched = 0;
  for (const [key, row] of rowsByKey(a, repeated)) {
    const other = right.get(key);
    if (!other) {
      continue;
    }
    matched++;
    if (isError(row) || isError(other)) {
      continue;
    }
    gradedA.push(row);
    gradedB.push(other);
    if (row.success !== other.success) {
      changes.push({
        test: descriptionOf(row) || varsKey(row),
        provider: providerOf(row),
        promptIdx: row.promptIdx,
        a: row.success ? 'pass' : 'fail',
        b: other.success ? 'pass' : 'fail',
      });
    }
  }
  return {
    gradedOnBoth: gradedA.length,
    a: summarize(a, gradedA, matched),
    b: summarize(b, gradedB, matched),
    changes,
  };
}

function formatRate(pass: number, graded: number): string {
  return graded === 0 ? '-' : `${((100 * pass) / graded).toFixed(1)}% (${pass}/${graded})`;
}

// File and provider labels must stay on one line and cannot control the terminal.
function display(value: unknown) {
  return String(value).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ');
}

export function renderComparison(comparison: EvalComparison): string {
  const { a, b, changes } = comparison;
  const line = (measure: string, format: (side: CompareSide) => string) => ({
    Measure: measure,
    [`A: ${display(a.name)}`]: format(a),
    [`B: ${display(b.name)}`]: format(b),
  });
  const table = [
    line('pass rate', (side) => formatRate(side.pass, comparison.gradedOnBoth)),
    line('mean score', (side) => side.meanScore?.toFixed(3) ?? '-'),
    line('median latency', ({ medianLatencyMs }) =>
      medianLatencyMs === null ? '-' : `${Math.round(medianLatencyMs)} ms`,
    ),
  ];
  for (const name of Object.keys(a.byProvider).sort()) {
    table.push(
      line(`  ${display(name)}`, (side) => {
        const { pass, graded } = side.byProvider[name];
        return formatRate(pass, graded);
      }),
    );
  }
  table.push(
    line('errors (excluded)', (side) => String(side.errors)),
    line('unmatched (excluded)', (side) => String(side.unmatched)),
  );

  const multiplePrompts = changes.some((change) => change.promptIdx > 0);
  const lines = [
    `${comparison.gradedOnBoth} rows graded on both evals.`,
    wrapTable(table) as string,
    '',
    `${changes.length} changed outcome${changes.length === 1 ? '' : 's'} (A → B):`,
    ...changes.map((change) => {
      const arrow = change.b === 'pass' ? chalk.green('fail → pass') : chalk.red('pass → fail');
      const prompt = multiplePrompts ? ` prompt ${display(change.promptIdx)}` : '';
      return `  ${arrow}  ${display(change.provider)}${prompt}  ${display(change.test)}`;
    }),
  ];
  return lines.join('\n');
}

async function loadSummary(ref: string) {
  if (ref.toLowerCase().endsWith('.json')) {
    return readOutput(ref)?.results;
  }
  const eval_ = ref === 'latest' ? await Eval.latest() : await Eval.findById(ref);
  if (!eval_) {
    throw new Error(`No eval found with ID ${ref}`);
  }
  return eval_.toEvaluateSummary();
}

async function loadComparisonInput(name: string): Promise<ComparisonInput> {
  const summary = await loadSummary(name);
  if (
    !Array.isArray(summary?.results) ||
    summary.results.some((row) => typeof row?.success !== 'boolean' || !Number.isFinite(row.score))
  ) {
    throw new Error(`Invalid eval results in ${name}`);
  }
  const prompts = 'table' in summary ? summary.table.head.prompts : summary.prompts;
  return { name, results: summary.results, prompts };
}

export async function compareEvals(evalA: string, evalB: string) {
  const [a, b] = await Promise.all([loadComparisonInput(evalA), loadComparisonInput(evalB)]);
  return compareResults(a, b);
}
