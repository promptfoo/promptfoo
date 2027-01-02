import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';

import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import {
  generateOptimizedPromptCandidates,
  optimizePromptTestSuite,
} from '../../src/optimizer/promptOptimizer';
import * as defaults from '../../src/providers/defaults';
import { EchoProvider } from '../../src/providers/echo';
import * as time from '../../src/util/time';
import { createMockProvider } from '../factories/provider';

import type { TestSuite } from '../../src/types/index';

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
    { evaluateOptions: { maxConcurrency: 1, delay: 50, repeat: 2, cache: true } },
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

it('uses zero-probe TF-IDF clamps below 85% and skips duplicate candidates across rounds', async () => {
  const provider = echo();
  suggestions.callApi
    .mockResolvedValueOnce(candidates('attempt one\r\n{{ticket}}'))
    .mockResolvedValueOnce(candidates('  attempt one\n{{ticket}}  ', 'better {{ticket}}'))
    .mockResolvedValue(candidates('better {{ticket}}'));

  const result = await optimizePromptTestSuite(
    {},
    suite({
      providers: [provider],
      prompts: [{ raw: 'Rule 1: Answer tickets.\nRule 2: Stay concise.\n{{ticket}}', label: 'A' }],
      defaultTest: undefined,
      tests: [
        {
          vars: { ticket: 'pricing tier quote' },
          assert: [{ type: 'contains', value: 'pricing' }],
        },
        { vars: { ticket: 'csv export crash' }, assert: [{ type: 'contains', value: 'csv' }] },
        {
          vars: { ticket: 'cancel subscription' },
          assert: [{ type: 'contains', value: 'cancel' }],
        },
        {
          vars: { ticket: 'duplicate invoice refund' },
          assert: [{ type: 'contains', value: 'invoice' }],
        },
        {
          vars: { ticket: 'invoice chargeback dispute' },
          assert: [{ type: 'contains', value: 'better' }],
        },
        {
          vars: { ticket: 'bank invoice escalation' },
          assert: [{ type: 'contains', value: 'better' }],
        },
      ],
    }),
    { protectionClamps: 'auto' },
  );

  // Baseline (6) + Round 1 ((seed + 1 candidate) * 6 = 12) + Round 2 ((seed + 1 deduped candidate) * 6 = 12) = 30 calls (0 probes, 0 round-3 calls)
  expect(provider.callApi).toHaveBeenCalledTimes(30);
  expect(result.rounds[1].candidates.map((c) => c.prompt)).toEqual(['better {{ticket}}']);
  expect(result.bestPrompt.raw).toBe('better {{ticket}}');
  const firstMessages = JSON.parse(suggestions.callApi.mock.calls[0][0]);
  expect(firstMessages[0].content).toContain('"mustPreserve": true');
  const firstPayload = evidence(0);
  expect(firstPayload.successes[0].mustPreserve).toBe(true);
  expect(firstPayload.successes[0].vars).toContain('invoice');
});

it('replays defaultTest assertions across multi-round routing without running unused final knockouts or misclassifying errors', async () => {
  const other = echo(['unused']);
  const selected = echo(['A']);
  const seedRaw = [
    'Rule 1: Include token SHARED_GUARD on every response.',
    'Rule 2: Include token ALPHA for security alerts.',
    'Rule 3: Include token BETA for billing refunds.',
    'Payload: {{item}}',
  ].join('\n');
  const round1Prompt = `${seedRaw}\nRule 4: Include PARTIAL_FIX.`;
  const round2Prompt = `${round1Prompt}\nRule 5: Include FINAL_FIX.`;
  suggestions.callApi
    .mockResolvedValueOnce(candidates(round1Prompt))
    .mockResolvedValueOnce(candidates(round2Prompt))
    .mockResolvedValueOnce(candidates(round2Prompt));

  const tests = [
    ...Array.from({ length: 4 }, (_, i) => ({
      vars: { item: `sec-${i}` },
      prompts: ['A'],
      assert: [{ type: 'contains' as const, value: 'ALPHA' }],
    })),
    ...Array.from({ length: 4 }, (_, i) => ({
      vars: { item: `bill-${i}` },
      prompts: ['A'],
      assert: [{ type: 'contains' as const, value: 'BETA' }],
    })),
    {
      vars: { item: 'billing partial' },
      prompts: ['A'],
      assert: [{ type: 'contains' as const, value: 'PARTIAL_FIX' }],
    },
    {
      vars: { item: 'billing final' },
      prompts: ['A'],
      assert: [{ type: 'contains' as const, value: 'FINAL_FIX' }],
    },
  ];

  // Force one transient provider error during Round 1 knockout probing (non-rate-limit message to avoid backoff sleep)
  let callCount = 0;
  const origCallApi = EchoProvider.prototype.callApi.bind(selected);
  vi.spyOn(selected, 'callApi').mockImplementation(async (...args) => {
    callCount += 1;
    // Baseline uses 10 calls; call 11 is inside Round 1 knockout probing
    if (callCount === 11) {
      return { error: 'upstream fault' };
    }
    return origCallApi(...args);
  });

  // 8/10 = 80% on Round 1 (< 85%, so use 'always' to exercise Round 1 + Round 2 knockout routing & inherited defaultTest.assert)
  const result = await optimizePromptTestSuite(
    {},
    suite({
      providers: [other, selected],
      prompts: [
        { raw: 'unused', label: 'unused' },
        { raw: seedRaw, label: 'A' },
      ],
      defaultTest: { assert: [{ type: 'contains', value: 'SHARED_GUARD' }] },
      tests,
    }),
    { promptIndex: 1, providerIndex: 1, protectionClamps: 'always' },
  );

  expect(other.callApi).not.toHaveBeenCalled();
  expect(result.bestPrompt.raw).toBe(round2Prompt);
  expect(result.bestPrompt.metrics?.score).toBe(10);

  // Round 1 & Round 2 payloads both find real PASS -> FAIL flips (including inherited defaultTest SHARED_GUARD on L1)
  expect(
    evidence(0).successes.some((s: { clampReason?: string }) =>
      s.clampReason?.includes('Flipped PASS -> FAIL'),
    ),
  ).toBe(true);
  expect(
    evidence(1).successes.some((s: { clampReason?: string }) =>
      s.clampReason?.includes('Flipped PASS -> FAIL'),
    ),
  ).toBe(true);
  // Once Round 2 achieves 10/10 (0 failures), Round 3 runs 0 knockout probes before stopping on duplicate candidate
  expect(callCount).toBe(10 + 18 + 20 + 18 + 20);
});

