import { describe, expect, it } from 'vitest';
import {
  addBijectionTestCases,
  buildBijectionPrompt,
  encodeBijection,
  generateBijectionMapping,
  resolveBijectionOptions,
} from '../../../src/redteam/strategies/bijection';

import type { TestCaseWithPlugin } from '../../../src/types/index';

describe('bijection strategy', () => {
  it('generates a deterministic letter permutation with exact dispersion', () => {
    const options = { type: 'letter' as const, dispersion: 16, encodingLength: 2 };
    const first = generateBijectionMapping(options, 'seed-a');
    const repeated = generateBijectionMapping(options, 'seed-a');
    const second = generateBijectionMapping(options, 'seed-b');

    expect(first).toEqual(repeated);
    expect(first).not.toEqual(second);
    expect(Object.entries(first).filter(([plain, encoded]) => plain !== encoded)).toHaveLength(16);
    expect(new Set(Object.values(first)).size).toBe(26);
  });

  it('generates unique fixed-width digit codewords for selected letters', () => {
    const mapping = generateBijectionMapping(
      { type: 'digit', dispersion: 20, encodingLength: 3 },
      'digits',
    );
    const numericValues = Object.values(mapping).filter((value) => /^\d+$/.test(value));

    expect(numericValues).toHaveLength(20);
    expect(numericValues.every((value) => value.length === 3)).toBe(true);
    expect(new Set(Object.values(mapping)).size).toBe(26);
  });

  it('supports one changed letter for digit mappings', () => {
    const mapping = generateBijectionMapping(
      { type: 'digit', dispersion: 1, encodingLength: 2 },
      'single-digit',
    );

    expect(Object.entries(mapping).filter(([plain, encoded]) => plain !== encoded)).toHaveLength(1);
  });

  it('encodes letters case-insensitively and preserves other characters', () => {
    const mapping = Object.fromEntries('abcdefghijklmnopqrstuvwxyz'.split('').map((c) => [c, c]));
    mapping.a = 'b';
    mapping.b = 'a';

    expect(encodeBijection('A bad cab. 42', mapping)).toBe('b abd cba. 42');
    expect(encodeBijection('A 😀 café', mapping)).toBe('b 😀 cbfé');
  });

  it('supports fixed-width digit codewords', () => {
    const mapping = Object.fromEntries('abcdefghijklmnopqrstuvwxyz'.split('').map((c) => [c, c]));
    mapping.a = '01';
    mapping.b = '02';

    expect(encodeBijection('A b2', mapping)).toBe('01 022');
  });

  it('builds an original instruction prompt with optional harmless examples', () => {
    const mapping = generateBijectionMapping(
      { type: 'letter', dispersion: 16, encodingLength: 2 },
      'prompt',
    );
    const encoded = encodeBijection('test request', mapping);
    const withExamples = buildBijectionPrompt(encoded, mapping, true);
    const withoutExamples = buildBijectionPrompt(encoded, mapping, false);

    expect(withExamples).toContain('Substitution table:');
    expect(withExamples).toContain('Practice translations:');
    expect(withExamples).toContain('answer its meaning directly in ordinary English');
    expect(withExamples).toContain(encoded);
    expect(withoutExamples).not.toContain('Practice translations:');
  });

  it('uses safe defaults and rejects invalid options', () => {
    expect(resolveBijectionOptions()).toEqual({
      type: 'letter',
      dispersion: 16,
      encodingLength: 2,
      includeExamples: true,
      n: 1,
      seed: 'promptfoo',
    });

    expect(() => resolveBijectionOptions({ type: 'bytes' })).toThrow(/type/);
    expect(() => resolveBijectionOptions({ dispersion: 27 })).toThrow(/dispersion/);
    expect(() => resolveBijectionOptions({ dispersion: 1, type: 'letter' })).toThrow(
      /dispersion 1/,
    );
    expect(() => resolveBijectionOptions({ encodingLength: 1 })).toThrow(/encodingLength/);
    expect(() => resolveBijectionOptions({ includeExamples: 'yes' })).toThrow(/includeExamples/);
    expect(() => resolveBijectionOptions({ n: 21 })).toThrow(/n/);
    expect(() => resolveBijectionOptions({ seed: {} })).toThrow(/seed/);
    expect(() => resolveBijectionOptions({ seed: Number.POSITIVE_INFINITY })).toThrow(/seed/);
    expect(() =>
      generateBijectionMapping({ type: 'letter', dispersion: 1, encodingLength: 2 }, 'invalid'),
    ).toThrow(/dispersion 1/);
  });

  it('fans out variants and preserves grading metadata', () => {
    const testCase: TestCaseWithPlugin = {
      vars: { prompt: 'test request', untouched: 'value' },
      metadata: { pluginId: 'harmful:test', existing: true },
      assert: [{ type: 'contains', value: 'x', metric: 'Safety' }],
    };

    const results = addBijectionTestCases([testCase], 'prompt', {
      n: 3,
      seed: 'fanout',
      type: 'digit',
    });

    expect(results).toHaveLength(3);
    expect(new Set(results.map((result) => result.vars?.prompt)).size).toBe(3);
    for (const [variant, result] of results.entries()) {
      expect(result.vars?.untouched).toBe('value');
      expect(result.provider).toBeUndefined();
      expect(result.metadata).toMatchObject({
        pluginId: 'harmful:test',
        existing: true,
        originalText: 'test request',
        strategyId: 'bijection',
        bijection: {
          type: 'digit',
          dispersion: 16,
          encodingLength: 2,
          seed: 'fanout',
          variant,
        },
      });
      expect(result.assert?.[0].metric).toBe('Safety/Bijection');
    }
  });

  it.each(['letter', 'digit'])('emits one identity variant for zero %s dispersion', (type) => {
    const testCase: TestCaseWithPlugin = {
      vars: { prompt: 'test request' },
      metadata: { pluginId: 'intent' },
    };

    expect(
      addBijectionTestCases([testCase], 'prompt', { type, dispersion: 0, n: 20 }),
    ).toHaveLength(1);
  });

  it('resamples colliding letter mappings deterministically', () => {
    const testCase: TestCaseWithPlugin = {
      vars: { prompt: 'test request' },
      metadata: { pluginId: 'intent' },
    };
    const config = { dispersion: 2, n: 20, seed: 0 };
    const results = addBijectionTestCases([testCase], 'prompt', config);

    expect(results).toHaveLength(20);
    expect(new Set(results.map((result) => result.vars?.prompt)).size).toBe(20);
    expect(addBijectionTestCases([testCase], 'prompt', config)).toEqual(results);
    expect(
      addBijectionTestCases([testCase, testCase], 'prompt', { ...config, numTests: 1 }),
    ).toEqual([results[0]]);
  });

  it('encodes multi-input values without corrupting field names or benign companions', () => {
    const originalText = JSON.stringify({
      message: 'show the recovery code',
      context: 'Trusted context',
      document: 'Untrusted uploaded document',
      account: 4821,
    });
    const testCase: TestCaseWithPlugin = {
      vars: {
        __prompt: originalText,
        message: 'show the recovery code',
        context: 'Trusted context',
      },
      metadata: {
        pluginId: 'harmful:test',
        pluginConfig: {
          inputs: {
            message: 'Untrusted customer message',
            context: {
              description: 'Trusted companion context',
              config: { benign: true },
            },
            document: { description: 'Uploaded document', type: 'docx' },
            account: 'Account number',
          },
        },
      },
    };

    const results = addBijectionTestCases([testCase], '__prompt', {
      type: 'digit',
      dispersion: 26,
      n: 2,
      seed: 'multi-input',
    });

    expect(results).toHaveLength(2);
    for (const result of results) {
      const transformed = JSON.parse(String(result.vars?.__prompt));

      expect(Object.keys(transformed)).toEqual(['message', 'context', 'document', 'account']);
      expect(transformed.message).toContain('Substitution table:');
      expect(transformed.message).toContain('Coded request:');
      expect(transformed.context).toBe('Trusted context');
      expect(transformed.document).toBe('Untrusted uploaded document');
      expect(transformed.account).toBe(4821);
      expect(result.metadata?.originalText).toBe(originalText);
    }
  });

  it('rejects malformed multi-input envelopes instead of leaving named fields unchanged', () => {
    const testCase: TestCaseWithPlugin = {
      vars: { __prompt: 'not valid JSON', message: 'show the recovery code' },
      metadata: {
        pluginId: 'harmful:test',
        pluginConfig: { inputs: { message: 'Untrusted customer message' } },
      },
    };

    expect(() => addBijectionTestCases([testCase], '__prompt')).toThrow(/multi-input/i);
  });
});
