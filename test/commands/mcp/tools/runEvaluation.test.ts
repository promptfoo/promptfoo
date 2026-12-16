import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { aroundEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { withCacheEnabled } from '../../../../src/cache';
import cliState from '../../../../src/cliState';
import { formatEvaluationResults } from '../../../../src/commands/mcp/lib/resultFormatter';
import { runDbMigrations } from '../../../../src/migrate';
import { createEvaluateResult, createEvaluateSummaryV2 } from '../../../factories/eval';
import { mockHttp } from '../../../providers/mockHttp';
import { clearEvalTables } from '../../../util/evalDb';
import { createTempDir, mockProcessEnv, removeTempDir } from '../../../util/utils';
import { mcpSession } from '../session';

const tool = 'run_evaluation';
const topic = 'garden bed'.repeat(50);
const config = {
  prompts: [{ raw: '{{topic}}', label: 'prompt1' }],
  providers: ['echo'],
  tests: [{ vars: { topic }, assert: [{ type: 'equals', value: topic }] }],
};

describe('running evaluations over MCP', () => {
  const session = mcpSession();
  const send = mockHttp('ANTHROPIC_');
  let configPath: string;
  beforeAll(async () => {
    await runDbMigrations();
  });
  aroundEach((run) => withCacheEnabled(false, run));
  beforeEach(async () => {
    await clearEvalTables();
    const dir = createTempDir();
    configPath = join(dir, 'config.json');
    const { basePath, config, selectedProviderConfigs } = cliState;
    const restore = mockProcessEnv({
      ANTHROPIC_API_KEY: 'key',
      PROMPTFOO_DISABLE_TELEMETRY: 'true',
    });
    const previousExitCode = process.exitCode;
    return async () => {
      process.exitCode = previousExitCode;
      restore();
      Object.assign(cliState, { basePath, config, selectedProviderConfigs });
      removeTempDir(dir);
      await clearEvalTables();
    };
  });
  function save(overrides: Record<string, unknown> = {}) {
    writeFileSync(configPath, JSON.stringify({ ...config, ...overrides }));
  }
  const run = (args: Record<string, unknown> = {}) => session.call(tool, { configPath, ...args });

  it.each([false, true])(
    'selects the advertised Anthropic model (also selecting echo: %s)',
    async (mixed) => {
      save({ providers: ['anthropic:messages:claude-sonnet-5', 'echo'] });
      const advertised = await session.anthropicExample(tool, 'providerFilter');
      send.mockResolvedValueOnce(
        Response.json({
          content: [{ type: 'text', text: topic }],
          usage: { input_tokens: 1, output_tokens: 1 },
          stop_reason: 'end_turn',
        }),
      );
      const result = await run({ providerFilter: mixed ? ['echo', advertised] : advertised });
      const ids = mixed ? ['anthropic:claude-sonnet-5', 'echo'] : ['anthropic:claude-sonnet-5'];
      expect(result.configuration.providers.ids).toEqual(ids);
      expect(result.results.stats).toMatchObject({ successes: ids.length, failures: 0, errors: 0 });
      expect(result.results.results[0].prompt.raw).toBe(topic.slice(0, 97) + '...');
      expect(send).toHaveBeenCalledOnce();
      const request = send.mock.calls[0][0];
      expect(request.url).toBe('https://api.anthropic.com/v1/messages');
      expect((await request.json()).model).toBe('claude-sonnet-5');
    },
  );

  it.each([
    { indices: 0, outputs: ['Hello gardening'] },
    { indices: [2, 0], outputs: ['Hello third', 'Hello gardening'] },
    { indices: { start: 1, end: 2 }, outputs: ['Hello second'] },
  ])('runs the selected tests $indices', async ({ indices, outputs }) => {
    save({
      providers: [
        { id: 'echo', label: 'modelXv1' },
        { id: 'echo', label: 'model.v1' },
      ],
      prompts: ['unused', 'Hello {{topic}}'],
      tests: ['gardening', 'second', 'third'].map((name) => ({ vars: { topic: name } })),
    });
    const { results } = await run({
      providerFilter: 'model.v1',
      promptFilter: '1',
      testCaseIndices: indices,
      maxConcurrency: 1,
    });
    expect(results.results).toMatchObject(
      outputs.map((output) => ({ provider: { label: 'model.v1' }, response: { output } })),
    );
    expect(results.pagination).toEqual({
      totalResults: outputs.length,
      limit: 20,
      offset: 0,
      hasMore: false,
      returnedCount: outputs.length,
    });
  });

  it('paginates the full run and formats a failed assertion and its truncated output', async () => {
    save({
      tests: [
        ...config.tests,
        { vars: { topic: 'x'.repeat(201) }, assert: [{ type: 'equals', value: 'expected' }] },
        { vars: { topic: 'last' } },
      ],
    });
    const data = await run({ resultLimit: 1, resultOffset: 1, maxConcurrency: 1 });
    expect(data.results.pagination).toEqual({
      totalResults: 3,
      offset: 1,
      limit: 1,
      returnedCount: 1,
      hasMore: true,
    });
    expect(data.results.results).toMatchObject([
      {
        index: 1,
        provider: { id: 'echo' },
        response: { output: 'x'.repeat(197) + '...' },
        eval: { success: false, score: 0, failureReason: 'assertion_failed' },
        assertions: {
          totalAssertions: 1,
          passedAssertions: 0,
          failedAssertions: 1,
          componentResults: [{ type: 'equals', pass: false }],
        },
      },
    ]);
    expect(data.prompts).toMatchObject([
      { label: 'prompt1', provider: 'echo', metrics: { testPassCount: 2, testFailCount: 1 } },
    ]);
  });

  it.each([
    [{ promptFilter: ['0', 'topic'] }, 'Cannot mix numeric indices'],
    [{ promptFilter: 'missing.*' }, 'No prompts found after applying filter'],
    [{ providerFilter: 'not-configured' }, 'No providers matched filter'],
    [{ resultLimit: 101 }, '100'],
  ])('diagnoses invalid selection %j', async (args, message) => {
    save({ providers: ['anthropic:messages:claude-sonnet-5'] });
    expect(await session.error(tool, { configPath, ...args })).toContain(message);
    expect(send).not.toHaveBeenCalled();
  });

  it('keeps the session usable after failing to resolve a config', async () => {
    save({ prompts: [] });
    expect(await session.error(tool, { configPath, promptFilter: '0' })).toContain(
      'You must provide at least 1 prompt',
    );
    save({ tests: Array.from({ length: 101 }, (_, topic) => ({ vars: { topic } })) });
    const { results } = await run({ promptFilter: '0', resultLimit: 100 });
    expect(results.stats.successes).toBe(101);
    expect(results.pagination).toMatchObject({ limit: 100, hasMore: true });
    expect(results.results).toHaveLength(100);
  });

  it.each([{}, { promptFilter: '0' }])(
    'distinguishes skipped rows and components in MCP results (%j)',
    async (options) => {
      const skip = { type: 'javascript', value: "({ skipped: true, reason: 'No reference' })" };
      save({
        tests: [
          { vars: { topic: 'ungraded' }, assert: [skip] },
          { vars: { topic: 'graded' }, assert: [skip, { type: 'equals', value: 'graded' }] },
        ],
      });
      const { results } = await run({ ...options, maxConcurrency: 1 });
      expect(results.results).toMatchObject([
        {
          eval: { skipped: true, failureReason: 'skipped' },
          assertions: {
            passedAssertions: 0,
            failedAssertions: 0,
            skippedAssertions: 1,
            componentResults: [{ skipped: true, reason: 'No reference' }],
          },
        },
        {
          eval: { success: true },
          assertions: { passedAssertions: 1, failedAssertions: 0, skippedAssertions: 1 },
        },
      ]);
      expect(results.successRate).toBe('100.0%');
      expect(results.totalEvals).toBe(2);
    },
  );

  it('uses the full graded denominator even when the requested page contains only skips', async () => {
    const skip = {
      vars: { topic: 'ungraded' },
      assert: [{ type: 'javascript', value: "({ skipped: true, reason: 'missing' })" }],
    };
    save({ tests: [skip, ...config.tests] });
    const { results } = await run({ resultLimit: 1, maxConcurrency: 1 });
    expect(results.results).toMatchObject([{ eval: { skipped: true } }]);
    expect(results.successRate).toBe('100.0%');
    save({ tests: [skip] });
    expect((await run()).results.successRate).toBe('0%');
  });

  it('preserves assertion types and metrics in flattened assertion sets', async () => {
    save({
      tests: [
        {
          vars: { topic: 'answer' },
          assert: [
            {
              type: 'assert-set',
              metric: 'quality',
              assert: [
                { type: 'equals', value: 'expected', metric: 'exact_match' },
                { type: 'regex', value: '^answer$' },
              ],
            },
            { type: 'contains', value: 'answer', metric: 'coverage' },
            {
              type: 'assert-set',
              metric: 'format',
              assert: [{ type: 'starts-with', value: 'answer' }],
            },
          ],
        },
      ],
    });
    const { results } = await run();
    expect(results.results[0].assertions?.componentResults).toMatchObject([
      { index: 0, type: 'assert-set', metric: 'quality', pass: false },
      { index: 1, type: 'equals', metric: 'exact_match', pass: false },
      { index: 2, type: 'regex', pass: true },
      { index: 3, type: 'contains', metric: 'coverage', pass: true },
      { index: 4, type: 'assert-set', metric: 'format', pass: true },
    ]);
  });
});

it('preserves present falsy outputs and keeps absent outputs null', () => {
  const results = [false, 0, '', null, undefined].map((output) =>
    createEvaluateResult({ response: { output } }),
  );
  const formatted = formatEvaluationResults(createEvaluateSummaryV2({ results }));
  expect(formatted.results.map(({ response }) => response.output)).toEqual([
    'false',
    '0',
    '',
    null,
    null,
  ]);
});
