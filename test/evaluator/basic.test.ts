import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { beforeAll, expect, it, onTestFinished, vi } from 'vitest';
import logger from '../../src/logger';
import { runDbMigrations } from '../../src/migrate';
import { createMockProvider } from '../factories/provider';
import { removeTempDir } from '../util/utils';
import { evaluateSuite, toPrompt } from './helpers';

import type { EvaluateSummaryV3 } from '../../src/types';

beforeAll(async () => {
  await runDbMigrations();
});

it('renders literal text and nested variables and preserves the prompt label and provider context', async () => {
  const provider = createMockProvider();
  const vars = { rule: { expression: '1 < 2' }, message: 'say "hello"' };
  const prompt = { raw: 'When {{rule.expression}}, {{message}}', label: 'Greeting' };
  const record = await evaluateSuite({
    providers: [provider],
    prompts: [prompt],
    tests: [{ vars }],
  });
  const raw = 'When 1 < 2, say "hello"';
  const [sent, context] = provider.callApi.mock.calls[0];
  expect(sent).toBe(raw);
  expect(context).toMatchObject({ vars, test: { vars }, prompt: { label: prompt.label } });
  expect((await record.toEvaluateSummary()).results).toMatchObject([
    { prompt: { raw, label: prompt.label }, response: { output: 'Test output' } },
  ]);
});

it('groups reserved names once per evaluation across concurrent repeats', async () => {
  const warn = vi.spyOn(logger, 'warn').mockImplementation(() => logger);
  onTestFinished(() => warn.mockRestore());
  const provider = createMockProvider();
  for (let run = 0; run < 2; run++) {
    await evaluateSuite(
      {
        providers: [provider],
        prompts: [toPrompt('{{__evalStepId}} one'), toPrompt('{{__evalStepId}} two')],
        tests: [{ vars: { __evalStepId: 'private step', __repeatIndex: 123 } }],
      },
      { repeat: 2, maxConcurrency: 4 },
    );
  }
  expect(provider.callApi).toHaveBeenCalledTimes(8);
  const warnings = warn.mock.calls.filter(([message]) => message.includes('reserved'));
  expect(warnings).toHaveLength(2);
  for (const [, context] of warnings) {
    expect(context).toEqual({ collidingReservedVars: ['__evalStepId', '__repeatIndex'] });
  }
  expect(JSON.stringify(warnings)).not.toContain('private step');
});

it('reads a file variable before dispatch and records the rendered prompt', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'promptfoo-eval-'));
  try {
    const file = path.join(dir, 'report.txt');
    await writeFile(file, '<h1>Sample report</h1>\n');
    const provider = createMockProvider();
    const prompt = toPrompt('Read {{report}}');
    const record = await evaluateSuite({
      providers: [provider],
      prompts: [prompt],
      tests: [{ vars: { report: `file://${file}` } }],
    });
    const raw = 'Read <h1>Sample report</h1>';
    expect(provider.callApi.mock.calls.map(([input]) => input)).toEqual([raw]);
    expect((await record.toEvaluateSummary()).results[0].prompt).toMatchObject({
      raw,
      label: prompt.label,
    });
  } finally {
    removeTempDir(dir);
  }
});

it('evaluates the full variable product on each provider', async () => {
  const a = createMockProvider({ id: 'a' });
  const b = createMockProvider({ id: 'b' });
  const record = await evaluateSuite({
    providers: [a, b],
    prompts: [toPrompt('{{topic}} {{language}}')],
    tests: [{ vars: { topic: ['books', 'food'], language: ['English', 'French'] } }],
  });
  const inputs = ['books English', 'books French', 'food English', 'food French'];
  const summary = await record.toEvaluateSummary();
  for (const provider of [a, b]) {
    expect(provider.callApi.mock.calls.map(([input]) => input).sort()).toEqual(inputs);
    expect(
      summary.results
        .filter((r) => r.provider.id === provider.id())
        .map((r) => r.prompt.raw)
        .sort(),
    ).toEqual(inputs);
  }
  expect(summary.stats).toMatchObject({
    successes: 8,
    failures: 0,
    tokenUsage: { total: 80, numRequests: 8 },
  });
});

