import fs from 'fs';
import path from 'path';

import { describe, expect, it } from 'vitest';
import { parseImportFile } from '../../src/importers/parse';
import { ResultFailureReason } from '../../src/types/index';

function row(error: unknown, pass = true) {
  return {
    run_id: 'evalrun_null_error',
    data_source_idx: 0,
    item: { input: 'Answer the question' },
    sample: { outputs: [{ role: 'assistant', content: 'answer' }], error },
    grades: { quality: pass ? 1 : 0 },
    passes: { quality: pass },
  };
}

function importExport(content: string) {
  const imported = parseImportFile(content);
  if (imported.source !== 'openai-evals-jsonl') {
    throw new Error('Expected OpenAI Evals import');
  }
  return imported.evalData;
}

describe('OpenAI Evals nullable sample errors', () => {
  it.each([
    ['openai-evals-items.jsonl', 1, 1, 0],
    ['openai-evals-multi-run-items.jsonl', 1, 0, 1],
  ] as const)('preserves existing fixture outcomes: %s', (file, passed, failed, errors) => {
    const evaluation = importExport(
      fs.readFileSync(path.join(__dirname, '../__fixtures__', file), 'utf8'),
    );
    const metrics = evaluation.results.prompts.map((prompt) => prompt.metrics);

    expect(metrics.reduce((total, metric) => total + (metric?.testPassCount ?? 0), 0)).toBe(passed);
    expect(metrics.reduce((total, metric) => total + (metric?.testFailCount ?? 0), 0)).toBe(failed);
    expect(metrics.reduce((total, metric) => total + (metric?.testErrorCount ?? 0), 0)).toBe(
      errors,
    );
  });

  it.each([true, false])('retains grader verdicts when sample.error is null (pass=%s)', (pass) => {
    const evaluation = importExport(JSON.stringify(row(null, pass)));
    const result = evaluation.results.results[0];

    expect(result.success).toBe(pass);
    expect(result.failureReason).toBe(pass ? ResultFailureReason.NONE : ResultFailureReason.ASSERT);
    expect(result).not.toHaveProperty('error');
    expect(result.response).not.toHaveProperty('error');
    expect(result.response?.output).toBe('answer');
    expect(result.metadata?.openai.sample.error).toBeNull();
    expect(evaluation.results.prompts[0].metrics).toMatchObject({
      testPassCount: pass ? 1 : 0,
      testFailCount: pass ? 0 : 1,
      testErrorCount: 0,
    });
  });

  it('handles null errors consistently across a multi-line dashboard export', () => {
    const evaluation = importExport(
      [row(null), { ...row(undefined, false), data_source_idx: 1 }]
        .map((item) => JSON.stringify(item))
        .join('\n'),
    );

    expect(
      evaluation.results.results.map((result: { failureReason: number }) => result.failureReason),
    ).toEqual([ResultFailureReason.NONE, ResultFailureReason.ASSERT]);
    expect(evaluation.results.prompts[0].metrics?.testErrorCount).toBe(0);
  });

  it.each([
    ['upstream failed', 'upstream failed'],
    [{ message: 'upstream failed', code: 'failed' }, 'upstream failed'],
    [{ code: 'unknown_error' }, '{"code":"unknown_error"}'],
  ])('preserves real sample errors: %j', (error, expected) => {
    const evaluation = importExport(JSON.stringify(row(error)));
    const result = evaluation.results.results[0];

    expect(result.success).toBe(false);
    expect(result.failureReason).toBe(ResultFailureReason.ERROR);
    expect(result.error).toBe(expected);
    expect(result.response?.error).toBe(expected);
    expect(result.score).toBe(0);
  });
});
