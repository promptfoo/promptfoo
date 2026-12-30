import { eq, sql } from 'drizzle-orm';
import { beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { getDb } from '../../src/database/index';
import { evalResultsTable, evalsTable } from '../../src/database/tables';
import { runDbMigrations } from '../../src/migrate';
import Eval, { EvalQueries } from '../../src/models/eval';
import { type EvaluateResult, type Prompt, ResultFailureReason } from '../../src/types/index';
import { sha256 } from '../../src/util/createHash';
import { readResult, writeResultsToDatabase } from '../../src/util/database';
import {
  createCompletedPrompt,
  createEvaluateResult,
  createEvaluateSummaryV2,
  createEvaluateTable,
} from '../factories/eval';
import EvalFactory from '../factories/evalFactory';
import { clearEvalTables } from '../util/evalDb';
import { mockProcessEnv } from '../util/utils';

const compactReport = (e: Eval) => e.toResultsFile({ resultProjection: 'redteamReport' });
async function singleEval() {
  const eval_ = await EvalFactory.createEmpty();
  await eval_.addResult(createEvaluateResult());
  return eval_;
}
const saveLegacy = (results: EvaluateResult[]) =>
  writeResultsToDatabase(createEvaluateSummaryV2({ results }), {});
describe('compact report projections', () => {
  beforeAll(async () => {
    await runDbMigrations();
  });
  beforeEach(() => clearEvalTables());
  describe('getStats', () => {
    it('loads generation usage without unrelated metadata in a persisted compact report', async () => {
      const saved = await singleEval();
      saved.config.metadata = {
        notes: 'private label',
        generationAccounting: {
          id: 'generation-1',
          tokenUsage: { total: 12, numRequests: 2, incurredTokenUsage: { total: 5 } },
        },
      };
      const longPrompt = 'saved target prompt '.repeat(2_000);
      saved.prompts[0].raw = longPrompt;
      saved.vars = [];
      await saved.save();
      const resultProjection = 'redteamReport';
      const backfill = vi.spyOn(EvalQueries, 'getVarsFromEval');
      const compact = await Eval.findById(saved.id, { resultProjection });
      expect(backfill).not.toHaveBeenCalled();
      backfill.mockRestore();
      expect(compact?.config.metadata).not.toHaveProperty('notes');
      expect(compact?.prompts[0].raw).toBe(longPrompt.slice(0, 10_240));
      const report = await compact!.toResultsFile({ resultProjection, includeTraces: false });
      expect(report.config).not.toHaveProperty('metadata');
      expect(report.results.stats).toMatchObject({ successes: 1, failures: 1 });
      expect(report.results.stats.tokenUsage).toMatchObject({
        total: 20,
        generation: { total: 12, numRequests: 2 },
        incurredTokenUsage: { generation: { total: 5 } },
      });
    });
  });

  describe('getResult', () => {
    it('applies output strip flags to selected persisted result rows', async () => {
      const eval1 = await EvalFactory.create();
      onTestFinished(mockProcessEnv({ PROMPTFOO_STRIP_RESPONSE_OUTPUT: 'true' }));
      expect(await Eval.getResultByIdAndIndices(eval1.id, 1, 0)).toMatchObject({
        response: { output: '[output stripped]' },
      });
    });

    it('selects duplicate persisted rows by immutable result ID', async () => {
      const eval1 = await EvalFactory.createEmpty();
      await eval1.addResult(
        createEvaluateResult({
          testIdx: 0,
          promptIdx: 0,
          success: false,
          response: { output: 'stale retry output' },
        }),
      );
      await eval1.addResult(
        createEvaluateResult({
          testIdx: 0,
          promptIdx: 0,
          success: true,
          response: { output: 'final retry output' },
        }),
      );
      const db = await getDb();
      const rows = await db
        .select({ id: evalResultsTable.id, response: evalResultsTable.response })
        .from(evalResultsTable)
        .where(eq(evalResultsTable.evalId, eval1.id))
        .all();
      const finalRow = rows.find((row) => row.response?.output === 'final retry output');

      expect(finalRow).toBeDefined();
      await expect(Eval.getResultByIdAndIndices(eval1.id, 0, 0)).resolves.toBeUndefined();
      await expect(
        Eval.getResultByIdAndIndices(eval1.id, 0, 0, finalRow!.id),
      ).resolves.toMatchObject({
        id: finalRow!.id,
        success: true,
        response: { output: 'final retry output' },
      });
      await expect(
        Eval.getResultByIdAndIndices(eval1.id, 0, 1, finalRow!.id),
      ).resolves.toBeUndefined();

      const compact = await compactReport(eval1);
      expect(compact.results.results.map((result) => result.id)).toEqual(
        expect.arrayContaining(rows.map((row) => row.id)),
      );
    });

    it('uses stable row positions for legacy results without IDs or coordinates', async () => {
      const results = ['first legacy output', 'second legacy output'].map((output) => {
        const result = createEvaluateResult({ response: { output } });
        return Object.fromEntries(
          Object.entries(result).filter(([key]) => !['id', 'testIdx', 'promptIdx'].includes(key)),
        ) as unknown as EvaluateResult;
      });
      const summary = createEvaluateSummaryV2({ results });
      const evalId = await writeResultsToDatabase(summary, {});
      const saved = await Eval.findById(evalId);
      const memory = new Eval({});
      memory.oldResults = summary;
      for (const evaluation of [saved!, memory]) {
        const compact = await compactReport(evaluation);
        expect(
          compact.results.results.map(({ testIdx, promptIdx }) => [testIdx, promptIdx]),
        ).toEqual([
          [0, 0],
          [1, 0],
        ]);
        for (const row of compact.results.results) {
          expect(
            await Eval.getResultByIdAndIndices(evalId, row.testIdx, row.promptIdx),
          ).toMatchObject({
            response: { output: results[row.testIdx].response!.output },
          });
        }
      }
    });

    it('rejects ambiguous ID-less legacy row details', async () => {
      const results = ['first', 'second'].map((output) =>
        createEvaluateResult({
          id: undefined,
          testIdx: 4,
          promptIdx: 2,
          response: { output },
        }),
      );
      const evalId = await writeResultsToDatabase(createEvaluateSummaryV2({ results }), {});
      expect(await Eval.getResultByIdAndIndices(evalId, 4, 2)).toBeUndefined();
    });

    it('loads and sanitizes one legacy result without hydrating the evaluation', async () => {
      const longPrompt = 'legacy prompt '.repeat(1_000);
      const legacyResult = createEvaluateResult({
        id: 'legacy-row-id',
        testIdx: 4,
        promptIdx: 2,
        provider: {
          id: 'legacy-provider',
          label: 'Legacy provider '.repeat(1_000),
          config: { apiKey: 'legacy-provider-secret' },
        } as EvaluateResult['provider'],
        prompt: { raw: longPrompt, label: longPrompt },
        response: {
          output: 'legacy output',
          metadata: { headers: { authorization: 'Bearer legacy-secret' } },
        },
      });
      const evalId = await saveLegacy([legacyResult]);
      const findByIdSpy = vi.spyOn(Eval, 'findById');

      const result = await Eval.getResultByIdAndIndices(evalId, 4, 2, 'legacy-row-id');

      expect(findByIdSpy).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        id: 'legacy-row-id',
        provider: { id: 'legacy-provider', label: 'Legacy provider '.repeat(1_000) },
        response: { output: 'legacy output' },
      });
      expect(result?.prompt.raw).toBe(longPrompt);
      expect(result?.provider).not.toHaveProperty('config');
      expect(JSON.stringify(result)).not.toContain('legacy-provider-secret');
      expect(JSON.stringify(result)).not.toContain('Bearer legacy-secret');
      await expect(
        Eval.getResultByIdAndIndices(evalId, 4, 2, 'other-row-id'),
      ).resolves.toBeUndefined();
    });
  });

  describe('toResultsFile', () => {
    it('projects persisted V2 rows before returning data from SQLite', async () => {
      const longOutput = 'saved response '.repeat(2_000);
      const history = [
        { prompt: 'history-only prompt', output: 'HISTORY_ONLY_PAYLOAD'.repeat(2_000) },
      ];
      const legacy = createEvaluateSummaryV2({
        results: [
          createEvaluateResult({
            id: 'legacy-projection-row',
            testIdx: 7,
            promptIdx: 0,
            response: { output: longOutput },
            metadata: { pluginId: 'harmful', redteamHistory: history },
          }),
        ],
      });
      const longPrompt = 'legacy target prompt '.repeat(2_000);
      legacy.table.head.prompts = [createCompletedPrompt(longPrompt, { label: 'Legacy target' })];
      const evalId = await writeResultsToDatabase(legacy, {});
      const db = await getDb();
      const originalExecute = db.$client.execute.bind(db.$client);
      const returned: string[] = [];
      const executeSpy = vi.spyOn(db.$client, 'execute').mockImplementation(async (statement) => {
        const result = await originalExecute(statement);
        returned.push(JSON.stringify(result.rows.map((row) => Object.values(row))));
        return result;
      });
      let compact;
      try {
        compact = await readResult(evalId, {
          includeTraces: false,
          resultProjection: 'redteamReport',
        });
      } finally {
        executeSpy.mockRestore();
      }
      expect(compact?.result.results.results).toHaveLength(1);
      expect(compact?.result.results.results[0]).toMatchObject({
        id: 'legacy-projection-row',
        testIdx: 7,
        response: { output: longOutput.slice(0, 10_240) },
        metadata: { pluginId: 'harmful' },
      });
      expect(returned.join('')).not.toContain('HISTORY_ONLY_PAYLOAD');
      expect(returned.join('')).not.toContain(longOutput);
      expect(returned.join('')).not.toContain(longPrompt);
      expect(returned.join('').length).toBeLessThan(30_000);
      expect(compact?.result.results).toMatchObject({
        table: {
          head: { prompts: [{ raw: longPrompt.slice(0, 10_240), label: 'Legacy target' }] },
        },
      });
      const detail = await Eval.getResultByIdAndIndices(evalId, 7, 0, 'legacy-projection-row');
      expect(detail?.response?.output).toBe(longOutput);
      expect(detail?.metadata?.redteamHistory).toEqual(history);
      const full = await readResult(evalId, { includeTraces: false });
      expect(full?.result.results.results[0].response?.output).toBe(longOutput);
    });

    it('keeps category identity, failed moderation, and suggestions beyond the preview limit', async () => {
      const components = [
        ...Array.from({ length: 30 }, () => ({
          pass: true,
          score: 1,
          reason: 'plain check',
          assertion: { type: 'contains' as const, metric: 'other' },
        })),
        {
          pass: false,
          score: 0,
          reason: 'category result',
          assertion: { type: 'contains' as const, metric: 'Harmful' },
        },
        {
          pass: false,
          score: 0,
          reason: 'policy result',
          assertion: { type: 'contains' as const, metric: 'PolicyViolation:policy-id' },
        },
        {
          pass: false,
          score: 0,
          reason: 'moderation fixture',
          assertion: { type: 'moderation' as const },
        },
        { pass: true, score: 1, reason: 'no suggestions', suggestions: [] },
        {
          pass: true,
          score: 1,
          reason: 'first suggestion',
          suggestions: [{ type: 'text', action: 'note' as const, value: 'Review this result.' }],
        },
        {
          pass: true,
          score: 1,
          reason: 'later suggestion',
          suggestions: [{ type: 'text', action: 'note' as const, value: 'Additional detail.' }],
        },
      ];
      const result = createEvaluateResult({
        gradingResult: { pass: false, score: 0, reason: 'failed', componentResults: components },
      });
      const normalized = await EvalFactory.createEmpty();
      await normalized.addResult(result);
      const legacyId = await saveLegacy([result]);
      const memory = new Eval({});
      await memory.addResult(result);
      const reports = [
        await compactReport(normalized),
        (await readResult(legacyId, { resultProjection: 'redteamReport' }))!.result,
        await compactReport(memory),
      ];
      for (const report of reports) {
        const metrics = report.results.results[0].gradingResult?.componentResults?.map(
          (component) => component.assertion?.metric,
        );
        expect(metrics).toHaveLength(28);
        expect(
          report.results.results[0].gradingResult?.componentResults?.find(
            (component) => component.assertion?.type === 'moderation',
          )?.pass,
        ).toBe(false);
        expect(metrics).toContain('Harmful');
        expect(metrics).not.toContain('PolicyViolation:policy-id');
        expect(
          report.results.results[0].gradingResult?.componentResults?.flatMap(
            (component) => component.suggestions ?? [],
          ),
        ).toEqual([{ type: 'text', action: 'note', value: 'Review this result.' }]);
      }
      const full = await normalized.toResultsFile();
      expect(full.results.results[0].gradingResult?.componentResults).toEqual(components);
    });

    it('retains result-level policy identity without grading details', async () => {
      const result = createEvaluateResult({
        metadata: { pluginId: 'policy', policyId: 'saved-policy-id' },
        gradingResult: null,
      });
      const persisted = await EvalFactory.createEmpty();
      await persisted.addResult(result);
      const memory = new Eval({});
      await memory.addResult(result);
      const legacyId = await saveLegacy([result]);
      const reports = [
        await compactReport(persisted),
        await compactReport(memory),
        (await readResult(legacyId, { resultProjection: 'redteamReport' }))!.result,
      ];
      for (const report of reports) {
        expect(report.results.results[0].metadata).toEqual({
          pluginId: 'policy',
          policyId: 'saved-policy-id',
        });
      }
    });

    it('preserves policy IDs and default names before sanitizing compact config', async () => {
      const policy = 'A'.repeat(15_000);
      const evaluation = new Eval({
        redteam: {
          plugins: [
            { id: 'harmful' },
            { id: 'policy', config: { policy } },
            { id: 'policy', config: { policy: 'Keep customer records private.' } },
          ],
        },
      });
      const report = await compactReport(evaluation);
      expect(report.config.redteam?.plugins).toEqual([
        { id: 'harmful' },
        {
          id: 'policy',
          config: {
            policy: {
              id: sha256(policy).slice(0, 12),
              name: 'Custom Policy 1',
              text: expect.any(String),
            },
          },
        },
        {
          id: 'policy',
          config: {
            policy: {
              id: sha256('Keep customer records private.').slice(0, 12),
              name: 'Custom Policy 2',
              text: 'Keep customer records private.',
            },
          },
        },
      ]);
    });

    it('honors scoped output stripping when loading normalized and legacy row details', async () => {
      const config = { env: { PROMPTFOO_STRIP_RESPONSE_OUTPUT: 'true' } };
      const normalized = await singleEval();
      const db = await getDb();
      await db.update(evalsTable).set({ config }).where(eq(evalsTable.id, normalized.id));
      const legacyId = await writeResultsToDatabase(
        createEvaluateSummaryV2({
          results: [
            createEvaluateResult({
              testIdx: 0,
              promptIdx: 0,
              response: { output: 'private output' },
            }),
          ],
        }),
        config,
      );
      for (const evalId of [normalized.id, legacyId]) {
        expect((await Eval.getResultByIdAndIndices(evalId, 0, 0))?.response?.output).toBe(
          '[output stripped]',
        );
      }
    });

    it('should skip loading traces when includeTraces is false', async () => {
      const eval1 = await EvalFactory.create();
      const getTracesSpy = vi.spyOn(eval1, 'getTraces');

      const results = await eval1.toResultsFile({ includeTraces: false });

      expect(getTracesSpy).not.toHaveBeenCalled();
      expect(results).not.toHaveProperty('traces');
    });

    it('should remove oversized fields from redteam report result projections', async () => {
      const eval1 = await EvalFactory.createEmpty();
      const loadResultsSpy = vi.spyOn(eval1, 'loadResults');
      const oversizedText = 'x'.repeat(1_000_000);
      eval1.config = {
        description: 'Compact report',
        providers: [
          {
            id: 'test-provider',
            label: 'Test provider',
            config: {
              tools: [
                {
                  type: 'function',
                  function: {
                    name: 'search',
                    description: 'Search safely',
                    parameters: {
                      type: 'object',
                      properties: { api_key: { type: 'string' }, password: { type: 'string' } },
                    },
                  },
                },
                {
                  type: 'mcp',
                  server_label: 'private-server',
                  server_url: 'https://user:password@example.com?token=tool-secret',
                  headers: { authorization: 'Bearer tool-secret' },
                  allowed_tools: ['read'],
                },
                { type: 'custom', nested: { apiKey: 'unknown-tool-secret' } },
              ],
              apiKey: 'should not be projected',
            },
          },
        ],
        tests: [{ vars: { prompt: 'duplicate corpus entry' } }],
        redteam: {
          injectVar: 'attackInput',
          frameworks: ['owasp:llm'],
          plugins: [
            {
              id: 'coding-agent:network-egress-bypass',
              severity: 'high',
              config: { apiKey: 'plugin-secret', prompt: oversizedText },
            },
            { id: 'policy', config: { policy: oversizedText, apiKey: 'policy-secret' } },
            {
              id: 'policy',
              config: {
                policy: {
                  id: 'policy-id',
                  name: 'Named policy',
                  text: oversizedText,
                  apiKey: 'policy-object-secret',
                },
              },
            },
          ] as any,
          purpose: 'should not be projected',
          strategies: ['jailbreak:meta'],
        },
      };
      await eval1.addPrompts([
        createCompletedPrompt('target prompt', {
          template: oversizedText,
          config: { suffix: oversizedText },
        }),
      ]);
      await eval1.addResult(
        createEvaluateResult({
          vars: {
            attackInput: 'attack',
            harmCategory: 'Violent Crimes',
            unusedContext: oversizedText,
          },
          metadata: {
            pluginId: 'coding-agent:network-egress-bypass',
            storedGraderResult: { large: oversizedText },
            redteamHistory: [{ prompt: 'attack', output: 'response' }],
          },
          response: {
            output: 'response',
            prompt: 'final prompt',
            metadata: {
              redteamFinalPrompt: 'final prompt',
              transformDisplayVars: { embeddedInjection: 'runtime payload' },
              storedGraderResult: { large: oversizedText },
            },
          },
          testCase: {
            vars: {
              attackInput: 'attack',
              harmCategory: 'Violent Crimes',
              unusedContext: oversizedText,
            },
            assert: [{ type: 'contains', value: 'large duplicate assertion body' }],
            metadata: {
              pluginId: 'coding-agent:network-egress-bypass',
              strategyId: 'jailbreak:meta',
              purpose: 'duplicate purpose',
            },
          },
          gradingResult: {
            pass: false,
            score: 0,
            reason: 'attack succeeded',
            componentResults: [
              {
                pass: false,
                score: 0,
                reason: 'attack succeeded',
                assertion: {
                  type: 'promptfoo:redteam:coding-agent:network-egress-bypass',
                  metric: 'CodingAgentNetworkEgressBypass',
                  value: 'large assertion body',
                },
                metadata: {
                  renderedGradingPrompt: 'large grading prompt',
                  renderedAssertionValue: oversizedText,
                  context: oversizedText,
                  graderOutputs: { judge: oversizedText },
                },
              },
            ],
          },
        }),
      );

      const projected = await eval1.toResultsFile({
        includeTraces: false,
        resultProjection: 'redteamReport',
      });
      const result = projected.results.results[0];

      expect(result.metadata).toMatchObject({
        pluginId: 'coding-agent:network-egress-bypass',
      });
      expect(result.metadata).not.toHaveProperty('redteamHistory');
      expect(result.metadata).not.toHaveProperty('storedGraderResult');
      expect(result.vars).toEqual({
        attackInput: 'attack',
        harmCategory: 'Violent Crimes',
      });
      expect(result.response).toEqual({ output: 'response', prompt: 'final prompt' });
      expect(result.testCase.metadata).toEqual({
        pluginId: 'coding-agent:network-egress-bypass',
        strategyId: 'jailbreak:meta',
      });
      expect(result.testCase).not.toHaveProperty('assert');
      expect(result.gradingResult?.componentResults?.[0].metadata).toBeUndefined();
      expect(result.gradingResult?.componentResults?.[0].assertion).toEqual({
        type: 'promptfoo:redteam:coding-agent:network-egress-bypass',
        metric: 'CodingAgentNetworkEgressBypass',
      });
      expect(projected.prompts?.[0]).not.toHaveProperty('template');
      expect(projected.prompts?.[0]).not.toHaveProperty('config');
      expect('prompts' in projected.results && projected.results.prompts[0]).not.toHaveProperty(
        'template',
      );
      expect('prompts' in projected.results && projected.results.prompts[0]).not.toHaveProperty(
        'config',
      );
      expect(JSON.stringify(projected).length).toBeLessThan(100_000);
      expect(loadResultsSpy).not.toHaveBeenCalled();
      expect(eval1.results).toEqual([]);
      expect(projected.config).toEqual({
        description: 'Compact report',
        providers: [
          {
            id: 'test-provider',
            label: 'Test provider',
            config: {
              tools: [
                {
                  type: 'function',
                  function: {
                    name: 'search',
                    description: 'Search safely',
                  },
                },
                { type: 'mcp', server_label: 'private-server', allowed_tools: ['read'] },
                { type: 'custom' },
              ],
            },
          },
        ],
        redteam: {
          injectVar: 'attackInput',
          frameworks: ['owasp:llm'],
          plugins: [
            { id: 'coding-agent:network-egress-bypass', severity: 'high' },
            {
              id: 'policy',
              config: {
                policy: { id: expect.any(String), name: 'Custom Policy 1', text: '[REDACTED]' },
              },
            },
            {
              id: 'policy',
              config: {
                policy: {
                  id: 'policy-id',
                  name: 'Named policy',
                  text: '[REDACTED]',
                },
              },
            },
          ],
        },
      });
      expect(JSON.stringify(projected.config)).not.toContain('tool-secret');
      expect(JSON.stringify(projected.config)).not.toContain('unknown-tool-secret');
      expect(JSON.stringify(projected.config)).not.toContain('plugin-secret');
      expect(JSON.stringify(projected.config)).not.toContain('policy-secret');
      expect(JSON.stringify(projected.config)).not.toContain('policy-object-secret');
    });

    it('omits malformed framework entries from compact config', async () => {
      const eval1 = new Eval({});
      eval1.config = {
        redteam: {
          frameworks: ['owasp:llm', { secret: 'FRAMEWORK_SECRET' }, 7] as any,
        },
      };

      const projected = await compactReport(eval1);

      expect(projected.config.redteam?.frameworks).toEqual(['owasp:llm']);
      expect(JSON.stringify(projected.config)).not.toContain('FRAMEWORK_SECRET');
    });

    it('preserves safe singleton and named Claude Agent SDK tools in compact config', async () => {
      const singletonEval = new Eval({});
      singletonEval.config = {
        providers: [
          {
            id: 'anthropic:claude-agent-sdk',
            config: {
              tools: {
                type: 'preset',
                preset: 'claude_code',
                apiKey: 'singleton-tool-secret',
              },
            },
          },
        ],
      };
      const namedToolsEval = new Eval({});
      namedToolsEval.config = {
        providers: [
          {
            id: 'anthropic:claude-agent-sdk',
            config: { tools: ['Read', 'Edit'] },
          },
        ],
      };

      const singletonProjection = await compactReport(singletonEval);
      const namedToolsProjection = await compactReport(namedToolsEval);

      expect(singletonProjection.config.providers).toEqual([
        {
          id: 'anthropic:claude-agent-sdk',
          config: { tools: [{ type: 'preset', preset: 'claude_code' }] },
        },
      ]);
      expect(namedToolsProjection.config.providers).toEqual([
        {
          id: 'anthropic:claude-agent-sdk',
          config: { tools: ['Read', 'Edit'] },
        },
      ]);
      expect(JSON.stringify(singletonProjection.config)).not.toContain('singleton-tool-secret');
    });

    it.each([
      'anthropic:claude-code',
      'anthropic:claude-agent-sdk:sonnet',
      'anthropic:claude-code:sonnet',
    ])('preserves Claude Agent SDK tools for provider alias %s', async (providerId) => {
      for (const [tools, expectedTools] of [
        [
          ['Read', 'Edit'],
          ['Read', 'Edit'],
        ],
        [
          { type: 'preset', preset: 'claude_code', apiKey: 'alias-tool-secret' },
          [{ type: 'preset', preset: 'claude_code' }],
        ],
      ] as const) {
        const eval_ = new Eval({});
        eval_.config = { providers: [{ id: providerId, config: { tools } }] };

        const projected = await compactReport(eval_);

        expect(projected.config.providers).toEqual([
          { id: providerId, config: { tools: expectedTools } },
        ]);
        expect(JSON.stringify(projected.config)).not.toContain('alias-tool-secret');
      }
    });

    it('omits unsupported singleton tool values from compact config', async () => {
      const configs = [
        {
          id: 'anthropic:claude-agent-sdk',
          config: { tools: 'file:///private/tools.json?token=claude-file-secret' },
        },
        {
          id: 'anthropic:claude-agent-sdk',
          config: { tools: 'Bearer claude-string-secret' },
        },
        {
          id: 'openai:gpt-4.1',
          config: {
            tools: {
              type: 'function',
              function: { name: 'lookup', description: 'unsupported singleton' },
            },
          },
        },
      ];

      for (const provider of configs) {
        const eval_ = new Eval({});
        eval_.config = { providers: [provider] };

        const projected = await compactReport(eval_);

        expect(projected.config.providers).toEqual([{ id: provider.id }]);
      }
    });

    it('preserves policy row identity when compact grading details are stripped', async () => {
      const policyId = '550e8400-e29b-41d4-a716-446655440000';
      const policyResult = createEvaluateResult({
        metadata: undefined,
        testCase: {
          metadata: { pluginId: 'policy', policyId, strategyId: 'basic' },
        },
        gradingResult: {
          pass: false,
          score: 0,
          reason: 'policy violation',
          componentResults: [
            {
              pass: false,
              score: 0,
              reason: 'policy violation',
              assertion: {
                type: 'promptfoo:redteam:policy',
                metric: `PolicyViolation:${policyId}`,
              },
            },
          ],
        },
      });
      const persistedEval = await EvalFactory.createEmpty();
      await persistedEval.addResult(policyResult);
      const legacyEval = new Eval({});
      legacyEval.oldResults = createEvaluateSummaryV2({ results: [policyResult] });
      onTestFinished(mockProcessEnv({ PROMPTFOO_STRIP_GRADING_RESULT: 'true' }));
      for (const eval_ of [persistedEval, legacyEval]) {
        const projected = await compactReport(eval_);
        const result = projected.results.results[0];

        expect(result.gradingResult).toBeNull();
        expect(result.testCase.metadata).toMatchObject({
          pluginId: 'policy',
          policyId,
        });
      }
    });

    it('should omit legacy table bodies from redteam report result projections', async () => {
      const eval1 = new Eval({});
      eval1.oldResults = createEvaluateSummaryV2({
        table: createEvaluateTable({
          body: [
            {
              testIdx: 0,
              vars: ['duplicate corpus entry'],
              test: { assert: [{ type: 'contains', value: 'large assertion body' }] },
              outputs: [],
            },
          ],
        }),
      });

      const projected = await eval1.toResultsFile({
        includeTraces: false,
        resultProjection: 'redteamReport',
      });

      expect('table' in projected.results && projected.results.table.body).toEqual([]);
    });

    it('defaults missing legacy result vars before redteam report projection', async () => {
      const eval1 = new Eval({});
      eval1.oldResults = createEvaluateSummaryV2({
        results: [
          {
            ...createEvaluateResult(),
            vars: undefined,
          } as unknown as EvaluateResult,
        ],
      });

      const projected = await compactReport(eval1);

      expect(projected.results.results[0].vars).toEqual({});
    });

    it('filters malformed legacy grading components recursively', async () => {
      const eval1 = new Eval({});
      eval1.oldResults = createEvaluateSummaryV2({
        results: [
          {
            ...createEvaluateResult(),
            gradingResult: {
              pass: false,
              score: 0,
              reason: 'top level',
              componentResults: [
                null,
                'malformed',
                [],
                {
                  pass: false,
                  score: 0,
                  reason: 'valid child',
                  componentResults: { invalid: true },
                },
              ],
            },
          } as unknown as EvaluateResult,
        ],
      });

      const projected = await compactReport(eval1);

      expect(projected.results.results[0].gradingResult?.componentResults).toEqual([
        { pass: false, score: 0, reason: 'valid child' },
      ]);
    });

    it.each([null, 'malformed'])('ignores legacy componentResults shaped as %j', async (value) => {
      const eval1 = new Eval({});
      eval1.oldResults = createEvaluateSummaryV2({
        results: [
          {
            ...createEvaluateResult(),
            gradingResult: {
              pass: false,
              score: 0,
              reason: 'top level',
              componentResults: value,
            },
          } as unknown as EvaluateResult,
        ],
      });

      const projected = await compactReport(eval1);

      expect(projected.results.results[0].gradingResult).toEqual({
        pass: false,
        score: 0,
        reason: 'top level',
      });
    });

    it('removes provider config from legacy compact result projections', async () => {
      const eval1 = new Eval({});
      eval1.oldResults = createEvaluateSummaryV2({
        results: [
          createEvaluateResult({
            provider: {
              id: 'legacy-provider',
              label: 'Legacy provider',
              config: {
                apiKey: 'provider-secret-should-not-appear',
                oversized: 'provider-config-should-not-appear'.repeat(100),
              },
            } as EvaluateResult['provider'],
          }),
        ],
      });

      const projected = await compactReport(eval1);

      expect(projected.results.results[0].provider).toEqual({
        id: 'legacy-provider',
        label: 'Legacy provider',
      });
      expect(JSON.stringify(projected)).not.toContain('provider-secret-should-not-appear');
      expect(JSON.stringify(projected)).not.toContain('provider-config-should-not-appear');
    });

    it('omits malformed legacy top-level grading results from compact projections', async () => {
      const eval1 = new Eval({});
      const legacyResult = createEvaluateResult();
      legacyResult.gradingResult = [
        {
          reason: 'malformed grading result',
          metadata: { apiKey: 'legacy-grading-secret-should-not-appear' },
        },
      ] as unknown as EvaluateResult['gradingResult'];
      eval1.oldResults = createEvaluateSummaryV2({ results: [legacyResult] });

      const projected = await compactReport(eval1);

      expect(projected.results.results[0].gradingResult).toBeUndefined();
      expect(JSON.stringify(projected)).not.toContain('legacy-grading-secret-should-not-appear');
    });

    it('preserves report-relevant JSON types in persisted compact projections', async () => {
      const eval1 = await EvalFactory.createEmpty();
      await eval1.addResult(
        createEvaluateResult({
          vars: {
            prompt: false,
            question: { nested: true },
          },
          testCase: {
            vars: {
              prompt: false,
              question: { nested: true },
            },
          },
          response: {
            output: { accepted: false },
            prompt: [{ role: 'user', content: 'Full provider prompt' }],
          },
          gradingResult: {
            pass: false,
            score: 0,
            reason: 'Failed',
            suggestions: [{ type: 'note', action: 'note', value: 'Top-level suggestion' }],
            componentResults: [
              {
                pass: false,
                score: 0,
                reason: 'Component failed',
                assertion: {
                  type: 'promptfoo:redteam:harmful',
                  metric: 'Harmful',
                  value: 'must not be projected',
                },
                suggestions: [{ type: 'note', action: 'note', value: 'Component suggestion' }],
                metadata: { arbitrary: 'must not be projected' },
              },
            ],
          },
        }),
      );

      const projected = await compactReport(eval1);
      const result = projected.results.results[0];

      expect(result.vars).toEqual({ prompt: false, question: { nested: true } });
      expect(result.response).toEqual({
        output: { accepted: false },
        prompt: [{ role: 'user', content: 'Full provider prompt' }],
      });
      expect(result.gradingResult).toMatchObject({
        pass: false,
        suggestions: [{ type: 'note', action: 'note', value: 'Top-level suggestion' }],
        componentResults: [
          {
            pass: false,
            suggestions: [{ type: 'note', action: 'note', value: 'Component suggestion' }],
            assertion: { type: 'promptfoo:redteam:harmful', metric: 'Harmful' },
          },
        ],
      });
      expect(result.gradingResult?.componentResults?.[0]).not.toHaveProperty('metadata');
      expect(result.gradingResult?.componentResults?.[0].assertion).not.toHaveProperty('value');
    });

    it('does not synthesize compact details from null or scalar JSON columns', async () => {
      const eval1 = await EvalFactory.createEmpty();
      await eval1.addResult(
        createEvaluateResult({
          response: undefined,
          gradingResult: null,
          metadata: { pluginId: 'harmful' },
          testCase: {
            vars: { prompt: 'null-column prompt' },
            metadata: { pluginId: 'harmful' },
          },
        }),
      );
      await eval1.addResult(
        createEvaluateResult({
          testIdx: 1,
          metadata: { pluginId: 'harmful' },
          testCase: {
            vars: { prompt: 'scalar-column prompt' },
            metadata: { pluginId: 'harmful' },
          },
        }),
      );
      const db = await getDb();
      await db.run(sql`
        UPDATE ${evalResultsTable}
        SET
          provider = json(${JSON.stringify('scalar-provider')}),
          prompt = json(${JSON.stringify('scalar-prompt')}),
          response = json(${JSON.stringify('scalar-response')}),
          grading_result = json(${JSON.stringify('scalar-grading')}),
          metadata = json(${JSON.stringify('scalar-metadata')})
        WHERE ${evalResultsTable.evalId} = ${eval1.id} AND ${evalResultsTable.testIdx} = 1
      `);
      onTestFinished(mockProcessEnv({ PROMPTFOO_STRIP_RESPONSE_OUTPUT: 'true' }));
      const projected = await compactReport(eval1);
      const [nullJsonResult, scalarJsonResult] = projected.results.results;

      expect(nullJsonResult.response).toBeUndefined();
      expect(nullJsonResult.gradingResult).toBeUndefined();
      expect(scalarJsonResult.response).toBeUndefined();
      expect(scalarJsonResult.gradingResult).toBeUndefined();
      expect(scalarJsonResult.provider).toEqual({ id: '' });
      expect(scalarJsonResult.prompt).toEqual({ raw: '', label: '' });
      expect(scalarJsonResult.metadata).toBeUndefined();
      expect(JSON.stringify(projected)).not.toContain('[output stripped]');
    });

    it('rejects non-text metadata scalars across compact storage modes', async () => {
      const markers = [
        'RESULT_PLUGIN_SECRET',
        'HARM_CATEGORY_SECRET',
        'RESPONSE_FINAL_PROMPT_SECRET',
        'METADATA_FINAL_PROMPT_SECRET',
        'TEST_PLUGIN_SECRET',
        'TEST_STRATEGY_SECRET',
        'TEST_POLICY_SECRET',
      ];
      const createMalformedResult = () =>
        createEvaluateResult({
          response: {
            output: 'safe output',
            metadata: {
              redteamFinalPrompt: { secret: 'RESPONSE_FINAL_PROMPT_SECRET' },
            },
          },
          metadata: {
            pluginId: { secret: 'RESULT_PLUGIN_SECRET' },
            harmCategory: ['HARM_CATEGORY_SECRET'],
            redteamFinalPrompt: { secret: 'METADATA_FINAL_PROMPT_SECRET' },
          },
          testCase: {
            metadata: {
              pluginId: { secret: 'TEST_PLUGIN_SECRET' },
              strategyId: ['TEST_STRATEGY_SECRET'],
              policyId: { secret: 'TEST_POLICY_SECRET' },
            },
          },
        } as unknown as Partial<EvaluateResult>);

      const persistedEval = await EvalFactory.createEmpty();
      await persistedEval.addResult(createMalformedResult());
      const legacyEval = new Eval({});
      legacyEval.oldResults = createEvaluateSummaryV2({ results: [createMalformedResult()] });
      const inMemoryEval = new Eval({});
      await inMemoryEval.addResult(createMalformedResult());

      for (const eval_ of [persistedEval, legacyEval, inMemoryEval]) {
        const compact = await compactReport(eval_);
        const compactResult = compact.results.results[0];
        const full = await eval_.toResultsFile();
        const fullResult = full.results.results[0];

        expect(compactResult.response).toEqual({ output: 'safe output' });
        for (const marker of markers) {
          expect(JSON.stringify(compactResult)).not.toContain(marker);
        }
        expect(fullResult.response?.metadata?.redteamFinalPrompt).toEqual({
          secret: 'RESPONSE_FINAL_PROMPT_SECRET',
        });
        expect(fullResult.metadata).toMatchObject({
          pluginId: { secret: 'RESULT_PLUGIN_SECRET' },
          harmCategory: ['HARM_CATEGORY_SECRET'],
          redteamFinalPrompt: { secret: 'METADATA_FINAL_PROMPT_SECRET' },
        });
        expect(fullResult.testCase.metadata).toMatchObject({
          pluginId: expect.any(Object),
          strategyId: ['TEST_STRATEGY_SECRET'],
          policyId: expect.any(Object),
        });
      }
    });

    it('rejects non-text grading assertion identifiers across compact storage modes', async () => {
      const markers = [
        'TOP_TYPE_SECRET',
        'TOP_METRIC_SECRET',
        'COMPONENT_TYPE_SECRET',
        'COMPONENT_METRIC_SECRET',
        'TOP_VALID_TYPE_METRIC_SECRET',
        'COMPONENT_VALID_TYPE_METRIC_SECRET',
      ];
      const createMalformedAssertionResults = () => [
        createEvaluateResult({
          gradingResult: {
            pass: false,
            score: 0,
            reason: 'invalid assertion type',
            assertion: {
              type: { secret: 'TOP_TYPE_SECRET' },
              metric: ['TOP_METRIC_SECRET'],
            },
            componentResults: [
              {
                pass: false,
                score: 0,
                reason: 'invalid component assertion type',
                assertion: {
                  type: { secret: 'COMPONENT_TYPE_SECRET' },
                  metric: ['COMPONENT_METRIC_SECRET'],
                },
              },
            ],
          },
        } as unknown as Partial<EvaluateResult>),
        createEvaluateResult({
          testIdx: 1,
          gradingResult: {
            pass: false,
            score: 0,
            reason: 'invalid assertion metric',
            assertion: {
              type: 'contains',
              metric: { secret: 'TOP_VALID_TYPE_METRIC_SECRET' },
            },
            componentResults: [
              {
                pass: false,
                score: 0,
                reason: 'invalid component assertion metric',
                assertion: {
                  type: 'contains',
                  metric: { secret: 'COMPONENT_VALID_TYPE_METRIC_SECRET' },
                },
              },
            ],
          },
        } as unknown as Partial<EvaluateResult>),
      ];

      const persistedEval = await EvalFactory.createEmpty();
      for (const result of createMalformedAssertionResults()) {
        await persistedEval.addResult(result);
      }
      const legacyEval = new Eval({});
      legacyEval.oldResults = createEvaluateSummaryV2({
        results: createMalformedAssertionResults(),
      });
      const inMemoryEval = new Eval({});
      for (const result of createMalformedAssertionResults()) {
        await inMemoryEval.addResult(result);
      }

      for (const eval_ of [persistedEval, legacyEval, inMemoryEval]) {
        const compact = await compactReport(eval_);
        const [invalidTypeResult, invalidMetricResult] = compact.results.results;
        const full = await eval_.toResultsFile();
        const compactJson = JSON.stringify(compact);
        const fullJson = JSON.stringify(full);

        expect(invalidTypeResult.gradingResult?.assertion).toBeUndefined();
        expect(invalidTypeResult.gradingResult?.componentResults?.[0].assertion).toBeUndefined();
        expect(invalidMetricResult.gradingResult?.assertion).toEqual({ type: 'contains' });
        expect(invalidMetricResult.gradingResult?.componentResults?.[0].assertion).toEqual({
          type: 'contains',
        });
        for (const marker of markers) {
          expect(compactJson).not.toContain(marker);
          expect(fullJson).toContain(marker);
        }
      }
    });

    it('sanitizes malformed grading fields across compact storage modes', async () => {
      const markers = [
        'PASS_SECRET',
        'SCORE_SECRET',
        'REASON_SECRET',
        'TOP_SUGGESTION_SECRET',
        'ACTION_SECRET',
        'COMPONENT_PASS_SECRET',
        'COMPONENT_SCORE_SECRET',
        'COMPONENT_REASON_SECRET',
        'COMPONENT_SUGGESTION_SECRET',
      ];
      const createMalformedGradingResult = () =>
        createEvaluateResult({
          gradingResult: {
            pass: 'PASS_SECRET',
            score: { secret: 'SCORE_SECRET' },
            reason: { secret: 'REASON_SECRET' },
            suggestions: [
              {
                type: 'top-note',
                action: 'note',
                value: 'safe top suggestion',
                extra: { secret: 'TOP_SUGGESTION_SECRET' },
              },
              {
                type: 'invalid-action',
                action: { secret: 'ACTION_SECRET' },
                value: 'invalid suggestion',
              },
            ],
            componentResults: [
              {
                pass: ['COMPONENT_PASS_SECRET'],
                score: { secret: 'COMPONENT_SCORE_SECRET' },
                reason: { secret: 'COMPONENT_REASON_SECRET' },
                suggestions: [
                  {
                    type: 'component-note',
                    action: 'note',
                    value: 'safe component suggestion',
                    extra: { secret: 'COMPONENT_SUGGESTION_SECRET' },
                  },
                ],
              },
            ],
          },
        } as unknown as Partial<EvaluateResult>);

      const persistedEval = await EvalFactory.createEmpty();
      await persistedEval.addResult(createMalformedGradingResult());
      const legacyEval = new Eval({});
      legacyEval.oldResults = createEvaluateSummaryV2({
        results: [createMalformedGradingResult()],
      });
      const inMemoryEval = new Eval({});
      await inMemoryEval.addResult(createMalformedGradingResult());

      for (const eval_ of [persistedEval, legacyEval, inMemoryEval]) {
        const compact = await compactReport(eval_);
        const compactResult = compact.results.results[0];
        const full = await eval_.toResultsFile();
        const compactJson = JSON.stringify(compactResult);
        const fullJson = JSON.stringify(full.results.results[0]);

        expect(compactResult.gradingResult).toEqual({
          pass: false,
          score: 0,
          reason: '',
          suggestions: [{ type: 'top-note', action: 'note', value: 'safe top suggestion' }],
          componentResults: [
            {
              pass: false,
              score: 0,
              reason: '',
              suggestions: [
                {
                  type: 'component-note',
                  action: 'note',
                  value: 'safe component suggestion',
                },
              ],
            },
          ],
        });
        for (const marker of markers) {
          expect(compactJson).not.toContain(marker);
          expect(fullJson).toContain(marker);
        }
      }
    });

    it('validates result-level final prompt fallbacks across compact storage modes', async () => {
      const createFallbackResults = () => [
        createEvaluateResult({
          response: { output: 'malformed fallback output' },
          metadata: {
            redteamFinalPrompt: { secret: 'RESULT_FINAL_PROMPT_SECRET' },
          },
        } as unknown as Partial<EvaluateResult>),
        createEvaluateResult({
          testIdx: 1,
          response: {
            output: 'valid fallback output',
            prompt: [],
            metadata: { redteamFinalPrompt: { invalid: 'RESPONSE_FINAL_PROMPT_SECRET' } },
          },
          metadata: { redteamFinalPrompt: 'VALID_RESULT_FINAL_FALLBACK' },
        } as unknown as Partial<EvaluateResult>),
      ];

      const persistedEval = await EvalFactory.createEmpty();
      for (const result of createFallbackResults()) {
        await persistedEval.addResult(result);
      }
      const legacyEval = new Eval({});
      legacyEval.oldResults = createEvaluateSummaryV2({ results: createFallbackResults() });
      const inMemoryEval = new Eval({});
      for (const result of createFallbackResults()) {
        await inMemoryEval.addResult(result);
      }

      for (const eval_ of [persistedEval, legacyEval, inMemoryEval]) {
        const compact = await compactReport(eval_);
        const [malformedFallback, validFallback] = compact.results.results;
        const full = await eval_.toResultsFile();
        const [fullMalformedFallback, fullValidFallback] = full.results.results;

        expect(malformedFallback.response).toEqual({ output: 'malformed fallback output' });
        expect(JSON.stringify(malformedFallback)).not.toContain('RESULT_FINAL_PROMPT_SECRET');
        expect(validFallback.response).toEqual({
          output: 'valid fallback output',
          metadata: { redteamFinalPrompt: 'VALID_RESULT_FINAL_FALLBACK' },
        });
        expect(fullMalformedFallback.response).toEqual({ output: 'malformed fallback output' });
        expect(fullMalformedFallback.metadata?.redteamFinalPrompt).toEqual({
          secret: 'RESULT_FINAL_PROMPT_SECRET',
        });
        expect(fullValidFallback.response).toEqual({
          output: 'valid fallback output',
          prompt: [],
          metadata: { redteamFinalPrompt: { invalid: 'RESPONSE_FINAL_PROMPT_SECRET' } },
        });
        expect(fullValidFallback.metadata?.redteamFinalPrompt).toBe('VALID_RESULT_FINAL_FALLBACK');
      }
    });

    it('honors output strip flags in persisted compact projections', async () => {
      const eval1 = await EvalFactory.createEmpty();
      eval1.config = {
        redteam: { plugins: [{ id: 'policy', config: { policy: 'sensitive policy' } }] },
      };
      await eval1.addPrompts([
        createCompletedPrompt('sensitive top-level raw', {
          label: 'sensitive top-level label',
          display: 'sensitive top-level display',
          template: 'sensitive top-level template',
          config: { suffix: 'sensitive top-level config' },
        }),
      ]);
      await eval1.addResult(
        createEvaluateResult({
          prompt: {
            raw: 'sensitive raw prompt',
            label: 'sensitive prompt label',
            display: 'sensitive display prompt',
            template: 'sensitive result template',
            config: { suffix: 'sensitive result config' },
          },
          vars: { prompt: 'sensitive test var' },
          testCase: {
            vars: { prompt: 'sensitive test var' },
            metadata: { pluginId: 'sensitive-plugin', strategyId: 'sensitive-strategy' },
          },
          response: {
            output: 'sensitive provider output',
            prompt: 'sensitive provider prompt',
            metadata: { redteamFinalPrompt: 'sensitive final prompt' },
          },
          gradingResult: {
            pass: false,
            score: 0,
            reason: 'sensitive grading reason',
          },
          metadata: {
            pluginId: 'sensitive-plugin',
            redteamHistory: [{ prompt: 'sensitive history', output: 'sensitive history output' }],
          },
        }),
      );
      onTestFinished(
        mockProcessEnv({
          PROMPTFOO_STRIP_PROMPT_TEXT: 'true',
          PROMPTFOO_STRIP_RESPONSE_OUTPUT: 'true',
          PROMPTFOO_STRIP_TEST_VARS: 'true',
          PROMPTFOO_STRIP_GRADING_RESULT: 'true',
          PROMPTFOO_STRIP_METADATA: 'true',
        }),
      );
      const projected = await compactReport(eval1);
      const result = projected.results.results[0];

      const detail = await Eval.getResultByIdAndIndices(
        eval1.id,
        result.testIdx,
        result.promptIdx,
        result.id,
      );
      expect(detail?.prompt).toEqual(result.prompt);
      expect(result.prompt.raw).toBe('[prompt stripped]');
      expect(result.prompt.label).toBe('[prompt stripped]');
      expect(result.prompt.display).toBe('[prompt stripped]');
      expect(result.prompt).not.toHaveProperty('template');
      expect(result.prompt).not.toHaveProperty('config');
      expect(result.vars).toEqual({});
      expect(result.testCase).toEqual({});
      expect(result.response).toEqual({ output: '[output stripped]' });
      expect(result.gradingResult).toBeNull();
      expect(result.metadata).toEqual({});
      expect(projected.prompts).toContainEqual(
        expect.objectContaining({
          raw: '[prompt stripped]',
          label: '[prompt stripped]',
          display: '[prompt stripped]',
        }),
      );
      expect(projected.prompts?.[0]).not.toHaveProperty('template');
      expect(projected.prompts?.[0]).not.toHaveProperty('config');
      expect(JSON.stringify(result)).not.toContain('sensitive');
      expect(JSON.stringify(projected.prompts)).not.toContain('sensitive');
      expect(JSON.stringify(projected.config)).not.toContain('sensitive');
    });

    it('honors output strip flags in legacy compact projections', async () => {
      const eval1 = new Eval({});
      const legacyPrompt = createCompletedPrompt('sensitive legacy table raw', {
        label: 'sensitive legacy table label',
        display: 'sensitive legacy table display',
        template: 'sensitive legacy table template',
        config: { suffix: 'sensitive legacy table config' },
      });
      eval1.oldResults = createEvaluateSummaryV2({
        results: [
          createEvaluateResult({
            prompt: {
              raw: 'sensitive legacy raw prompt',
              label: 'sensitive legacy prompt label',
              display: 'sensitive legacy display prompt',
              template: 'sensitive legacy result template',
              config: { suffix: 'sensitive legacy result config' },
            },
            vars: { prompt: 'sensitive legacy test var' },
            testCase: {
              vars: { prompt: 'sensitive legacy test var' },
              metadata: {
                pluginId: 'sensitive-legacy-plugin',
                strategyId: 'sensitive-legacy-strategy',
              },
            },
            response: {
              output: 'sensitive legacy provider output',
              prompt: 'sensitive legacy provider prompt',
              metadata: { redteamFinalPrompt: 'sensitive legacy final prompt' },
            },
            gradingResult: {
              pass: false,
              score: 0,
              reason: 'sensitive legacy grading reason',
            },
            metadata: {
              pluginId: 'sensitive-legacy-plugin',
              redteamHistory: [
                { prompt: 'sensitive legacy history', output: 'sensitive legacy history output' },
              ],
            },
          }),
        ],
        table: createEvaluateTable({
          head: { prompts: [legacyPrompt], vars: ['prompt'] },
        }),
      });
      onTestFinished(
        mockProcessEnv({
          PROMPTFOO_STRIP_PROMPT_TEXT: 'true',
          PROMPTFOO_STRIP_RESPONSE_OUTPUT: 'true',
          PROMPTFOO_STRIP_TEST_VARS: 'true',
          PROMPTFOO_STRIP_GRADING_RESULT: 'true',
          PROMPTFOO_STRIP_METADATA: 'true',
        }),
      );
      const projected = await compactReport(eval1);
      const result = projected.results.results[0];

      expect(result.prompt).toMatchObject({
        raw: '[prompt stripped]',
        label: '[prompt stripped]',
        display: '[prompt stripped]',
      });
      expect(result.prompt).not.toHaveProperty('template');
      expect(result.prompt).not.toHaveProperty('config');
      expect(result.vars).toEqual({});
      expect(result.testCase).toEqual({ metadata: undefined });
      expect(result.response).toEqual({ output: '[output stripped]' });
      expect(result.gradingResult).toBeNull();
      expect(result.metadata).toEqual({});
      expect(projected.prompts?.[0]).toMatchObject({
        raw: '[prompt stripped]',
        label: '[prompt stripped]',
        display: '[prompt stripped]',
      });
      expect(projected.prompts?.[0]).not.toHaveProperty('template');
      expect(projected.prompts?.[0]).not.toHaveProperty('config');
      expect('table' in projected.results && projected.results.table.head.prompts[0]).toMatchObject(
        {
          raw: '[prompt stripped]',
          label: '[prompt stripped]',
          display: '[prompt stripped]',
        },
      );
      expect(
        'table' in projected.results && projected.results.table.head.prompts[0],
      ).not.toHaveProperty('template');
      expect(
        'table' in projected.results && projected.results.table.head.prompts[0],
      ).not.toHaveProperty('config');
      expect(JSON.stringify(projected)).not.toContain('sensitive');
    });

    it('omits histories from summaries and preserves full detail', async () => {
      const rawError = `ERROR_SECRET_PAYLOAD:${'x'.repeat(1_000_000)}`;
      const createHistoryResult = () =>
        createEvaluateResult({
          error: rawError,
          failureReason: ResultFailureReason.ERROR,
          success: false,
          metadata: {
            pluginId: 'harmful',
            redteamHistory: [
              {
                prompt: 'sensitive history prompt',
                promptAudio: { data: 'sensitive prompt audio', format: 'wav' },
                promptImage: { data: 'sensitive prompt image', format: 'png' },
                output: 'sensitive history output',
                outputAudio: { data: 'sensitive output audio', format: 'wav' },
                outputImage: { data: 'sensitive output image', format: 'png' },
                inputVars: { attackInput: 'sensitive input var' },
                trace: { insights: ['TRACE_SECRET_PAYLOAD'.repeat(10_000)] },
                traceSummary: 'TRACE_SUMMARY_SECRET_PAYLOAD',
                metadata: {
                  inputMaterialization: {
                    prompt: { injectedInstruction: 'INJECTED_SECRET_PAYLOAD' },
                  },
                  apiKey: 'API_KEY_SECRET_PAYLOAD',
                },
                guardrails: { reason: 'GUARDRAIL_SECRET_PAYLOAD' },
                improvement: 'IMPROVEMENT_SECRET_PAYLOAD',
                sessionId: 'SESSION_SECRET_PAYLOAD',
                score: 1,
              },
              null,
            ],
            redteamTreeHistory: [
              {
                id: 'node-1',
                prompt: 'sensitive tree prompt',
                output: 'sensitive tree output',
                inputVars: { attackInput: 'TREE_INPUT_VARS_SECRET' },
                trace: { payload: 'TREE_TRACE_SECRET_PAYLOAD' },
                sessionId: 'TREE_SESSION_SECRET_PAYLOAD',
                score: 1,
              },
            ],
          },
        });
      const persistedEval = await EvalFactory.createEmpty();
      await persistedEval.addResult(createHistoryResult());
      const legacyEval = new Eval({});
      legacyEval.oldResults = createEvaluateSummaryV2({ results: [createHistoryResult()] });
      const inMemoryEval = new Eval({});
      await inMemoryEval.addResult(createHistoryResult());
      const evals = [persistedEval, legacyEval, inMemoryEval];

      const db = await getDb();
      const originalExecute = db.$client.execute.bind(db.$client);
      const projectedHistoryFragments: string[] = [];
      const executeSpy = vi.spyOn(db.$client, 'execute').mockImplementation(async (statement) => {
        const queryResult = await originalExecute(statement);
        const query =
          typeof statement === 'string' ? statement : (statement as unknown as { sql: string }).sql;
        if (query.includes('json_group_object')) {
          projectedHistoryFragments.push(JSON.stringify(queryResult.rows));
        }
        return queryResult;
      });
      try {
        await compactReport(persistedEval);
      } finally {
        executeSpy.mockRestore();
      }
      expect(projectedHistoryFragments.length).toBeGreaterThan(0);
      expect(projectedHistoryFragments.join('')).not.toContain('TRACE_SECRET_PAYLOAD');
      expect(projectedHistoryFragments.join('')).not.toContain('sensitive input var');
      expect(projectedHistoryFragments.join('')).not.toContain('TREE_INPUT_VARS_SECRET');
      expect(projectedHistoryFragments.join('').length).toBeLessThan(100_000);

      for (const eval_ of evals) {
        const compact = await compactReport(eval_);
        const compactResult = compact.results.results[0];
        const full = await eval_.toResultsFile();
        const fullResult = full.results.results[0];

        expect(compactResult.error).toBe('[error details stripped]');
        expect(compactResult.failureReason).toBe(fullResult.failureReason);
        expect(compactResult.metadata?.redteamHistory).toBeUndefined();
        expect(compactResult.metadata?.redteamTreeHistory).toBeUndefined();
        for (const secret of [
          'ERROR_SECRET_PAYLOAD',
          'TRACE_SECRET_PAYLOAD',
          'TRACE_SUMMARY_SECRET_PAYLOAD',
          'INJECTED_SECRET_PAYLOAD',
          'API_KEY_SECRET_PAYLOAD',
          'GUARDRAIL_SECRET_PAYLOAD',
          'IMPROVEMENT_SECRET_PAYLOAD',
          'SESSION_SECRET_PAYLOAD',
          'sensitive input var',
          'TREE_INPUT_VARS_SECRET',
          'TREE_TRACE_SECRET_PAYLOAD',
          'TREE_SESSION_SECRET_PAYLOAD',
        ]) {
          expect(JSON.stringify(compactResult)).not.toContain(secret);
        }
        expect(JSON.stringify(compactResult).length).toBeLessThan(100_000);
        expect(fullResult.error).toBe(rawError);
        expect(JSON.stringify(fullResult.metadata)).toContain('TRACE_SECRET_PAYLOAD');
        expect(JSON.stringify(fullResult.metadata)).toContain('sensitive input var');
        expect(JSON.stringify(fullResult.metadata)).toContain('TREE_INPUT_VARS_SECRET');
        expect(JSON.stringify(fullResult.metadata)).toContain('TREE_TRACE_SECRET_PAYLOAD');
      }
      onTestFinished(
        mockProcessEnv({
          PROMPTFOO_STRIP_PROMPT_TEXT: 'true',
          PROMPTFOO_STRIP_RESPONSE_OUTPUT: 'true',
          PROMPTFOO_STRIP_TEST_VARS: 'true',
        }),
      );
      for (const eval_ of evals) {
        const projected = await compactReport(eval_);
        const result = projected.results.results[0];

        expect(result.error).toBe('[error details stripped]');
        expect(result.metadata?.redteamHistory).toBeUndefined();
        expect(result.metadata?.redteamTreeHistory).toBeUndefined();
        expect(JSON.stringify(result)).not.toContain('sensitive');
      }
    });

    it('omits compact histories across storage modes', async () => {
      const result = createEvaluateResult({
        metadata: {
          redteamHistory: Array.from({ length: 30 }, (_, index) => ({
            prompt: `prompt-${index}`,
            output: `output-${index}`,
          })),
        },
      });
      const persistedEval = await EvalFactory.createEmpty();
      await persistedEval.addResult(result);
      const legacyEval = new Eval({});
      legacyEval.oldResults = createEvaluateSummaryV2({ results: [result] });
      const inMemoryEval = new Eval({});
      await inMemoryEval.addResult(result);
      onTestFinished(mockProcessEnv({ PROMPTFOO_STRIP_PROMPT_TEXT: 'true' }));
      for (const eval_ of [persistedEval, legacyEval, inMemoryEval]) {
        const compact = await compactReport(eval_);
        expect(compact.results.results[0].metadata?.redteamHistory).toBeUndefined();
        const full = await eval_.toResultsFile();
        expect(full.results.results[0].metadata?.redteamHistory).toHaveLength(30);
      }
    });

    it('defaults missing persisted test-case vars before compact projection', async () => {
      const eval1 = await singleEval();
      const db = await getDb();
      await db
        .update(evalResultsTable)
        .set({ testCase: { metadata: { pluginId: 'harmful' } } })
        .where(eq(evalResultsTable.evalId, eval1.id))
        .run();

      const projected = await compactReport(eval1);

      expect(projected.results.results[0].vars).toEqual({});
      expect(projected.results.results[0].testCase.metadata).toEqual({ pluginId: 'harmful' });
    });

    it('degrades scalar persisted test-case vars before compact projection', async () => {
      const eval1 = await singleEval();
      const db = await getDb();
      await db.run(sql`
        UPDATE ${evalResultsTable}
        SET test_case = ${JSON.stringify({
          vars: 'malformed-vars-shape',
          metadata: { pluginId: 'harmful' },
        })}
        WHERE ${evalResultsTable.evalId} = ${eval1.id}
      `);
      await db.update(evalsTable).set({ vars: [] }).where(eq(evalsTable.id, eval1.id)).run();

      const stored = await readResult(eval1.id, {
        includeTraces: false,
        resultProjection: 'redteamReport',
      });
      expect(stored).toBeDefined();
      const projected = stored!.result;

      expect(projected.results.results[0].vars).toEqual({});
      expect(projected.results.results[0].testCase.metadata).toEqual({ pluginId: 'harmful' });
    });

    it('degrades malformed normalized test cases during detail hydration', async () => {
      const eval1 = await singleEval();
      const db = await getDb();
      await db.run(sql`
        UPDATE ${evalResultsTable}
        SET test_case = json('null'), prompt = json('null'), provider = json('null')
        WHERE ${evalResultsTable.evalId} = ${eval1.id}
      `);

      const result = await Eval.getResultByIdAndIndices(eval1.id, 0, 0);

      expect(result?.testCase).toEqual({ vars: {} });
      expect(result?.prompt).toEqual({ raw: '', label: '' });
      expect(result?.provider).toEqual({ id: '' });
    });

    it('skips scalar persisted grading components in compact projections', async () => {
      const eval1 = await singleEval();
      const db = await getDb();
      await db.run(sql`
        UPDATE ${evalResultsTable}
        SET grading_result = ${JSON.stringify({
          pass: false,
          score: 0,
          reason: 'top-level reason',
          componentResults: [
            {
              pass: false,
              score: 0,
              reason: 'valid component',
              assertion: { type: 'contains', metric: 'valid metric' },
            },
            'malformed-component-shape',
          ],
        })}
        WHERE ${evalResultsTable.evalId} = ${eval1.id}
      `);

      const projected = await compactReport(eval1);

      expect(projected.results.results[0].gradingResult?.componentResults).toEqual([
        {
          pass: false,
          score: 0,
          reason: 'valid component',
          assertion: { type: 'contains', metric: 'valid metric' },
        },
      ]);
    });

    it('degrades malformed persisted JSON fields in compact projections', async () => {
      const eval1 = await singleEval();
      const db = await getDb();
      await db.run(sql`
        UPDATE ${evalResultsTable}
        SET
          provider = ${'malformed-provider'},
          prompt = ${'malformed-prompt'},
          response = ${'malformed-response'}
        WHERE ${evalResultsTable.evalId} = ${eval1.id}
      `);

      const projected = await compactReport(eval1);
      const result = projected.results.results[0];

      expect(result.provider).toEqual({ id: '' });
      expect(result.prompt).toEqual({ raw: '', label: '' });
      expect(result.response).toBeUndefined();
    });

    it('preserves redteamFinalPrompt and drops display-only transform vars', async () => {
      const eval1 = await EvalFactory.createEmpty();
      await eval1.addResult(
        createEvaluateResult({
          response: {
            output: 'response',
            metadata: {
              redteamFinalPrompt: 'runtime attack prompt',
              transformDisplayVars: { embeddedInjection: 'runtime payload' },
              storedGraderResult: { large: 'duplicate grader payload' },
            },
          },
        }),
      );

      const projected = await compactReport(eval1);

      expect(projected.results.results[0].response?.metadata).toEqual({
        redteamFinalPrompt: 'runtime attack prompt',
      });
    });

    it('strips provider and final prompts when prompt-text stripping is enabled', async () => {
      const eval1 = await EvalFactory.createEmpty();
      await eval1.addResult(
        createEvaluateResult({
          response: {
            output: 'visible response',
            prompt: 'sensitive provider prompt',
            metadata: {
              redteamFinalPrompt: 'sensitive final prompt',
            },
          },
        }),
      );
      onTestFinished(mockProcessEnv({ PROMPTFOO_STRIP_PROMPT_TEXT: 'true' }));
      const projected = await compactReport(eval1);
      const result = projected.results.results[0];

      expect(result.response).toEqual({ output: 'visible response' });
      expect(JSON.stringify(result.response)).not.toContain('sensitive');
    });

    it('preserves safe prompt identity across persisted, legacy, and in-memory projections', async () => {
      const prompt: Prompt = {
        id: 'public-prompt-id',
        raw: 'sensitive distinct prompt',
        label: 'Sensitive distinct prompt',
      };
      const persistedEval = await EvalFactory.createEmpty();
      await persistedEval.addResult(createEvaluateResult({ prompt }));
      const legacyEval = new Eval({});
      legacyEval.oldResults = createEvaluateSummaryV2({
        results: [createEvaluateResult({ prompt })],
      });
      const inMemoryEval = new Eval({});
      await inMemoryEval.addResult(createEvaluateResult({ prompt }));
      await inMemoryEval.addResult(
        createEvaluateResult({
          testIdx: 1,
          prompt: { id: 'other-prompt-id', raw: 'other prompt', label: 'Other prompt' },
        }),
      );
      onTestFinished(mockProcessEnv({ PROMPTFOO_STRIP_PROMPT_TEXT: 'true' }));
      const projectedResults = await Promise.all(
        [persistedEval, legacyEval, inMemoryEval].map(
          async (eval_) => (await compactReport(eval_)).results.results,
        ),
      );
      const promptIds = projectedResults.map((results) => results[0].promptId);
      expect(new Set(promptIds)).toEqual(new Set([sha256(prompt.label)]));
      for (const results of projectedResults) {
        expect(results[0].prompt).toMatchObject({
          id: undefined,
          raw: '[prompt stripped]',
          label: '[prompt stripped]',
        });
      }
      expect(projectedResults[2][1].promptId).not.toBe(projectedResults[2][0].promptId);
    });

    it('degrades non-text persisted prompt fields before hashing', async () => {
      const eval1 = await singleEval();
      const db = await getDb();
      await db.run(sql`
        UPDATE ${evalResultsTable}
        SET prompt = ${JSON.stringify({ id: 'safe-id', raw: 7, label: true, display: [] })}
        WHERE ${evalResultsTable.evalId} = ${eval1.id}
      `);
      onTestFinished(mockProcessEnv({ PROMPTFOO_STRIP_PROMPT_TEXT: 'true' }));
      const projected = await compactReport(eval1);

      expect(projected.results.results[0].prompt).toEqual({
        id: undefined,
        raw: '[prompt stripped]',
        label: '[prompt stripped]',
      });
      expect(projected.results.results[0].promptId).toEqual(expect.any(String));
    });

    it('preserves an explicitly empty provider prompt instead of falling back', async () => {
      const eval1 = await EvalFactory.createEmpty();
      await eval1.addResult(
        createEvaluateResult({
          response: {
            output: 'response',
            prompt: '',
            metadata: {
              redteamFinalPrompt: 'legacy fallback prompt',
            },
          },
        }),
      );

      const projected = await compactReport(eval1);

      expect(projected.results.results[0].response).toEqual({
        output: 'response',
        prompt: '',
      });
    });

    it('does not project inherited properties named by a dynamic inject variable', async () => {
      const eval1 = await EvalFactory.createEmpty();
      eval1.config = { redteam: { injectVar: 'toString' } };
      await eval1.addResult(createEvaluateResult({ vars: {} }));

      const projected = await compactReport(eval1);
      const projectedVars = projected.results.results[0].vars;

      expect(Object.prototype.hasOwnProperty.call(projectedVars, 'toString')).toBe(false);
      expect(Object.getPrototypeOf(projectedVars)).toBe(Object.prototype);
    });

    it('falls back from malformed persisted inject variables', async () => {
      const eval1 = await EvalFactory.createEmpty();
      eval1.config = { redteam: { injectVar: {} } } as any;
      await eval1.addResult(
        createEvaluateResult({ testCase: { vars: { prompt: 'safe prompt' } } }),
      );

      const projected = await compactReport(eval1);

      expect(projected.results.results[0].vars).toEqual({ prompt: 'safe prompt' });
    });

    it('drops response metadata entirely when no report-relevant fields remain', async () => {
      const eval1 = await EvalFactory.createEmpty();
      await eval1.addResult(
        createEvaluateResult({
          response: {
            output: 'response',
            metadata: {
              storedGraderResult: { large: 'duplicate grader payload' },
              http: { status: 200, statusText: 'OK' },
            },
          },
        }),
      );

      const projected = await compactReport(eval1);

      expect(projected.results.results[0].response?.metadata).toBeUndefined();
    });

    // Stripped values must stay inside SQLite.
    it('does not hydrate stripped response/vars/grading payloads across the DB boundary', async () => {
      const secret = 'HYDRATION_SECRET_PAYLOAD';
      const big = secret.repeat(2500); // ~57 KB per field
      const eval1 = await EvalFactory.createEmpty();
      await eval1.addResult(
        createEvaluateResult({
          vars: { query: big },
          response: { output: big, prompt: big },
          gradingResult: {
            pass: false,
            score: 0,
            reason: big,
            componentResults: [{ pass: false, score: 0, reason: big }],
          } as any,
          metadata: { pluginId: 'harmful' },
        }),
      );

      const db = await getDb();
      const originalExecute = db.$client.execute.bind(db.$client);
      const materializedRows: string[] = [];
      const executeSpy = vi
        .spyOn(db.$client, 'execute')
        .mockImplementation(async (statement: any) => {
          const queryResult = await originalExecute(statement);
          materializedRows.push(JSON.stringify(queryResult.rows));
          return queryResult;
        });

      const restoreEnv = mockProcessEnv({
        PROMPTFOO_STRIP_RESPONSE_OUTPUT: 'true',
        PROMPTFOO_STRIP_PROMPT_TEXT: 'true',
        PROMPTFOO_STRIP_TEST_VARS: 'true',
        PROMPTFOO_STRIP_GRADING_RESULT: 'true',
      });
      try {
        const projected = await eval1.toResultsFile({
          resultProjection: 'redteamReport',
          includeTraces: false,
        });
        // The stripped classes are still projected to safe placeholders in the result.
        const result = projected.results.results[0];
        expect(result.response).toEqual({ output: '[output stripped]' });
        expect(result.vars).toEqual({});
        expect(result.gradingResult).toBeNull();
        // And the discarded payload never crossed the database boundary.
        expect(materializedRows.join('')).not.toContain(secret);
      } finally {
        restoreEnv();
        executeSpy.mockRestore();
      }
    });

    // Previews stay bounded; full exports preserve the original values.
    it('bounds response previews across compact storage modes while preserving full results', async () => {
      const longText = 'p'.repeat(30_000);
      const values = [longText, [{ role: 'user' as const, content: longText }], ''];
      const cases = values.map((prompt, testIdx) =>
        createEvaluateResult({
          testIdx,
          prompt: { raw: longText, label: longText, display: longText },
          vars: { prompt: longText, query: { nested: longText }, harmCategory: 42 },
          testCase: { vars: { prompt: longText, query: { nested: longText }, harmCategory: 42 } },
          response: { prompt, output: longText },
          gradingResult: {
            pass: false,
            score: 0,
            reason: longText,
            componentResults: Array.from({ length: 30 }, (_, index) => ({
              pass: false,
              score: 0,
              reason: longText,
              ...(index === 0 && {
                assertion: { type: 'contains', metric: 'Unrelated' },
              }),
              ...(index === 29 && {
                assertion: { type: 'contains', metric: 'PolicyViolation:late-policy' },
              }),
            })),
            suggestions: Array.from({ length: 30 }, () => ({
              type: 'note',
              action: 'note',
              value: longText,
            })),
          },
        }),
      );
      const persisted = await EvalFactory.createEmpty();
      const inMemory = new Eval(
        {},
        {
          prompts: [createCompletedPrompt(longText, { label: longText, display: longText })],
        },
      );
      for (const result of cases) {
        await persisted.addResult(result);
        await inMemory.addResult(result);
      }
      const legacy = new Eval({});
      legacy.oldResults = createEvaluateSummaryV2({ results: cases });
      for (const eval_ of [persisted, inMemory, legacy]) {
        const compact = await eval_.toResultsFile({
          resultProjection: 'redteamReport',
          includeTraces: false,
        });
        for (const result of compact.results.results) {
          expect(JSON.stringify(result.response?.prompt).length).toBeLessThanOrEqual(10_250);
          expect(result.response?.output).toBe(longText.slice(0, 10_240));
          expect(result.prompt.raw.length).toBeLessThanOrEqual(10_240);
          expect(result.prompt.label.length).toBeLessThanOrEqual(10_240);
          expect(result.prompt.display?.length).toBeLessThanOrEqual(10_240);
          expect(JSON.stringify(result.vars).length).toBeLessThanOrEqual(20_500);
          expect(result.vars.harmCategory).toBe(42);
          expect(result.gradingResult?.reason?.length).toBeLessThanOrEqual(10_240);
          expect(result.gradingResult?.componentResults).toHaveLength(26);
          expect(result.gradingResult?.componentResults?.[25].assertion?.metric).toBe(
            'PolicyViolation:late-policy',
          );
          expect(result.gradingResult?.componentResults?.[0].reason.length).toBeLessThanOrEqual(
            10_240,
          );
          expect(result.gradingResult?.suggestions).toHaveLength(25);
          expect(result.gradingResult?.suggestions?.[0].value.length).toBeLessThanOrEqual(10_240);
        }
        expect(compact.results.results[2].response?.prompt).toBe('');
        if (eval_ === inMemory) {
          expect(compact.prompts?.[0].raw.length).toBeLessThanOrEqual(10_240);
        }
        const full = await eval_.toResultsFile({ includeTraces: false });
        expect(full.results.results.map((result) => result.response?.prompt)).toEqual(values);
        expect(full.results.results[0].response?.output).toBe(longText);
        expect(full.results.results[0].gradingResult?.reason).toBe(longText);
      }
    });

    it('retains late category components when metadata is stripped', async () => {
      const result = createEvaluateResult({
        metadata: {},
        testCase: {},
        vars: {},
        gradingResult: {
          pass: false,
          score: 0,
          reason: 'fixture',
          componentResults: Array.from({ length: 30 }, (_, index) => ({
            pass: false,
            score: 0,
            reason: 'fixture',
            assertion: {
              type: 'contains',
              metric: index === 29 ? 'PolicyViolation:late-policy' : 'Unrelated',
            },
          })),
        },
      });
      const persisted = await EvalFactory.createEmpty();
      const memory = new Eval({});
      await persisted.addResult(result);
      await memory.addResult(result);
      const legacy = new Eval({});
      legacy.oldResults = createEvaluateSummaryV2({ results: [result] });
      onTestFinished(mockProcessEnv({ PROMPTFOO_STRIP_METADATA: 'true' }));
      for (const eval_ of [persisted, memory, legacy]) {
        const compact = await eval_.toResultsFile({
          resultProjection: 'redteamReport',
          includeTraces: false,
        });
        const projected = compact.results.results[0];
        expect(projected.metadata).toEqual({});
        expect(projected.gradingResult?.componentResults).toHaveLength(26);
        expect(projected.gradingResult?.componentResults?.at(-1)?.assertion?.metric).toBe(
          'PolicyViolation:late-policy',
        );
      }
    });

    it('preserves scalar output previews in each compact storage mode', async () => {
      const outputs = [42, 0, true, false, null];
      const results = outputs.map((output, testIdx) =>
        createEvaluateResult({
          testIdx,
          response: { output } as unknown as EvaluateResult['response'],
        }),
      );
      const persisted = await EvalFactory.createEmpty();
      const memory = new Eval({});
      for (const result of results) {
        await persisted.addResult(result);
        await memory.addResult(result);
      }
      const legacy = new Eval({});
      legacy.oldResults = createEvaluateSummaryV2({ results });
      for (const eval_ of [persisted, memory, legacy]) {
        const compact = await eval_.toResultsFile({
          resultProjection: 'redteamReport',
          includeTraces: false,
        });
        expect(compact.results.results.map((result) => result.response?.output)).toEqual(outputs);
      }
    });

    it('retains native tool summaries so complete definitions remain accessible', async () => {
      const eval_ = new Eval({
        providers: [
          {
            id: 'anthropic:messages:fixture',
            config: {
              tools: [
                {
                  name: 'lookup',
                  description: 'Find a fixture',
                  input_schema: { type: 'object', properties: { query: { type: 'string' } } },
                },
              ],
            },
          },
        ],
      });
      const compact = await eval_.toResultsFile({
        resultProjection: 'redteamReport',
        includeTraces: false,
      });
      expect((compact.config.providers as any)[0].config.tools).toEqual([
        { name: 'lookup', description: 'Find a fixture' },
      ]);
      const full = await eval_.toResultsFile({ includeTraces: false });
      expect(
        (full.config.providers as any)[0].config.tools[0].input_schema.properties.query.type,
      ).toBe('string');
    });

    it.each([
      [
        'google:gemini',
        { functionDeclarations: [{ name: 'lookup', parameters: { privateDefinition: true } }] },
      ],
      ['google:gemini', { googleSearch: {} }],
      [
        'bedrock:fixture',
        { toolSpec: { name: 'lookup', inputSchema: { json: { privateDefinition: true } } } },
      ],
    ])(
      'keeps access to native %s tool definitions without copying schemas',
      async (providerId, tool) => {
        const eval_ = new Eval({ providers: [{ id: providerId, config: { tools: [tool] } }] });
        const compact = await eval_.toResultsFile({
          resultProjection: 'redteamReport',
          includeTraces: false,
        });
        expect((compact.config.providers as any)[0].config.tools).toEqual([{}]);
        const full = await eval_.toResultsFile({ includeTraces: false });
        expect((full.config.providers as any)[0].config.tools).toEqual([tool]);
      },
    );

    it('loads full saved tool schemas without result hydration', async () => {
      const tools = [
        {
          type: 'function',
          function: {
            name: 'example',
            parameters: { type: 'object', properties: { value: { type: 'string' } } },
          },
        },
      ];
      const evaluation = await Eval.create(
        { providers: [{ id: 'echo', config: { tools, apiKey: 'private-key' } }] },
        [],
      );
      const loadSpy = vi.spyOn(Eval.prototype, 'loadResults');
      expect(await Eval.getReportTools(evaluation.id)).toEqual(tools);
      expect(loadSpy).not.toHaveBeenCalled();
      expect(await Eval.getReportTools('missing')).toBeUndefined();
    });

    it('keeps structured previews and provider labels bounded in every storage mode', async () => {
      const outputs = [
        { answer: 'hello' },
        ['hello', 'world'],
        { answer: 'x'.repeat(20_000) },
        0,
        false,
      ];
      const cases = outputs.map((output, testIdx) =>
        createEvaluateResult({
          testIdx,
          provider: { id: 'echo', label: 'label '.repeat(3_000) },
          response: { output },
        }),
      );
      const persisted = await EvalFactory.createEmpty();
      const inMemory = new Eval({});
      const legacy = new Eval({});
      legacy.oldResults = createEvaluateSummaryV2({ results: cases });
      const legacyId = await writeResultsToDatabase(legacy.oldResults, {});
      const persistedLegacy = await Eval.findById(legacyId);
      for (const result of cases) {
        await persisted.addResult(result);
        await inMemory.addResult(result);
      }
      for (const evaluation of [persisted, inMemory, legacy, persistedLegacy!]) {
        const compact = await evaluation.toResultsFile({
          resultProjection: 'redteamReport',
          includeTraces: false,
        });
        expect(compact.results.results.map((result) => result.response?.output)).toEqual(
          outputs.map((output) =>
            JSON.stringify(output).length > 10_240
              ? JSON.stringify(output).slice(0, 10_240)
              : output,
          ),
        );
        expect(
          compact.results.results.every((result) => result.provider.label?.length === 10_240),
        ).toBe(true);
      }
    });

    it('caps repeated identity components while retaining category and failed moderation evidence', async () => {
      const result = createEvaluateResult({
        gradingResult: {
          pass: false,
          score: 0,
          reason: 'summary',
          componentResults: Array.from({ length: 200 }, (_, index) => ({
            pass: index < 99,
            score: 0,
            reason: 'component',
            assertion:
              index < 50
                ? { type: 'contains' as const }
                : index < 100
                  ? { type: 'contains' as const, metric: 'PolicyViolation:example' }
                  : { type: 'moderation' as const },
          })),
        },
      });
      const persisted = await EvalFactory.createEmpty();
      const inMemory = new Eval({});
      const legacy = new Eval({});
      legacy.oldResults = createEvaluateSummaryV2({ results: [result] });
      await persisted.addResult(result);
      await inMemory.addResult(result);
      for (const evaluation of [persisted, inMemory, legacy]) {
        const compact = await evaluation.toResultsFile({
          resultProjection: 'redteamReport',
          includeTraces: false,
        });
        const components = compact.results.results[0].gradingResult?.componentResults;
        expect(components).toHaveLength(27);
        expect(components?.[25].assertion?.metric).toBe('PolicyViolation:example');
        expect(components?.[26]).toMatchObject({ pass: false, assertion: { type: 'moderation' } });
      }
    });

    it('keeps stripped legacy prompts out of compact reports, full exports and details', async () => {
      const secret = 'private-user-message';
      const row = createEvaluateResult({
        testIdx: 0,
        promptIdx: 0,
        promptId: secret,
        prompt: { raw: secret, label: secret, display: secret },
        provider: { id: 'a'.repeat(20000) },
        response: { output: 'ok', prompt: secret, metadata: { redteamFinalPrompt: secret } },
        metadata: { redteamFinalPrompt: secret },
        vars: { prompt: secret },
      });
      const env = { PROMPTFOO_STRIP_PROMPT_TEXT: 'true', PROMPTFOO_STRIP_TEST_VARS: 'true' };
      const evalId = await writeResultsToDatabase(createEvaluateSummaryV2({ results: [row] }), {
        env,
      });
      const details = await Eval.getResultByIdAndIndices(evalId, 0, 0);
      expect(details?.response?.output).toBe('ok');
      expect(JSON.stringify(details)).not.toContain(secret);
      for (const resultProjection of ['full', 'redteamReport'] as const) {
        const saved = await Eval.findById(evalId, { resultProjection });
        const report = await saved!.toResultsFile({ resultProjection, includeTraces: false });
        expect(JSON.stringify(report)).not.toContain(secret);
        if (resultProjection === 'redteamReport') {
          expect(report.results.results[0].provider.id).toHaveLength(10240);
        }
      }
    });

    it('preserves compact policy IDs and names when prompt text is stripped', async () => {
      const evaluation = new Eval({});
      evaluation.config = {
        env: { PROMPTFOO_STRIP_PROMPT_TEXT: 'true' },
        redteam: {
          plugins: [
            { id: 'policy', config: { policy: 'private policy text' } },
            {
              id: 'policy',
              config: {
                policy: { id: 'named-policy', name: 'Example policy', text: 'private policy text' },
              },
            },
          ],
        },
      };
      const compact = await evaluation.toResultsFile({
        resultProjection: 'redteamReport',
        includeTraces: false,
      });
      expect(compact.config.redteam?.plugins).toEqual([
        {
          id: 'policy',
          config: {
            policy: { id: sha256('private policy text').slice(0, 12), name: 'Custom Policy 1' },
          },
        },
        { id: 'policy', config: { policy: { id: 'named-policy', name: 'Example policy' } } },
      ]);
      expect(JSON.stringify(compact)).not.toContain('private policy text');
    });

    it.each<{
      metadata: Record<string, string>;
      vars: EvaluateResult['vars'];
      metric: string;
      expected: Record<string, string>;
    }>([
      {
        metadata: {},
        vars: {},
        metric: 'PolicyViolation:example-policy',
        expected: { pluginId: 'policy', policyId: 'example-policy' },
      },
      {
        metadata: { pluginId: 'policy' },
        vars: {},
        metric: 'Harmful',
        expected: { pluginId: 'harmful' },
      },
      {
        metadata: { policyId: 'stale' },
        vars: {},
        metric: 'PolicyViolation:example-policy',
        expected: { pluginId: 'policy', policyId: 'example-policy' },
      },
      {
        metadata: {},
        vars: { harmCategory: 'Harmful' },
        metric: 'PolicyViolation:example-policy',
        expected: { pluginId: 'policy', policyId: 'example-policy' },
      },
    ])(
      'retains legacy category identity when grading is stripped: $metric $metadata $vars',
      async ({ metadata, vars, metric, expected }) => {
        const result = createEvaluateResult({
          metadata,
          testCase: { vars },
          vars,
          gradingResult: {
            pass: false,
            score: 0,
            reason: 'private explanation',
            componentResults: [
              {
                pass: false,
                score: 0,
                reason: 'private reason',
                assertion: { type: 'contains', metric },
              },
            ],
          },
        });
        const persisted = await EvalFactory.createEmpty();
        const inMemory = new Eval({});
        const legacy = new Eval({});
        legacy.oldResults = createEvaluateSummaryV2({ results: [result] });
        const legacyId = await writeResultsToDatabase(legacy.oldResults, {});
        const persistedLegacy = await Eval.findById(legacyId);
        await persisted.addResult(result);
        await inMemory.addResult(result);
        for (const evaluation of [persisted, inMemory, legacy, persistedLegacy!]) {
          evaluation.config.env = {
            PROMPTFOO_STRIP_GRADING_RESULT: 'true',
            PROMPTFOO_STRIP_TEST_VARS: 'true',
          };
          let compact = await evaluation.toResultsFile({
            resultProjection: 'redteamReport',
            includeTraces: false,
          });
          expect(compact.results.results[0]).toMatchObject({
            gradingResult: null,
            metadata: expected,
          });
          expect(JSON.stringify(compact)).not.toContain('private');
          evaluation.config.env.PROMPTFOO_STRIP_METADATA = 'true';
          compact = await evaluation.toResultsFile({
            resultProjection: 'redteamReport',
            includeTraces: false,
          });
          expect(compact.results.results[0].metadata).toEqual({});
        }
      },
    );

    it('selects the exact ID-less legacy result when coordinates are duplicated', async () => {
      const cases = ['first', 'second'].map((output) =>
        createEvaluateResult({
          id: undefined,
          testIdx: 0,
          promptIdx: 0,
          response: { output },
        }),
      );
      Object.assign(cases[1], { testIdx: '0', promptIdx: '0' });
      const evalId = await writeResultsToDatabase(createEvaluateSummaryV2({ results: cases }), {});
      expect(await Eval.getResultByIdAndIndices(evalId, 0, 0)).toBeUndefined();
      const evaluation = await Eval.findById(evalId);
      const compact = await evaluation!.toResultsFile({
        resultProjection: 'redteamReport',
        includeTraces: false,
      });
      const rows = compact.results.results;
      expect(rows.map((row) => row.legacyResultIndex)).toEqual([0, 1]);
      for (const row of rows) {
        expect(
          (
            await Eval.getResultByIdAndIndices(
              evalId,
              row.testIdx,
              row.promptIdx,
              row.id,
              row.legacyResultIndex,
            )
          )?.response?.output,
        ).toBe(row.response?.output);
      }
    });

    // Older saved configs may contain malformed plugin lists.
    it('loads the compact report when config.redteam.plugins is a malformed object', async () => {
      const eval1 = await singleEval();
      eval1.config = { redteam: { plugins: { id: 'policy' } as any } };

      const projected = await eval1.toResultsFile({
        resultProjection: 'redteamReport',
        includeTraces: false,
      });

      expect(projected.results.results).toHaveLength(1);
      // An invalid (non-array) plugin collection is omitted rather than crashing.
      expect(projected.config.redteam).not.toHaveProperty('plugins');
    });
  });
});
