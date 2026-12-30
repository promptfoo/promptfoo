import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { gradeTurns, loadOnlineConfig } from '../../../src/commands/online/evaluate';
import { evaluateWithSource } from '../../../src/evaluate';
import { ResultFailureReason } from '../../../src/types/index';
import { readConfig } from '../../../src/util/config/load';
import { maybeLoadFromExternalFile } from '../../../src/util/file';

import type { CapturedTurn } from '../../../src/commands/online/store';
import type { ApiProvider, AtomicTestCase, EvaluateResult } from '../../../src/types/index';

vi.mock('../../../src/evaluate', () => ({ evaluateWithSource: vi.fn() }));
vi.mock('../../../src/util/config/load', () => ({ readConfig: vi.fn() }));
vi.mock('../../../src/util/file', () => ({ maybeLoadFromExternalFile: vi.fn() }));
beforeEach(() => {
  vi.resetAllMocks();
});
afterEach(() => {
  vi.restoreAllMocks();
});

const turn = (turnId: string, output: string, capturedAt: string): CapturedTurn => ({
  version: 1,
  agent: 'generic',
  sessionId: 's',
  turnId,
  input: `request ${turnId}`,
  output,
  capturedAt,
});
const row = (onlineEventId: string, result: Partial<EvaluateResult> = {}) =>
  ({
    success: true,
    failureReason: ResultFailureReason.NONE,
    metadata: { onlineEventId },
    ...result,
  }) as EvaluateResult;
function evaluated(results: EvaluateResult[]) {
  vi.mocked(evaluateWithSource).mockResolvedValue({
    id: 'eval-test',
    getResults: async () => results,
  } as Awaited<ReturnType<typeof evaluateWithSource>>);
}

describe('online grading configuration', () => {
  it.each([
    ['file://rubric.yaml', path.resolve('/trusted/assets/rubric.yaml')],
    // On Windows this URL has a slash in front of the drive letter.
    [pathToFileURL('/trusted/rubric.yaml').href, path.resolve('/trusted/rubric.yaml')],
  ])('loads the external default test %s', async (defaultTest, file) => {
    vi.mocked(readConfig).mockResolvedValue({
      prompts: [],
      basePath: path.resolve('/trusted/assets'),
      defaultTest,
    });
    vi.mocked(maybeLoadFromExternalFile).mockReturnValue({
      assert: [{ type: 'contains', value: 'ok' }],
    });
    const config = await loadOnlineConfig('/trusted/config/grading.yaml');
    expect(maybeLoadFromExternalFile).toHaveBeenCalledWith(`file://${file}`);
    expect(config.grading.assert).toEqual([{ type: 'contains', value: 'ok' }]);
  });

  it('preserves the resolved asset base path and defaults to the config directory', async () => {
    const defaultTest = { assert: [{ type: 'javascript' as const, value: 'file://grade.js' }] };
    vi.mocked(readConfig).mockResolvedValue({
      prompts: [],
      defaultTest,
      basePath: '/trusted/assets',
    });
    expect((await loadOnlineConfig('/trusted/config/grading.yaml')).basePath).toBe(
      '/trusted/assets',
    );
    vi.mocked(readConfig).mockResolvedValue({ prompts: [], defaultTest });
    expect((await loadOnlineConfig('/trusted/config/grading.yaml')).basePath).toBe(
      path.dirname(path.resolve('/trusted/config/grading.yaml')),
    );
  });

  it.each([undefined, { assert: [] }, { vars: { rubric: 'x' } }])(
    'explains in one sentence that defaultTest %j has no assertions',
    async (defaultTest) => {
      vi.mocked(readConfig).mockResolvedValue({ prompts: [], defaultTest } as never);
      await expect(loadOnlineConfig('grading.yaml')).rejects.toThrow(
        /^grading\.yaml must list at least one assertion under defaultTest\.assert$/,
      );
    },
  );

  it.each([
    ['assert', { assert: 'contains' }],
    ['vars', { assert: [{ type: 'contains', value: 'ok' }], vars: 'file://vars.yaml' }],
  ])('names the field %s that makes defaultTest invalid', async (field, defaultTest) => {
    vi.mocked(readConfig).mockResolvedValue({ prompts: [], defaultTest } as never);
    const failure = await loadOnlineConfig('grading.yaml').catch((error: Error) => error.message);
    expect(failure).toMatch(/^Invalid defaultTest in grading\.yaml:\n/);
    expect(failure).toContain(`→ at ${field}`);
  });
});

