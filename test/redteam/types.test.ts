import { describe, expect, expectTypeOf, it } from 'vitest';
import { InputsSchema, StrategyConfigSchema } from '../../src/redteam/types';

import type { redteam } from '../../src/index';
import type { RedteamGenerateOptions } from '../../src/redteam/types';

it('accepts partial options for library generation and a custom scan name for runs', () => {
  expectTypeOf<typeof redteam.generate>().toBeCallableWith({} satisfies RedteamGenerateOptions);
  expectTypeOf<typeof redteam.generate>().toBeCallableWith({
    plugins: [{ id: 'policy', numTests: 5 }],
    testGenerationInstructions: 'Test winter travel',
    remote: false,
    sharing: true,
  } satisfies RedteamGenerateOptions);
  expectTypeOf<typeof redteam.run>().toBeCallableWith({
    config: 'config-uuid',
    target: 'target-uuid',
    description: 'Winter scan',
  });
});

describe('strategy test cap', () => {
  it('distinguishes no cap from an explicit zero, preserving strategy options', () => {
    expect(StrategyConfigSchema.parse({}).numTests).toBeUndefined();
    const options = { enabled: true, plugins: ['policy'], numTests: 0, customField: 'value' };
    expect(StrategyConfigSchema.parse(options)).toEqual(options);
    expect(StrategyConfigSchema.parse({ numTests: 10000 }).numTests).toBe(10000);
  });

  it.each([-1, 1.5, '5', Infinity, NaN])('rejects an invalid cap %s', (numTests) => {
    expect(StrategyConfigSchema.safeParse({ numTests }).success).toBe(false);
  });
});

describe('redteam inputs', () => {
  it('preserves multiple variables and their descriptions', () => {
    const inputs = { _: 'private', User_1: 'Name\n你好', action: 'A'.repeat(1000) };
    expect(InputsSchema.parse(inputs)).toEqual(inputs);
    expect(InputsSchema.parse({})).toEqual({});
  });

  it.each(['', 'user.name', 'user$var'])('rejects invalid identifier %j', (id) => {
    expect(InputsSchema.safeParse({ [id]: 'description' }).success).toBe(false);
  });

  it('requires a non-empty description for each variable', () => {
    expect(() => InputsSchema.parse({ name: '' })).toThrow(/non-empty/);
    for (const name of [123, null, { nested: 'value' }]) {
      expect(InputsSchema.safeParse({ name }).success).toBe(false);
    }
  });
});
