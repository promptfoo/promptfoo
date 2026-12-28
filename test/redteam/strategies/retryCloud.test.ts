import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cloudConfig } from '../../../src/globalConfig/cloud';
import logger from '../../../src/logger';
import { addRetryTestCases, deduplicateTests } from '../../../src/redteam/strategies/retry';
import { makeRequest } from '../../../src/util/cloud';

import type { TestCaseWithPlugin } from '../../../src/types/index';

const limit = vi.hoisted(() => vi.fn());

vi.mock('../../../src/database/index', () => ({
  getDb: () => ({
    select: vi.fn().mockReturnThis(),
    from: vi.fn().mockReturnThis(),
    where: vi.fn().mockReturnThis(),
    orderBy: vi.fn().mockReturnThis(),
    limit,
  }),
}));

vi.mock('../../../src/globalConfig/cloud', () => ({
  cloudConfig: {
    isEnabled: vi.fn().mockReturnValue(false),
  },
}));

vi.mock('../../../src/util/cloud', () => ({
  makeRequest: vi.fn(),
}));

describe('deduplicateTests', () => {
  it('ignores nested object key order while preserving array order and distinct plugins', () => {
    const first = {
      vars: { input: { a: 1, b: 2 }, steps: ['a', 'b'] },
      metadata: { pluginId: 'first' },
    };
    const reordered = { ...first, vars: { steps: ['a', 'b'], input: { b: 2, a: 1 } } };
    const differentSteps = { ...first, vars: { ...first.vars, steps: ['b', 'a'] } };
    const differentPlugin = { ...first, metadata: { pluginId: 'second' } };
    expect(deduplicateTests([first, reordered, differentSteps, differentPlugin])).toEqual([
      first,
      differentSteps,
      differentPlugin,
    ]);
  });
});

