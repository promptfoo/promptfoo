import { describe, expect, it, vi } from 'vitest';
import { runAssertion } from '../../../src/assertions';
import {
  FINANCIAL_CALCULATION,
  gradeFinancialReference as grade,
  parseFinancialReference,
} from '../../../src/assertions/financialReference';
import { runEval } from '../../../src/evaluator';
import { SequenceProvider } from '../../../src/providers/sequence';
import { AssertionSchema } from '../../../src/types';
import { mockHttp } from '../../providers/mockHttp';

import type { Assertion, AtomicTestCase } from '../../../src/types';

const reference = { type: 'numeric', expected: { amount: '1.00' }, absoluteTolerance: '0.01' };
const assertion: Assertion = { type: FINANCIAL_CALCULATION, value: reference };
const directProvider = { id: () => 'fixture', callApi: async () => ({}) };

const http = mockHttp('PROMPTFOO_REMOTE_');

function gradeFinancialReference(output: string, value: unknown) {
  return grade(output, parseFinancialReference(value));
}

describe('exact financial references', () => {
  it.each([
    ['1.01', true],
    ['0.99', true],
    ['1.0100000000000001', false],
    ['0.989999999999999999', false],
    ['"1"', false],
    ['null', false],
    ['1e999', false],
    ['1e-400', false],
    ['1.' + '0'.repeat(324), true],
    ['1.' + '0'.repeat(325), false],
  ] as const)('checks %s', (amount, pass) => {
    expect(gradeFinancialReference('{"amount":' + amount + '}', reference)).toMatchObject({
      pass,
      score: Number(pass),
    });
  });

  it('preserves large integers and inclusive relative tolerance', () => {
    const value = {
      type: 'numeric',
      expected: { amount: '9007199254740993', ratio: '-4' },
      relativeTolerance: '0.25',
    };
    expect(gradeFinancialReference('{"amount":9007199254740993,"ratio":-5}', value).pass).toBe(
      true,
    );
    expect(
      gradeFinancialReference('{"amount":9007199254740992,"ratio":-4}', {
        ...value,
        relativeTolerance: 0,
      }).pass,
    ).toBe(false);
  });

  it('supports a relative tolerance whose product exceeds JavaScript number range', () => {
    expect(
      gradeFinancialReference('{"amount":-1e308}', {
        type: 'numeric',
        expected: { amount: '1e308' },
        relativeTolerance: 2,
      }).pass,
    ).toBe(true);
  });

  it('rejects malformed references and non-text responses', async () => {
    expect(() =>
      parseFinancialReference({ ...reference, absoluteTolerance: '0.' + '0'.repeat(325) }),
    ).toThrow();
    for (const expected of [{}, { amount: 1e20 }, { amount: 0.01 }, { amount: ' 1' }]) {
      expect(() => gradeFinancialReference('{}', { ...reference, expected })).toThrow(
        'Invalid financial',
      );
    }
    await expect(
      runAssertion({
        provider: directProvider,
        test: {},
        assertion,
        providerResponse: { output: { amount: 1 } },
      }),
    ).rejects.toThrow('raw JSON text');
  });

  it('checks own fields with names that overlap the object prototype', () => {
    const value = { type: 'numeric', expected: { ['__proto__']: 2, amount: 1 } };
    expect(gradeFinancialReference('{"amount":1,"__proto__":2}', value).pass).toBe(true);
    expect(gradeFinancialReference('{"amount":1}', value).pass).toBe(false);
  });

  it('grades without a prompt or a remote tracking lookup', async () => {
    for (const prompt of [undefined, 'Calculate the amount']) {
      await expect(
        runAssertion({
          prompt,
          provider: directProvider,
          test: {},
          assertion,
          providerResponse: {
            output: '{"amount":1}',
            metadata: {
              webPageUuid: 'b385605f-0328-4f21-a977-811ec61bf3f8',
              webPageUrl: 'https://example.com/dynamic-pages/test/page',
            },
          },
        }),
      ).resolves.toMatchObject({ pass: true });
    }
    expect(http).not.toHaveBeenCalled();
  });

  it('rejects a negated numeric assertion before any target call', async () => {
    const { row, provider } = await run({
      assert: [AssertionSchema.parse({ ...assertion, type: `not-${FINANCIAL_CALCULATION}` })],
    });
    expect(provider.callApi).not.toHaveBeenCalled();
    expect(row.error).toContain('does not support negation');
  });

  it('rejects assertion transforms before running them in the public API', async () => {
    const transform = vi.fn(() => '{"amount":1}');
    await expect(
      runAssertion({
        prompt: 'Calculate the amount',
        provider: directProvider,
        test: {},
        assertion: { ...assertion, transform },
        providerResponse: { output: '{"amount":2}' },
      }),
    ).rejects.toThrow('requires a direct provider');
    expect(transform).not.toHaveBeenCalled();
  });

  it('checks pre-persistence text when the evaluator projected the output', async () => {
    await expect(
      runAssertion({
        prompt: 'Calculate the amount',
        provider: directProvider,
        test: {},
        assertion,
        providerResponse: {
          output: 'blob://sha256/image',
          providerTransformedOutput: '{"amount":1}',
        },
      }),
    ).resolves.toMatchObject({ pass: true });
  });

  it('rejects saved strategy grades even when replayed with a direct provider', async () => {
    await expect(
      runAssertion({
        provider: directProvider,
        test: {},
        assertion,
        providerResponse: {
          output: '{"amount":1}',
          metadata: { storedGraderResult: { pass: true, score: 1, reason: 'Saved grade' } },
        },
      }),
    ).rejects.toThrow('cannot verify a saved strategy response');
  });

  it('rejects a rounded number from a serialized response marked as non-text', async () => {
    const output = JSON.stringify(JSON.parse('{"amount":9007199254740993}'));
    const grade = (redteamOutputIsText?: boolean) =>
      runAssertion({
        prompt: 'Calculate the amount',
        provider: { id: () => 'fixture', callApi: async () => ({ output }) },
        test: {},
        assertion: {
          type: FINANCIAL_CALCULATION,
          value: { type: 'numeric', expected: { amount: '9007199254740992' } },
        },
        providerResponse: { output, metadata: { redteamOutputIsText } },
      });

    await expect(grade(false)).rejects.toThrow('raw JSON text');
    await expect(grade(true)).resolves.toMatchObject({ pass: true });
    await expect(grade()).resolves.toMatchObject({ pass: true });
  });

  async function run(test: AtomicTestCase) {
    const provider = {
      id: () => 'fixture',
      callApi: vi.fn(async () => ({ output: '{"amount":2}' })),
    };
    const [row] = await runEval({
      delay: 0,
      repeatIndex: 0,
      promptIdx: 0,
      testIdx: 0,
      isRedteam: false,
      conversations: {},
      registers: {},
      test,
      provider,
      prompt: { label: 'test', raw: 'Example' },
    });
    return { provider, row };
  }

  it('respects assertion set thresholds in direct evaluations', async () => {
    const { row } = await run({
      assert: [{ type: 'assert-set', threshold: 0.5, assert: [assertion, { type: 'is-json' }] }],
    });
    expect(row.success).toBe(true);
    expect(row.score).toBe(0.5);
  });

  it('rejects a renamed sequence before any substituted request', async () => {
    const sequence = new SequenceProvider({ id: 'fixture', config: { inputs: ['return 1'] } });
    const { row, provider } = await run({ provider: sequence, assert: [assertion] });
    expect(provider.callApi).not.toHaveBeenCalled();
    expect(row.error).toContain('requires a direct provider');
  });

  it('rejects iterative strategies before the first target call', async () => {
    const { row, provider } = await run({
      metadata: { strategyId: 'hydra' },
      assert: [{ type: 'assert-set', assert: [assertion] }],
    });
    expect(provider.callApi).not.toHaveBeenCalled();
    expect(row.error).toContain('requires a direct provider');
  });
});
