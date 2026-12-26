import { expect, it } from 'vitest';
import { TestSuiteSchema } from '../../src/types/index';

const base = { providers: [], prompts: [{ raw: 'Hi', label: 'greeting' }] };
it('retains executable and legacy prompt fields, default affixes and callable filters after suite parsing', () => {
  const prompt = {
    raw: 'test',
    label: 'named',
    display: 'legacy',
    id: 'custom',
    template: '{{x}}',
    function: () => 'rendered',
    config: { metadata: [1] },
  };
  const filters = {
    repeat: (input: string, n: number) => input.repeat(n),
    lower: (input: string) => input.toLowerCase(),
  };
  const tests = [{ options: { prefix: 'intro', suffix: '' } }];
  const parsed = TestSuiteSchema.parse({
    ...base,
    prompts: [...base.prompts, prompt],
    tests,
    nunjucksFilters: filters,
  });
  expect(parsed.prompts).toEqual([...base.prompts, prompt]);
  expect(parsed.tests?.[0].options).toMatchObject(tests[0].options);
  expect(parsed.nunjucksFilters).toEqual(filters);
});

it('reports malformed prompt fields, affixes and filter entries at their locations', () => {
  const prompts = [{ raw: 3 }, { label: false, function: 'file' }];
  const tests = [{ options: { prefix: 1, suffix: 2 } }];
  const nunjucksFilters = { lower: 'text' };
  const parsed = TestSuiteSchema.safeParse({ ...base, prompts, tests, nunjucksFilters });
  expect(parsed.error?.issues.map((i) => i.path.join('.'))).toEqual(
    expect.arrayContaining(
      [
        ['prompts.0.raw', 'prompts.0.label'],
        ['prompts.1.raw', 'prompts.1.label', 'prompts.1.function'],
        ['tests.0.options.prefix', 'tests.0.options.suffix'],
        ['nunjucksFilters.lower'],
      ].flat(),
    ),
  );
});
