import fs from 'fs';
import os from 'os';
import path from 'path';

import { Command } from 'commander';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { compareCommand } from '../../src/commands/compare';
import logger from '../../src/logger';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import { compareResults, renderComparison } from '../../src/node/compare';
import { ResultFailureReason } from '../../src/types/index';
import { oldStyleEval } from '../factories/data/eval/database_records';
import { createEvaluateResult } from '../factories/eval';

import type { EvaluateResult } from '../../src/types/index';

vi.mock('../../src/logger');

type Outcome = 'pass' | 'fail' | 'error';

function result(
  description: string | undefined,
  provider: string,
  outcome: Outcome,
  overrides: Partial<EvaluateResult> = {},
): EvaluateResult {
  const vars = { input: description ?? 'none' };
  return createEvaluateResult({
    testCase: { description, vars },
    provider: { id: `id-${provider}`, label: provider },
    vars,
    error: outcome === 'error' ? 'boom' : null,
    failureReason: {
      pass: ResultFailureReason.NONE,
      fail: ResultFailureReason.ASSERT,
      error: ResultFailureReason.ERROR,
    }[outcome],
    success: outcome === 'pass',
    score: outcome === 'pass' ? 1 : 0,
    latencyMs: 100,
    ...overrides,
  });
}

const side = (name: string, results: EvaluateResult[]) => ({ name, results });
const compare = (a: EvaluateResult[], b: EvaluateResult[]) =>
  compareResults(side('a', a), side('b', b));

