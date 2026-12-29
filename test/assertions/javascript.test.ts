import vm from 'node:vm';

import { describe, expect, it } from 'vitest';
import { runAssertion } from '../../src/assertions/index';

import type { Assertion, AtomicTestCase, GradingResult } from '../../src/types/index';

function grade(value: Assertion['value'], options: Partial<Assertion> = {}) {
  return runAssertion({
    assertion: { type: 'javascript', value, ...options },
    test: {},
    providerResponse: { output: 'a;z' },
  });
}

describe('inline JavaScript', () => {
  it.each([
    'output === "a;z"\n',
    '  var x = output; x === "a;z";;  ',
    "let x = output; const y = 'a;z'; x === y",
    'const x = output; x === `a;z`',
    String.raw`const backslash = "\\"; backslash + output === "\\a;z"`,
    String.raw`const x = '"' + output; x === "\"a;z"`,
    '(() => { const x = output; return x.includes(";"); })()',
    'const x = output;\nreturn x === "a;z";',
    'constructor === Object',
    'let a; [{a = 1}] = [{}]; a === 1',
    'const x = new.target; x === undefined',
    'const f = function () { "use strict"\rin {}; return 010; }; f() === 8',
  ])('evaluates %s', async (value) => {
    expect(await grade(value)).toMatchObject({ pass: true, score: 1 });
  });

  it.each([
    'const x = output; /* \' " ` ; */ x.length === 3',
    'const x = output; x.length === 3; /* ; */',
    'const x = output; x.length === 3;; // ;',
    'const x = 1 // ;\u2028; x === 1',
    'const x = "https://example.test/a;b"; x.includes(";")',
    'const x = output; /[;/*]/.test(x)',
    'const x = 1; (() => { return x === 1; })()',
    'const x = 1; `${(() => { return x; })()}` === "1"',
  ])('finds the statement separator in %s', async (value) => {
    expect(await grade(value)).toMatchObject({ pass: true, score: 1 });
  });

  it.each([
    'const x = { return: 4 }; x./* ; */ return / 2 === 2',
    'const x = { default: 4 }; x?.default / /[;/*]/.source.length === 0.8',
    'const x = { of: 4 }; x?.of / 2 === 2',
    'const x = { class: 4 }; (x?.class) / 2 === 2',
    'const x = { if: () => 4 }; x?.if() / 2 === 2',
    'const x = { while: () => 4 }; x.while() / 2 === 2',
    'const x = { function: 4 }; const n = x?.function * 2; const f = () => {}; n === 8',
    String.raw`const x = { default: 4 }; x?.\u0064efault / 2 === 2`,
    String.raw`const x = { \u0072eturn: 4 }; x.\u0072eturn / 2 === 2`,
    'const await = 4; await / 2 === 2',
    'const yield = 4; yield / 2 === 2',
    'const f = async () => `${await /[;/*]/.test(output)};`; f().then(value => value === "true;")',
    'const f = async function* () { yield /[;/*]/.test(output); }; f().next().then(r => r.value)',
    'const f = { *run() { yield /[;/*]/.test(output); } }; f.run().next().value',
    'const F = class { async *run() { yield /[;/*]/.test(output); } }; new F().run().next().then(r => r.value)',
  ])('distinguishes regex literals from division in %s', async (value) => {
    expect(await grade(value)).toMatchObject({ pass: true, score: 1 });
  });

  it('compares a promised score to the threshold', async () => {
    const result = await grade(
      'const f = async () => await /[a-z]+/.test(output) ? 0.75 : 0; f()',
      {
        threshold: 0.8,
      },
    );
    expect(result).toMatchObject({ pass: false, score: 0.75 });
  });

  it.each([' ', '\r', '\u2028', '\u2029'])('returns a bare object after %j', async (separator) => {
    const result = await grade(
      `const x = { default: 3 };${separator}{ pass: false, score: x?.default / 4, reason: output }; /* ; */`,
    );
    expect(result).toMatchObject({ pass: false, score: 0.75, reason: 'a;z' });
  });

  it('runs earlier statements before returning a bare object', async () => {
    const value =
      'const x = 1; throw new Error("prefix"); { pass: true, score: x, reason: "suffix" }';
    expect(await grade(value)).toMatchObject({
      pass: false,
      score: 0,
      reason: expect.stringContaining('Custom function threw error: prefix'),
    });
  });

  it.each([
    'const x = 1; /* ; x === 1',
    String.raw`const \u0064efault = 4; true`,
    String.raw`const x = 4; \u0072eturn true`,
    String.raw`const x = { default: 4 }; x.\u00ZZ`,
    'const x = ; { pass: true, score: 1, reason: "suffix" }',
    'const x = 1; { pass: true, score: 1, reason: "prefix" }; true',
    'const x = 1; return true; { pass: true, score: 1 } garbage',
    'const f = async () => await /unterminated; true',
    'const f = () => await /[a-z]+/.test("a"); f()',
    'const f = async function () { yield /[a-z]+/.test("a"); }; f()',
    'const f = async(a)(b) => 1; true',
    'const x = 1; ({a = 0}.x = 0); true',
  ])('reports malformed source without grading a valid fragment: %s', async (value) => {
    const result = await grade(value);
    expect(result).toMatchObject({ pass: false, score: 0 });
    expect(result.reason).toContain('Custom function threw error');
    expect(result.reason).toContain(value);
  });

  it('uses the resolved vars ahead of the original test vars (#7334)', async () => {
    const result = await runAssertion({
      assertion: { type: 'javascript', value: 'output === context.vars.dynamic' },
      test: { vars: { dynamic: 'file://generate.js' } },
      vars: { dynamic: 'resolved' },
      providerResponse: { output: 'resolved' },
    });
    expect(result.pass).toBe(true);
  });

  it('supplies the test vars, assertion config and both metadata paths to the script', async () => {
    const result = await runAssertion({
      assertion: {
        type: 'javascript',
        value: `return context.vars.topic === output
          && context.config.limit === 2
          && context.providerResponse.metadata.http.status === 201
          && context.metadata.http.status === 201;`,
        config: { limit: 2 },
      },
      test: { vars: { topic: 'trees' } },
      providerResponse: {
        output: 'trees',
        metadata: { http: { status: 201, statusText: 'Created' } },
      },
    });
    expect(result.pass).toBe(true);
  });
});

