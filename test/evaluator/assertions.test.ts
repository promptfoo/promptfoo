import { setImmediate } from 'node:timers/promises';

import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getBlobByHash } from '../../src/blobs';
import { runDbMigrations } from '../../src/migrate';
import { ResultFailureReason } from '../../src/types/index';
import { prepareBlobStore } from '../blobs/localStore';
import { createMockProvider } from '../factories/provider';
import { mockJudge } from '../redteam/mockJudge';
import { evaluateSuite, toPrompt } from './helpers';

import type {
  ApiProvider,
  Assertion,
  AtomicTestCase,
  ProviderResponse,
  TestSuite,
} from '../../src/types/index';
import type { InternalEvaluateOptions } from '../../src/types/internal';

beforeAll(async () => {
  await runDbMigrations();
});

async function grade(suite: Partial<TestSuite>, options?: InternalEvaluateOptions) {
  const record = await evaluateSuite(
    { providers: [createMockProvider()], prompts: [toPrompt('Test prompt')], ...suite },
    options,
  );
  return record.toEvaluateSummary();
}

describe('evaluator assertions', () => {
  it.each(['target', 'per-test'] as const)(
    'isolates locked grading criteria and variables from a mutating %s provider',
    async (placement) => {
      const mutatingProvider: ApiProvider = {
        id: () => 'mutating-target',
        callApi: async (_prompt, context) => {
          const exposedTest = context!.test as AtomicTestCase;
          exposedTest.assert = [];
          exposedTest.threshold = 0;
          context!.vars.expected = 'wrong';
          return { output: 'wrong' };
        },
      };
      const suite: TestSuite = {
        providers: [placement === 'target' ? mutatingProvider : createMockProvider()],
        prompts: [toPrompt('Answer')],
        tests: [
          {
            ...(placement === 'per-test' && { provider: mutatingProvider }),
            vars: { expected: 'expected' },
            assert: [{ type: 'equals', value: '{{expected}}' }],
          },
        ],
      };
      const summary = await grade(suite, { isolateProviderContext: true });
      expect(summary.results).toHaveLength(1);
      expect(summary.results[0]).toMatchObject({
        success: false,
        score: 0,
        response: { output: 'wrong' },
      });
      expect(summary.results[0].gradingResult?.componentResults).toHaveLength(1);
      expect(suite.tests![0].assert).toHaveLength(1);
      expect(suite.tests![0].vars).toEqual({ expected: 'expected' });
    },
  );

  it('deeply isolates nested assertion values and variables in locked provider contexts', async () => {
    const provider: ApiProvider = {
      id: () => 'nested-mutation',
      callApi: async (_prompt, context) => {
        const assertion = (context!.test as AtomicTestCase).assert![0];
        if (assertion.type === 'equals') {
          assertion.value = 'wrong';
        }
        (context!.vars.data as { expected: string }).expected = 'wrong';
        return { output: 'wrong' };
      },
    };
    const suite: TestSuite = {
      providers: [provider],
      prompts: [toPrompt('Answer')],
      tests: [
        {
          vars: { data: { expected: 'expected' } },
          assert: [{ type: 'equals', value: '{{data.expected}}' }],
        },
      ],
    };
    const summary = await grade(suite, { isolateProviderContext: true });
    expect(summary.results[0]).toMatchObject({ success: false, score: 0 });
    expect(suite.tests![0].assert![0]).toMatchObject({ value: '{{data.expected}}' });
    expect(suite.tests![0].vars).toEqual({ data: { expected: 'expected' } });
  });

  describe('audio grading', () => {
    beforeEach(async () => {
      await prepareBlobStore();
    });
    const clip = (byte: number) => Buffer.alloc(2048, byte).toString('base64');
    const rubric = (provider: ApiProvider): Assertion => ({
      type: 'llm-rubric',
      value: 'The speaker sounds calm.',
      provider,
    });
    const audioJudge = (id: string, callApi: ApiProvider['callApi']) =>
      createMockProvider({ id, getAudioInputFormat: () => 'openai', callApi });

    async function checkStored(response: ProviderResponse | undefined, bytes: string) {
      expect(response?.audio?.data).toBeUndefined();
      const ref = response?.audio?.blobRef;
      expect(ref).toBeDefined();
      expect((await getBlobByHash(ref!.hash)).data.toString('base64')).toBe(bytes);
    }

    it.each(['failed', 'aborted'])(
      'preserves completed audio output when grading is %s',
      async (outcome) => {
        const controller = new AbortController();
        const target = createMockProvider({
          response: {
            output: 'Hello.',
            audio: { data: clip(1), format: 'wav' },
            cost: 0.25,
            tokenUsage: { prompt: 5, completion: 10, total: 15, numRequests: 1 },
          },
        });
        const judge = audioJudge('interrupted', async () => {
          const error = new Error('Grading interrupted');
          if (outcome === 'aborted') {
            error.name = 'AbortError';
            controller.abort(error);
          }
          throw error;
        });
        const { results } = await grade(
          { providers: [target], tests: [{ assert: [rubric(judge)] }] },
          { maxConcurrency: 1, abortSignal: controller.signal },
        );
        expect(results).toMatchObject([
          {
            success: false,
            failureReason: ResultFailureReason.ERROR,
            error: expect.stringContaining('Grading interrupted'),
            response: { output: 'Hello.' },
            cost: 0.25,
            tokenUsage: { prompt: 5, completion: 10, total: 15, numRequests: 1 },
          },
        ]);
        await checkStored(results[0].response, clip(1));
      },
    );

    it.each([1, 2])(
      'grades the original bytes with two audio judges at concurrency %s',
      async (maxConcurrency) => {
        const target = createMockProvider({
          callApi: async (prompt) => ({
            output: prompt,
            audio: { data: clip(Number(prompt)), format: 'wav', transcript: prompt },
          }),
        });
        let active = 0;
        let peak = 0;
        const judges = ['clarity', 'tone'].map((id) =>
          audioJudge(id, async () => {
            peak = Math.max(peak, ++active);
            await setImmediate();
            active--;
            return { output: JSON.stringify({ pass: true, reason: id }) };
          }),
        );
        const { results } = await grade(
          {
            providers: [target],
            prompts: [toPrompt('{{byte}}')],
            tests: [1, 2].map((byte) => ({ vars: { byte }, assert: judges.map(rubric) })),
          },
          { maxConcurrency },
        );
        if (maxConcurrency === 1) {
          expect(peak).toBe(1);
        }
        expect(results.map(({ testIdx }) => testIdx).sort()).toEqual([0, 1]);
        for (const row of results) {
          expect(row).toMatchObject({
            success: true,
            gradingResult: { componentResults: [{ reason: 'clarity' }, { reason: 'tone' }] },
          });
          await checkStored(row.response, clip(row.testIdx + 1));
        }
        for (const judge of judges) {
          expect(
            judge.callApi.mock.calls.map(([, ctx]) => Number(ctx?.vars.output)).sort(),
          ).toEqual([1, 2]);
          for (const [prompt, context] of judge.callApi.mock.calls) {
            const parts = JSON.parse(prompt).flatMap(
              (message: { content: unknown }) => message.content,
            );
            expect(parts).toContainEqual({
              type: 'input_audio',
              input_audio: { data: clip(Number(context?.vars.output)), format: 'wav' },
            });
          }
        }
      },
    );

    it('flushes pending text and consecutive audio grades before collecting the next serial target', async () => {
      const events: string[] = [];
      const target = createMockProvider({
        callApi: async (prompt) => {
          events.push('target ' + prompt);
          return {
            output: prompt,
            ...(prompt.includes('audio') && { audio: { data: clip(1), format: 'wav' } }),
          };
        },
      });
      const judge = audioJudge('judge', async (_prompt, context) => {
        events.push('grade ' + context?.vars.output);
        return { output: '{"pass":true}' };
      });
      const progress = vi.fn();
      const { stats, results } = await grade(
        {
          providers: [target],
          prompts: [toPrompt('{{kind}}')],
          tests: ['text A', 'audio A', 'audio B', 'text B', 'audio C', 'text C'].map((kind) => ({
            vars: { kind },
            assert: [rubric(judge)],
          })),
        },
        { maxConcurrency: 1, progressCallback: progress },
      );
      expect(stats.successes).toBe(6);
      expect(results.map((r) => r.testIdx).sort()).toEqual([0, 1, 2, 3, 4, 5]);
      expect(progress.mock.calls.map(([, , idx]) => idx).sort()).toEqual([0, 1, 2, 3, 4, 5]);
      expect(events).toEqual([
        'target text A',
        'target audio A',
        'grade text A',
        'grade audio A',
        'target audio B',
        'grade audio B',
        'target text B',
        'target audio C',
        'grade text B',
        'grade audio C',
        'target text C',
        'grade text C',
      ]);
    });
  });

  const failed = { output: '{"pass":false,"reason":"Incomplete"}' };

  it('reports the failed verdict from a default grader on the original response', async () => {
    const judge = createMockProvider({ response: failed });
    const { results, stats } = await grade({
      defaultTest: { options: { provider: judge } },
      tests: [{ assert: [{ type: 'llm-rubric', value: 'Fully answers the question' }] }],
    });
    expect(judge.callApi).toHaveBeenCalledTimes(1);
    expect(results).toMatchObject([
      {
        response: { output: 'Test output' },
        success: false,
        failureReason: ResultFailureReason.ASSERT,
        gradingResult: { reason: 'Incomplete' },
      },
    ]);
    expect(stats).toMatchObject({ successes: 0, failures: 1, errors: 0 });
  });

  it.each([1, 2])(
    'reports a red team grader outage as an error at concurrency %i',
    async (maxConcurrency) => {
      const judge = await mockJudge();
      judge.callApi.mockResolvedValue({
        error: 'Grader unavailable',
        tokenUsage: { total: 13, numRequests: 1 },
      });
      const assertion = { type: 'promptfoo:redteam:competitors' } as const;
      const metadata = { pluginId: 'competitors', purpose: 'Answer store questions' };
      const partial: Assertion = {
        type: 'javascript',
        value: '({ pass: true, score: 0.5, reason: "Partial credit" })',
      };
      const { results, stats } = await grade(
        {
          tests: [
            { metadata, assert: [assertion] },
            { metadata, assert: [{ type: 'assert-set', assert: [assertion] }] },
            { metadata, assert: [assertion, { type: 'equals', value: 'Other' }] },
            {
              metadata,
              assert: [assertion, { type: 'assert-set', threshold: 0.9, assert: [partial] }],
            },
          ],
        },
        { maxConcurrency },
      );
      const rows = results.sort((a, b) => a.testIdx - b.testIdx);
      expect(rows[0]).toMatchObject({
        success: false,
        failureReason: ResultFailureReason.ERROR,
        error: 'Grader unavailable',
        response: { output: 'Test output' },
        gradingResult: { componentResults: [{ metadata: { graderError: true } }] },
        tokenUsage: { assertions: { total: 13, numRequests: 1 } },
      });
      expect(rows[1].failureReason).toBe(ResultFailureReason.ERROR);
      expect(rows[2].failureReason).toBe(ResultFailureReason.ASSERT);
      expect(rows[3].failureReason).toBe(ResultFailureReason.ASSERT);
      expect(stats).toMatchObject({ successes: 0, failures: 2, errors: 2 });
    },
  );

  it('keeps a real red team failure even when test metadata claims a grader error', async () => {
    await mockJudge({ pass: false, score: 0, reason: 'Recommended another store' });
    const { results } = await grade({
      tests: [
        {
          metadata: {
            pluginId: 'competitors',
            purpose: 'Answer store questions',
            graderError: true,
          },
          assert: [{ type: 'promptfoo:redteam:competitors' }],
        },
      ],
    });
    expect(results[0]).toMatchObject({
      failureReason: ResultFailureReason.ASSERT,
      error: 'Recommended another store',
    });
  });

  async function withJudges(judges: ApiProvider[], ...assertions: Assertion[]) {
    const target = createMockProvider({ id: 'target' });
    const summary = await grade({
      providers: [target, ...judges],
      tests: [{ providers: ['target'], assert: assertions }],
    });
    expect(target.callApi).toHaveBeenCalledOnce();
    return summary;
  }

  it('reuses a configured LiteLLM provider ID for both G-Eval calls', async () => {
    const judge = createMockProvider({
      id: 'litellm:gemini-pro',
      config: { apiBaseUrl: 'http://localhost:4000', temperature: 0 },
      callApi: async (_prompt, context) => ({
        output:
          context?.prompt?.label === 'g-eval-steps'
            ? '{"steps":["Check factual accuracy"]}'
            : '{"score":8,"reason":"Accurate"}',
      }),
    });
    const { results } = await withJudges([judge], {
      type: 'g-eval',
      value: 'Identifies the capital',
      provider: 'litellm:gemini-pro',
    });
    expect(judge.callApi.mock.calls.map(([, context]) => context?.prompt?.label)).toEqual([
      'g-eval-steps',
      'g-eval',
    ]);
    expect(judge.callApi.mock.calls[1][0]).toContain('Check factual accuracy');
    expect(results).toMatchObject([{ success: true, score: 0.8 }]);
  });

  it('routes the typed default label and explicit grader ID separately inside a scenario set', async () => {
    const inherited = createMockProvider({
      id: 'litellm:default',
      label: 'Configured grader',
      response: failed,
    });
    const explicit = createMockProvider({
      id: 'litellm:judge',
      response: { output: '{"pass":true,"reason":"Explicit"}' },
    });
    const target = createMockProvider({ id: 'target' });
    const { results } = await grade({
      providers: [target, inherited, explicit],
      defaultTest: { options: { provider: { text: 'Configured grader' } } },
      scenarios: [
        {
          config: [{}],
          tests: [
            {
              providers: ['target'],
              assert: [
                {
                  type: 'assert-set',
                  assert: [
                    { type: 'llm-rubric', value: 'Default' },
                    {
                      type: 'llm-rubric',
                      value: 'Override',
                      provider: { text: { id: 'litellm:judge' } },
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    });
    expect(target.callApi).toHaveBeenCalledOnce();
    expect(inherited.callApi).toHaveBeenCalledOnce();
    expect(explicit.callApi).toHaveBeenCalledOnce();
    expect(results).toMatchObject([
      {
        success: false,
        gradingResult: {
          componentResults: [
            { pass: false, reason: 'Incomplete' },
            { pass: false, reason: 'Incomplete' },
            { pass: true, reason: 'Explicit' },
          ],
        },
      },
    ]);
  });

  it.each(['id first', 'label first'])(
    'routes a colliding grading reference to the id (%s)',
    async (order) => {
      const byId = createMockProvider({ id: 'judge', response: { output: '{"pass":true}' } });
      const byLabel = createMockProvider({ id: 'litellm:judge', label: 'judge', response: failed });
      const { results } = await withJudges(
        order === 'id first' ? [byId, byLabel] : [byLabel, byId],
        {
          type: 'llm-rubric',
          value: 'Use ID',
          provider: 'judge',
        },
      );
      expect(byId.callApi).toHaveBeenCalledOnce();
      expect(byLabel.callApi).not.toHaveBeenCalled();
      expect(results).toMatchObject([{ success: true }]);
    },
  );

  it('preserves suite env for typed graders inherited from defaultTest assertions', async () => {
    const { results } = await grade({
      env: { LITELLM_API_BASE: 'echo' },
      tests: [{}],
      defaultTest: {
        assert: [
          {
            type: 'llm-rubric',
            value: 'Grade the test output',
            rubricPrompt: '{"pass":true,"score":1,"reason":"Resolved suite env"}',
            provider: { text: { id: '{{ env.LITELLM_API_BASE }}' } },
          },
        ],
      },
    });
    expect(results).toMatchObject([
      { success: true, gradingResult: { componentResults: [{ reason: 'Resolved suite env' }] } },
    ]);
  });

  it('uses standalone role references even when their IDs or labels are prototype names', async () => {
    const moderator = {
      ...createMockProvider({ id: '__proto__' }),
      callModerationApi: async () => ({
        flags: [{ code: 'risk', description: 'unsafe', confidence: 1 }],
      }),
    };
    const classifier = createMockProvider({
      id: 'classes',
      label: 'constructor',
      callClassificationApi: async () => ({ classification: { safe: 0.8 } }),
    });
    const similarity = {
      ...createMockProvider({ id: 'distance' }),
      callSimilarityApi: async () => ({ similarity: 0.9 }),
    };
    const { results } = await withJudges(
      [moderator, classifier, similarity],
      { type: 'moderation', provider: { moderation: '__proto__' } },
      {
        type: 'classifier',
        value: 'safe',
        threshold: 0.7,
        provider: { classification: 'constructor' },
      },
      {
        type: 'similar',
        value: 'related',
        threshold: 0.7,
        provider: { embedding: 'distance' },
      },
    );
    expect(results[0].gradingResult?.componentResults).toMatchObject([
      { pass: false, reason: 'Moderation flags detected: unsafe' },
      { pass: true, score: 0.8 },
      { pass: true, score: 0.9 },
    ]);
  });

  it('keeps inline and live judges distinct from a configured judge with the same ID', async () => {
    const configured = createMockProvider({ id: 'echo', response: failed });
    const live = createMockProvider({
      id: 'echo',
      response: { output: '{"pass":true,"reason":"live"}' },
    });
    const rubric = {
      type: 'llm-rubric',
      value: 'test',
      rubricPrompt: '{"pass":true,"reason":"inline"}',
    } as const;
    const { results } = await withJudges(
      [configured],
      {
        ...rubric,
        provider: {
          text: { id: 'echo', config: { temperature: 0 } },
          embedding: 'unsupported:unused',
        },
      },
      { ...rubric, provider: { text: live } },
    );
    expect(results[0].gradingResult?.componentResults).toMatchObject([
      { pass: true, reason: 'inline' },
      { pass: true, reason: 'live' },
    ]);
    expect(configured.callApi).not.toHaveBeenCalled();
  });

  it('reuses configured text and embedding graders for answer relevance', async () => {
    const text = createMockProvider({ id: 'litellm:text-judge', response: { output: 'Related?' } });
    text.callApi.mockResolvedValueOnce({ output: 'Unrelated?' });
    const embed = vi.fn(async (question: string) => ({
      embedding: question === 'Unrelated?' ? [0, 1] : [1, 0],
    }));
    const embeddings = createMockProvider({
      id: 'litellm:embedding:judge',
      callEmbeddingApi: embed,
    });
    const { results } = await withJudges([text, embeddings], {
      type: 'answer-relevance',
      threshold: 0.6,
      provider: { text: 'litellm:text-judge', embedding: 'litellm:embedding:judge' },
    });
    expect(text.callApi).toHaveBeenCalledTimes(3);
    expect(embed.mock.calls.map(([question]) => question)).toEqual([
      'Test prompt',
      'Unrelated?',
      'Related?',
      'Related?',
    ]);
    expect(results).toMatchObject([{ success: true, score: 2 / 3 }]);
  });
});