describe('compareResults', () => {
  it('scores only rows graded on both evals', () => {
    const comparison = compare(
      [result('t1', 'p', 'pass'), result('t2', 'p', 'error'), result('t3', 'p', 'pass')],
      [result('t1', 'p', 'pass'), result('t2', 'p', 'pass'), result('t3', 'p', 'error')],
    );

    expect(comparison.gradedOnBoth).toBe(1);
    expect(comparison.a).toMatchObject({ pass: 1, passRate: 1, errors: 1, rows: 3 });
    expect(comparison.b).toMatchObject({ pass: 1, passRate: 1, errors: 1, rows: 3 });
    expect(comparison.changes).toEqual([]);
  });

  it('lists regressions and improvements per provider', () => {
    const comparison = compare(
      [result('t1', 'gpt', 'pass'), result('t1', 'claude', 'fail')],
      [result('t1', 'gpt', 'fail'), result('t1', 'claude', 'pass')],
    );

    expect(comparison.changes).toEqual([
      { test: 't1', provider: 'gpt', promptIdx: 0, a: 'pass', b: 'fail' },
      { test: 't1', provider: 'claude', promptIdx: 0, a: 'fail', b: 'pass' },
    ]);
    expect(comparison.a.byProvider).toEqual({
      gpt: { graded: 1, pass: 1 },
      claude: { graded: 1, pass: 0 },
    });
    expect(comparison.b.byProvider).toEqual({
      gpt: { graded: 1, pass: 0 },
      claude: { graded: 1, pass: 1 },
    });
  });

  it('counts provider labels that match object prototype properties', () => {
    const comparison = compare(
      [result('test', '__proto__', 'pass'), result('test', 'constructor', 'pass')],
      [result('test', '__proto__', 'fail'), result('test', 'constructor', 'pass')],
    );

    expect(Object.entries(comparison.a.byProvider)).toEqual([
      ['__proto__', { graded: 1, pass: 1 }],
      ['constructor', { graded: 1, pass: 1 }],
    ]);
    expect(Object.prototype).not.toHaveProperty('graded');
  });

  it('matches by test and provider rather than position', () => {
    const comparison = compare(
      [result('t1', 'p', 'pass', { testIdx: 0 }), result('t2', 'p', 'fail', { testIdx: 1 })],
      [
        result('t2', 'p', 'fail', { testIdx: 0 }),
        result('t1', 'p', 'pass', { testIdx: 1 }),
        result('t3', 'p', 'pass', { testIdx: 2 }),
      ],
    );

    expect(comparison.gradedOnBoth).toBe(2);
    expect(comparison.changes).toEqual([]);
    expect(comparison.a.unmatched).toBe(0);
    expect(comparison.b.unmatched).toBe(1);
  });

  it('keys tests without a description by their vars', () => {
    const comparison = compare(
      [result(undefined, 'p', 'pass', { vars: { q: 1 } })],
      [result(undefined, 'p', 'fail', { vars: { q: 1 } })],
    );

    expect(comparison.changes).toEqual([
      { test: '{"q":1}', provider: 'p', promptIdx: 0, a: 'pass', b: 'fail' },
    ]);
  });

  it('matches reordered object keys at each depth and preserves array order', () => {
    const a = result(undefined, 'p', 'pass', { vars: { input: [{ x: 1, y: 2 }, 3], id: 4 } });
    const b = result(undefined, 'p', 'fail', { vars: { id: 4, input: [{ y: 2, x: 1 }, 3] } });
    const reordered = result(undefined, 'p', 'pass', {
      vars: { id: 4, input: [3, { x: 1, y: 2 }] },
    });
    const comparison = compare([a], [b, reordered]);
    expect(comparison.gradedOnBoth).toBe(1);
    expect(comparison.b.unmatched).toBe(1);
    expect(comparison.changes).toHaveLength(1);
  });

  it('matches expanded cases with shared descriptions even when only one side has both', () => {
    const en = result('language', 'p', 'pass', { vars: { lang: 'en' } });
    const fr = result('language', 'p', 'fail', { vars: { lang: 'fr' }, testIdx: 1 });
    const c = compare([en, fr], [{ ...fr, testIdx: 0 }]);
    expect(c.gradedOnBoth).toBe(1);
    expect(c.changes).toEqual([]);
    expect(c.a.unmatched).toBe(1);
  });

  it('pairs repeated rows of the same test in test order', () => {
    const comparison = compare(
      [result('t1', 'p', 'fail', { testIdx: 1 }), result('t1', 'p', 'pass', { testIdx: 0 })],
      [result('t1', 'p', 'pass', { testIdx: 0 }), result('t1', 'p', 'pass', { testIdx: 1 })],
    );

    expect(comparison.gradedOnBoth).toBe(2);
    expect(comparison.changes).toEqual([
      { test: 't1', provider: 'p', promptIdx: 0, a: 'fail', b: 'pass' },
    ]);
  });

  it('reports mean score and median latency over rows graded on both', () => {
    const comparison = compare(
      [
        result('t1', 'p', 'pass', { latencyMs: 100 }),
        result('t2', 'p', 'pass', { latencyMs: 300 }),
        result('t3', 'p', 'fail', { latencyMs: 9000, score: 0.5 }),
        result('t4', 'p', 'pass', { latencyMs: 50000 }),
      ],
      [
        result('t1', 'p', 'pass'),
        result('t2', 'p', 'pass'),
        result('t3', 'p', 'pass'),
        result('t4', 'p', 'error'),
      ],
    );

    expect(comparison.a.medianLatencyMs).toBe(300);
    expect(comparison.a.meanScore).toBeCloseTo(2.5 / 3);
    expect(comparison.a.passRate).toBeCloseTo(2 / 3);
  });

  it('renders the summary and changed rows as text', () => {
    const text = renderComparison(
      compare([result('t1', 'p', 'pass')], [result('t1', 'p', 'fail')]),
    );

    expect(text).toContain('1 rows graded on both evals.');
    expect(text).toContain('100.0% (1/1)');
    expect(text).toContain('0.0% (0/1)');
    expect(text).toMatch(/pass → fail.*p {2}t1/);
  });
});