describe('JavaScript verdicts and scores', () => {
  it('should set score when javascript returns false', async () => {
    const value = 'output.length < 1';
    expect(await grade(value)).toMatchObject({
      pass: false,
      score: 0,
      reason: `Custom function returned false\n${value}`,
    });
  });

  it.each([
    ['0', undefined, false, 0],
    ['0', 0, true, 0],
    ['0.5', 0.5, true, 0.5],
    ['-2', undefined, false, -2],
    ['2', undefined, true, 2],
  ] as const)('grades %s with threshold %s', async (value, threshold, pass, score) => {
    expect(await grade(value, { threshold })).toMatchObject({ pass, score });
  });

  it('reports the original boolean when inversion fails', async () => {
    expect(await grade('true', { type: 'not-javascript' })).toMatchObject({
      pass: false,
      score: 0,
      reason: 'Custom function returned true\ntrue',
    });
  });

  it('inverts the resolved value of an asynchronous inline grader', async () => {
    const result = await grade('const f = async () => await /[0-9]+/.test(output); f()', {
      type: 'not-javascript',
    });
    expect(result).toMatchObject({ pass: true, score: 1, reason: 'Assertion passed' });
  });

  it('applies the threshold before inversion to a callable grader', async () => {
    const result = await grade(async () => 0.25, { type: 'not-javascript', threshold: 0.5 });
    expect(result).toMatchObject({
      pass: true,
      score: 0.25,
      reason: 'Assertion passed',
      assertion: { type: 'not-javascript', value: expect.any(String), threshold: 0.5 },
    });
  });

  it('distinguishes a callable returning false from a zero score at threshold zero', async () => {
    const threshold = { threshold: 0 };
    expect(await grade(() => false, threshold)).toMatchObject({
      pass: false,
      score: 0,
      reason: 'Custom function returned false',
    });
    expect(await grade(() => 0, threshold)).toMatchObject({
      pass: true,
      score: 0,
      reason: 'Assertion passed',
    });
  });

  it('calls a predicate with the output and context, then serializes it', async () => {
    const result = await grade((output, context) => output === context.config?.expected, {
      type: 'not-javascript',
      config: { expected: 'a;z' },
    });
    expect(result).toMatchObject({
      pass: false,
      score: 0,
      reason: 'Custom function returned true',
      assertion: { value: expect.stringContaining('context') },
    });
  });

  it.each(['inherited', 'non-enumerable'])('grades using an %s threshold', async (storage) => {
    const assertion: Assertion = { type: 'javascript', value: () => 0.25 };
    if (storage === 'inherited') {
      Object.setPrototypeOf(assertion, { threshold: 0.5 });
    } else {
      Object.defineProperty(assertion, 'threshold', { value: 0.5 });
    }
    const result = await runAssertion({
      assertion: Object.freeze(assertion),
      test: {},
      providerResponse: { output: '' },
    });
    expect(result).toMatchObject({
      pass: false,
      score: 0.25,
      reason: 'Custom function returned false',
    });
  });

  it('preserves the fields and nested assertion of a frozen custom grade', async () => {
    class CustomGrade {
      score = 0.4;
      namedScores = { safety: 0.7 };
      tokensUsed = { total: 3 };
      get pass() {
        return true;
      }
      get reason() {
        return 'partial';
      }
      get assertion(): Assertion {
        return { type: 'javascript', value: () => false };
      }
    }
    const returned = new CustomGrade();
    Object.defineProperty(returned, 'reason', { value: 'partial' });
    Object.freeze(returned);
    const result = await grade(() => returned, { type: 'not-javascript' });
    expect(result).toMatchObject({
      pass: false,
      score: 0.4,
      reason: 'partial',
      namedScores: { safety: 0.7 },
      tokensUsed: { total: 3 },
      assertion: { type: 'javascript', value: expect.stringContaining('false') },
    });
  });

  it('keeps the returned reason on an inverted pass (#10880)', async () => {
    const result = await grade(
      'Promise.resolve({ pass: false, score: 0.25, reason: "missing", metadata: { source: "script" } })',
      { type: 'not-javascript' },
    );
    expect(result).toMatchObject({
      pass: true,
      score: 0.25,
      reason: 'missing',
      metadata: { source: 'script' },
    });
  });

  it.each([true, false])('preserves an empty reason when inverting %s', async (pass) => {
    const result = await grade(async () => ({ pass, score: 0.75, reason: '' }), {
      type: 'not-javascript',
    });
    expect(result).toMatchObject({ pass: !pass, score: 0.75, reason: '' });
  });

  describe('GradingResult threshold enforcement', () => {
    it('fails a GradingResult object whose score is below threshold while preserving score and metrics', async () => {
      const result = await grade(
        `return {
          pass: true,
          score: 0.4,
          reason: 'Matched 2 of 5 checks',
          namedScores: { coverage: 0.4 },
        };`,
        { threshold: 0.8 },
      );
      expect(result).toMatchObject({
        pass: false,
        score: 0.4,
        reason: 'JavaScript score 0.4 is less than threshold 0.8: Matched 2 of 5 checks',
        namedScores: { coverage: 0.4 },
      });
    });

    it('uses the threshold message alone when a below-threshold GradingResult has an empty reason', async () => {
      const result = await grade(() => ({ pass: true, score: 0.25, reason: '' }), {
        threshold: 0.5,
      });
      expect(result).toMatchObject({
        pass: false,
        score: 0.25,
        reason: 'JavaScript score 0.25 is less than threshold 0.5',
      });
    });

    it.each([
      {
        label: 'score equals threshold with pass true',
        returned: { pass: true, score: 0.8, reason: 'exact' },
        threshold: 0.8,
        expected: { pass: true, score: 0.8, reason: 'exact' },
      },
      {
        label: 'score exceeds threshold with explicit pass false',
        returned: { pass: false, score: 0.9, reason: 'explicitly rejected' },
        threshold: 0.8,
        expected: { pass: false, score: 0.9, reason: 'explicitly rejected' },
      },
      {
        label: 'negative score below explicit zero threshold',
        returned: { pass: true, score: -0.25, reason: 'negative' },
        threshold: 0,
        expected: {
          pass: false,
          score: -0.25,
          reason: 'JavaScript score -0.25 is less than threshold 0: negative',
        },
      },
      {
        label: 'zero score at explicit zero threshold',
        returned: { pass: true, score: 0, reason: 'zero' },
        threshold: 0,
        expected: { pass: true, score: 0, reason: 'zero' },
      },
    ])('handles $label', async ({ returned, threshold, expected }) => {
      const frozen = Object.freeze({ ...returned });
      expect(await grade(() => frozen, { threshold })).toMatchObject(expected);
      expect(frozen.pass).toBe(returned.pass);
    });

    it('applies threshold before inversion for not-javascript GradingResult objects', async () => {
      const below = await grade(
        async () => ({ pass: true, score: 0.4, reason: 'below threshold' }),
        { type: 'not-javascript', threshold: 0.8 },
      );
      expect(below).toMatchObject({
        pass: true,
        score: 0.4,
        reason: 'below threshold',
      });

      const above = await grade(
        async () => ({ pass: true, score: 0.9, reason: 'above threshold' }),
        { type: 'not-javascript', threshold: 0.8 },
      );
      expect(above).toMatchObject({
        pass: false,
        score: 0.9,
        reason: 'above threshold',
      });
    });

    it('records score and threshold reason without failing when weight is zero', async () => {
      const result = await grade(() => ({ pass: true, score: 0.4, reason: 'partial' }), {
        threshold: 0.8,
        weight: 0,
      });
      expect(result).toMatchObject({
        pass: true,
        score: 0.4,
        reason: 'JavaScript score 0.4 is less than threshold 0.8: partial',
      });
    });
  });
});

