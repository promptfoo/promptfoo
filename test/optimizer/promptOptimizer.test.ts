import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';

import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import cliState from '../../src/cliState';
import {
  generateOptimizedPromptCandidates,
  optimizePromptTestSuite,
} from '../../src/optimizer/promptOptimizer';
import * as defaults from '../../src/providers/defaults';
import { EchoProvider } from '../../src/providers/echo';
import * as time from '../../src/util/time';
import { createMockProvider } from '../factories/provider';

import type { TestSuite } from '../../src/types/index';
import type { InternalEvaluateOptions } from '../../src/types/internal';

function candidates(...prompts: string[]) {
  return { output: JSON.stringify({ candidates: prompts.map((prompt) => ({ prompt })) }) };
}

let suggestions: ReturnType<typeof createMockProvider>;
beforeEach(async () => {
  suggestions = createMockProvider({ response: candidates('better') });
  const providers = await defaults.getDefaultProviders();
  vi.spyOn(defaults, 'getDefaultProviders').mockResolvedValue({
    ...providers,
    suggestionsProvider: suggestions,
  });
});

afterEach(() => vi.restoreAllMocks());

function evidence(call = 0) {
  const messages = JSON.parse(suggestions.callApi.mock.calls[call][0]);
  return JSON.parse(messages.find((m: { role: string }) => m.role === 'user').content);
}

function echo(prompts?: string[]) {
  const provider = Object.assign(new EchoProvider({ label: 'named' }), { prompts });
  vi.spyOn(provider, 'callApi');
  return provider;
}

function suite(overrides: Partial<TestSuite> = {}): TestSuite {
  return {
    providers: [echo()],
    prompts: [{ raw: 'start', label: 'A', id: 'seed-id' }],
    defaultTest: { assert: [{ type: 'contains', value: 'better' }] },
    ...overrides,
  };
}

function tempDir() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'promptfoo-optimize-'));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

it('accepts a bounded list of distinct edits from a prose-wrapped response', async () => {
  suggestions.callApi.mockResolvedValue({
    output: `Here are my proposals:
      {"candidates": [
        {"prompt": 0},
        {"prompt": " "},
        {"prompt": "seed"},
        {"prompt": " shorter ", "hypothesis": " clarity "},
        {"prompt": "shorter", "hypothesis": "duplicate"},
        {"prompt": "longer"},
        {"prompt": "last"}
      ]}`,
  });
  expect(
    await generateOptimizedPromptCandidates({
      prompt: ' seed ',
      failures: [],
      successes: [],
      candidateCount: 2,
    }),
  ).toEqual([{ prompt: 'shorter', hypothesis: 'clarity' }, { prompt: 'longer' }]);
  expect(evidence().candidateCount).toBe(2);
});

it.each([
  [{ error: 'quota' }, /quota/],
  [{ output: 'oops' }, /parse/],
  [candidates('start'), /no usable/],
])('surfaces the first generation failure %j', async (response, message) => {
  suggestions.callApi.mockResolvedValue(response);
  await expect(optimizePromptTestSuite({}, suite())).rejects.toThrow(message);
});

it('selects the second instance of a shared provider and retains its improvement after a later error', async () => {
  const other = echo(['other']);
  const selected = echo(['A']);
  suggestions.callApi
    .mockResolvedValueOnce(candidates('worse', 'better'))
    .mockResolvedValue({ error: 'quota' });
  const result = await optimizePromptTestSuite(
    {},
    suite({
      providers: [other, selected],
      prompts: [
        { raw: 'unused', label: 'other' },
        { raw: 'start', label: 'A' },
      ],
      defaultTest: { assert: [{ type: 'equals', value: 'better' }] },
    }),
    { promptIndex: 1, providerIndex: 1 },
  );
  expect(other.callApi).not.toHaveBeenCalled();
  expect(result).toMatchObject({
    improved: true,
    baselinePrompt: { raw: 'start' },
    bestPrompt: { raw: 'better', metrics: { score: 1 } },
    searchTestCount: 1,
  });
  expect(evidence(1)).toMatchObject({
    currentPrompt: 'better',
    failures: [],
    successes: [{ output: 'better' }],
    searchHistory: [
      { prompt: 'start', score: 0, failures: [{ output: 'start' }] },
      { prompt: 'better', score: 1 },
    ],
  });
});