describe('addRetryTestCases', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(logger, 'warn');
    vi.mocked(cloudConfig.isEnabled).mockReturnValue(false);
  });

  afterEach(() => {
    vi.resetAllMocks();
  });

  it.each(['empty', 'unavailable'])('returns cloud failures when SQLite is %s', async (state) => {
    vi.mocked(cloudConfig.isEnabled).mockReturnValue(true);
    vi.mocked(makeRequest).mockResolvedValue(
      new Response(
        JSON.stringify({
          results: [
            {
              testCase: {
                vars: { prompt: 'cloud failure', companion: 'local', extra: 'file://ignored.txt' },
                assert: [{ type: 'equals', value: 'expected', metric: 'Bias/base64' }],
                metadata: {
                  tracingEnabled: true,
                  evaluationId: 'cloud-eval',
                  pluginId: 'bias:age',
                  strategyId: 'base64',
                  strategyConfig: { oldConfig: true },
                },
                provider: { id: 'file://ignored.ts', config: { injectVar: 'prompt' } },
                options: { transform: 'file://ignored.ts' },
                assertScoringFunction: 'file://ignored.ts',
              },
              response: {},
              evalId: 'cloud-eval',
            },
          ],
        }),
      ),
    );
    limit.mockResolvedValue([]);
    if (state === 'unavailable') {
      limit.mockRejectedValueOnce(new Error('SQLite unavailable'));
    }

    const test: TestCaseWithPlugin = {
      vars: { prompt: 'seed', companion: 'local' },
      assert: [{ type: 'equals', value: 'expected', metric: 'Bias' }],
      metadata: { pluginId: 'bias:age' },
    };
    const result = await addRetryTestCases([test], 'prompt', {
      targetIds: ['new-target'],
      numTests: 3,
    });

    expect(makeRequest).toHaveBeenCalledWith(
      'results/failed-tests?pluginId=bias%3Aage&targetId=new-target&limit=3',
      'GET',
    );
    expect(result).toEqual([
      {
        vars: { prompt: 'cloud failure', companion: 'local' },
        assert: [{ type: 'equals', value: 'expected', metric: 'Bias' }],
        metadata: {
          pluginId: 'bias:age',
          strategyId: 'base64',
          strategyConfig: undefined,
          originalEvalId: 'cloud-eval',
          retry: true,
        },
      },
    ]);
  });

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
    vi.mocked(cloudConfig.isEnabled).mockReturnValue(true);
    vi.mocked(makeRequest).mockResolvedValue(Response.json({ results }));
    limit.mockResolvedValue([]);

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
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Skipped incompatible Cloud'));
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
        metadata: { ...defaults.metadata, ...seed.metadata, strategyId: 'best-of-n' },
      },
      response: { metadata: { redteamFinalPrompt: 'candidate' } },
    };
    const other = { ...saved, response: { metadata: { redteamFinalPrompt: 'other' } } };
    vi.mocked(cloudConfig.isEnabled).mockReturnValue(true);
    vi.mocked(makeRequest).mockResolvedValue(Response.json({ results: [saved, other] }));
    limit.mockResolvedValue([saved]);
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
    vi.mocked(cloudConfig.isEnabled).mockReturnValue(true);
    vi.mocked(makeRequest).mockResolvedValue(Response.json({ results }));
    limit.mockResolvedValue([]);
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
    vi.mocked(cloudConfig.isEnabled).mockReturnValue(true);
    vi.mocked(makeRequest).mockResolvedValue(Response.json({ results }));
    limit.mockResolvedValue([]);
    const retries = await addRetryTestCases([seed], 'prompt', {
      targetIds: ['target'],
      numTests: results.length,
    });
    expect(retries).toMatchObject([{ vars: { prompt: 'matching' }, metadata: seed.metadata }]);
  });

  it('skips ambiguous Cloud templates without suppressing local cases', async () => {
    const test = { metadata: { pluginId: 'bias:age' }, vars: { prompt: 'seed' } };
    vi.mocked(cloudConfig.isEnabled).mockReturnValue(true);
    vi.mocked(makeRequest).mockResolvedValue(
      Response.json({ results: [{ testCase: test, evalId: 'cloud' }] }),
    );
    limit.mockResolvedValue([{ testCase: test, evalId: 'local' }]);
    const retries = await addRetryTestCases([test, { ...test, options: { repeat: 2 } }], 'prompt', {
      targetIds: ['target'],
    });
    expect(retries.map((retry) => retry.metadata?.originalEvalId)).toEqual(['local']);
  });

  it.each(['duplicate', 'empty', 'malformed', 'http-error', 'network-error'])(
    'should retain local failures when cloud returns %s',
    async (cloudResult) => {
      vi.mocked(cloudConfig.isEnabled).mockReturnValue(true);
      const storedTestCase = {
        vars: { prompt: 'stored failure' },
        metadata: { pluginId: 'bias:age' },
      };
      if (cloudResult === 'network-error') {
        vi.mocked(makeRequest).mockRejectedValue(new Error('Cloud unavailable'));
      } else {
        const cases: Record<string, unknown> = {
          duplicate: [{ testCase: storedTestCase, response: {}, evalId: 'cloud-eval' }],
          malformed: { testCase: storedTestCase },
        };
        vi.mocked(makeRequest).mockResolvedValue(
          new Response(JSON.stringify({ results: cases[cloudResult] ?? [] }), {
            status: cloudResult === 'http-error' ? 503 : 200,
          }),
        );
      }
      limit.mockResolvedValue([
        {
          testCase: JSON.stringify(storedTestCase),
          response: JSON.stringify({}),
          evalId: 'local-eval',
        },
      ]);

      const result = await addRetryTestCases(
        [{ vars: { prompt: 'seed' }, metadata: { pluginId: 'bias:age' } }],
        'prompt',
        { targetIds: ['target'] },
      );

      expect(result).toHaveLength(1);
      expect(result[0].vars).toEqual(storedTestCase.vars);
      expect(result[0].metadata).toMatchObject({
        pluginId: 'bias:age',
        originalEvalId: 'local-eval',
        retry: true,
      });
    },
  );

  it.each([undefined, 2])(
    'caps distinct retries across both sources with numTests=%s',
    async (numTests) => {
      const seed = {
        vars: { prompt: 'seed', companion: 'one' },
        metadata: { pluginId: 'bias:age' },
      };
      const saved = { ...seed, vars: { prompt: 'duplicate', companion: 'one' } };
      const distinct = { ...seed, vars: { ...seed.vars, prompt: 'cloud only' } };
      vi.mocked(cloudConfig.isEnabled).mockReturnValue(true);
      const duplicateRow = { testCase: saved, evalId: 'cloud-duplicate' };
      const distinctRow = { testCase: distinct, evalId: 'cloud-distinct' };
      vi.mocked(makeRequest).mockResolvedValue(
        Response.json({ results: numTests ? [duplicateRow, distinctRow] : [distinctRow] }),
      );
      limit.mockResolvedValue([{ testCase: saved, evalId: 'local' }]);

      const retries = await addRetryTestCases([seed], 'prompt', {
        targetIds: ['target'],
        numTests,
      });

      expect(makeRequest).toHaveBeenCalledTimes(numTests ? 1 : 0);
      expect(retries.map((retry) => retry.metadata?.originalEvalId)).toEqual(
        numTests ? ['local', 'cloud-distinct'] : ['local'],
      );
    },
  );
});
