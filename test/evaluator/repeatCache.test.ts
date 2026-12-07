import { randomUUID } from 'node:crypto';

import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { clearCache, getCache } from '../../src/cache';
import cliState from '../../src/cliState';
import * as esm from '../../src/esm';
import { evaluate } from '../../src/evaluator';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import EvalResult from '../../src/models/evalResult';
import { toPrompt } from './helpers';

import type { BeforeEachExtensionHookContext } from '../../src/evaluatorHelpers';
import type { ApiProvider, TestSuite } from '../../src/types/index';

beforeAll(() => runDbMigrations());
afterEach(async () => {
  vi.restoreAllMocks();
  cliState.resume = false;
  await clearCache();
});

describe('evaluator repeat cache isolation', () => {
  it('reuses each per-test repeat’s own cache entry and discloses its hits in the summary', async () => {
    const key = 'manual-provider-key';
    await getCache().set(key, 'baseline');
    const provider: ApiProvider = {
      id: () => 'target',
      callApi: async (_prompt, context) => {
        const cache = context?.getCache();
        const entry = await cache.get(key);
        if (entry && !context?.bustCache) {
          return { output: entry, cached: true };
        }
        const output = `repeat-${context?.repeatIndex}`;
        await cache.set(key, output);
        return { output, cached: false };
      },
    };
    const suite = {
      providers: [provider],
      prompts: [toPrompt('same input')],
      tests: [{ options: { repeat: 2 } }],
    };
    for (const cached of [false, true]) {
      const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
      await evaluate(suite, record, { maxConcurrency: 1 });
      const summary = await record.toEvaluateSummary();
      expect(summary.results).toMatchObject([
        { response: { output: 'repeat-0', cached } },
        { response: { output: 'repeat-1', cached } },
      ]);
      if (cached) {
        expect(summary.stats.cacheHits).toBe(2);
      } else {
        expect(summary.stats).not.toHaveProperty('cacheHits');
      }
    }
    expect(await getCache().get(key)).toBe('baseline');
  });

  it('shares the same repeat’s cache between beforeEach and afterEach across runs', async () => {
    const observed: unknown[] = [];
    let misses = 0;
    vi.spyOn(esm, 'importModule').mockResolvedValue({
      async beforeEach({ test }: BeforeEachExtensionHookContext) {
        const cache = getCache();
        let ticket = await cache.get<string>('hook-ticket');
        if (!ticket) {
          ticket = `${test.vars?.prefix}-${++misses}`;
          await cache.set('hook-ticket', ticket);
        }
        return { test: { ...test, vars: { ticket } } };
      },
      async afterEach() {
        observed.push(await getCache().get('hook-ticket'));
      },
    });
    const provider: ApiProvider = {
      id: () => 'target',
      callApi: async (_prompt, context) => ({ output: context?.vars.ticket }),
    };
    const suite = {
      providers: [provider],
      prompts: [toPrompt('read ticket')],
      tests: [{ vars: { prefix: 'ticket' } }],
      extensions: ['file://extension.js:beforeEach', 'file://extension.js:afterEach'],
    };
    for (let run = 0; run < 2; run++) {
      const record = await evaluate(suite, new Eval({}), { maxConcurrency: 1, repeat: 2 });
      expect(record.results.map((row) => row.response?.output)).toEqual(['ticket-1', 'ticket-2']);
    }
    expect(observed).toEqual(['ticket-1', 'ticket-2', 'ticket-1', 'ticket-2']);
  });

  it('reuses the original repeat’s select-best verdict on resume and on a fresh run', async () => {
    const target = {
      id: () => 'target',
      callApi: vi.fn(async (prompt: string) => ({ output: prompt })),
    };
    const reads: unknown[] = [];
    let interrupted = true;
    const judge: ApiProvider = {
      id: () => 'judge',
      callApi: async (_prompt, context) => {
        const cache = context?.getCache();
        const entry = await cache.get('favorite');
        reads.push([context?.repeatIndex, entry ?? null]);
        const winner = entry ?? (context?.repeatIndex === 0 ? 'alpha' : 'beta');
        await cache.set('favorite', winner);
        if (interrupted) {
          throw new Error('failed to return verdict');
        }
        const outputs = context?.vars.outputs as string[];
        return { output: String(outputs.indexOf(winner)) };
      },
    };
    const suite: TestSuite = {
      providers: [target],
      prompts: [toPrompt('alpha'), toPrompt('beta')],
      tests: [{ assert: [{ type: 'select-best', value: 'Choose', provider: judge }] }],
    };
    const options = { maxConcurrency: 1, repeat: 2 };
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    await evaluate(suite, record, options);
    expect(reads).toEqual([
      [0, null],
      [1, null],
    ]);
    expect((await record.toEvaluateSummary()).stats.errors).toBe(4);

    // Older rows have index pairs but no repeat linkage.
    for (const row of await EvalResult.findManyByEvalId(record.id)) {
      row.repeatIndex = undefined;
      row.repeatGroupId = undefined;
      await row.save();
    }

    interrupted = false;
    for (const resume of [true, false]) {
      cliState.resume = resume;
      const evaluation = resume
        ? (await Eval.findById(record.id))!
        : await Eval.create({}, suite.prompts, { id: randomUUID() });
      reads.length = 0;
      await evaluate(suite, evaluation, options);
      expect(target.callApi).toHaveBeenCalledTimes(resume ? 4 : 8);
      expect(reads).toEqual([
        [0, 'alpha'],
        [1, 'beta'],
      ]);
      const summary = await evaluation.toEvaluateSummary();
      expect(summary.stats).toMatchObject({ errors: 0, successes: 2, failures: 2 });
      const winners = summary.results
        .filter((row) => row.success)
        .sort((a, b) => a.testIdx - b.testIdx);
      expect(winners).toMatchObject([
        { testIdx: 0, response: { output: 'alpha' } },
        { testIdx: 1, response: { output: 'beta' } },
      ]);
    }
  });
});
