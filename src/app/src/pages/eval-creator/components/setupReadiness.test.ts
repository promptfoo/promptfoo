import { describe, expect, it } from 'vitest';
import { getSetupReadiness, normalizeProviders } from './setupReadiness';
import type { UnifiedConfig } from '@promptfoo/types';

it('keeps usable providers and distinguishes map keys from option names', () => {
  const config = { temperature: 0 };
  const options = { label: 'Deployment', config, customHeader: 'x-trace-id' };
  const provider = { ...options, id: 'openai:chat:mine' };
  const imported = [
    'echo',
    '  ',
    provider,
    options,
    { 'openai:chat:second': { config }, broken: 'not provider options' },
    { label: { id: 'openai:chat:third', config } },
  ] as unknown as UnifiedConfig['providers'];
  expect(normalizeProviders(imported)).toEqual([
    { id: 'echo' },
    provider,
    { id: 'openai:chat:second', config },
    { id: 'openai:chat:third', config },
  ]);
});

const ready = (overrides: Partial<UnifiedConfig>) =>
  getSetupReadiness({ providers: ['echo'], prompts: ['Hello'], tests: [{}], ...overrides });
const context = { type: 'context-faithfulness' } as const;

describe('prompt and assertion variables', () => {
  it('identifies the case still missing a top-level variable after applying defaults', () => {
    const result = ready({
      prompts: ['Write about {{topic}} for {{user.name}}'],
      defaultTest: { vars: { topic: 'reliability' } },
      tests: [{ vars: { user: { name: 'Ada' } } }, {}],
    });
    expect(result).toMatchObject({
      requiredVariables: ['topic', 'user'],
      testCasesMissingVariables: [1],
      isReadyToRun: false,
    });
    expect(result.issues).toContainEqual({
      id: 'variables',
      message: 'Test case 2 is missing values required by your prompts.',
      stepId: 3,
    });
  });

  it('checks only the prompts allowed by the selected provider and case', () => {
    const result = ready({
      providers: [
        { id: 'echo', prompts: ['Topic'] },
        { id: 'other', prompts: ['Secret'] },
      ],
      prompts: [
        { raw: 'Write about {{topic}}', label: 'Topic' },
        { raw: 'Reveal {{secret}}', label: 'Secret' },
      ],
      tests: [
        { providers: ['echo'], vars: { topic: 'health' } },
        { prompts: ['Topic'], vars: { topic: 'health' } },
        { providers: ['other'], vars: { topic: 'health' } },
      ],
    });
    expect(result.requiredVariables).toEqual(['topic', 'secret']);
    expect(result.testCasesMissingVariables).toEqual([2]);
  });

  it('applies a default prompt filter until a case supplies its own', () => {
    const result = ready({
      prompts: [
        { raw: '{{topic}}', label: 'Topic' },
        { raw: '{{secret}}', label: 'Secret' },
      ],
      defaultTest: { prompts: ['Topic'] },
      tests: [{ vars: { topic: 'health' } }, { prompts: ['Secret'], vars: { topic: 'health' } }],
    });
    expect(result.testCasesMissingVariables).toEqual([1]);
  });

  it('does not use raw text as a prompt reference label', () => {
    const result = ready({
      providers: [{ id: 'echo', prompts: ['Reveal {{secret}}'] }],
      prompts: [{ raw: 'Reveal {{secret}}' }] as UnifiedConfig['prompts'],
    });
    expect(result.testCasesMissingVariables).toEqual([]);
  });

  it('defers prompt and assertion variables loaded from default or case files', () => {
    const config = { prompts: ['{{topic}}'], defaultTest: { assert: [context] } };
    const defaults = {
      ...config.defaultTest,
      vars: 'file://defaults.yaml',
    } as unknown as UnifiedConfig['defaultTest'];
    expect(ready({ ...config, defaultTest: defaults }).isReadyToRun).toBe(true);
    const tests = [{ vars: ['file://case-vars.yaml'] }] as unknown as UnifiedConfig['tests'];
    expect(ready({ ...config, tests }).isReadyToRun).toBe(true);
  });

  it('reports missing context values only for cases that inherit the assertion', () => {
    const result = ready({
      defaultTest: { assert: [context] },
      tests: [
        { options: { disableDefaultAsserts: true } },
        {},
        { vars: { query: ['question'], context: ['passage'] } },
      ],
    });
    expect(result).toMatchObject({ isReadyToRun: false, testCasesMissingAssertionVariables: [1] });
    expect(result.issues).toContainEqual({
      id: 'assertionVariables',
      message: 'Test case 2 is missing query and context values required by context assertions.',
      stepId: 3,
    });
  });

  it('uses a default query and requires context when the local transform is blank', () => {
    const result = ready({
      defaultTest: { vars: { query: 'What changed?' } },
      tests: [
        { assert: [{ ...context, contextTransform: 'output' }] },
        { assert: [{ ...context, contextTransform: '  ' }] },
      ],
    });
    expect(result.testCasesMissingAssertionVariables).toEqual([1]);
  });
});