describe('online grading', () => {
  const turns = new Map([
    ['later', turn('b', '', '2026-01-01T00:00:02.000Z')],
    ['earlier', turn('a', 'first reply', '2026-01-01T00:00:01.000Z')],
  ]);
  async function grade(signal?: AbortSignal) {
    vi.mocked(readConfig).mockResolvedValue({
      description: 'Checks',
      env: { JUDGE_URL: 'http://localhost' },
      providers: ['exec: must-not-run'],
      prompts: ['unrelated'],
      tests: [{ vars: { input: 'wrong' } }],
      defaultTest: {
        assert: [{ type: 'contains', value: 'ok' }],
        options: { provider: 'judge' },
        threshold: 0.5,
        vars: { input: 'wrong', rubric: 'reference' },
        metadata: { onlineEventId: 'wrong', __promptfoo: { literalVars: [] } },
      },
    });
    return gradeTurns(turns, await loadOnlineConfig('/trusted/grading.yaml'), signal);
  }

  it('grades the batch as one private eval, oldest turn first, without calling an agent', async () => {
    evaluated([row('earlier'), row('later')]);
    const { signal } = new AbortController();
    await grade(signal);
    expect(evaluateWithSource).toHaveBeenCalledOnce();
    const [suite, options] = vi.mocked(evaluateWithSource).mock.calls[0];
    expect(options?.abortSignal).toBe(signal);
    expect(suite).toMatchObject({
      description: 'Checks',
      env: { JUDGE_URL: 'http://localhost' },
      sharing: false,
      writeLatestResults: true,
      metadata: { online: true },
    });
    expect(suite.outputPath).toBeUndefined();
    expect(options).toMatchObject({ eventSource: 'online', cache: false, maxConcurrency: 1 });
    const tests = suite.tests as AtomicTestCase[];
    // The captured prompt replaces the configured one and is marked as text, whatever the
    // configuration says.
    expect(tests).toEqual(
      ['earlier', 'later'].map((onlineEventId) => {
        const { agent, sessionId, turnId, capturedAt, input } = turns.get(onlineEventId)!;
        return {
          assert: [{ type: 'contains', value: 'ok' }],
          options: { provider: 'judge' },
          threshold: 0.5,
          vars: { input, rubric: 'reference' },
          metadata: {
            online: true,
            onlineEventId,
            agent,
            sessionId,
            turnId,
            capturedAt,
            __promptfoo: { literalVars: ['input'] },
          },
        };
      }),
    );
    const provider = (suite.providers as ApiProvider[])[0];
    const reply = (test?: AtomicTestCase) =>
      provider.callApi('anything', { vars: {}, prompt: { raw: '', label: '' }, test });
    expect(await reply(tests[0])).toEqual({ output: 'first reply' });
    expect(await reply(tests[1])).toEqual({ output: '' });
    expect(await reply()).toEqual({ error: expect.any(String) });
  });

  it('separates turns that failed their checks from turns that got no verdict', async () => {
    const graderError = { pass: false, score: 0, reason: 'x', metadata: { graderError: true } };
    const failedCheck = { pass: false, score: 0, reason: 'x' };
    evaluated([
      row('earlier', { success: false, failureReason: ResultFailureReason.ASSERT }),
      row('later', { success: false, gradingResult: failedCheck }),
    ]);
    expect(await grade()).toEqual({
      evalId: 'eval-test',
      passed: 0,
      failed: 2,
      ungraded: new Set(),
    });

    evaluated([
      row('earlier', { success: false, failureReason: ResultFailureReason.ERROR }),
      row('later'),
      row('later', {
        success: false,
        gradingResult: { ...failedCheck, componentResults: [failedCheck, graderError] },
      }),
    ]);
    expect(await grade()).toMatchObject({
      passed: 0,
      failed: 0,
      ungraded: new Set(['earlier', 'later']),
    });

    evaluated([row('earlier')]);
    expect(await grade()).toMatchObject({ passed: 1, failed: 0, ungraded: new Set(['later']) });

    // Several rows for one turn: a failed row fails it, and a row without a verdict decides.
    evaluated([
      row('earlier', { success: false, failureReason: ResultFailureReason.ASSERT }),
      row('earlier'),
      row('later', { success: false, failureReason: ResultFailureReason.ERROR }),
      row('later'),
    ]);
    expect(await grade()).toMatchObject({ passed: 0, failed: 1, ungraded: new Set(['later']) });
  });
});