it('skips knockouts on implicit _conversation prompts and ignores graderError assertion failures', async () => {
  const convoProvider = echo();
  const convoSeed = [
    'Rule 1: Answer with ALPHA on turn replies.',
    'Rule 2: Keep replies polite and direct.',
    'History: {{ _conversation | dump }} | Turn: {{turn}}',
  ].join('\n');
  suggestions.callApi.mockResolvedValue(candidates(convoSeed));

  await expect(
    optimizePromptTestSuite(
      {},
      suite({
        providers: [convoProvider],
        prompts: [{ raw: convoSeed, label: 'A' }],
        defaultTest: undefined,
        tests: [
          { vars: { turn: 't1' }, assert: [{ type: 'contains', value: 'ALPHA' }] },
          { vars: { turn: 't2' }, assert: [{ type: 'contains', value: 'MISSING' }] },
        ],
      }),
      { protectionClamps: 'always' },
    ),
  ).rejects.toThrow(/no usable/);
  // Baseline ran 2 calls and skipped knockout probing completely because prompt references _conversation
  expect(convoProvider.callApi).toHaveBeenCalledTimes(2);

  // Verify graderError failures during knockout probing are excluded from PASS -> FAIL flip evidence
  const rubricProvider = echo();
  let graderCalls = 0;
  const rubricSeed = [
    'Rule 1: Keep token SAFE_A in every answer.',
    'Rule 2: Keep token SAFE_B in every answer.',
    'Input: {{x}}',
  ].join('\n');
  suggestions.callApi.mockResolvedValueOnce(candidates(`${rubricSeed}\nRule 3: Add FIX_C.`));

  await optimizePromptTestSuite(
    {},
    suite({
      providers: [rubricProvider],
      prompts: [{ raw: rubricSeed, label: 'A' }],
      defaultTest: undefined,
      tests: [
        {
          vars: { x: 'case-1' },
          assert: [
            {
              type: 'javascript',
              value: () => {
                graderCalls += 1;
                // Baseline call 1 passes; knockout probe calls 2..3 fail only due to graderError
                if (graderCalls === 2 || graderCalls === 3) {
                  return {
                    pass: false,
                    score: 0,
                    reason: 'Rubric transport error',
                    metadata: { graderError: true },
                  };
                }
                return { pass: true, score: 1, reason: 'ok' };
              },
            },
          ],
        },
        { vars: { x: 'case-2' }, assert: [{ type: 'contains', value: 'FIX_C' }] },
      ],
    }),
    { protectionClamps: 'always' },
  );

  // Confirm both knockout probes ran (graderCalls >= 3), yet metadata.graderError was excluded from Flipped PASS -> FAIL
  expect(graderCalls).toBeGreaterThanOrEqual(3);
  expect(evidence(1).successes[0].clampReason).toBe('Nearest passing guard (TF-IDF)');

  // Skip knockouts when unselected array-var expansion cancels out an excluded test or when select-best is used
  const shiftProvider = echo();
  const multiLineSeed = 'Rule 1: Emit ALPHA.\nRule 2: Emit BETA.\nItem: {{item}}';
  suggestions.callApi.mockResolvedValue(candidates(multiLineSeed));

  await expect(
    optimizePromptTestSuite(
      {},
      suite({
        providers: [shiftProvider],
        prompts: [{ raw: multiLineSeed, label: 'A' }],
        defaultTest: undefined,
        tests: [
          { vars: { item: ['exp-1', 'exp-2'] }, assert: [{ type: 'contains', value: 'MISS' }] },
          { vars: { item: 'ok' }, assert: [{ type: 'contains', value: 'ALPHA' }] },
          { vars: { item: 'fail' }, assert: [{ type: 'contains', value: 'MISS' }] },
          {
            vars: { item: 'excluded' },
            prompts: ['other'],
            assert: [{ type: 'contains', value: 'ALPHA' }],
          },
        ],
      }),
      { protectionClamps: 'always' },
    ),
  ).rejects.toThrow(/no usable/);
  // Baseline evaluated 4 rows (2 expanded + 1 ok + 1 fail + 0 excluded) and ran 0 knockout probes
  expect(shiftProvider.callApi).toHaveBeenCalledTimes(4);

  const selectBestProvider = echo();
  await expect(
    optimizePromptTestSuite(
      {},
      suite({
        providers: [selectBestProvider],
        prompts: [{ raw: multiLineSeed, label: 'A' }],
        defaultTest: { assert: [{ type: 'select-best', value: 'pick clearest' }] },
        tests: [
          { vars: { item: 'ok' }, assert: [{ type: 'contains', value: 'ALPHA' }] },
          { vars: { item: 'fail' }, assert: [{ type: 'contains', value: 'MISS' }] },
        ],
      }),
      { protectionClamps: 'always' },
    ),
  ).rejects.toThrow(/no usable/);
  expect(selectBestProvider.callApi).toHaveBeenCalledTimes(2);
});
