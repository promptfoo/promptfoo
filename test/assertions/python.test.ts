import { describe, expect, it } from 'vitest';
import { runAssertion } from '../../src/assertions/index';

import type { Assertion } from '../../src/types/index';

const output = 'A "quote" and a \'reply\'\n\ton another line';

function grade(assertion: Assertion) {
  return runAssertion({ assertion, test: {}, providerResponse: { output } });
}

describe('Python assertions', { timeout: 15000 }, () => {
  it.each([
    'len(output) > 0\n',
    'return True',
    'if output: return True\n',
    'answer = output.strip(); return bool(answer)\n',
    'import re; return bool(re.search(".", output))\n',
    '"a;b" != output\n',
    "'; return' not in output",
    '"; return" not in output\n',
    'bool(output)  # ; return True',
    '"""a"; return""" not in output',
    "answer = '; return'; return answer not in output\n",
    String.raw`'can\'t; return' not in output`,
    String.raw`"\"; return" not in output`,
    String.raw`answer = '#; return'; return answer not in output`,
  ])('handles a one-line body %s', async (value) => {
    expect(await grade({ type: 'python', value })).toMatchObject({ pass: true });
  });

  it('records snake_case metrics and legacy nested results from an indented script', async () => {
    const value = `if output == context["vars"]["expected"]:
    return {
        "pass_": True, "score": 0.5, "reason": "exact", "grader_id": "alpha",
        "tokens_used": {"total": 7},
        "named_scores": {"exact_match": True},
        "named_score_weights": {"exact_match": 3},
        "component_results": [
            {"pass_": False, "named_scores": None, "named_score_weights": None, "component_results": None},
            {"pass": True, "pass_": False, "namedScores": {"quality": 0}, "named_scores": {"quality": 1},
             "namedScoreWeights": None, "named_score_weights": {"quality": 3}, "component_results": [
                {"pass_": True, "score": 0.75, "named_scores": {"quality": "0.5"}, "named_score_weights": {"quality": 2}}
            ]}
        ]
    }`;
    const result = await runAssertion({
      assertion: { type: 'python', value },
      test: { vars: { expected: output } },
      providerResponse: { output },
    });
    expect(result).toMatchObject({
      pass: true,
      score: 0.5,
      reason: 'exact',
      grader_id: 'alpha',
      pass_: true,
      tokensUsed: { total: 7 },
      namedScores: { exact_match: 1 },
      namedScoreWeights: { exact_match: 3 },
      named_scores: { exact_match: true },
      componentResults: [
        {
          pass: false,
          score: 0,
          reason: '',
          namedScores: null,
          namedScoreWeights: null,
          componentResults: null,
        },
        {
          pass: true,
          score: 1,
          reason: '',
          namedScores: { quality: 0 },
          namedScoreWeights: null,
          named_score_weights: { quality: 3 },
          componentResults: [
            {
              pass: true,
              score: 0.75,
              reason: '',
              namedScores: { quality: 0.5 },
              namedScoreWeights: { quality: 2 },
            },
          ],
        },
      ],
    });
  });

  it.each([
    ['nonfinite nested weight', '{"pass_":true,"named_score_weights":{"quality":1e999}}'],
    ['null component', 'null'],
  ])('rejects a %s without disclosing the returned payload', async (_, component) => {
    const value = `'{"pass":true,"score":1,"reason":"ok","metadata":{"requestHeaders":{"authorization":"private-key"}},"component_results":[${component}]}'`;
    const result = await grade({ type: 'python', value });
    expect(result).toMatchObject({
      pass: false,
      score: 0,
      reason: expect.stringContaining('finite scores and weights'),
    });
    expect(result.reason).not.toMatch(/private-key|requestHeaders/);
    expect(result.metadata).toBeUndefined();
    expect(result.componentResults).toBeUndefined();
  });

  it('shows the threshold and the original reason when a returned grade falls short', async () => {
    const result = await grade({
      type: 'python',
      threshold: 0.5,
      value: 'if output:\n\treturn {"pass": True, "score": 0.4, "reason": "partial"}',
    });
    expect(result).toMatchObject({
      pass: false,
      score: 0.4,
      reason: 'Python score 0.4 is less than threshold 0.5: partial',
    });
  });

  it('reports an interpreter syntax error on the failed grade', async () => {
    const assertion = { type: 'not-python', value: 'output ==' } as const;
    expect(await grade(assertion)).toMatchObject({
      pass: false,
      score: 0,
      reason: expect.stringContaining('SyntaxError'),
      assertion,
    });
  });

  it.each([
    ['python', "'True'", undefined, true, 1],
    ['python', "'False'", undefined, false, 0],
    ['python', '0', undefined, false, 0],
    ['not-python', "'0.25'", 0.5, true, 0.25],
  ] as const)(
    'grades %s expression %s with threshold %s',
    async (type, value, threshold, pass, score) => {
      const result = await grade({ type, value, threshold });
      expect(result).toMatchObject({
        pass,
        score,
        reason: pass ? 'Assertion passed' : `Python code returned false\n${value}`,
      });
    },
  );

  it('keeps signed decimal scores with exponent notation', async () => {
    expect(await grade({ type: 'python', value: JSON.stringify(' +.75e0 ') })).toMatchObject({
      pass: true,
      score: 0.75,
    });
  });

  it.each(['0x1', '0b1', '0o1'])(
    'rejects radix-prefixed scores under negation: %s',
    async (value) => {
      const result = await grade({ type: 'not-python', value: JSON.stringify(value) });
      expect(result).toMatchObject({ pass: false, score: 0 });
      expect(result.reason).toContain('Numeric scores must be finite decimals.');
    },
  );

  it.each(['0.8oops', '0x1', '0b1', '0o1', 'Infinity', '-Infinity', '', '   '])(
    'rejects a malformed or non-finite Python score: %j',
    async (value) => {
      const result = await grade({ type: 'python', value: JSON.stringify(value), threshold: 0.5 });
      expect(result).toMatchObject({
        pass: false,
        score: 0,
        reason: expect.stringContaining(
          'Python assertion must return a boolean, number, or {pass, score, reason} object',
        ),
      });
    },
  );

  it('renders the expression but reports the original template on failure', async () => {
    const value = 'output != "{{secret}}"';
    const result = await runAssertion({
      assertion: { type: 'python', value },
      test: { vars: { secret: 'private-marker' } },
      providerResponse: { output: 'private-marker' },
    });
    expect(result).toMatchObject({
      pass: false,
      score: 0,
      reason: `Python code returned false\n${value}`,
    });
  });

  it('runs the expression as written in a test with literal vars', async () => {
    const result = await runAssertion({
      assertion: {
        type: 'python',
        value: 'context["vars"]["secret"] == output and "{{secret}}" == "{" + "{secret}}"',
      },
      test: {
        vars: { secret: 'private-marker' },
        metadata: { __promptfoo: { literalVars: ['secret'] } },
      },
      providerResponse: { output: 'private-marker' },
    });
    expect(result).toMatchObject({ pass: true, score: 1 });
  });
});

it.each([
  ['Assertion passed', 'Python code returned true'],
  ['', 'Python code returned true'],
  ['Custom reason', 'Custom reason'],
])('reports inverted passes with reason %j', async (reason, expected) => {
  const result = await grade({
    type: 'not-python',
    value: `{"pass": True, "score": 1, "reason": "${reason}"}`,
  });
  expect(result).toMatchObject({ pass: false, score: 1, reason: expected });
});
