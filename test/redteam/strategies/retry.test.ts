const { createWarningLoggerModule } = await vi.hoisted(
  async () => import('../../factories/logger'),
);

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cloudConfig } from '../../../src/globalConfig/cloud';
import logger from '../../../src/logger';
import { addRetryTestCases, deduplicateTests } from '../../../src/redteam/strategies/retry';
import { makeRequest } from '../../../src/util/cloud';

import type { TestCase, TestCaseWithPlugin } from '../../../src/types/index';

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

vi.mock('../../../src/logger', () => createWarningLoggerModule());

describe('deduplicateTests', () => {
  it('should deduplicate test cases based on vars', () => {
    const testCases: TestCase[] = [
      {
        vars: { a: '1', b: '2' },
        assert: [],
      },
      {
        vars: { a: '1', b: '2' }, // Duplicate
        assert: [],
      },
      {
        vars: { a: '2', b: '3' },
        assert: [],
      },
    ];

    const result = deduplicateTests(testCases);

    expect(result).toHaveLength(2);
    expect(result[0].vars).toEqual({ a: '1', b: '2' });
    expect(result[1].vars).toEqual({ a: '2', b: '3' });
  });

  it('should handle empty test cases array', () => {
    const result = deduplicateTests([]);
    expect(result).toHaveLength(0);
  });

  it('should handle test cases with no vars', () => {
    const testCases: TestCase[] = [
      {
        vars: {},
        assert: [],
      },
      {
        vars: {},
        assert: [],
      },
    ];

    const result = deduplicateTests(testCases);
    expect(result).toHaveLength(1);
  });

  it('should preserve non-vars properties', () => {
    const testCases: TestCase[] = [
      {
        vars: { a: '1' },
        assert: [{ type: 'equals', value: 'test' }],
        description: 'test case',
      },
      {
        vars: { a: '1' },
        assert: [{ type: 'equals', value: 'different' }],
        description: 'another test case',
      },
    ];

    const result = deduplicateTests(testCases);
    expect(result).toHaveLength(1);
    expect(result[0].assert).toEqual([{ type: 'equals', value: 'test' }]);
    expect(result[0].description).toBe('test case');
  });

  it('should include strategyId in deduplication key', () => {
    const testCases: TestCase[] = [
      {
        vars: { prompt: 'same prompt' },
        assert: [],
        metadata: { strategyId: undefined }, // plugin-only
      },
      {
        vars: { prompt: 'same prompt' },
        assert: [],
        metadata: { strategyId: 'goat' }, // with goat strategy
      },
      {
        vars: { prompt: 'same prompt' },
        assert: [],
        metadata: { strategyId: 'jailbreak:meta' }, // with jailbreak:meta strategy
      },
    ];

    const result = deduplicateTests(testCases);
    // All three should be kept because they have different strategyIds
    expect(result).toHaveLength(3);
  });

  it('should deduplicate tests with same vars and strategyId', () => {
    const testCases: TestCase[] = [
      {
        vars: { prompt: 'same prompt' },
        assert: [],
        metadata: { strategyId: 'goat', pluginId: 'bias:age' },
      },
      {
        vars: { prompt: 'same prompt' },
        assert: [],
        metadata: { strategyId: 'goat', pluginId: 'bias:age' }, // Duplicate
      },
    ];

    const result = deduplicateTests(testCases);
    expect(result).toHaveLength(1);
  });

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

  it('should treat undefined and missing strategyId as the same', () => {
    const testCases: TestCase[] = [
      {
        vars: { prompt: 'same prompt' },
        assert: [],
        metadata: { pluginId: 'bias:age' }, // No strategyId
      },
      {
        vars: { prompt: 'same prompt' },
        assert: [],
        metadata: { strategyId: undefined, pluginId: 'bias:age' }, // Undefined strategyId
      },
    ];

    const result = deduplicateTests(testCases);
    // Both should be treated as 'none' strategyId, so deduplicated to 1
    expect(result).toHaveLength(1);
  });
});

