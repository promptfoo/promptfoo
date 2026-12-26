import { expect, it } from 'vitest';
import {
  countTests,
  getProviderSetup,
  normalizePrompts,
  normalizePromptsForJob,
} from './setupReadiness';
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
    { 'openai:chat:second': { config } },
    { echo: { id: 'alias' } },
    { echo: {}, broken: 'not provider options' },
    { label: { id: 'openai:chat:third', config } },
  ] as unknown as UnifiedConfig['providers'];
  expect(getProviderSetup(imported)).toEqual({
    ready: false,
    managed: true,
    options: [{ id: 'echo' }, provider, { id: 'openai:chat:second', config }, { id: 'alias' }],
  });
});

it('leaves a provider file reference in YAML while allowing the job to load it', () => {
  expect(getProviderSetup('file://models.yml')).toMatchObject({ ready: true, managed: true });
});

it('preserves prompt metadata and uses the same text in setup and jobs', () => {
  const prompts = [
    ' First ',
    { id: 'p2', raw: 'Second', label: 'Display', metadata: { language: 'en' } },
    { id: 'file://third.txt', raw: '  ' },
    { id: 'fourth' },
    ' ',
  ];
  expect(normalizePrompts(prompts)).toEqual([' First ', 'Second', 'file://third.txt', 'fourth']);
  expect(normalizePromptsForJob([...prompts, null] as unknown as UnifiedConfig['prompts'])).toEqual(
    [
      prompts[0],
      prompts[1],
      { id: 'file://third.txt', raw: 'file://third.txt' },
      { id: 'fourth', raw: 'fourth' },
    ],
  );
});

it('counts and submits the same labeled prompt map entries', () => {
  const prompts = { First: 'One', '  ': 'Missing text', Second: ' ', Third: 'Three' };
  expect(normalizePrompts(prompts)).toEqual(['First', 'Second', 'Third']);
  expect(normalizePromptsForJob(prompts)).toEqual([
    { raw: 'First', label: 'One' },
    'Second',
    { raw: 'Third', label: 'Three' },
  ]);
});

it('ignores missing and blank scalar prompts in setup and jobs', () => {
  for (const normalize of [normalizePrompts, normalizePromptsForJob]) {
    expect(normalize(undefined)).toEqual([]);
    expect(normalize('  ')).toEqual([]);
    expect(normalize(' Hello ')).toEqual([' Hello ']);
  }
});

it('counts inline entries individually and files or generators as one source', () => {
  expect(countTests(undefined)).toBe(0);
  expect(countTests('  ')).toBe(0);
  expect(countTests([])).toBe(0);
  expect(countTests([{}, 'file://cases.csv'])).toBe(2);
  expect(countTests('file://tests.csv')).toBe(1);
  expect(countTests({ path: 'file://generate.js' })).toBe(1);
});
