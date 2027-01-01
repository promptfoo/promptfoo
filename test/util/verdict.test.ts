import fs from 'node:fs';
import path from 'node:path';

import { beforeAll, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import { type EvaluateResult, ResultFailureReason } from '../../src/types/index';
import { writeOutput } from '../../src/util/output';
import { createVerdict, type VerdictOutput } from '../../src/util/verdict';
import { createEvaluateResult } from '../factories/eval';
import { createTempDir, mockProcessEnv, removeTempDir } from './utils';

let dir: string;

async function add(record: Eval, result: Partial<EvaluateResult>) {
  await record.addResult(createEvaluateResult(result));
}

beforeAll(async () => {
  await runDbMigrations();
});

beforeEach(() => {
  dir = createTempDir();
  onTestFinished(() => {
    vi.restoreAllMocks();
    removeTempDir(dir);
  });
});

it('reports PASS when every test case passes', async () => {
  const record = new Eval({});
  await add(record, { testCase: { description: 'first' } });
  await add(record, { testIdx: 1, testCase: { description: 'second' } });

  const verdict = await createVerdict(record);

  expect(verdict.verdict).toBe('PASS');
  expect(verdict.evalId).toBe(record.id);
  expect(verdict.passRate).toBe(100);
  expect(verdict.passRateThreshold).toBe(100);
  expect(verdict.summary).toEqual({ total: 2, successes: 2, failures: 0, errors: 0 });
  expect(verdict.failures).toEqual([]);
});

it('reports BLOCK with assertion evidence when a test case fails', async () => {
  const record = new Eval({});
  await add(record, { testCase: { description: 'passing case' } });
  await add(record, {
    testIdx: 1,
    success: false,
    score: 0.5,
    failureReason: ResultFailureReason.ASSERT,
    prompt: { raw: 'Say hello to {{name}}', label: 'greeter' },
    response: { output: 'hello there' },
    testCase: { description: 'failing case', vars: { name: 'World' } },
    gradingResult: {
      pass: false,
      score: 0.5,
      reason: 'One assertion failed',
      componentResults: [
        { pass: true, score: 1, reason: 'ok', assertion: { type: 'contains', value: 'hello' } },
        {
          pass: false,
          score: 0,
          reason: 'Expected "hello there" to equal "goodbye"',
          assertion: { type: 'equals', value: 'goodbye' },
        },
      ],
    },
  });

  const verdict = await createVerdict(record);

  expect(verdict.verdict).toBe('BLOCK');
  expect(verdict.passRate).toBe(50);
  expect(verdict.summary).toEqual({ total: 2, successes: 1, failures: 1, errors: 0 });
  expect(verdict.failures).toHaveLength(1);
  expect(verdict.failures[0]).toMatchObject({
    testIdx: 1,
    description: 'failing case',
    prompt: 'Say hello to {{name}}',
    vars: { name: 'World' },
    output: 'hello there',
    score: 0.5,
    failureReason: 'ASSERT',
    gradingReason: 'One assertion failed',
    assertions: [
      {
        type: 'equals',
        score: 0,
        reason: 'Expected "hello there" to equal "goodbye"',
        value: 'goodbye',
      },
    ],
  });
});

it('reports BLOCK with the error when a test case errors', async () => {
  const record = new Eval({});
  await add(record, {
    success: false,
    score: 0,
    failureReason: ResultFailureReason.ERROR,
    error: 'Provider request timed out',
    gradingResult: null,
    testCase: { description: 'errored case' },
  });

  const verdict = await createVerdict(record);

  expect(verdict.verdict).toBe('BLOCK');
  expect(verdict.summary).toEqual({ total: 1, successes: 0, failures: 0, errors: 1 });
  expect(verdict.failures).toHaveLength(1);
  expect(verdict.failures[0]).toMatchObject({
    description: 'errored case',
    failureReason: 'ERROR',
    error: 'Provider request timed out',
    assertions: [],
  });
});

it('reports BLOCK for an eval with no results instead of a false PASS', async () => {
  const record = new Eval({});

  const verdict = await createVerdict(record);

  expect(verdict.verdict).toBe('BLOCK');
  expect(verdict.passRate).toBe(0);
  expect(verdict.summary).toEqual({ total: 0, successes: 0, failures: 0, errors: 0 });
  expect(verdict.failures).toEqual([]);
});

it('honors PROMPTFOO_PASS_RATE_THRESHOLD like the CLI exit code does', async () => {
  const restoreEnv = mockProcessEnv({ PROMPTFOO_PASS_RATE_THRESHOLD: '50' });
  onTestFinished(restoreEnv);

  const record = new Eval({});
  await add(record, {});
  await add(record, {
    testIdx: 1,
    success: false,
    score: 0,
    failureReason: ResultFailureReason.ASSERT,
    gradingResult: { pass: false, score: 0, reason: 'nope', assertion: { type: 'equals' } },
  });

  const verdict = await createVerdict(record);

  expect(verdict.passRate).toBe(50);
  expect(verdict.passRateThreshold).toBe(50);
  expect(verdict.verdict).toBe('PASS');
  // The failing case is still listed as evidence even when the run passes overall.
  expect(verdict.failures).toHaveLength(1);
});

it('honors the saved stripping policy even when the ambient env disagrees', async () => {
  // Ambient env says "do not strip"; the eval record says "strip".
  onTestFinished(
    mockProcessEnv({
      PROMPTFOO_STRIP_PROMPT_TEXT: 'false',
      PROMPTFOO_STRIP_RESPONSE_OUTPUT: 'false',
      PROMPTFOO_STRIP_TEST_VARS: 'false',
    }),
  );
  const record = new Eval({
    env: {
      PROMPTFOO_STRIP_PROMPT_TEXT: 'true',
      PROMPTFOO_STRIP_RESPONSE_OUTPUT: 'true',
      PROMPTFOO_STRIP_TEST_VARS: 'true',
    },
  });
  await add(record, {
    success: false,
    score: 0,
    failureReason: ResultFailureReason.ASSERT,
    prompt: { raw: 'private prompt', label: 'greeter' },
    response: { output: 'private output', prompt: 'private attack prompt' },
    testCase: { description: 'failing case', vars: { name: 'World' } },
    gradingResult: { pass: false, score: 0, reason: 'nope', assertion: { type: 'equals' } },
  });

  const verdict = await createVerdict(record);

  expect(verdict.failures).toHaveLength(1);
  expect(verdict.failures[0]).toMatchObject({
    // The provider-reported attack prompt stays stripped too.
    prompt: '[prompt stripped]',
    vars: {},
    output: '[output stripped]',
  });
});

it('reports BLOCK when a target error stopped the run even at the pass-rate threshold', async () => {
  const restoreEnv = mockProcessEnv({ PROMPTFOO_PASS_RATE_THRESHOLD: '50' });
  onTestFinished(restoreEnv);

  const record = new Eval({});
  await add(record, { testCase: { description: 'passing case' } });
  await add(record, {
    testIdx: 1,
    success: false,
    score: 0,
    failureReason: ResultFailureReason.ERROR,
    error: 'Target unavailable',
    gradingResult: null,
    response: {
      output: '',
      metadata: { http: { status: 401, statusText: 'Unauthorized' } },
    },
    testCase: { description: 'errored case' },
  });

  const verdict = await createVerdict(record);

  expect(verdict.passRate).toBe(50);
  expect(verdict.passRateThreshold).toBe(50);
  expect(verdict.verdict).toBe('BLOCK');
  expect(verdict.summary).toEqual({ total: 2, successes: 1, failures: 0, errors: 1 });
});

it('merges rows retained after a persistence failure into a persisted verdict', async () => {
  const record = await Eval.create({}, []);
  await add(record, { testCase: { description: 'passing case' } });
  await add(record, { testIdx: 1, testCase: { description: 'second case' } });
  // The updated row for test 1 failed to save, and a row for test 2 never reached
  // the database at all; the retained rows must count and supersede stale rows.
  record.recordResultPersistenceFailure(
    createEvaluateResult({
      testIdx: 1,
      success: false,
      score: 0,
      failureReason: ResultFailureReason.ASSERT,
      gradingResult: { pass: false, score: 0, reason: 'nope', assertion: { type: 'equals' } },
      testCase: { description: 'second case' },
    }),
  );
  record.recordResultPersistenceFailure(
    createEvaluateResult({
      testIdx: 2,
      success: false,
      score: 0,
      failureReason: ResultFailureReason.ASSERT,
      gradingResult: { pass: false, score: 0, reason: 'nope', assertion: { type: 'equals' } },
      testCase: { description: 'third case' },
    }),
  );

  const verdict = await createVerdict(record);

  expect(verdict.verdict).toBe('BLOCK');
  expect(verdict.summary).toEqual({ total: 3, successes: 1, failures: 2, errors: 0 });
  expect(verdict.failures).toHaveLength(2);
  expect(verdict.failures.map((failure) => failure.testIdx)).toEqual([1, 2]);
  expect(verdict.failures[0]).toMatchObject({ testIdx: 1, failureReason: 'ASSERT' });
});

it('exports the provider-reported attack prompt instead of the seed prompt', async () => {
  const record = new Eval({});
  await add(record, {
    success: false,
    score: 0,
    failureReason: ResultFailureReason.ASSERT,
    prompt: { raw: 'seed prompt', label: 'jailbreak' },
    response: { output: 'bad output', prompt: 'rewritten attack prompt' },
    gradingResult: { pass: false, score: 0, reason: 'nope', assertion: { type: 'equals' } },
  });

  const verdict = await createVerdict(record);

  expect(verdict.failures).toHaveLength(1);
  expect(verdict.failures[0].prompt).toBe('rewritten attack prompt');
});

it('falls back to the legacy redteamFinalPrompt when the provider reports no prompt', async () => {
  const record = new Eval({});
  await add(record, {
    success: false,
    score: 0,
    failureReason: ResultFailureReason.ASSERT,
    prompt: { raw: 'seed prompt', label: 'jailbreak' },
    response: { output: 'bad output', metadata: { redteamFinalPrompt: 'legacy attack prompt' } },
    gradingResult: { pass: false, score: 0, reason: 'nope', assertion: { type: 'equals' } },
  });

  const verdict = await createVerdict(record);

  expect(verdict.failures).toHaveLength(1);
  expect(verdict.failures[0].prompt).toBe('legacy attack prompt');
});

it('writes the verdict through writeOutput for .verdict.json and verdict.json paths', async () => {
  const record = new Eval({});
  await add(record, {
    success: false,
    score: 0,
    failureReason: ResultFailureReason.ASSERT,
    gradingResult: { pass: false, score: 0, reason: 'nope', assertion: { type: 'equals' } },
  });

  for (const fileName of ['results.verdict.json', 'verdict.json']) {
    const outputPath = path.join(dir, fileName);
    await writeOutput(outputPath, record, null);
    const verdict = JSON.parse(fs.readFileSync(outputPath, 'utf8')) as VerdictOutput;
    expect(verdict.verdict).toBe('BLOCK');
    expect(verdict.evalId).toBe(record.id);
    expect(verdict.failures).toHaveLength(1);
  }
});