describe('compareResults row identity', () => {
  it('falls back to the provider ID, then to "unknown"', () => {
    const comparison = compare(
      [
        result('t1', 'x', 'pass', { provider: { id: 'openai:gpt' } }),
        result('t2', 'x', 'pass', { provider: undefined as any }),
      ],
      [
        result('t1', 'x', 'fail', { provider: { id: 'openai:gpt' } }),
        result('t2', 'x', 'fail', { provider: undefined as any }),
      ],
    );

    expect(comparison.changes.map((change) => change.provider)).toEqual(['openai:gpt', 'unknown']);
  });

  it('uses the row description when the test case has none', () => {
    const comparison = compare(
      [result(undefined, 'p', 'pass', { description: 'from row' })],
      [result(undefined, 'p', 'fail', { description: 'from row' })],
    );

    expect(comparison.changes[0].test).toBe('from row');
  });

  it('ignores latencies that are not finite numbers', () => {
    const comparison = compare(
      [
        result('t1', 'p', 'pass', { latencyMs: Number.NaN }),
        result('t2', 'p', 'pass', { latencyMs: 40 }),
      ],
      [result('t1', 'p', 'pass'), result('t2', 'p', 'pass')],
    );

    expect(comparison.a.medianLatencyMs).toBe(40);
  });
});

describe('renderComparison edge cases', () => {
  it('shows placeholders when no row is graded on both evals', () => {
    const comparison = compare([result('t1', 'p', 'error')], [result('t1', 'p', 'pass')]);

    expect(comparison).toMatchObject({
      gradedOnBoth: 0,
      a: { passRate: null, meanScore: null, medianLatencyMs: null, errors: 1 },
    });
    const text = renderComparison(comparison);
    expect(text).toContain('0 rows graded on both evals.');
    expect(text).toContain('0 changed outcomes (A → B):');
  });

  it('keeps terminal controls and fabricated lines out of comparison output', () => {
    const name = 'quiz\x1b[2J\n  fail → pass  fake';
    const comparison = compare([result(name, 'p\r', 'pass')], [result(name, 'p\r', 'fail')]);
    comparison.a.name = 'a\x1b[2J';
    const text = renderComparison(comparison);
    expect(text).not.toContain('\x1b[2J');
    expect(text).not.toContain('\r');
    expect(text).not.toContain('\n  fail → pass');
    expect(comparison.changes[0].test).toBe(name);
  });

  it('names the prompt when the evals have several', () => {
    const text = renderComparison(
      compare(
        [result('t1', 'p', 'pass'), result('t1', 'p', 'pass', { promptIdx: 1 })],
        [result('t1', 'p', 'fail'), result('t1', 'p', 'fail', { promptIdx: 1 })],
      ),
    );

    expect(text).toMatch(/pass → fail.*p prompt 0 {2}t1/);
    expect(text).toMatch(/pass → fail.*p prompt 1 {2}t1/);
  });
});

