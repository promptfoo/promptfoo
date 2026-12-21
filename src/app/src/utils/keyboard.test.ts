import type { KeyboardEvent } from 'react';

import { expect, it } from 'vitest';
import { isInputComposing } from './keyboard';

it.each([
  ['IME Enter', true, 13, true],
  ['Safari IME confirm', false, 229, true],
  ['ordinary Enter', false, 13, false],
] as const)('detects composition for %s', (_, isComposing, keyCode, expected) => {
  const event = { nativeEvent: { isComposing, keyCode } } as KeyboardEvent;
  expect(isInputComposing(event)).toBe(expected);
});