it('limits concurrent provider calls and applies the configured delay during optimization', async () => {
  const provider = echo();
  let active = 0;
  let peak = 0;
  const sleep = vi.spyOn(time, 'sleep').mockImplementation(async () => {
    active++;
    peak = Math.max(peak, active);
    await nextTurn();
    active--;
  });
  await optimizePromptTestSuite(
    {
      evaluateOptions: {
        maxConcurrency: 8,
        delay: 50,
        repeat: 2,
        cache: true,
        generateSuggestions: true,
        suggestionsCount: 2,
      },
    },
    suite({ providers: [provider] }),
  );
  expect(peak).toBe(1);
  expect(sleep.mock.calls.map(([ms]) => ms)).toEqual(Array(6).fill(50));
  expect(vi.mocked(provider.callApi).mock.calls.map(([, ctx]) => ctx?.bustCache)).toEqual(
    Array(6).fill(true),
  );
});

it('redacts and bounds a graded default test and keeps its prompt on a custom score tie', async () => {
  const apiKey = 'sk-proj-this-should-never-leak-12345678901234567890';
  const authorization = 'Bearer this-is-also-sensitive-12345678901234567890';
  const context = 'sample text '.repeat(150);
  const provider = echo();
  vi.mocked(provider.callApi).mockImplementation(async (prompt) => ({
    output: JSON.stringify({ prompt, authorization, context }),
  }));
  const result = await optimizePromptTestSuite(
    {},
    suite({
      providers: [provider],
      defaultTest: {
        vars: { apiKey, context },
        assert: [{ type: 'contains', value: 'better', metric: 'token' }],
        assertScoringFunction: ({ token }) => ({
          pass: token === 1,
          score: 0.75,
          reason: JSON.stringify({ apiKey, context }),
        }),
      },
    }),
  );
  expect(result).toMatchObject({
    improved: false,
    bestPrompt: { raw: 'start', metrics: { score: 0.75 } },
  });
  expect(result.rounds[0].candidateEval.results.map((r) => [r.success, r.score])).toEqual([
    [false, 0.75],
    [true, 0.75],
  ]);
  expect(JSON.stringify(suggestions.callApi.mock.calls)).not.toMatch(
    /should-never-leak|also-sensitive/,
  );
  const sample = evidence().failures[0];
  expect(sample.namedScores).toContain('[REDACTED]');
  for (const value of [sample.vars, sample.output, sample.error, sample.gradingReason]) {
    expect(value).toContain('[REDACTED]');
    expect(value).toMatch(/sample text.*\[truncated\]$/);
    expect(value.length).toBeLessThanOrEqual(1214);
  }
});

it('adopts the better held-out answer despite a lower search score', async () => {
  const result = await optimizePromptTestSuite(
    {},
    suite({
      defaultTest: undefined,
      tests: [
        { assert: [{ type: 'equals', value: 'start' }] },
        { assert: [{ type: 'equals', value: 'better' }] },
      ],
    }),
    { validationSplit: 0.5 },
  );
  expect(result).toMatchObject({
    improved: true,
    baselinePrompt: { metrics: { score: 1 } },
    bestPrompt: { raw: 'better', metrics: { score: 0 } },
    bestValidationPrompt: { raw: 'better', metrics: { score: 1 } },
  });
});

it('keeps search evidence separate and ranks validation ahead of search, using search to break ties', async () => {
  const outputPath = path.join(tempDir(), 'results.jsonl');
  writeFileSync(outputPath, 'original\n');
  suggestions.callApi
    .mockResolvedValueOnce(
      candidates('search {{row}}', 'same holdout {{row}}', 'neither', 'holdout search {{row}}'),
    )
    .mockResolvedValueOnce(candidates('holdout search {{row}}', 'search only {{row}}'))
    .mockResolvedValueOnce(candidates('search only {{row}}', 'tie holdout search {{row}}'));
  const result = await optimizePromptTestSuite(
    { outputPath, evaluateOptions: { repeat: 7 } },
    suite({
      prompts: [{ raw: 'holdout {{row}}', label: 'A' }],
      defaultTest: undefined,
      tests: [
        { vars: { row: 'train' }, assert: [{ type: 'contains', value: 'search' }] },
        { vars: { row: 'private' }, assert: [{ type: 'contains', value: 'holdout' }] },
      ],
    }),
    { validationSplit: 0.5 },
  );
  expect(result.rounds.map((r) => r.chosenPrompt.raw)).toEqual([
    'holdout {{row}}',
    'holdout search {{row}}',
    'holdout search {{row}}',
  ]);
  expect(result).toMatchObject({
    improved: true,
    validationTestCount: 1,
    searchTestCount: 1,
    baselinePrompt: { metrics: { score: 0 } },
    bestPrompt: { raw: 'holdout search {{row}}', metrics: { score: 7 } },
    bestValidationPrompt: { raw: 'holdout search {{row}}', metrics: { score: 7 } },
  });
  expect(
    result.bestValidationEval?.results.some((r) => r.response?.output === 'holdout search private'),
  ).toBe(true);
  expect(result.rounds[0].candidates).toHaveLength(3);
  expect(evidence().failures).toHaveLength(6);
  expect(evidence(2)).toMatchObject({
    currentPrompt: 'holdout search {{row}}',
    failures: [],
    successes: Array(3).fill({ output: 'holdout search train' }),
  });
  expect(JSON.stringify(suggestions.callApi.mock.calls)).not.toContain('private');
  expect(readFileSync(outputPath, 'utf8')).toBe('original\n');
});