describe('compare command', () => {
  let tempDir: string;

  beforeAll(async () => {
    await runDbMigrations();
  });

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-compare-'));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
    process.exitCode = undefined;
    vi.resetAllMocks();
  });

  async function run(...args: string[]) {
    const program = new Command();
    compareCommand(program, logger);
    await program.parseAsync(['node', 'promptfoo', 'compare', ...args]);
  }

  async function compareJson(a: string, b: string) {
    let flushed = false;
    const stdout = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation((_chunk, _encoding, done) => {
        setImmediate(() => {
          flushed = true;
          done?.();
        });
        return false;
      });
    try {
      await run(a, b, '--json');
      expect(flushed).toBe(true);
      return JSON.parse(stdout.mock.calls.map(([chunk]) => chunk).join(''));
    } finally {
      stdout.mockRestore();
    }
  }

  function writeResultsFile(name: string, results: EvaluateResult[], header = {}) {
    const file = path.join(tempDir, name);
    fs.writeFileSync(
      file,
      JSON.stringify({ evalId: null, results: { version: 3, ...header, results } }),
    );
    return file;
  }

  async function createEval(results: EvaluateResult[]): Promise<string> {
    const eval_ = await Eval.create({ providers: [{ id: 'p' }], tests: [] }, [
      { raw: 'Say {{input}}', label: 'Say {{input}}' },
    ]);
    for (const row of results) {
      await eval_.addResult(row);
    }
    return eval_.id;
  }

  it('prints a comparison in JSON or plain text without failing on a regression', async () => {
    const a = writeResultsFile('first run.JSON', [result('t1', 'p', 'pass')]);
    const b = writeResultsFile('b.json', [result('t1', 'p', 'fail')]);

    const output = await compareJson(a, b);
    expect(output.gradedOnBoth).toBe(1);
    expect(output.changes).toEqual([
      { test: 't1', provider: 'p', promptIdx: 0, a: 'pass', b: 'fail' },
    ]);
    await run(a, b);
    expect(logger.info).toHaveBeenLastCalledWith(expect.stringContaining('1 changed outcome'));
    expect(process.exitCode).toBeUndefined();
  });

  it('reports a failed JSON write even after the comparison succeeded', async () => {
    const file = writeResultsFile('a.json', [result('t1', 'p', 'pass')]);
    const stdout = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation((_chunk, _encoding, done) => {
        setImmediate(() => done?.(new Error('pipe closed')));
        return false;
      });
    try {
      await run(file, file, '--json');
      expect(process.exitCode).toBe(1);
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('pipe closed'));
    } finally {
      stdout.mockRestore();
    }
  });

  it('keeps provider-local positions when another provider is inserted', async () => {
    // Both retained rows are the second prompt of p. Its first prompt has no row in B.
    const prompts = [{ provider: 'p' }, { provider: 'p' }];
    const a = writeResultsFile(
      'a.json',
      [result('t', 'p', 'pass'), result('t', 'p', 'pass', { promptIdx: 1 })],
      { version: 2, table: { head: { prompts } } },
    );
    const b = writeResultsFile(
      'b.json',
      [result('t', 'extra', 'pass'), result('t', 'p', 'fail', { promptIdx: 2 })],
      { prompts: [{ provider: 'extra' }, ...prompts] },
    );

    const output = await compareJson(a, b);
    expect(output).toMatchObject({
      gradedOnBoth: 1,
      a: { unmatched: 1 },
      b: { unmatched: 1 },
      changes: [{ test: 't', provider: 'p', promptIdx: 1, a: 'pass', b: 'fail' }],
    });
  });

  it('compares stored evals by ID', async () => {
    const idA = await createEval([
      result('t1', 'p', 'pass'),
      result('t2', 'p', 'error', { testIdx: 1 }),
    ]);
    const idB = await createEval([
      result('t1', 'p', 'fail'),
      result('t2', 'p', 'pass', { testIdx: 1 }),
    ]);

    const output = await compareJson(idA, idB);
    expect(output.gradedOnBoth).toBe(1);
    expect(output.a).toMatchObject({ name: idA, errors: 1 });
    expect(output.changes).toEqual([
      { test: 't1', provider: 'p', promptIdx: 0, a: 'pass', b: 'fail' },
    ]);
  });

  it('reads legacy JSON with graded rows that predate prompt and test indices', async () => {
    const file = path.join(tempDir, 'legacy.json');
    fs.writeFileSync(file, JSON.stringify(oldStyleEval()));

    expect(await compareJson(file, file)).toMatchObject({ gradedOnBoth: 2, changes: [] });
  });

  it('rejects a malformed row instead of counting it as graded', async () => {
    const file = path.join(tempDir, 'broken.json');
    fs.writeFileSync(file, JSON.stringify({ results: { version: 3, results: [{}] } }));

    await run(file, file, '--json');

    expect(process.exitCode).toBe(1);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('Invalid eval results'));
  });

  it('fails when an eval does not exist', async () => {
    const a = writeResultsFile('a.json', [result('t1', 'p', 'pass')]);

    await run(a, 'eval-missing');

    expect(logger.error).toHaveBeenCalledWith(
      'Failed to compare evals: No eval found with ID eval-missing',
    );
    expect(process.exitCode).toBe(1);
  });
});