describe('legacy custom grades', () => {
  const valid = { pass: true, score: 1, reason: 'legacy' };
  async function expectInvalid(result: object) {
    const rejected = await grade(() => result);
    expect(rejected).toMatchObject({
      pass: false,
      score: 0,
      reason: expect.stringContaining('finite scores and weights'),
    });
    expect(rejected.componentResults).toBeUndefined();
  }

  it('records nullable metrics and components in parent and child grades', async () => {
    const child = { ...valid, namedScores: null, namedScoreWeights: null, componentResults: null };
    for (const result of [child, { ...child, componentResults: [child] }]) {
      expect(await grade(() => result)).toMatchObject(result);
    }
  });

  it('records legacy scores and child defaults from a frozen grade in another realm', async () => {
    const returned = vm.runInNewContext(`Object.freeze({
      pass: true, score: 1, reason: 'legacy',
      namedScores: Object.freeze({ exact: true, flag: false, empty: null, missing: undefined, text: ' 0.5 ', numeric: 0.25 }),
      componentResults: [
        { pass: false, namedScores: null, namedScoreWeights: null, componentResults: null },
        { pass: true, score: 0.75, namedScores: { flag: false } },
        { pass: false, reason: 'partial' },
        { pass: true, score: null, reason: null },
        { pass: true, score: 0, reason: '' },
      ],
    })`);
    const result = await grade(() => returned);
    expect(result).toMatchObject(valid);
    expect(result.namedScores).toStrictEqual({
      exact: 1,
      flag: 0,
      empty: 0,
      text: 0.5,
      numeric: 0.25,
    });
    expect(result.componentResults).toEqual([
      {
        pass: false,
        score: 0,
        reason: '',
        namedScores: null,
        namedScoreWeights: null,
        componentResults: null,
      },
      { pass: true, score: 0.75, reason: '', namedScores: { flag: 0 } },
      { pass: false, score: 0, reason: 'partial' },
      { pass: true, score: 1, reason: '' },
      { pass: true, score: 0, reason: '' },
    ]);
    expect(returned.componentResults[0]).not.toHaveProperty('score');
  });

  it('reuses the converted grade for a shared grandchild', async () => {
    const leaf = Object.freeze({ pass: false, namedScores: { nested: true } });
    const result = await grade(() => ({
      ...valid,
      componentResults: [
        { ...valid, componentResults: [leaf] },
        { ...valid, componentResults: [leaf] },
      ],
    }));
    const first = result.componentResults?.[0].componentResults?.[0];
    expect(first).toEqual({ pass: false, score: 0, reason: '', namedScores: { nested: 1 } });
    expect(result.componentResults?.[1].componentResults?.[0]).toBe(first);
  });

  it('rejects malformed metrics even when their sibling needs conversion', async () => {
    for (const quality of [NaN, Infinity, 'high', '', '   ', '1e999', [], {}]) {
      await expectInvalid({ ...valid, namedScores: { flag: true, quality } });
    }
    for (const quality of [true, null, '2']) {
      await expectInvalid({
        ...valid,
        namedScores: { quality: true },
        namedScoreWeights: { quality },
      });
    }
  });

  it('requires a complete outer grade and a boolean verdict on every child', async () => {
    for (const result of [
      { pass: true, score: 1 },
      { pass: true, reason: 'ok' },
      { ...valid, reason: null },
    ]) {
      await expectInvalid({ ...result, namedScores: { converted: true } });
    }
    for (const child of [
      { score: 1, reason: 'no verdict' },
      { pass: 'yes' },
      null,
      'ungraded',
      123,
    ]) {
      await expectInvalid({ ...valid, componentResults: [child] });
    }
  });

  it('rejects class instances and non-record containers that would need conversion', async () => {
    const values = vm.runInNewContext(`[
      [true], Object.assign(new Map(), { quality: true }), Object.assign(new Date(), { quality: true }),
      new (class { quality = true })(), { quality: true, [Symbol.toStringTag]: 'Object' },
    ]`);
    for (const namedScores of values) {
      await expectInvalid({ ...valid, namedScores });
    }
    await expectInvalid(
      vm.runInNewContext(`new (class {
      pass = true; score = 1; reason = 'ok'; namedScores = { quality: true };
    })()`),
    );
  });

  it('reports a validation error when a custom metric getter throws', async () => {
    await expectInvalid({
      ...valid,
      namedScores: {
        get quality() {
          throw new Error('unavailable');
        },
      },
    });
  });

  it('rejects sparse or cyclic children requiring defaults', async () => {
    const disguised = Object.assign(new Array(1), {
      *[Symbol.iterator]() {
        yield valid;
      },
    });
    await expectInvalid({ ...valid, componentResults: disguised });
    const children = new Array(2);
    children[1] = { pass: true };
    await expectInvalid({ ...valid, componentResults: children });
    const child: Record<string, unknown> = { pass: true };
    child.componentResults = [child];
    await expectInvalid({ ...valid, componentResults: [child] });
  });

  it('reports a validation error for a deeply nested malformed grade', async () => {
    let child: Record<string, unknown> = { pass: 'yes' };
    for (let depth = 0; depth < 50_000; depth++) {
      child = { pass: true, componentResults: [child] };
    }
    await expectInvalid({ ...valid, componentResults: [child] });
  });
});

