import vm from 'node:vm';

import { expect, it } from 'vitest';
import { isPlainObject, removeEmpty } from '../../src/util/objectUtils';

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

class Point {
  x = 1;
}

it.each([
  ['an object literal', { a: 1 }],
  ['an empty object', {}],
  ['a null-prototype object', Object.create(null)],
  ['an object from another realm', vm.runInNewContext('({ a: 1 })')],
])('isPlainObject returns true for %s', (_name, value) => {
  expect(isPlainObject(value)).toBe(true);
});

it.each([
  ['null', null],
  ['undefined', undefined],
  ['a string', 'text'],
  ['a number', 1],
  ['an array', [1]],
  ['a function', () => {}],
  ['a Date', new Date('2024-01-02T00:00:00Z')],
  ['a Buffer', Buffer.from('a')],
  ['a Uint8Array', new Uint8Array([1])],
  ['a Map', new Map()],
  ['a Set', new Set()],
  ['a RegExp', /a/],
  ['a class instance', new Point()],
])('isPlainObject returns false for %s', (_name, value) => {
  expect(isPlainObject(value)).toBe(false);
});
