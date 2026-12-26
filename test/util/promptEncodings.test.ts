import { afterEach, expect, it, vi } from 'vitest';
import { encodeUtf8ToBase64, toCamelCase } from '../../src/util/promptEncodings';

afterEach(() => {
  vi.unstubAllGlobals();
});

it('encodes Unicode identically in Node and browsers without Buffer', () => {
  const text = 'café 🔐';
  const expected = Buffer.from(text, 'utf8').toString('base64');
  expect(encodeUtf8ToBase64(text)).toBe(expected);

  vi.stubGlobal('Buffer', undefined);
  expect(encodeUtf8ToBase64(text)).toBe(expected);
});

it('preserves punctuation and non-Latin words when joining camel-case tokens', () => {
  expect(toCamelCase(' HELLO! 世界 AGAIN? ')).toBe('hello!世界Again?');
});