describe('JavaScript errors', () => {
  it('serializes a throwing function for the report', async () => {
    const result = await grade(() => {
      throw new Error('missing key');
    });
    expect(result).toMatchObject({
      pass: false,
      score: 0,
      reason: expect.stringContaining('Custom function threw error: missing key'),
      assertion: { type: 'javascript', value: expect.stringContaining('throw') },
    });
    expect(result.reason).not.toMatch(/\nundefined$/);
  });

  it('includes the script in a runtime diagnostic', async () => {
    const value = '// example\nthrow new Error("ordinary failure");';
    expect(await grade(value)).toMatchObject({
      pass: false,
      score: 0,
      reason: expect.stringContaining(value),
    });
  });

  it.each(['1 / 0', '-1 / 0', '0 / 0', 'const x = 1;'])(
    'rejects an invalid grade from %s',
    async (value) => {
      expect(await grade(value)).toMatchObject({
        pass: false,
        score: 0,
        reason: expect.stringContaining('finite'),
      });
    },
  );

  it('fails an inverse predicate that resolves to NaN', async () => {
    const result = await grade(async () => Number.NaN, { type: 'not-javascript' });
    expect(result).toMatchObject({
      pass: false,
      score: 0,
      reason: expect.stringContaining('finite'),
    });
  });

  it.each(['javascript', 'not-javascript'] as const)(
    'grades %s against the live threshold after capturing metadata',
    async (type) => {
      let threshold: number | undefined;
      const result = await runAssertion({
        assertion: {
          type,
          value: () => {
            threshold = 0.7;
            return 0.6;
          },
          get threshold() {
            if (threshold === undefined) {
              throw new Error('Threshold is available after scoring');
            }
            const current = threshold;
            threshold = 0.5;
            return current;
          },
        },
        test: {} as AtomicTestCase,
        providerResponse: { output: '' },
      });
      expect(result).toMatchObject({
        pass: type === 'javascript',
        score: 0.6,
        assertion: { threshold: 0.7 },
      });
    },
  );

  it('records a finite getter value in the serialized report', async () => {
    let reads = 0;
    const result = await grade(() => ({
      pass: true,
      get score() {
        return ++reads <= 2 ? 0.75 : Infinity;
      },
      reason: 'partial',
    }));
    expect(JSON.parse(JSON.stringify(result))).toMatchObject({ pass: true, score: 0.75 });
  });

  it('omits a rejected payload from the diagnostic', async () => {
    const result = await grade(() => ({
      pass: true,
      score: Number.NaN,
      reason: 'private-marker',
      metadata: { http: { requestHeaders: { authorization: 'private-marker' } } },
    }));
    expect(result).toMatchObject({
      pass: false,
      score: 0,
      reason: expect.stringContaining('finite'),
    });
    expect(result.reason).not.toMatch(/requestHeaders|private-marker/);
    expect(result.metadata).toBeUndefined();
  });

  it.each([
    'score: NaN',
    'score: 1, namedScores: { q: Infinity }',
    'score: 1, componentResults: [{ pass: true, score: Infinity, reason: "" }]',
    'score: 1, componentResults: [{ pass: true, namedScoreWeights: { q: Infinity } }]',
  ])(
    'keeps the rendered source for display and omits it from a validation error (%s)',
    async (fields) => {
      const value = '({ pass: true, reason: "{{marker}}", ' + fields + ' })';
      const result = await runAssertion({
        assertion: { type: 'javascript', value },
        test: { vars: { marker: 'private-marker' } },
        providerResponse: { output: '' },
      });
      expect(result).toMatchObject({
        pass: false,
        score: 0,
        reason: expect.stringContaining('finite'),
        assertion: { value },
        metadata: { renderedAssertionValue: expect.stringContaining('private-marker') },
      });
      expect(result.reason).not.toContain('private-marker');
      expect(result.componentResults).toBeUndefined();
    },
  );

  it('reports a cyclic grade as an invalid result', async () => {
    const returned: GradingResult = { pass: true, score: 1, reason: 'cyclic' };
    returned.componentResults = [returned];
    const result = await grade(() => returned);
    expect(result).toMatchObject({
      pass: false,
      score: 0,
      reason: expect.stringContaining('finite scores and weights'),
    });
    expect(result.componentResults).toBeUndefined();
  });
});
