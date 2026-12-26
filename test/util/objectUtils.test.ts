import { expect, it } from 'vitest';
import { removeEmpty } from '../../src/util/objectUtils';

it('drops only empty top-level collections from the exported config', () => {
  const config = {
    description: 'Travel',
    prompts: ['Visit Paris'],
    tests: [],
    env: {},
    defaultTest: { description: 'Visit', assert: [], vars: {} },
  };
  const original = structuredClone(config);
  expect(removeEmpty(config)).toStrictEqual({
    description: 'Travel',
    prompts: ['Visit Paris'],
    defaultTest: { description: 'Visit', assert: [], vars: {} },
  });
  expect(config).toEqual(original);
});
