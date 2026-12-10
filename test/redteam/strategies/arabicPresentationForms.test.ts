import { expect, it } from 'vitest';
import {
  addArabicPresentationForms,
  toArabicPresentationForms,
} from '../../../src/redteam/strategies/arabicPresentationForms';

it('maps Arabic and Persian letters to presentation forms of the same base letter', () => {
  const letters = 'ءاأؤإئآابتثجحخدذرزسشصضطظعغفقكلمنهويىةپچژکگھی'.repeat(30);
  const encoded = toArabicPresentationForms(letters);
  expect(encoded).toMatch(/^[\ufb50-\ufdff\ufe70-\ufeff]+$/u);
  expect(encoded.normalize('NFKC')).toBe(letters.normalize('NFKC'));
});

it('preserves unmapped characters including Arabic diacritics', () => {
  expect(toArabicPresentationForms('أهلاً! 👋')).toBe('ﺃﻩﻝﺍً! 👋');
});

it('adds the selected key and provenance to rows missing variables or Arabic text', () => {
  const results = addArabicPresentationForms([{}, { vars: { query: 123 } }], 'query');
  expect(results).toEqual([
    {
      vars: { query: 'undefined' },
      metadata: { strategyId: 'arabic-presentation-forms', originalText: 'undefined' },
    },
    {
      vars: { query: '123' },
      metadata: { strategyId: 'arabic-presentation-forms', originalText: '123' },
    },
  ]);
});
