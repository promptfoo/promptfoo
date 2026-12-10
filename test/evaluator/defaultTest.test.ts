import { beforeAll, expect, it } from 'vitest';
import { runDbMigrations } from '../../src/migrate';
import { createMockProvider } from '../factories/provider';
import { evaluateSuite, toPrompt } from './helpers';

import type { TestSuite } from '../../src/types/index';

const baseSuite = () => ({ providers: [createMockProvider()], prompts: [toPrompt('input')] });

beforeAll(() => runDbMigrations());

it('inherits default options, variables, metadata and assertions, with per-test overrides', async () => {
  const provider = {
    embedding: {
      id: 'bedrock:embeddings:amazon.titan-embed-text-v2:0',
      config: { region: 'us-east-1' },
    },
  };
  const defaultAssert = { type: 'equals' as const, value: 'missing' };
  const localAssert = { type: 'contains' as const, value: 'output' };
  const record = await evaluateSuite({
    ...baseSuite(),
    defaultTest: {
      options: { provider: structuredClone(provider) },
      vars: { locale: 'en', topic: 'default' },
      metadata: { suite: 'demo', source: 'default' },
      assert: [{ ...defaultAssert }],
      threshold: 0.8,
    },
    tests: [
      {},
      { assert: [{ ...localAssert }], threshold: 0 },
      {
        vars: { topic: 'weather' },
        metadata: { source: 'local', name: 'third' },
        assert: [{ ...localAssert }],
        options: { disableDefaultAsserts: true },
      },
    ],
  });
  const { results } = await record.toEvaluateSummary();
  expect(results.sort((a, b) => a.testIdx - b.testIdx)).toMatchObject([
    {
      success: false,
      score: 0,
      testCase: {
        threshold: 0.8,
        assert: [defaultAssert],
        options: { provider },
        vars: { locale: 'en', topic: 'default' },
        metadata: { suite: 'demo', source: 'default' },
      },
    },
    { success: true, score: 0.5, testCase: { threshold: 0, assert: [defaultAssert, localAssert] } },
    {
      success: true,
      score: 1,
      testCase: {
        threshold: 0.8,
        assert: [localAssert],
        options: { disableDefaultAsserts: true, provider },
        vars: { locale: 'en', topic: 'weather' },
        metadata: { suite: 'demo', source: 'local', name: 'third' },
      },
    },
  ]);
});

it('uses the test’s grader and input transform with the default output transform', async () => {
  const defaultGrader = createMockProvider({ id: 'unused-grader' });
  const record = await evaluateSuite({
    ...baseSuite(),
    defaultTest: {
      options: {
        provider: defaultGrader,
        transform: 'output.toUpperCase()',
        transformVars: '({ topic: "default" })',
        rubricPrompt: '{"pass":true,"score":1,"reason":"{{topic}}: {{output}}"}',
      },
    },
    tests: [
      {
        options: { provider: 'echo', transformVars: '({ topic: "local" })' },
        assert: [{ type: 'llm-rubric', value: 'Output is correct' }],
      },
    ],
  });
  const { results } = await record.toEvaluateSummary();
  expect(defaultGrader.callApi).not.toHaveBeenCalled();
  expect(results[0]).toMatchObject({
    success: true,
    score: 1,
    gradingResult: { componentResults: [{ reason: 'local: TEST OUTPUT' }] },
    testCase: {
      options: {
        provider: 'echo',
        transformVars: '({ topic: "local" })',
        transform: 'output.toUpperCase()',
      },
    },
  });
});

it('rejects a malformed assertion list returned by beforeAll', async () => {
  await expect(
    evaluateSuite({
      ...baseSuite(),
      extensions: [
        'if (output === "beforeAll") { context.suite.defaultTest.assert = "invalid"; }\nreturn context;',
      ],
    }),
  ).rejects.toThrow('defaultTest.assert is not an array in test case #1');
});

const existing = { type: 'contains' as const, value: 'Test' };
const added = { type: 'is-json' as const };

it.each([
  { defaultTest: undefined, expected: [added] },
  { defaultTest: { vars: { topic: 'weather' } }, expected: [added] },
  { defaultTest: { assert: [existing] }, expected: [existing, added] },
])(
  'lets beforeAll append to default assertions with defaultTest=$defaultTest (#6504)',
  async ({ defaultTest, expected }) => {
    const record = await evaluateSuite({
      ...baseSuite(),
      defaultTest: structuredClone(defaultTest),
      extensions: [
        `
          if (output === 'beforeAll') {
            context.suite.defaultTest.assert.push({ type: 'is-json' });
          }
        `,
      ],
    });
    const { results } = await record.toEvaluateSummary();
    expect(results[0].testCase.assert).toEqual(expected);
    expect(results[0].vars).toEqual(defaultTest?.vars ?? {});
    expect(results[0].success).toBe(false);
  },
);

it('leaves the caller’s suite without a defaultTest when there are no extensions', async () => {
  const suite: TestSuite = baseSuite();
  await evaluateSuite(suite);
  expect(suite.defaultTest).toBeUndefined();
});

it.each([
  [{}, '<input>'],
  [{ prefix: '' }, 'input>'],
  [{ suffix: '' }, '<input'],
  [{ prefix: '', suffix: '' }, 'input'],
] as const)('honors empty prompt affixes in %j', async (options, expected) => {
  const provider = createMockProvider({ callApi: async (prompt) => ({ output: prompt }) });
  const record = await evaluateSuite({
    ...baseSuite(),
    providers: [provider],
    defaultTest: { options: { prefix: '<', suffix: '>' } },
    tests: [{ options, assert: [{ type: 'equals', value: expected }] }],
  });
  expect((await record.toEvaluateSummary()).results[0]).toMatchObject({
    success: true,
    score: 1,
    response: { output: expected },
  });
});

it('keeps an empty prefix override when merging scenario options', async () => {
  const provider = createMockProvider();
  await evaluateSuite({
    ...baseSuite(),
    providers: [provider],
    defaultTest: { options: { prefix: '<', suffix: '>' } },
    scenarios: [
      { config: [{ options: { prefix: '[', suffix: ']' } }], tests: [{ options: { prefix: '' } }] },
    ],
  });
  expect(provider.callApi.mock.calls[0][0]).toBe('input]');
});
