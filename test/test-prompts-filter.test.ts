import { expect, it } from 'vitest';
import { evaluate } from '../src/evaluator';
import Eval from '../src/models/eval';
import {
  PromptReferenceValidationError,
  validateTestPromptReferences,
} from '../src/util/validateTestPromptReferences';
import { createMockProvider } from './factories/provider';

const prompts = [
  { label: 'Math:Quick', raw: 'Short' },
  { label: 'Detailed', id: 'algebra:slow', raw: 'Long' },
  { label: 'Maths', raw: 'Math' },
];

it('dispatches the selected prompts for each row after validation', async () => {
  const tests = [
    { description: 'both exact', prompts: ['Math:Quick', 'algebra:slow'] },
    { description: 'prefixes', prompts: ['Math', 'algebra'] },
    { description: 'wildcard label', prompts: ['Math*'] },
    { description: 'wildcard id', prompts: ['alg*'] },
    { description: 'empty', prompts: [] },
    { description: 'unrestricted' },
  ];
  validateTestPromptReferences(tests, prompts, { prompts: ['Detailed'] });
  const provider = createMockProvider({ callApi: async (text) => ({ output: text }) });
  const config = { maxConcurrency: 1 };
  const record = await evaluate({ providers: [provider], tests, prompts }, new Eval({}), config);
  const outputs = tests.map((test) =>
    record.results
      .filter((row) => row.testCase.description === test.description)
      .map((row) => row.response?.output),
  );
  expect(outputs).toEqual([
    ['Short', 'Long'],
    ['Short', 'Long'],
    ['Short', 'Math'],
    ['Long'],
    [],
    ['Short', 'Long', 'Math'],
  ]);
  expect(provider.callApi).toHaveBeenCalledTimes(10);
});

const refCases = ['Short', 'absent*'];
it.each(refCases)('rejects an unmatched reference %s even after valid selectors', (ref) => {
  const tests = [{ prompts: ['Math'] }, { description: 'second', prompts: ['Detailed', ref] }];
  expect(() => validateTestPromptReferences(tests, prompts)).toThrow(
    new PromptReferenceValidationError(
      'Test #2 ("second") references prompt "' +
        ref +
        '" which does not exist.\nAvailable prompts: [Detailed, Math:Quick, Maths, algebra:slow]',
    ),
  );
});

const source = {
  promptReferenceSources: [
    {
      path: 'earlier.yaml',
      content: 'tests:\n  - description: Earlier duplicate\n    prompts: [Ghost]',
    },
    {
      path: 'prompts.yaml',
      content: `tests:
  - prompts:
      - Ghost
    description: ignored
  - vars:
      query: Ghost
    prompts:
      - Ghost Extended
      - Ghost
    description: retained
defaultTest:
  prompts:
    - Ghost`,
    },
  ],
};
const filtered = [{ description: 'retained', prompts: ['Ghost Extended', 'Ghost'] }];
const available = [{ label: 'Ghost Extended', raw: 'hello' }];

it('locates the exact selector of the retained description after filtering duplicate errors', () =>
  expect(() => validateTestPromptReferences(filtered, available, undefined, source)).toThrow(
    'prompts.yaml:9:9: Test #1 ("retained") references prompt "Ghost"',
  ));

it('points to the default selector even when the same missing reference occurs first in tests', () =>
  expect(() =>
    validateTestPromptReferences(filtered, available, { prompts: ['Ghost'] }, source),
  ).toThrow('prompts.yaml:13:7: defaultTest references prompt "Ghost"'));
it('inherits the default selector only when the row omits one', async () => {
  const provider = createMockProvider({ callApi: async (text) => ({ output: text }) });
  const tests = [{}, { prompts: [] }, { prompts: ['Detailed'] }];
  const suite = { providers: [provider], prompts, defaultTest: { prompts: ['Math'] }, tests };
  const result = await evaluate(suite, new Eval({}), { maxConcurrency: 1 });
  expect(result.results.map(({ testIdx, response }) => [testIdx, response?.output])).toEqual([
    [0, 'Short'],
    [2, 'Long'],
  ]);
});