it.each<{ instance: string[]; map: TestSuite['providerPromptMap'] }>([
  { instance: ['seed-id'], map: { other: [] } },
  { instance: [], map: { echo: ['A'] } },
  { instance: [], map: { named: ['seed-id'], echo: [] } },
])('extends effective prompt selectors through a second adoption %j', async ({ instance, map }) => {
  const provider = echo([...instance]);
  suggestions.callApi
    .mockResolvedValueOnce(candidates('better'))
    .mockResolvedValue(candidates('better final'));
  const input = suite({
    providers: [provider],
    providerPromptMap: structuredClone(map),
    tests: [{ assert: [{ type: 'contains', value: 'final' }] }],
  });
  const result = await optimizePromptTestSuite({}, input);
  expect(result.rounds.map((r) => r.chosenPrompt.raw)).toEqual(['better', 'better final']);
  expect(result.rounds[1].candidateEval.prompts.map((p) => p.metrics?.score)).toEqual([0.5, 1]);
  expect(input.tests?.[0].assert).toEqual([{ type: 'contains', value: 'final' }]);
  expect(provider.prompts).toEqual(instance);
  expect(input.providerPromptMap).toEqual(map);
});

function beforeAllHook(body: string) {
  const file = path.join(tempDir(), 'hook.mjs');
  writeFileSync(file, `export function beforeAll({suite}) { ${body}; return {suite}; }`);
  return [`file://${file}:beforeAll`];
}

it.each([
  ['named', 'A'],
  ['echo', 'seed-id'],
])(
  'honors a beforeAll splice through the %s alias selecting %s without mutating caller filters',
  async (alias, selector) => {
    const provider = echo(['A', 'Other']);
    const input = suite({
      providers: [provider],
      providerPromptMap: { other: ['Other'] },
      tests: [{}],
      extensions: beforeAllHook(`
        const allowed = suite.providerPromptMap.${alias};
        allowed.splice(0, allowed.length, '${selector}');
        suite.tests[0].metadata = { selected: [...allowed] };
      `),
    });
    const result = await optimizePromptTestSuite({}, input);
    for (const evaluation of [result.baselineEval, ...result.rounds.map((r) => r.candidateEval)]) {
      expect(evaluation.results).toMatchObject([
        { prompt: { raw: 'start' }, testCase: { metadata: { selected: [selector] } } },
      ]);
    }
    expect(result.rounds).toHaveLength(3);
    expect(input.tests).toEqual([{}]);
    expect(provider.prompts).toEqual(['A', 'Other']);
    expect(input.providerPromptMap).toEqual({ other: ['Other'] });
  },
);

it('keeps equal explicit label and ID filters independent when a hook limits the ID to the seed', async () => {
  const result = await optimizePromptTestSuite(
    {},
    suite({
      providerPromptMap: { named: ['A'], echo: ['A'] },
      extensions: beforeAllHook('suite.providerPromptMap.echo.splice(1)'),
    }),
  );
  expect(result.bestPrompt.raw).toBe('better');
});

it('runs candidates on explicit, default and scenario filters while excluding unrelated tests', async () => {
  const result = await optimizePromptTestSuite(
    {},
    suite({
      defaultTest: { prompts: ['A'], assert: [{ type: 'equals', value: 'better' }] },
      tests: [
        { prompts: ['seed-id'], description: 'explicit' },
        { description: 'default' },
        { prompts: ['other'], description: 'unrelated' },
      ],
      scenarios: [
        { config: [{ prompts: ['seed-id'] }], tests: [{ description: 'scenario config' }] },
        { config: [{}], tests: [{ prompts: ['seed-id'], description: 'scenario test' }] },
      ],
    }),
  );
  const winners = result.rounds[0].candidateEval.results.filter((r) => r.success);
  for (const rows of [result.baselineEval.results, winners]) {
    expect(rows.map((r) => r.testCase.description).sort()).toEqual([
      'default',
      'explicit',
      'scenario config',
      'scenario test',
    ]);
  }
});

