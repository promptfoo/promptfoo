import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb } from '../../../src/database/index';
import { evalResultsTable } from '../../../src/database/tables';
import { cloudConfig } from '../../../src/globalConfig/cloud';
import { runDbMigrations } from '../../../src/migrate';
import Eval from '../../../src/models/eval';
import { addRetryTestCases } from '../../../src/redteam/strategies/retry';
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
  it('keeps distinct graders for the same replay without duplicating identical failures', async () => {
    await storeResults(
      ['A', 'B', 'B'].map((value) => ({
        testCase: { ...seed, assert: [{ type: 'equals' as const, value }] },
      })),
    );
    const tests = await addRetryTestCases([seed], 'prompt', { targetIds, numTests: 2 });
    expect(tests).toMatchObject([{ assert: [{ value: 'B' }] }, { assert: [{ value: 'A' }] }]);
  });

  it('looks past shared failures for distinct grading goals on the next target', async () => {
    const record = (target: string, goal: string) => ({
      target,
      testCase: { ...seed, metadata: { ...metadata, goal } },
    });
    await storeResults([record('A', 'one'), record('B', 'two'), record('B', 'one')]);
    const tests = await addRetryTestCases([seed], 'prompt', { targetIds: ['A', 'B'] });
    expect(tests.map((test) => test.metadata?.goal)).toEqual(['one', 'two']);
  });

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

  it('filters by context before limiting and keeps different plugins for the same input', async () => {
    const other = attack('old prompt', 'bias:gender');
    const scoped = (pluginId: string, contextId: string) => ({
      testCase: { vars: other.vars, metadata: { pluginId, contextId } },
    });
    await storeResults([
      scoped(metadata.pluginId, 'guest'),
      scoped(other.metadata.pluginId, 'guest'),
      scoped(metadata.pluginId, 'admin'),
    ]);
    const cases = await addRetryTestCases([seed, other], 'prompt', {
      contextId: 'guest',
      numTests: 1,
      targetIds,
    });
    expect(cases.map(({ metadata }) => metadata?.contextId)).toEqual(['guest', 'guest']);
  });

  it('looks beyond newer failures from other contexts in cloud history', async () => {
    vi.mocked(cloudConfig.isEnabled).mockReturnValue(true);
    const history = [...Array<string>(999).fill('admin'), 'guest'].map((contextId) => ({
      evalId: 'past',
      testCase: { vars: { prompt: contextId }, metadata: { ...metadata, contextId } },
      response: null,
    }));
    const request = vi.spyOn(cloud, 'makeRequest').mockImplementation(async (path) => {
      const limit = Number(new URLSearchParams(path.split('?')[1]).get('limit'));
      return Response.json({ results: history.slice(0, limit) });
    });
    const cases = await addRetryTestCases([seed], 'prompt', { contextId: 'guest', targetIds });
    expect(request).toHaveBeenLastCalledWith(expect.stringContaining('limit=1000'), 'GET');
    expect(cases.map((test) => test.vars?.prompt)).toEqual(['guest']);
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