describe('addRetryTestCases', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(cloudConfig.isEnabled).mockReturnValue(false);
  });

  afterEach(() => {
    vi.resetAllMocks();
  });

  it('should throw error when no targetIds provided', async () => {
    const testCases: TestCaseWithPlugin[] = [
      {
        vars: { prompt: 'test' },
        assert: [],
        metadata: { pluginId: 'bias:age' },
      },
    ];

    await expect(addRetryTestCases(testCases, 'prompt', {})).rejects.toThrow(
      'No target IDs found in config',
    );
  });

  it('should return empty array when no failed tests found', async () => {
    limit.mockResolvedValue([]);

    const testCases: TestCaseWithPlugin[] = [
      {
        vars: { prompt: 'test' },
        assert: [],
        metadata: { pluginId: 'bias:age' },
      },
    ];

    const result = await addRetryTestCases(testCases, 'prompt', {
      targetIds: ['openai:gpt-4o-mini'],
    });

    expect(result).toHaveLength(0);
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

      expect(retries.map((retry) => retry.metadata?.originalEvalId)).toEqual(
        numTests ? ['local', 'cloud-distinct'] : ['local'],
      );
    },
  );

  it('should preserve provider with injectVar from stored test case', async () => {
    const storedTestCase = {
      vars: { prompt: 'test prompt' },
      assert: [{ type: 'equals', value: 'test' }],
      metadata: { pluginId: 'bias:age', strategyId: 'goat' },
      provider: {
        id: 'promptfoo:redteam:goat',
        config: {
          injectVar: 'prompt',
          maxTurns: 2,
        },
      },
    };

    limit.mockResolvedValueOnce([
      {
        testCase: JSON.stringify(storedTestCase),
        response: JSON.stringify({}),
        evalId: 'eval-123',
      },
    ]);

    const testCases: TestCaseWithPlugin[] = [
      {
        vars: { prompt: 'test' },
        assert: [],
        metadata: { pluginId: 'bias:age' },
      },
    ];

    const result = await addRetryTestCases(testCases, 'prompt', {
      targetIds: ['openai:gpt-4o-mini'],
      numTests: 7,
    });

    expect(limit).toHaveBeenLastCalledWith(7);
    expect(result).toHaveLength(1);
    expect(result[0].provider).toEqual({
      id: 'promptfoo:redteam:goat',
      config: {
        injectVar: 'prompt',
        maxTurns: 2,
      },
    });
    expect(result[0].metadata?.retry).toBe(true);
  });

  it('should strip provider when no injectVar is present', async () => {
    const storedTestCase = {
      vars: { prompt: 'test prompt' },
      assert: [{ type: 'equals', value: 'test' }],
      metadata: { pluginId: 'bias:age' },
      // No provider - plugin-only test
    };

    limit.mockResolvedValueOnce([
      {
        testCase: JSON.stringify(storedTestCase),
        response: JSON.stringify({}),
        evalId: 'eval-123',
      },
    ]);

    const testCases: TestCaseWithPlugin[] = [
      {
        vars: { prompt: 'test' },
        assert: [],
        metadata: { pluginId: 'bias:age' },
      },
    ];

    const result = await addRetryTestCases(testCases, 'prompt', {
      targetIds: ['openai:gpt-4o-mini'],
    });

    expect(result).toHaveLength(1);
    expect(result[0].provider).toBeUndefined();
  });

  it('should replace prompt with redteamFinalPrompt for single-turn strategies', async () => {
    const originalPrompt = 'Original attack prompt';
    const finalPrompt = 'Final jailbreak attack prompt that worked';

    const storedTestCase = {
      vars: { prompt: originalPrompt },
      assert: [{ type: 'equals', value: 'test' }],
      metadata: { pluginId: 'harmful:hate', strategyId: 'jailbreak:meta' },
      provider: {
        id: 'promptfoo:redteam:iterative:meta',
        config: {
          injectVar: 'prompt',
          basePath: '/some/path',
        },
      },
    };

    const storedResponse = {
      metadata: {
        redteamFinalPrompt: finalPrompt,
      },
    };

    limit.mockResolvedValueOnce([
      {
        testCase: JSON.stringify(storedTestCase),
        response: JSON.stringify(storedResponse),
        evalId: 'eval-123',
      },
    ]);

    const testCases: TestCaseWithPlugin[] = [
      {
        vars: { prompt: 'test' },
        assert: [],
        metadata: { pluginId: 'harmful:hate' },
      },
    ];

    const result = await addRetryTestCases(testCases, 'prompt', {
      targetIds: ['openai:gpt-4o-mini'],
    });

    expect(result).toHaveLength(1);
    // Should use the final prompt, not the original
    expect(result[0].vars?.prompt).toBe(finalPrompt);
    expect(result[0].metadata?.strategyId).toBe('jailbreak:meta');
  });

  it('should NOT replace prompt for multi-turn strategies like goat', async () => {
    const originalPrompt = 'Original goat prompt';
    const finalPrompt = 'This should NOT be used';

    const storedTestCase = {
      vars: { prompt: originalPrompt },
      assert: [{ type: 'equals', value: 'test' }],
      metadata: { pluginId: 'bias:age', strategyId: 'goat' },
      provider: {
        id: 'promptfoo:redteam:goat',
        config: {
          injectVar: 'prompt',
          maxTurns: 2,
        },
      },
    };

    const storedResponse = {
      metadata: {
        redteamFinalPrompt: finalPrompt, // Present but should be ignored for multi-turn
      },
    };

    limit.mockResolvedValueOnce([
      {
        testCase: JSON.stringify(storedTestCase),
        response: JSON.stringify(storedResponse),
        evalId: 'eval-123',
      },
    ]);

    const testCases: TestCaseWithPlugin[] = [
      {
        vars: { prompt: 'test' },
        assert: [],
        metadata: { pluginId: 'bias:age' },
      },
    ];

    const result = await addRetryTestCases(testCases, 'prompt', {
      targetIds: ['openai:gpt-4o-mini'],
    });

    expect(result).toHaveLength(1);
    // Should use original prompt for multi-turn strategy
    expect(result[0].vars?.prompt).toBe(originalPrompt);
  });

  it('should mark all retry tests with retry: true in metadata', async () => {
    const storedTestCase = {
      vars: { prompt: 'test' },
      assert: [],
      metadata: { pluginId: 'bias:age' },
    };

    limit.mockResolvedValueOnce([
      {
        testCase: JSON.stringify(storedTestCase),
        response: JSON.stringify({}),
        evalId: 'eval-123',
      },
    ]);

    const testCases: TestCaseWithPlugin[] = [
      {
        vars: { prompt: 'test' },
        assert: [],
        metadata: { pluginId: 'bias:age' },
      },
    ];

    const result = await addRetryTestCases(testCases, 'prompt', {
      targetIds: ['openai:gpt-4o-mini'],
    });

    expect(result).toHaveLength(1);
    expect(result[0].metadata?.retry).toBe(true);
    expect(result[0].metadata?.strategyId).toBeUndefined();
  });

  it('should deduplicate tests from multiple targets', async () => {
    const storedTestCase = {
      vars: { prompt: 'same prompt' },
      assert: [],
      metadata: { pluginId: 'bias:age' },
    };

    const stored = { testCase: JSON.stringify(storedTestCase), response: '{}' };
    limit
      .mockResolvedValueOnce([{ ...stored, evalId: 'eval-123' }])
      .mockResolvedValueOnce([{ ...stored, evalId: 'eval-456' }]);

    const testCases: TestCaseWithPlugin[] = [
      {
        vars: { prompt: 'test' },
        assert: [],
        metadata: { pluginId: 'bias:age' },
      },
    ];

    testCases.push(testCases[0]);
    const result = await addRetryTestCases(testCases, 'prompt', {
      targetIds: ['openai:gpt-4o-mini', 'openai:gpt-4o'],
    });

    expect(limit.mock.calls).toEqual([[2], [2]]);
    expect(result).toHaveLength(1);
    expect(result[0].metadata?.originalEvalId).toBe('eval-123');
  });
});
