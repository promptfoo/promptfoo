import { expect, it } from 'vitest';
import { runAssertion } from '../../src/assertions';

const composed = 'caf\u00e9';
const decomposed = 'cafe\u0301';

it.each([
  ['equals', composed, decomposed, undefined, false],
  ['equals', composed, decomposed, true, true],
  ['not-equals', decomposed, composed, true, false],
  ['equals', 'x²', 'x2', true, false],
  ['equals', 'x²', 'x2', 'NFKC', true],
  ['contains', composed, 'a cafe\u0301!', undefined, false],
  ['contains', decomposed, 'a caf\u00e9!', true, true],
  ['not-contains', composed, 'a cafe\u0301!', true, false],
  // A bare 'e' matches only if the accent remains a separate code point.
  ['contains', 'e', decomposed, false, true],
  ['contains', 'e', decomposed, true, false],
  ['contains', 'e', decomposed, 'NFC', false],
  ['contains', 'e', composed, 'NFD', true],
  ['contains', 'file', '\ufb01le', true, false],
  ['contains', 'file', '\ufb01le', 'NFKC', true],
  // Matching '2 e' needs both a space in place of the NBSP and decomposition of é.
  ['contains', '2 e', '2\u00a0\u00e9', 'NFKD', true],
] as const)(
  '%s %j against %j with normalizeUnicode=%s',
  async (type, value, output, normalizeUnicode, pass) => {
    const result = await runAssertion({
      assertion: { type, value, normalizeUnicode },
      test: {},
      providerResponse: { output },
    });
    expect(result.pass).toBe(pass);
  },
);