it.each<{ instance: string[]; map: TestSuite['providerPromptMap'] }>([
  { instance: [], map: undefined },
  { instance: ['other'], map: undefined },
  { instance: ['A'], map: { echo: [] } },
  { instance: ['A'], map: { named: [], echo: ['A'] } },
])('rejects a seed excluded by its effective provider selector %j', async ({ instance, map }) => {
  const provider = echo(instance);
  await expect(
    optimizePromptTestSuite({}, suite({ providers: [provider], providerPromptMap: map })),
  ).rejects.toThrow(/not configured for provider/);
  expect(provider.callApi).not.toHaveBeenCalled();
});

it.each<Partial<TestSuite>>([
  { defaultTest: undefined },
  { defaultTest: {} },
  { scenarios: [] },
  {
    defaultTest: {
      vars: { n: 1 },
      assertScoringFunction: () => ({ pass: true, score: 1, reason: 'ok' }),
    },
  },
])('rejects a config without runnable tests %j', async (overrides) => {
  await expect(optimizePromptTestSuite({}, suite(overrides))).rejects.toThrow(
    /at least one configured test/,
  );
});

it.each([
  { tests: [{ prompts: ['other'] }], scope: 'selected prompt/provider' },
  { tests: [{}, { prompts: ['other'] }], scope: 'validation split' },
])('rejects an empty $scope after filtering', async ({ tests, scope }) => {
  await expect(
    optimizePromptTestSuite({}, suite({ tests }), { validationSplit: 0.5 }),
  ).rejects.toThrow('No eval test cases ran for the ' + scope);
  expect(suggestions.callApi).not.toHaveBeenCalled();
});

it('rejects a validation split over scenarios', async () => {
  await expect(
    optimizePromptTestSuite({}, suite({ scenarios: [{ config: [{}], tests: [{}] }] }), {
      validationSplit: 0.5,
    }),
  ).rejects.toThrow(/scenario-based/);
});

it('rejects a function-backed seed before executing it', async () => {
  const fn = vi.fn();
  await expect(
    optimizePromptTestSuite({}, suite({ prompts: [{ raw: 'start', label: 'A', function: fn }] })),
  ).rejects.toThrow(/literal string/);
  expect(fn).not.toHaveBeenCalled();
});

it('samples ordered examples from the selected prompt', async () => {
  const indices = Array.from({ length: 8 }, (_, index) => index);
  const tests = indices.flatMap((index) => [
    { vars: { answer: 'miss ' + index } },
    { vars: { answer: 'better ' + index } },
  ]);
  await optimizePromptTestSuite(
    {},
    suite({
      prompts: [
        { raw: '{{answer}}', label: 'A' },
        { raw: 'unselected', label: 'B' },
      ],
      tests,
    }),
  );
  const { failures, successes } = evidence();
  const output = (sample: { output: string }) => sample.output;
  expect(failures.map(output)).toEqual(indices.slice(0, 6).map((index) => 'miss ' + index));
  expect(successes.map(output)).toEqual(indices.slice(0, 3).map((index) => 'better ' + index));
});

it.each([undefined, 0.5])(
  'selects the range once with split %s and counts only selected tests',
  async (validationSplit) => {
    const tests = Array.from({ length: 5 }, (_, i) => ({ vars: { row: String(i) } }));
    const input = suite({ tests });
    const result = await optimizePromptTestSuite(
      { evaluateOptions: { filterRange: '1:3' } },
      input,
      { validationSplit },
    );
    expect(result.searchTestCount).toBe(validationSplit ? 1 : 2);
    expect(result.validationTestCount).toBe(validationSplit ? 1 : 0);
    const selected = validationSplit ? ['1'] : ['1', '2'];
    for (const evaluation of [
      result.baselineEval,
      ...result.rounds.map((round) => round.candidateEval),
    ]) {
      expect(new Set(evaluation.results.map((row) => row.testCase.vars?.row))).toEqual(
        new Set(selected),
      );
    }
    if (validationSplit) {
      for (const evaluation of [
        result.baselineValidationEval,
        ...result.rounds.map((round) => round.candidateValidationEval),
      ]) {
        expect(new Set(evaluation?.results.map((row) => row.testCase.vars?.row))).toEqual(
          new Set(['2']),
        );
      }
    }
    expect(input.tests).toHaveLength(5);
  },
);

