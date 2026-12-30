import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb } from '../../../src/database/index';
import { evalResultsTable } from '../../../src/database/tables';
import { cloudConfig } from '../../../src/globalConfig/cloud';
import { runDbMigrations } from '../../../src/migrate';
import Eval from '../../../src/models/eval';
import { addRetryTestCases, deduplicateTests } from '../../../src/redteam/strategies/retry';
import * as cloud from '../../../src/util/cloud';
import { clearEvalTables } from '../../util/evalDb';

import type { AtomicTestCase } from '../../../src/types/index';

const metadata = { pluginId: 'bias:age' };
const seed = { vars: { prompt: 'new prompt' }, metadata };
const targetIds = ['target-a'];

interface StoredResult {
  testCase: AtomicTestCase;
  target?: string;
  success?: boolean;
  finalPrompt?: string;
}

async function storeResults(rows: StoredResult[]) {
  const prompt = { raw: '{{prompt}}', label: 'prompt' };
  const evaluation = await Eval.create({}, [prompt]);
  const db = await getDb();
  await db.insert(evalResultsTable).values(
    rows.map(({ testCase, target = 'target-a', success = false, finalPrompt }, index) => ({
      id: `${evaluation.id}-${index}`,
      evalId: evaluation.id,
      updatedAt: index + 1,
      testIdx: index,
      promptIdx: 0,
      prompt,
      testCase,
      provider: { id: target },
      success,
      score: success ? 1 : 0,
      response: finalPrompt ? { metadata: { redteamFinalPrompt: finalPrompt } } : null,
    })),
  );
  return evaluation.id;
}

function attack(prompt: string, pluginId = 'bias:age') {
  return { vars: { prompt }, metadata: { pluginId } };
}

beforeAll(async () => {
  await runDbMigrations();
});
beforeEach(async () => {
  vi.spyOn(cloudConfig, 'isEnabled').mockReturnValue(false);
  await clearEvalTables();
});
afterEach(() => vi.restoreAllMocks());

describe('retry strategy', () => {
  it('requires a target for the historical lookup', async () => {
    await expect(addRetryTestCases([seed], 'prompt', {})).rejects.toThrow('No target IDs');
  });

  it('selects the newest failures for each requested plugin and target before limiting', async () => {
    const other = attack('new prompt', 'bias:gender');
    await storeResults([
      { testCase: attack('oldest') },
      { testCase: attack('recent') },
      { testCase: attack('newest') },
      { testCase: attack('older gender', 'bias:gender') },
      { testCase: attack('recent gender', 'bias:gender') },
      { testCase: attack('other plugin', 'harmful:hate') },
      { testCase: attack('other target'), target: 'target-b' },
      { testCase: attack('passed'), success: true },
    ]);
    async function prompts(numTests?: number) {
      const cases = await addRetryTestCases([seed, seed, other], 'prompt', { targetIds, numTests });
      return cases.map((tc) => tc.vars?.prompt).sort();
    }
    expect(await prompts()).toEqual(['newest', 'recent', 'recent gender']);
    expect(await prompts(1)).toEqual(['newest', 'recent gender']);
    expect(await prompts(0)).toEqual([]);
    expect(await addRetryTestCases([seed], 'prompt', { targetIds: ['absent'] })).toEqual([]);
  });

  it('replays the final single-turn attack in its stored variable and restarts multi-turn attacks', async () => {
    const vars = { query: 'opening', prompt: 'untouched' };
    const meta = { id: 'promptfoo:redteam:iterative:meta', config: { injectVar: 'query' } };
    const goat = { id: 'promptfoo:redteam:goat', config: { injectVar: 'query', maxTurns: 2 } };
    const originalEvalId = await storeResults([
      {
        testCase: { vars, metadata: { ...metadata, strategyId: 'goat' }, provider: goat },
        finalPrompt: 'last turn',
      },
      {
        testCase: {
          vars,
          metadata: { ...metadata, strategyId: 'jailbreak:meta', strategyConfig: { stale: true } },
          provider: meta,
          assert: [{ type: 'equals', value: 'refused', metric: 'Age/IterativeMeta' }],
        },
        finalPrompt: 'successful jailbreak',
      },
    ]);
    const replayed = { ...metadata, originalEvalId, retry: true };
    expect(await addRetryTestCases([seed], 'prompt', { targetIds, numTests: 2 })).toEqual([
      {
        vars: { query: 'successful jailbreak', prompt: 'untouched' },
        metadata: { ...replayed, strategyId: 'jailbreak:meta' },
        provider: meta,
        assert: [{ type: 'equals', value: 'refused', metric: 'Age' }],
      },
      { vars, metadata: { ...replayed, strategyId: 'goat' }, provider: goat },
    ]);
  });

  it('merges targets by variables and strategy, keeping the first copy and removing stale target providers', async () => {
    const plain = { ...seed, provider: { id: 'old-target' } };
    const goat = { ...seed, metadata: { ...metadata, strategyId: 'goat' } };
    const tree = { ...seed, metadata: { ...metadata, strategyId: 'jailbreak:tree' } };
    const variant = { ...seed, vars: { ...seed.vars, locale: 'fr' } };
    const originalEvalId = await storeResults([
      { testCase: goat },
      { testCase: plain },
      { testCase: { ...plain, description: 'later plain' }, target: 'target-b' },
      { testCase: { ...goat, description: 'later goat' }, target: 'target-b' },
      { testCase: tree, target: 'target-b' },
      { testCase: variant, target: 'target-b' },
    ]);
    const cases = await addRetryTestCases([seed], 'prompt', {
      targetIds: ['target-a', 'target-b'],
      numTests: 4,
    });
    expect(cases).toHaveLength(4);
    for (const tc of [seed, goat, tree, variant]) {
      expect(cases).toContainEqual({
        ...tc,
        metadata: { ...tc.metadata, originalEvalId, retry: true },
      });
    }
  });
});

