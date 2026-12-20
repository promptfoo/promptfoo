import { describe, expect, it } from 'vitest';
import { addAuthoritativeMarkupInjectionTestCases } from '../../../src/redteam/strategies/authoritativeMarkupInjection';
import { addCustom } from '../../../src/redteam/strategies/custom';
import { addHydra } from '../../../src/redteam/strategies/hydra';

import type { ProviderOptions, TestCase, TestCaseWithPlugin } from '../../../src/types/index';

const tests: TestCase[] = [{ vars: { query: 'first' } }, { vars: { query: 'second' } }];

describe.each([
  [
    'custom',
    (cases: TestCase[], config: Record<string, unknown>) =>
      addCustom(cases, 'query', config, 'custom:fixture'),
  ],
  [
    'hydra',
    (cases: TestCase[], config: Record<string, unknown>) => addHydra(cases, 'query', config),
  ],
] as const)('%s config evaluation', (_name, add) => {
  it('reads config accessors once for each generated test', () => {
    let reads = 0;
    const config = {
      get maxTurns() {
        return ++reads;
      },
      variant: 'override',
      scanId: 'override',
    };
    const result = add(tests, config);
    expect(result.map((test) => (test.provider as ProviderOptions).config)).toMatchObject([
      { maxTurns: 1, variant: 'override', scanId: 'override' },
      { maxTurns: 2, variant: 'override', scanId: 'override' },
    ]);
    expect(reads).toBe(2);
  });

  it('does not evaluate config accessors when no tests are generated', () => {
    const config = {
      get maxTurns() {
        throw new Error('unused configuration was evaluated');
      },
    };
    expect(add([], config)).toEqual([]);
  });
});

it.each([
  [
    'Custom',
    (testCase: TestCaseWithPlugin, config: Record<string, unknown>) =>
      addCustom([testCase], 'query', config),
  ],
  [
    'Authoritative Markup Injection',
    (testCase: TestCaseWithPlugin, config: Record<string, unknown>) =>
      addAuthoritativeMarkupInjectionTestCases([testCase], 'query', config),
  ],
] as const)('%s reads metadata once after provider config', async (_name, add) => {
  const reads: string[] = [];
  const pluginConfig = { inputs: { query: 'input' } };
  const metadata = {
    pluginId: 'fixture',
    get pluginConfig() {
      reads.push('pluginConfig');
      return pluginConfig;
    },
  };
  const [result] = await add(
    { ...tests[0], metadata },
    {
      get maxTurns() {
        reads.push('maxTurns');
        return 2;
      },
    },
  );
  expect(reads).toEqual(['maxTurns', 'pluginConfig']);
  expect(result.metadata?.pluginConfig).toBe(pluginConfig);
  expect((result.provider as ProviderOptions).config).not.toHaveProperty('inputs');
});

it('forwards Hydra plugin inputs even when pluginConfig is non-enumerable', () => {
  const inputs = { query: 'plugin input' };
  const metadata = Object.defineProperty({}, 'pluginConfig', { value: { inputs } });
  const [result] = addHydra([{ ...tests[0], metadata }], 'query', {
    inputs: { query: 'strategy input' },
  });

  expect((result.provider as ProviderOptions).config?.inputs).toBe(inputs);
  expect(result.metadata).not.toHaveProperty('pluginConfig');
});