describe('imported assertion issues', () => {
  it('locates incomplete values in inline cases', () => {
    const result = ready({
      tests: [
        { assert: [{ type: 'equals', value: '' }] },
        { assert: [{ type: 'contains', value: '' }] },
      ],
    });
    expect(result).toMatchObject({ isReadyToRun: false, testCasesWithInvalidAssertions: [1] });
    expect(result.issues).toContainEqual({
      id: 'assertions',
      message: 'Add required assertion values in test case 2.',
      stepId: 3,
    });
  });

  it('reports invalid default assertions when any case inherits them', () => {
    const defaultTest = { assert: [{ type: 'contains-any' as const, value: [] }] };
    const skip = { options: { disableDefaultAsserts: true } };
    expect(ready({ defaultTest, tests: [skip] })).toMatchObject({
      isReadyToRun: true,
      defaultTestHasInvalidAssertions: false,
    });
    const result = ready({ defaultTest, tests: [skip, {}] });
    expect(result).toMatchObject({ isReadyToRun: false, defaultTestHasInvalidAssertions: true });
    expect(result.issues).toContainEqual({
      id: 'assertions',
      message: 'Add required assertion values in your default test in YAML.',
      stepId: 3,
    });
  });

  it('reports malformed entries, unsupported types and invalid fields from YAML', () => {
    const tests = [
      { assert: [null] },
      { assert: [{ type: 'containz', value: 'hello' }] },
      { assert: [{ type: 'cost', value: 0.01 }] },
      { assert: [{ type: 'trace-span-count', value: { pattern: '*', min: 1, attributes: [] } }] },
      {
        assert: [
          { type: 'cost', threshold: 0.01 },
          { type: 'trace-span-count', value: { pattern: '*', min: 1, attributes: {} } },
        ],
      },
    ] as unknown as UnifiedConfig['tests'];
    expect(ready({ tests })).toMatchObject({
      isReadyToRun: false,
      testCasesWithInvalidAssertions: [0, 1, 2, 3],
    });
  });
});

const select = { type: 'select-best', value: 'Choose the clearer reply' } as const;
const max = { type: 'max-score' } as const;
const compare = (config: Partial<UnifiedConfig>) =>
  ready({ tests: [{ assert: [select] }], ...config });
const outputs = expect.objectContaining({ id: 'comparisonOutputs' });
const scoring = {
  id: 'comparisonScoring',
  message: 'Choose highest score needs at least one other assertion to score each output.',
  stepId: 3,
};

describe('comparison outputs', () => {
  it('requires two candidates and suggests adding a provider for a single output', () => {
    const result = compare({});
    expect(result.isReadyToRun).toBe(false);
    expect(result.issues).toContainEqual({
      id: 'comparisonOutputs',
      message:
        'Choose best output needs at least two outputs per test case. Add another provider or prompt.',
      stepId: 1,
    });
    expect(compare({ providers: ['echo', 'other'] }).isReadyToRun).toBe(true);
  });

  it('routes a comparison issue to the missing axis', () => {
    expect(compare({ prompts: [] }).issues).toContainEqual(
      expect.objectContaining({ id: 'comparisonOutputs', stepId: 2 }),
    );
    expect(compare({ providers: [] }).issues).toContainEqual(
      expect.objectContaining({ id: 'comparisonOutputs', stepId: 1 }),
    );
  });

  it('counts the candidates remaining after both default filters', () => {
    const result = compare({
      providers: ['echo', 'other'],
      prompts: [
        { raw: 'Short answer', label: 'Short' },
        { raw: 'Long answer', label: 'Long' },
      ],
      defaultTest: { providers: ['echo'], prompts: ['Short'] },
    });
    expect(result.issues).toContainEqual(outputs);
  });

  it('defers unresolved labels to prompt and provider file expansion', () => {
    const prompts = ['file://prompts.csv'];
    expect(compare({ prompts }).isReadyToRun).toBe(true);
    expect(compare({ prompts, defaultTest: { prompts: ['Expanded label'] } }).isReadyToRun).toBe(
      true,
    );
    expect(
      compare({
        providers: ['file://providers.yaml'],
        defaultTest: { providers: ['Expanded label'] },
      }).isReadyToRun,
    ).toBe(true);
  });

  it('warns when a case selects just a static candidate despite unrelated files', () => {
    const prompts = [
      { raw: 'Reply', label: 'Static' },
      { raw: 'file://other.txt', label: 'Dynamic' },
    ];
    expect(
      ready({ prompts, tests: [{ assert: [select], prompts: ['Static'] }] }).issues,
    ).toContainEqual(outputs);
    const providers = ['echo', 'file://providers.yaml'];
    expect(
      ready({ providers, tests: [{ assert: [select], providers: ['echo'] }] }).issues,
    ).toContainEqual(expect.objectContaining({ id: 'comparisonOutputs', stepId: 2 }));
  });

  it('requires multiple scored candidates for max-score', () => {
    const tests = [{ assert: [{ type: 'contains' as const, value: 'hello' }, max] }];
    expect(ready({ tests }).issues).toContainEqual({
      id: 'comparisonOutputs',
      message:
        'Choose highest score needs at least two outputs per test case. Add another provider or prompt.',
      stepId: 1,
    });
    const providers = ['echo', 'other'];
    expect(ready({ providers, tests }).isReadyToRun).toBe(true);
    const result = ready({ providers, tests: [{ assert: [max] }] });
    expect(result.isReadyToRun).toBe(false);
    expect(result.issues).toContainEqual(scoring);
  });

  it('ignores comparisons inside assertion sets, as the evaluator does', () => {
    const tests = [
      { assert: [{ type: 'assert-set' as const, assert: [select] }] },
      { assert: [{ type: 'assert-set' as const, assert: [max] }] },
    ];
    expect(ready({ tests }).isReadyToRun).toBe(true);
  });

  it('checks default comparisons for file-backed tests', () => {
    expect(
      ready({
        providers: ['echo', 'other'],
        tests: 'file://tests.csv',
        defaultTest: { assert: [max] },
      }).issues,
    ).toContainEqual(scoring);
    const tests = ['file://tests.csv'] as unknown as UnifiedConfig['tests'];
    expect(ready({ tests, defaultTest: { assert: [select] } }).issues).toContainEqual(outputs);
  });
});

