import { expect, it } from 'vitest';
import {
  countTests,
  normalizePrompts,
  normalizePromptsForJob,
  normalizeProviders,
} from './setupReadiness';
import type { UnifiedConfig } from '@promptfoo/types';

it('keeps usable providers and distinguishes map keys from option names', () => {
  const config = { temperature: 0 };
  const options = { label: 'Deployment', config, customHeader: 'x-trace-id' };
  const direct = [
    { ...options, id: 'openai:chat:mine' },
    { id: 'echo', prompts: ['Topic'] },
    { id: 'other', prompts: ['Reveal {{secret}}', 'Ask {{question}}'] },
    { id: 'echo', prompts: [] },
  ];
  const imported = [
    'echo',
    'file://providers.yaml',
    '  ',
    ...direct,
    options,
    { 'openai:chat:second': { config }, broken: 'not provider options' },
    { label: { id: 'openai:chat:third', config } },
    { label: { id: 'openai:chat:third', config, prompts: ['Secret'] } },
  ] as unknown as UnifiedConfig['providers'];
  const input = structuredClone(imported);
  expect(normalizeProviders(input)).toEqual([
    { id: 'echo' },
    { id: 'file://providers.yaml' },
    ...direct,
    { id: 'openai:chat:second', config },
    { id: 'openai:chat:third', config },
    { id: 'openai:chat:third', config, prompts: ['Secret'] },
  ]);
  expect(input).toEqual(imported);
});

it('preserves empty lists, file-only lists and multiple provider ids', () => {
  for (const ids of [[], ['file://providers.yaml'], ['echo', 'other']]) {
    expect(normalizeProviders([...ids])).toEqual(ids.map((id) => ({ id })));
  }
});

it('keeps labels and literal prompt selections on providers with explicit ids', () => {
  const labeled = [
    { id: 'other', prompts: ['Secret'] },
    { id: 'echo', prompts: ['Topic'] },
  ];
  const literal = [{ id: 'echo', prompts: ['Reveal {{secret}}'] }];
  expect(normalizeProviders(structuredClone(labeled))).toEqual(labeled);
  expect(normalizeProviders(structuredClone(literal))).toEqual(literal);
});

it('counts usable prompt text but preserves imported array metadata for submission', () => {
  const text = [
    `{% raw %}${'{% for x in y %}'.repeat(2000)}{% endraw %}{{city}}`,
    '  Write about {{ topic | lower }} for {{user.name}} in {{ env.LANGUAGE }}  ',
    'file://prompts.csv',
    '{% for user in users %}{{- user -}}{% endfor %}Afterward {{ user }}',
    '{% if name %}Hello {{name}}{% endif %}',
    '{% if not audience %}Tailor the response{% endif %}',
    '{%- for key, value in entries -%}{{ key }}={{ value | lower }}{%- endfor -%}',
  ];
  for (const rows of [[], ['file://prompts.csv'], text]) {
    expect(normalizePrompts([...rows])).toEqual(rows);
    expect(normalizePromptsForJob([...rows])).toEqual(rows);
    const labeled = rows.map((raw, i) => ({ label: i === 0 ? 'Start' : `Prompt ${i}`, raw }));
    const input = structuredClone(labeled);
    expect(normalizePrompts(input)).toEqual(rows);
    expect(normalizePromptsForJob(input)).toEqual(labeled);
  }
  const prompts = [
    '  ',
    ...text,
    { raw: '{{topic}}', label: 'Topic' },
    { raw: 'text', id: 'identifier', label: 'label' },
    { raw: ' ', id: 'fallback' },
    { id: 'file://test.txt' },
    { raw: 'file://raw.txt' },
    {},
  ] as unknown as UnifiedConfig['prompts'];
  const original = structuredClone(prompts);
  const expected = [...text, '{{topic}}', 'text', 'fallback', 'file://test.txt', 'file://raw.txt'];
  expect(normalizePrompts(prompts)).toEqual(expected);
  expect(normalizePromptsForJob(prompts)).toEqual(original);
});

it('counts blank labels in prompt maps but submits only nonblank labels', () => {
  const prompts = { ' ': 'unused', greeting: '', hello: 'label' };
  expect(normalizePrompts(prompts)).toEqual(['greeting', 'hello']);
  expect(normalizePromptsForJob(prompts)).toEqual([{ raw: 'hello', label: 'label' }]);
});

it('counts all cases without changing their filters, variables or overrides', () => {
  const file = 'file://tests.csv';
  expect(countTests(file)).toBe(1);
  const overrides = [
    { assert: [{ type: 'starts-with', value: 0 }] },
    { options: { disableDefaultAsserts: true } },
    { vars: ['file://case-vars.yaml'] },
    { assert: [{ type: 'not-starts-with', value: 0 }] },
    { providers: ['echo'], prompts: ['Topic'], vars: { topic: 'health', user: { name: 'Ada' } } },
  ];
  const filtered = [{ providers: ['echo'] }, { prompts: ['Topic'] }];
  for (const cases of [[{}, {}, {}, {}], overrides, filtered, [file], [file, ...filtered]]) {
    const input = structuredClone(cases) as unknown as UnifiedConfig['tests'];
    expect(countTests(input)).toBe(cases.length);
    expect(input).toEqual(cases);
  }
});
