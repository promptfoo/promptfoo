import { describe, expect, it } from 'vitest';
import { runAssertion } from '../../src/assertions/index';
import cliState from '../../src/cliState';
import { setupTempFiles } from '../util/tempFiles';

describe('Ruby assertions', () => {
  const files = setupTempFiles();

  it.each([
    '!output.empty?\n',
    'return true',
    'value = output.strip; return value == "ok"\n',
    'value = output.strip; value == "ok"\n',
  ])('handles a one-line body %s', async (value) => {
    const result = await runAssertion({
      assertion: { type: 'ruby', value },
      test: {},
      providerResponse: { output: 'ok' },
    });
    expect(result.pass).toBe(true);
  });

  it('rejects a partially numeric score', async () => {
    const result = await runAssertion({
      assertion: { type: 'ruby', value: '"0.8 points"' },
      test: {},
      providerResponse: { output: 'trail' },
    });
    expect(result).toMatchObject({
      pass: false,
      score: 0,
      reason: expect.stringContaining('finite decimals'),
    });
  });

  it('reports an interpreter syntax error on the failed grade', async () => {
    const assertion = { type: 'not-ruby', value: 'output ==' } as const;
    const result = await runAssertion({
      assertion,
      test: {},
      providerResponse: { output: 'trail' },
    });
    expect(result).toMatchObject({
      pass: false,
      score: 0,
      reason: expect.stringMatching(/syntax\s?error/i),
      assertion,
    });
  });

  it('converts a legacy metric and nested score in a Ruby hash', async () => {
    const value = `if output == context["vars"]["expected"]
  { pass_: true, score: 0.75, reason: "found", named_scores: { exact: true },
    named_score_weights: { exact: 5 }, namedScoreWeights: { exact: 3 },
    component_results: [{ pass_: false, named_scores: nil, named_score_weights: { exact: 2 } }] }
end`;
    const result = await runAssertion({
      assertion: { type: 'ruby', value },
      test: { vars: { expected: 'trail' } },
      providerResponse: { output: 'trail' },
    });
    expect(result).toMatchObject({
      pass: true,
      score: 0.75,
      reason: 'found',
      namedScores: { exact: 1 },
      namedScoreWeights: { exact: 3 },
      componentResults: [
        { pass: false, score: 0, reason: '', namedScores: null, namedScoreWeights: { exact: 2 } },
      ],
    });
  });

  it('compares a JSON grade to the threshold before inversion', async () => {
    const result = await runAssertion({
      assertion: { type: 'not-ruby', value: 'output', threshold: 0.5 },
      test: {},
      providerResponse: { output: '{"pass":true,"score":0.25,"reason":"partial"}' },
    });
    expect(result).toMatchObject({ pass: true, score: 0.25, reason: 'Assertion passed' });
  });

  it('omits an invalid result from the diagnostic', async () => {
    const result = await runAssertion({
      assertion: {
        type: 'ruby',
        value:
          '{ pass_: true, score: 1, reason: "ok", named_scores: { q: "high" }, metadata: { requestHeaders: output } }',
      },
      test: {},
      providerResponse: { output: 'private-key' },
    });
    expect(result).toMatchObject({
      pass: false,
      score: 0,
      reason: expect.stringContaining('finite scores and weights'),
    });
    expect(result.reason).not.toMatch(/private-key|requestHeaders/);
    expect(result.metadata).toBeUndefined();
  });

  it('inverts the rendered expression and reports the original template on failure', async () => {
    const value = 'output.include?("{{secret}}")';
    const result = await runAssertion({
      assertion: { type: 'not-ruby', value },
      test: { vars: { secret: 'private-marker' } },
      providerResponse: { output: 'private-marker' },
    });
    expect(result).toMatchObject({
      pass: false,
      score: 0,
      reason: `Ruby code returned true\n${value}`,
    });
  });

  it('dispatches a file assertion to a Ruby operator method', async () => {
    files.write(
      'grader.rb',
      `class Validator
  def self./(output, _context)
    { pass_: output == "ok", score: 1, reason: "operator selector" }
  end
end
`,
    );
    await cliState.withBasePath(files.directory, async () => {
      const result = await runAssertion({
        assertion: { type: 'ruby', value: 'file://grader.rb:Validator./' },
        test: {},
        providerResponse: { output: 'ok' },
      });
      expect(result).toMatchObject({ pass: true, score: 1, reason: 'operator selector' });
    });
  });

  it('runs the expression as written in a test with literal vars', async () => {
    const result = await runAssertion({
      assertion: {
        type: 'ruby',
        value: 'context["vars"]["secret"] == output && "{{secret}}" == "{" + "{secret}}"',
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
