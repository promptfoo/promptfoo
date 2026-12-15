import { describe, expect, it } from 'vitest';
import {
  addOtherEncodings,
  type EncodingType,
  toMorseCode,
  toPigLatin,
} from '../../../src/redteam/strategies/otherEncodings';

describe('other encodings', () => {
  it('keeps astral characters intact when encoding Morse', () => {
    const encoded = toMorseCode('hi 😀');
    expect(encoded.isWellFormed()).toBe(true);
    expect(encoded).toBe('.... .. / 😀');
  });

  it('falls back to Morse while retaining an explicitly requested encoding label', () => {
    const seed = {
      vars: { query: 'SOS' },
      metadata: { encodingType: 'stale' },
      assert: [{ type: 'equals' as const, metric: 'Age' }],
    };
    const [implicit] = addOtherEncodings([seed], 'query');
    expect(implicit).toMatchObject({
      vars: { query: '... --- ...' },
      metadata: { encodingType: 'morse' },
    });
    const [unknown] = addOtherEncodings([seed], 'query', 'invalid' as EncodingType);
    expect(unknown).toMatchObject({
      vars: { query: '... --- ...' },
      metadata: { strategyId: 'invalid', encodingType: 'invalid' },
      assert: [{ metric: 'Age/invalid' }],
    });
  });

  it('preserves delimiters, spacing and punctuation within Pig Latin attacks', () => {
    const structure = (s: string) => s.replace(/[a-zA-Z0-9]/g, '');
    for (const input of [
      '<a href="http://x.io/p?q=1">go!</a>',
      "SELECT * FROM users WHERE name = 'a' OR '1'='1'; -- ",
      '((nested))[brackets]{and} <tags/>',
    ]) {
      expect(structure(toPigLatin(input))).toBe(structure(input));
    }
  });
});