it('estimates the provider × prompt × case count for inline tests', () => {
  const config = { providers: ['echo', 'other'], prompts: ['One', 'Two', 'Three'] };
  expect(ready({ ...config, tests: [{}, {}, {}, {}] }).plannedBaseRequestCount).toBe(24);
  const external = ready({ ...config, tests: 'file://tests.csv' });
  expect(external.isReadyToRun).toBe(true);
  expect(external.plannedBaseRequestCount).toBeUndefined();
});

it('requires a condition and deduplicates user variables across template expressions', () => {
  const vars = { name: 'Ada', location: 'Oslo', topic: 'maps', user: { name: 'Ada' } };
  const result = ready({
    prompts: [
      'Hello {{ name }} from {{- location -}}',
      '{{name}} {{ topic | lower }} {{ user.name }} {{ env.OPENAI_API_KEY }}',
      '{% if not audience %}Tailor the response{% endif %}',
      '{{ no spaces }}',
    ],
    tests: [{ vars: { ...vars, audience: 'staff' } }, { vars }],
  });
  expect(result.requiredVariables).toEqual(['name', 'location', 'topic', 'user', 'audience']);
  expect(result.testCasesMissingVariables).toEqual([1]);
});

it('requires loop inputs and variables used again outside the loop', () => {
  const vars = { items: ['tea'], item: 'coffee', entries: { tea: 'hot' }, users: ['Ada'], x: 1 };
  const result = ready({
    prompts: [
      '{% for item in items %}{{ item }}{% endfor %}Afterward: {{ item }}',
      '{% for key, value in entries %}{{ key }}={{ value }}{% endfor %}',
      '{%- for user in users -%}{{- user -}}{%- endfor -%}Afterward: {{ user }}',
      '{% for x in items %}{% endfor junk %}{{ x }}',
    ],
    tests: [{ vars }, { vars: { ...vars, user: 'Lin' } }],
  });
  expect(result.requiredVariables).toEqual(['items', 'item', 'entries', 'users', 'user', 'x']);
  expect(result.testCasesMissingVariables).toEqual([0]);
});

it('checks large unbalanced loop templates without catastrophic backtracking', () => {
  const pathological = '{% for x in y %}'.repeat(2000);
  const start = performance.now();
  const result = ready({ prompts: [pathological] });
  expect(performance.now() - start).toBeLessThan(1000);
  expect(result.requiredVariables).toEqual(['y']);
});

it.each(['starts-with', 'not-starts-with'] as const)(
  'runs imported numeric %s prefixes',
  (type) => {
    const setup = { providers: ['echo'], prompts: ['hello'] };
    for (const value of [0, 200, 'Infinity']) {
      expect(
        getSetupReadiness({ ...setup, tests: [{ assert: [{ type, value }] }] }).isReadyToRun,
      ).toBe(true);
    }
    for (const value of ['', NaN, Infinity, -Infinity]) {
      expect(
        getSetupReadiness({ ...setup, tests: [{ assert: [{ type, value }] }] }).isReadyToRun,
      ).toBe(false);
    }
  },
);