it('runs each provider occurrence when tests are omitted and aggregates reasoning usage', async () => {
  const ordinary = createMockProvider({ id: 'ordinary' });
  const completionDetails = { reasoning: 11, acceptedPrediction: 12, rejectedPrediction: 13 };
  const reasoning = createMockProvider({
    id: 'reasoning',
    response: {
      output: 'considered',
      tokenUsage: {
        total: 29,
        prompt: 9,
        completion: 20,
        cached: 0,
        numRequests: 1,
        completionDetails,
      },
    },
  });
  const record = await evaluateSuite({
    providers: [ordinary, reasoning, ordinary],
    prompts: [toPrompt('Hello')],
  });
  const summary = await record.toEvaluateSummary();
  expect(ordinary.callApi).toHaveBeenCalledTimes(2);
  expect(reasoning.callApi).toHaveBeenCalledTimes(1);
  expect(summary.stats).toMatchObject({
    successes: 3,
    failures: 0,
    tokenUsage: {
      total: 49,
      prompt: 19,
      completion: 30,
      cached: 0,
      numRequests: 3,
      completionDetails,
    },
  });
});

it('reports final comparison verdicts for repeated tests', async () => {
  const provider = createMockProvider({
    callApi: async (prompt, context) => ({
      output: (prompt === 'first') === (context?.repeatIndex === 0) ? 'hello' : 'no match',
    }),
  });
  const record = await evaluateSuite(
    {
      providers: [provider],
      prompts: [toPrompt('first'), toPrompt('second')],
      tests: [
        {
          assert: [
            { type: 'javascript', value: 'output === "hello" ? 0.9 : 0.8' },
            { type: 'max-score' },
          ],
        },
      ],
    },
    { repeat: 2 },
  );
  const summary = (await record.toEvaluateSummary()) as EvaluateSummaryV3;
  expect(summary.repeatStability).toMatchObject({
    unstableGroups: 2,
    groups: [
      { passed: 1, failed: 1 },
      { passed: 1, failed: 1 },
    ],
  });
  expect(await record.getObservedRepeatStability()).toEqual(summary.repeatStability);
});

it('uses the test repeat for each expanded combination and groups its persisted verdicts', async () => {
  const provider = createMockProvider();
  const record = await evaluateSuite(
    {
      providers: [provider],
      prompts: [toPrompt('{{topic}}')],
      tests: [{ vars: { topic: ['books', 'food'] }, options: { repeat: 3 } }],
    },
    { repeat: 2 },
  );
  const summary = (await record.toEvaluateSummary()) as EvaluateSummaryV3;
  const groupIds = new Set();
  for (const topic of ['books', 'food']) {
    const calls = provider.callApi.mock.calls.filter(([prompt]) => prompt === topic);
    expect(calls.map(([, context]) => context?.repeatIndex).sort()).toEqual([0, 1, 2]);
    const rows = summary.results.filter((r) => r.prompt.raw === topic);
    expect(rows.map((r) => r.repeatIndex).sort()).toEqual([0, 1, 2]);
    const id = rows[0].repeatGroupId;
    expect(id).toEqual(expect.any(String));
    expect(rows.map((r) => r.repeatGroupId)).toEqual([id, id, id]);
    groupIds.add(id);
  }
  expect(groupIds.size).toBe(2);
  const group = { repetitions: 3, passed: 3, failed: 0, errors: 0 };
  expect(summary.repeatStability).toMatchObject({
    totalGroups: 2,
    unstableGroups: 0,
    groups: [group, group],
  });
  expect(await record.getObservedRepeatStability()).toEqual(summary.repeatStability);
});

it('falls back to the global repeat for invalid per-test counts', async () => {
  const invalid = [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1];
  const provider = createMockProvider();
  await evaluateSuite(
    {
      providers: [provider],
      prompts: [toPrompt('{{value}}')],
      tests: invalid.map((repeat) => ({ options: { repeat }, vars: { value: String(repeat) } })),
    },
    { repeat: 2 },
  );
  for (const repeat of invalid) {
    const calls = provider.callApi.mock.calls.filter(([prompt]) => prompt === String(repeat));
    expect(calls.map(([, ctx]) => ctx?.repeatIndex).sort(), String(repeat)).toEqual([0, 1]);
  }
});