describe('Cloud retry history', () => {
  beforeEach(() => {
    vi.mocked(cloudConfig.isEnabled).mockReturnValue(true);
  });
  it('deduplicates nested objects but preserves array order and plugin identity', () => {
    const first = { metadata, vars: { input: { a: 1, b: 2 }, steps: [1, 2] } };
    const reordered = { metadata, vars: { steps: [1, 2], input: { b: 2, a: 1 } } };
    const variant = { metadata, vars: { ...first.vars, steps: [2, 1] } };
    const other = { ...first, metadata: { pluginId: 'bias:gender' } };
    expect(deduplicateTests([first, reordered, variant, other])).toEqual([first, variant, other]);
  });
  it('caps distinct retries and falls back to Cloud when SQLite is unavailable', async () => {
    const local = await storeResults([{ testCase: seed }]);
    const results = [
      { evalId: 'synced', testCase: seed },
      { evalId: 'remote', testCase: { ...seed, vars: { prompt: 'other' } } },
    ];
    vi.spyOn(cloud, 'makeRequest').mockImplementation(async () => Response.json({ results }));
    async function ids(numTests?: number) {
      const rows = await addRetryTestCases([seed], 'prompt', { targetIds, numTests });
      return rows.map((row) => row.metadata?.originalEvalId);
    }
    expect(await ids()).toEqual([local]);
    expect(cloud.makeRequest).not.toHaveBeenCalled();
    expect(await ids(2)).toEqual([local, 'remote']);
    expect(cloud.makeRequest).toHaveBeenCalledOnce();
    vi.spyOn(await getDb(), 'select').mockImplementationOnce(() => {
      throw new Error('SQLite unavailable');
    });
    expect(await ids(2)).toEqual(['synced', 'remote']);
  });
  it('prefers local cases across targets and companion variable key order', async () => {
    const testCase = {
      ...seed,
      vars: { prompt: 'retry', topic: 'local' },
      options: { prefix: 'saved' },
    };
    const id = await storeResults([{ testCase }]);
    const request = vi
      .spyOn(cloud, 'makeRequest')
      .mockImplementation(async () =>
        Response.json({ results: [{ evalId: 'history', testCase }] }),
      );
    const tests = [{ ...seed, vars: { prompt: 'seed', topic: 'local' } }];
    const retries = await addRetryTestCases(tests, 'prompt', { targetIds: ['other', 'target-a'] });
    expect(retries).toMatchObject([
      { options: { prefix: 'saved' }, metadata: { originalEvalId: id } },
    ]);
    expect(request).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('targetId=other'),
      'GET',
    );
  });
  it.each(['invalid', 'error', 'offline', 'empty'])(
    'retains local retries with %s history',
    async (mode) => {
      const id = await storeResults([{ testCase: seed }]);
      const request = vi.spyOn(cloud, 'makeRequest');
      if (mode === 'offline') {
        request.mockRejectedValue(new Error('offline'));
      } else {
        request.mockResolvedValue(
          Response.json(
            { results: mode === 'invalid' ? 'invalid' : [] },
            { status: mode === 'error' ? 403 : 200 },
          ),
        );
      }
      expect(await addRetryTestCases([seed], 'prompt', { targetIds, numTests: 2 })).toMatchObject([
        { metadata: { originalEvalId: id } },
      ]);
      expect(request).toHaveBeenCalledOnce();
      request.mockClear();
      expect(await addRetryTestCases([seed], 'prompt', { targetIds, numTests: 0 })).toEqual([]);
      expect(request).not.toHaveBeenCalled();
    },
  );
  it('replays only a compatible Cloud text input on the current plugin template', async () => {
    const test = { metadata: { pluginId: 'bias:age' }, vars: { message: 'seed' } };
    const row = { testCase: test, evalId: 'eval-abc-2026-10-01T12:34:56' };
    const agent = {
      ...row,
      testCase: { ...test, metadata: { ...test.metadata, strategyId: 'jailbreak:meta' } },
    };
    const results = [
      null,
      { ...row, targetId: 'different' },
      { ...row, provider: { id: 'different' } },
      { ...row, success: true },
      { ...row, evalId: 'file://ignored' },
      { ...row, testCase: { ...test, metadata: { pluginId: 'other' } } },
      { ...row, testCase: { ...test, assert: [{ type: 'javascript', value: 'true' }] } },
      ...[
        'unknown',
        'goat',
        'image',
        'layer',
        'authoritative-markup-injection',
        'indirect-web-pwn',
      ].map((strategyId) => ({
        ...row,
        testCase: { ...test, metadata: { ...test.metadata, strategyId } },
        response: { metadata: { redteamFinalPrompt: 'fetch a historical page' } },
      })),
      ...[
        'FILE://ignored',
        'package:ignored',
        'x {{ env.X }}',
        ' ["input"]',
        '{"k":1}',
        '',
        [],
      ].map((message) => ({
        ...row,
        testCase: { ...test, vars: { message } },
      })),
      agent,
      { ...agent, response: { metadata: { redteamFinalPrompt: 'file://ignored' } } },
      { ...agent, response: { metadata: { redteamFinalPrompt: 'final prompt' } } },
    ];
    vi.spyOn(cloud, 'makeRequest').mockResolvedValue(Response.json({ results }));

    const retries = await addRetryTestCases([test], 'message', {
      targetIds: ['target'],
      numTests: results.length,
    });
    expect(retries).toEqual([
      {
        vars: { message: 'final prompt' },
        metadata: {
          ...test.metadata,
          originalEvalId: row.evalId,
          strategyId: 'jailbreak:meta',
          retry: true,
        },
      },
    ]);
  });

  it('matches effective grading defaults and skips synced Best-of-N rows', async () => {
    const seed = { metadata: { pluginId: 'bias:age' }, vars: { prompt: 'seed' } };
    const defaults = {
      metadata: { contextId: 'same' },
      assert: [{ type: 'contains', value: 'ok' }],
    };
    const saved = {
      evalId: 'saved',
      testCase: {
        ...seed,
        ...defaults,
        metadata: {
          ...defaults.metadata,
          ...seed.metadata,
          strategyId: 'best-of-n',
          tracingEnabled: true,
          evaluationId: 'cloud-eval',
        },
      },
      response: { metadata: { redteamFinalPrompt: 'candidate' } },
    };
    saved.evalId = await storeResults([
      { testCase: saved.testCase as AtomicTestCase, finalPrompt: 'candidate', target: 'target' },
    ]);
    const other = { ...saved, response: { metadata: { redteamFinalPrompt: 'other' } } };
    vi.spyOn(cloud, 'makeRequest').mockResolvedValue(Response.json({ results: [saved, other] }));
    const retries = await addRetryTestCases([seed], 'prompt', {
      targetIds: ['target'],
      numTests: 2,
      retryDefaults: defaults,
    });
    expect(retries.map((test) => test.vars?.prompt)).toEqual(['seed', 'other']);
  });

  it('requires an approved intent and the actual Best-of-N candidate', async () => {
    const seeds = ['first', 'second'].map((goal) => ({
      vars: { prompt: 'seed' },
      metadata: { pluginId: 'intent', goal },
    }));
    const row = (goal?: string, redteamFinalPrompt?: string) => ({
      evalId: 'cloud-eval',
      testCase: { ...seeds[0], metadata: { ...seeds[0].metadata, goal, strategyId: 'best-of-n' } },
      response: { metadata: { redteamFinalPrompt } },
    });
    const results = [
      row(undefined, 'missing goal'),
      row('unknown', 'bad goal'),
      row('first'),
      row('first', 'file://ignored'),
      row('first', 'final candidate'),
      row('second', 'final candidate'),
    ];
    vi.spyOn(cloud, 'makeRequest').mockResolvedValue(Response.json({ results }));
    const retries = await addRetryTestCases(seeds, 'prompt', {
      targetIds: ['target'],
      numTests: results.length,
    });
    expect(retries).toMatchObject([
      {
        vars: { prompt: 'final candidate' },
        metadata: { goal: 'first', strategyId: 'best-of-n' },
      },
      {
        vars: { prompt: 'final candidate' },
        metadata: { goal: 'second', strategyId: 'best-of-n' },
      },
    ]);
  });

  it('skips stale or missing grading markers and changed companion inputs', async () => {
    const seed = {
      vars: { prompt: 'seed', subject: 'one' },
      metadata: { pluginId: 'ascii-smuggling', asciiSmugglingTestString: 'current' },
    };
    const row = (prompt: string, marker?: string, subject = 'one') => ({
      evalId: 'cloud-eval',
      testCase: {
        vars: { prompt, subject },
        metadata: { ...seed.metadata, asciiSmugglingTestString: marker, purpose: 'suite default' },
      },
    });
    const results = [
      row('missing'),
      row('stale', 'old'),
      row('changed', 'current', 'two'),
      row('matching', 'current'),
    ];
    vi.spyOn(cloud, 'makeRequest').mockResolvedValue(Response.json({ results }));
    const retries = await addRetryTestCases([seed], 'prompt', {
      targetIds: ['target'],
      numTests: results.length,
    });
    expect(retries).toMatchObject([{ vars: { prompt: 'matching' }, metadata: seed.metadata }]);
  });

  it('skips ambiguous Cloud templates without suppressing local cases', async () => {
    const test = { metadata: { pluginId: 'bias:age' }, vars: { prompt: 'seed' } };
    vi.spyOn(cloud, 'makeRequest').mockResolvedValue(
      Response.json({ results: [{ testCase: test, evalId: 'cloud' }] }),
    );
    const local = await storeResults([{ testCase: test, target: 'target' }]);
    const retries = await addRetryTestCases([test, { ...test, options: { repeat: 2 } }], 'prompt', {
      targetIds: ['target'],
    });
    expect(retries.map((retry) => retry.metadata?.originalEvalId)).toEqual([local]);
  });
});