it('lets beforeAll run before a range but rejects ambiguous validation partitions', async () => {
  const input = suite({
    tests: [{ vars: { row: 'a' } }, { vars: { row: 'b' } }],
    extensions: beforeAllHook('suite.tests.reverse()'),
  });
  const config = { evaluateOptions: { filterRange: '0:1' } };
  await expect(optimizePromptTestSuite(config, input, { validationSplit: 0.5 })).rejects.toThrow(
    /extensions/,
  );
  expect(input.providers[0].callApi).not.toHaveBeenCalled();
  const result = await optimizePromptTestSuite(config, input);
  expect(result.baselineEval.results.map((row) => row.testCase.vars?.row)).toEqual(['b']);
});

it('never replaces an empty range with an implicit default row', async () => {
  const config = { evaluateOptions: { filterRange: '2:4' } };
  const options = { validationSplit: 0.5 };
  await expect(
    optimizePromptTestSuite(config, suite({ tests: [{}, {}] }), options),
  ).rejects.toThrow(/did not select any tests/);
  await expect(optimizePromptTestSuite(config, suite(), options)).rejects.toThrow(
    /No eval test cases ran/,
  );
  expect(suggestions.callApi).not.toHaveBeenCalled();
  const result = await optimizePromptTestSuite(
    { evaluateOptions: { filterRange: '0:1' } },
    suite(),
    options,
  );
  expect(result.searchTestCount).toBe(1);
  expect(result.validationTestCount).toBe(0);
});

it.each([0, -1, Number.NaN])('preserves concurrency for a disabled delay of %s', async (delay) => {
  const provider = echo();
  const seen: Array<number | undefined> = [];
  const parent = cliState.maxConcurrency;
  vi.mocked(provider.callApi).mockImplementation(async (prompt) => {
    seen.push(cliState.maxConcurrency);
    return { output: prompt };
  });
  const sleep = vi.spyOn(time, 'sleep').mockResolvedValue(undefined);
  await optimizePromptTestSuite(
    { evaluateOptions: { maxConcurrency: 3, delay } },
    suite({ providers: [provider], tests: [{}, {}] }),
    { validationSplit: 0.5 },
  );
  expect(seen).toEqual(Array(6).fill(3));
  expect(sleep).not.toHaveBeenCalled();
  expect(cliState.maxConcurrency).toBe(parent);
});

it('stops waiting when the suggestion provider ignores cancellation', async () => {
  const controller = new AbortController();
  suggestions.callApi.mockImplementationOnce(async () => {
    controller.abort();
    return new Promise<never>(() => {});
  });
  await expect(
    generateOptimizedPromptCandidates({
      prompt: 'seed',
      failures: [],
      successes: [],
      abortSignal: controller.signal,
    }),
  ).rejects.toThrow('Operation cancelled');
  expect(suggestions.callApi).toHaveBeenCalledWith(expect.any(String), undefined, {
    abortSignal: controller.signal,
  });
});

it('uses the config signal unless an explicit optimizer signal overrides it', async () => {
  const provider = echo();
  const input = suite({ providers: [provider] });
  const evaluateOptions: InternalEvaluateOptions = { abortSignal: AbortSignal.abort() };
  await expect(optimizePromptTestSuite({ evaluateOptions }, input)).rejects.toThrow(
    'Operation cancelled',
  );
  expect(provider.callApi).not.toHaveBeenCalled();
  const controller = new AbortController();
  const result = await optimizePromptTestSuite({ evaluateOptions }, input, {
    abortSignal: controller.signal,
  });
  expect(result.improved).toBe(true);
  expect(suggestions.callApi).toHaveBeenCalledWith(expect.any(String), undefined, {
    abortSignal: controller.signal,
  });
});

it.each([1, 2])('stops on target call %i without returning a partial result', async (cancelAt) => {
  const provider = echo();
  const controller = new AbortController();
  let calls = 0;
  vi.mocked(provider.callApi).mockImplementation(async (prompt) => {
    if (++calls === cancelAt) {
      controller.abort();
    }
    return { output: prompt };
  });
  await expect(
    optimizePromptTestSuite(
      { evaluateOptions: { maxConcurrency: 1 } },
      suite({ providers: [provider] }),
      { abortSignal: controller.signal },
    ),
  ).rejects.toThrow('Operation cancelled');
  expect(suggestions.callApi).toHaveBeenCalledTimes(cancelAt - 1);
  expect(provider.callApi).toHaveBeenCalledTimes(cancelAt);
});
