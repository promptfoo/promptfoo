import { randomUUID } from 'node:crypto';

import { beforeAll, expect, it, vi } from 'vitest';
import { runAssertion } from '../../src/assertions';
import { getFinalTest } from '../../src/assertions/utils';
import { evaluate } from '../../src/evaluator';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';

import type { ApiProvider, Assertion, AssertionOrSet, AssertionSet } from '../../src/types';

const id = 'fixture-judge';
const grade = { pass: true, score: 1, reason: 'Graded by the target' };
const rubric = { type: 'llm-rubric', value: 'Is an answer' } as const;

beforeAll(async () => {
  await runDbMigrations();
});

class Target implements ApiProvider {
  // Like an SDK client, the live target has a cycle and a method on its prototype.
  client = { owner: this };

  id() {
    return id;
  }

  callApi = vi.fn<ApiProvider['callApi']>(async (_prompt, context) => ({
    output: context?.prompt?.label === 'llm-rubric' ? JSON.stringify(grade) : 'An answer',
  }));
}

it('grades directly with a live provider that owns a circular client', async () => {
  const provider = new Target();
  const assertion = { ...rubric, provider };
  const result = await runAssertion({
    prompt: 'Question',
    assertion,
    test: { assert: [assertion] },
    providerResponse: { output: 'An answer' },
    provider,
  });
  expect(result).toMatchObject(grade);
});

it('isolates direct and nested grading definitions while reusing live providers', () => {
  const provider = new Target();
  const direct = { ...rubric, provider, config: { criterion: { value: 'original' } } };
  const map = { text: provider, embedding: { id: 'embed', config: { model: 'original' } } };
  const set: AssertionSet = { type: 'assert-set', assert: [direct, { ...rubric, provider: map }] };
  const test = { assert: [direct, set] };
  const result = getFinalTest(test, direct);
  const [copied, nested] = result.assert! as [Assertion, AssertionSet];
  for (const assertion of [copied, nested.assert[0]]) {
    expect(assertion.provider).toBe(provider);
    assertion.config!.criterion.value = 'changed';
    expect(direct.config.criterion.value).toBe('original');
  }
  const copiedMap = nested.assert[1].provider as typeof map;
  expect(copiedMap.text).toBe(provider);
  expect(copiedMap.embedding).toEqual(map.embedding);
  copiedMap.embedding.config.model = 'changed';
  expect(map.embedding.config.model).toBe('original');
  nested.assert.pop();
  result.assert!.pop();
  expect(set.assert).toHaveLength(2);
  expect(test.assert).toHaveLength(2);
});

it.each<[string, AssertionOrSet]>([
  ['direct', { ...rubric, provider: id }],
  ['typed', { ...rubric, provider: { text: id } }],
  ['nested', { type: 'assert-set', assert: [{ ...rubric, provider: id }] }],
])('resolves a %s grading ID to the target with its circular client', async (_, assertion) => {
  const target = new Target();
  const suite = {
    providers: [target],
    prompts: [{ raw: 'Question', label: 'Question' }],
    tests: [{ assert: [assertion] }],
  };
  const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
  await evaluate(suite, record, {});
  const { results } = await record.toEvaluateSummary();
  expect(results).toMatchObject([{ success: true, score: 1, response: { output: 'An answer' } }]);
  expect(target.callApi.mock.calls.map(([, context]) => context?.prompt?.label)).toEqual([
    'Question',
    'llm-rubric',
  ]);
});
