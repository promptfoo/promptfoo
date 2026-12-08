import { randomUUID } from 'node:crypto';

import { beforeAll, expect, it, vi } from 'vitest';
import { getFinalTest } from '../../src/assertions/utils';
import { evaluate } from '../../src/evaluator';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import * as python from '../../src/python/pythonUtils';

import type { ApiProvider, Assertion, AssertionSet } from '../../src/types';

const id = 'fixture-judge';
const rubric = { type: 'llm-rubric', value: id } as const;

beforeAll(async () => {
  await runDbMigrations();
});

class Target implements ApiProvider {
  // Like an SDK client, the live target has a cycle and a method on its prototype.
  client = { owner: this };

  constructor(private readonly name = id) {}

  id() {
    return this.name;
  }

  callApi = vi.fn<ApiProvider['callApi']>(async (prompt, context) => {
    if (context?.prompt?.label !== 'llm-rubric') {
      return { output: 'An answer' };
    }
    const pass = prompt.includes(this.name);
    return { output: JSON.stringify({ pass, score: Number(pass), reason: this.name }) };
  });
}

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

it.each([false, true])(
  'resolves option, direct, typed and nested grading IDs to their circular providers (JSON hook: %s)',
  async (withHook) => {
    const target = new Target();
    const fallback = new Target('default-judge');
    const defaultRubric = { ...rubric, value: fallback.id() };
    const direct = { ...rubric, provider: id };
    const test = {
      providers: [id],
      options: { provider: fallback.id() },
      assert: [
        defaultRubric,
        direct,
        { ...rubric, provider: { text: id } },
        { type: 'assert-set' as const, assert: [direct] },
      ],
    };
    const hookInputs: unknown[] = [];
    const added = { type: 'contains', value: 'answer' };
    using _python = vi
      .spyOn(python, 'runPython')
      .mockImplementationOnce(async (_file, _hook, [context]) => {
        const copy = JSON.parse(JSON.stringify(context));
        hookInputs.push(structuredClone(copy.test));
        copy.test.assert.unshift(added);
        return copy;
      });
    const suite = {
      providers: [target, fallback],
      prompts: [{ raw: 'Question', label: 'Question' }],
      tests: [structuredClone(test)],
      extensions: withHook ? ['file://hook.py:beforeEach'] : [],
    };
    const record = await Eval.create({}, suite.prompts, { id: randomUUID() });
    await evaluate(suite, record, {});
    const { results, stats } = await record.toEvaluateSummary();
    expect(hookInputs).toMatchObject(withHook ? [test] : []);
    expect(results[0].gradingResult?.componentResults?.[0]?.assertion).toMatchObject(
      withHook ? added : defaultRubric,
    );
    expect(stats.successes).toBe(1);
    expect(results).toMatchObject([{ success: true, score: 1, response: { output: 'An answer' } }]);
    expect(results[0].error).toBeUndefined();
    expect(target.callApi.mock.calls.map(([, context]) => context?.prompt?.label)).toEqual([
      'Question',
      ...Array(3).fill('llm-rubric'),
    ]);
    expect(fallback.callApi).toHaveBeenCalledOnce();
    expect(fallback.callApi.mock.calls[0][0]).toContain(defaultRubric.value);
  },
);
