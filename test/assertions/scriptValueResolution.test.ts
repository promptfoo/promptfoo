import fs from 'fs';
import path from 'path';

import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest';
import { runAssertion, runAssertions } from '../../src/assertions/index';
import { resolveAssertionFileUrl } from '../../src/assertions/utils';
import cliState from '../../src/cliState';
import { assertionFromString } from '../../src/csv';
import { createMockProvider } from '../factories/provider';
import { createTempDir, removeTempDir } from '../util/utils';

import type { Assertion, VarValue } from '../../src/types/index';

const fixtures = path.resolve(__dirname, '../fixtures/file-script-assertions');
const script = 'file://rubric-generator.cjs';

describe('a file script as the expected value', () => {
  it.each([
    ['group:one/checks.cjs', 'checkOutput'],
    ['C:/fixtures/checks.cjs', 'checkOutput'],
    ['group:one/checks.cjs', 'test:grade'],
    ['group:one/checks.mjs', 'v1.rb:grade'],
    ['group:one/a.py:12:30/checks.cjs', undefined],
    ['group:one/checks.rb', 'MyModule::Nested.check'],
    ['group:one/checks.py', 'Grader.score'],
    ['group:one/checks.cjs:expected.txt', undefined],
  ] as const)('preserves path %s and selector %s', (scriptPath, functionName) => {
    const suffix = functionName ? `:${functionName}` : '';
    expect(resolveAssertionFileUrl(`file://${scriptPath}${suffix}`)).toEqual({
      filePath: path.resolve(cliState.basePath || '', scriptPath),
      functionName,
    });
  });

  it.each([
    ['file://group:one/../checks.mjs:test:grade', '() => false'],
    ['file://checks.mjs:length', '() => false'],
    ['file://checks.mjs:length', '{ length: null }'],
    ['file://checks.mjs:length', '{ length: {} }'],
    ['file://checks.mjs:toString', '() => false'],
    ['file://checks.mjs:toString', '{ toString: {} }'],
    ['javascript:file://checks.mjs:score.json', '() => false'],
    ['javascript:file://checks.mjs:grade/path.js', '() => false'],
    ['file://checks.mjs:caller', '() => false'],
    ['javascript:file://checks.mjs:metrics', '{ metrics: { metrics: () => true } }'],
  ])(
    'selects the right CSV grader when the module also exports a default: %s',
    async (reference, defaultExport) => {
      const directory = createTempDir();
      onTestFinished(() => removeTempDir(directory));
      fs.writeFileSync(
        path.join(directory, 'checks.mjs'),
        `export default ${defaultExport};
       export const check = output => output === 'ok';
       export const metrics = () => false;
       export { check as 'test:grade', check as 'score.json', check as 'grade/path.js', check as length, check as toString, check as caller };`,
      );
      const result = await cliState.withBasePath(directory, () =>
        runAssertion({
          assertion: assertionFromString(reference),
          test: {},
          providerResponse: { output: 'ok' },
        }),
      );
      expect(result.pass).toBe(true);
    },
  );

  function compare(
    type: Assertion['type'],
    reference: VarValue,
    output: string,
    name = 'reference',
  ) {
    return cliState.withBasePath(fixtures, () =>
      runAssertion({
        assertion: { type, value: `${script}:${name}` },
        test: { vars: { reference } },
        providerResponse: { output },
      }),
    );
  }

  it.each([
    ['contains', 0, '0 errors'],
    ['equals', '', ''],
    ['regex', '^item-[a-z]+$', 'item-blue'],
    ['contains-all', ['blue', 'green'], 'green and blue'],
  ] as const)('compares %s against the returned value', async (type, reference, output) => {
    expect((await compare(type, reference, output)).pass).toBe(true);
  });

  it('names the missing reference in the failure reason', async () => {
    const result = await compare('contains', 'mango', 'a peach');
    expect(result).toMatchObject({ pass: false, reason: expect.stringContaining('mango') });
    expect(result.reason).not.toContain('file://');
  });

  it('rejects NaN before an inverse comparison can pass', async () => {
    await expect(compare('not-contains', Number.NaN, '0 errors')).rejects.toThrow(
      '"contains" assertion type must have a string or number value',
    );
  });

  it.each(['Mentions a fruit', { role: 'system', content: 'Mentions a fruit' }])(
    'sends a returned rubric to the grading provider (%j)',
    async (reference) => {
      const provider = createMockProvider({
        response: { output: { pass: true, score: 1, reason: 'ok' } },
      });
      await cliState.withBasePath(fixtures, () =>
        runAssertion({
          assertion: { type: 'llm-rubric', value: `${script}:reference` },
          test: { vars: { reference }, options: { provider } },
          providerResponse: { output: 'mango' },
        }),
      );
      expect(provider.callApi.mock.calls[0][1]?.vars?.rubric).toEqual(reference);
    },
  );

  it('rejects a function as a comparison value', async () => {
    await expect(compare('contains', '', '', 'functionValue')).rejects.toThrow(
      'Script for "contains" assertion returned a function',
    );
  });

  it('rejects a boolean verdict as a comparison value', async () => {
    await expect(compare('contains', false, '')).rejects.toThrow(
      'Script for "contains" assertion returned a boolean',
    );
  });

  it('rejects a grade as a rubric', async () => {
    await expect(compare('llm-rubric', { pass: true, score: 1, reason: 'ok' }, '')).rejects.toThrow(
      'Script for "llm-rubric" assertion returned a GradingResult',
    );
  });
});

describe.each([
  {
    language: 'Python',
    type: 'not-python',
    file: 'grade answer.py',
    method: 'zero',
    source: `def get_assert(output, context):
    with open(__file__ + '.calls', 'a') as calls:
        calls.write('graded')
    return {"pass_": True, "score": 0.75, "reason": output, "metadata": context}

def zero(output, context):
    if not output or output == 'missing':
        raise ValueError('missing citation')
    return 0
`,
  },
  {
    language: 'Ruby',
    type: 'not-ruby',
    file: 'grade answer.rb',
    method: 'MyModule::Nested.check',
    source: `def get_assert(output, context)
  File.write(__FILE__ + '.calls', 'graded', mode: 'a')
  { pass_: true, score: 0.75, reason: output, metadata: context }
end

module MyModule
  class Nested
    def self.check(output, context)
      raise 'missing citation' if output.empty? || output == 'missing'
      0
    end
  end
end
`,
  },
] as const)(
  'external $language graders',
  { timeout: 15000 },
  ({ language, type, file, method, source }) => {
    let directory: string;
    const reference = `file://${file}`;
    const named: Assertion = { type, value: `${reference}:${method}`, threshold: 0 };
    const test = { vars: { topic: 'birds' } };
    const prompt = 'Describe "migration"';
    const metadata = { citations: 2 };
    const logProbs = [-0.7, -0.2];

    function grade(assertion: Assertion, output: string) {
      return cliState.withBasePath(directory, () =>
        runAssertion({
          assertion,
          test,
          prompt,
          provider: createMockProvider({ label: 'target' }),
          providerResponse: { output, metadata, logProbs },
        }),
      );
    }
    beforeAll(() => {
      directory = createTempDir();
      fs.writeFileSync(path.join(directory, file), source);
    });
    afterAll(() => removeTempDir(directory));

    it.each([
      { weight: 0, pass: true, score: 1 },
      { weight: undefined, pass: false, score: 0.5 },
    ])('scores a failed file grader with weight $weight', async ({ weight, pass, score }) => {
      const result = await cliState.withBasePath(directory, () =>
        runAssertions({
          test: {
            assert: [
              { type: 'contains', value: 'missing' },
              {
                type: type === 'not-python' ? 'python' : 'ruby',
                value: named.value,
                weight,
                metric: 'Script',
              },
            ],
          },
          providerResponse: { output: 'missing' },
        }),
      );
      expect(result).toMatchObject({
        pass,
        score,
        namedScores: { Script: 0 },
        componentResults: [
          { pass: true, score: 1 },
          { pass, score: 0, reason: expect.stringContaining('missing citation') },
        ],
      });
    });

    it('reports a script exception when its sibling provider has circular state', async () => {
      const client: Record<string, unknown> = {};
      client.self = client;
      const provider = { ...createMockProvider(), client };
      const result = await cliState.withBasePath(directory, () =>
        runAssertion({
          assertion: named,
          test: { assert: [{ type: 'llm-rubric', value: 'check', provider }] },
          providerResponse: { output: '' },
        }),
      );
      expect(result).toMatchObject({
        pass: false,
        score: 0,
        reason: expect.stringContaining('missing citation'),
      });
    });

    it('calls get_assert once with the caller’s context and preserves its reason on inversion', async () => {
      const output = 'A "quote" and a \'reply\'\n\ton another line';
      const config = { minLength: 3 };
      expect(await grade({ type, value: reference, config }, output)).toMatchObject({
        pass: false,
        score: 0.75,
        reason: output,
        metadata: {
          prompt,
          test,
          vars: test.vars,
          config,
          provider: { label: 'target' },
          providerResponse: { output, metadata, logProbs },
          logProbs,
          metadata,
        },
      });
      expect(fs.readFileSync(path.join(directory, `${file}.calls`), 'utf8')).toBe('graded');
    });

    it('inverts the named method’s zero at threshold zero', async () => {
      expect(await grade(named, 'a trail')).toMatchObject({
        pass: false,
        score: 0,
        reason: `${language} code returned true\n${named.value}`,
        assertion: named,
      });
    });

    it('keeps the named method’s exception as a failed grade even when inverted', async () => {
      expect(await grade(named, '')).toMatchObject({
        pass: false,
        score: 0,
        reason: expect.stringContaining('missing citation'),
        assertion: named,
      });
    });
  },
);

describe('external JavaScript graders', () => {
  const file = 'file://node_modules/grader/index.js';
  const pkg = 'package:grader';
  let basePath: string;

  beforeAll(() => {
    basePath = createTempDir();
    fs.writeFileSync(
      path.join(basePath, 'changing.cjs'),
      'module.exports = ' + changingScore.toString(),
    );
    const installed = path.join(basePath, 'node_modules', 'grader');
    fs.mkdirSync(installed, { recursive: true });
    fs.copyFileSync(path.join(fixtures, 'rubric-generator.cjs'), path.join(installed, 'index.js'));
  });

  afterAll(() => removeTempDir(basePath));

  it.each([file, `${pkg}:inspect`])('awaits %s with the caller’s context', async (value) => {
    const provider = createMockProvider();
    const providerResponse = { output: 'missed a citation', metadata: { citations: 0 } };
    const test = { vars: { source: 'book' } };
    const config = { minimum: 2 };
    const result = await cliState.withBasePath(basePath, () =>
      runAssertion({
        assertion: { type: 'not-javascript', value, config },
        test,
        provider,
        prompt: 'Quote a source',
        providerResponse,
      }),
    );
    expect(result).toMatchObject({
      pass: true,
      score: 0.75,
      reason: 'missed a citation',
      metadata: {
        prompt: 'Quote a source',
        provider,
        providerResponse,
        test,
        vars: test.vars,
        config,
      },
    });
  });

  it.each([`${file}:metrics`, `${pkg}:reference`])(
    'inverts a zero at threshold zero from %s',
    async (value) => {
      const assertion: Assertion = { type: 'not-javascript', value, threshold: 0 };
      const result = await cliState.withBasePath(basePath, () =>
        runAssertion({
          assertion,
          test: { vars: { reference: 0 } },
          providerResponse: { output: 'value' },
        }),
      );
      expect(result).toMatchObject({
        pass: false,
        score: 0,
        reason: `Custom function returned true\n${value}`,
        assertion,
      });
    },
  );

  function changingScore(output: string) {
    let reads = 0;
    return {
      pass: true,
      get score() {
        return ++reads === 1 ? 1 : Number(output);
      },
      reason: 'private-marker',
    };
  }

  it.each([
    ['callable', changingScore],
    ['inline', 'return (' + changingScore.toString() + ')(output)'],
    ['file', 'file://changing.cjs'],
  ] as const)(
    'rejects the %s grade when its recorded score becomes nonfinite',
    async (_, value) => {
      for (const output of ['NaN', 'Infinity']) {
        const result = await cliState.withBasePath(basePath, () =>
          runAssertion({
            assertion: { type: 'javascript', value },
            test: {},
            providerResponse: { output },
          }),
        );
        expect(result).toMatchObject({
          pass: false,
          score: 0,
          reason: expect.stringContaining('object with a finite score'),
        });
        expect(result.reason).not.toContain('private-marker');
        if (typeof value === 'string') {
          expect(result.assertion?.value).toBe(value);
        }
      }
    },
  );

  it('rejects an invalid metric returned by a file grader', async () => {
    const reference = { pass: true, score: 1, reason: '', namedScores: { quality: Infinity } };
    const result = await cliState.withBasePath(fixtures, () =>
      runAssertion({
        assertion: { type: 'javascript', value: `${script}:reference` },
        test: { vars: { reference } },
        providerResponse: { output: '' },
      }),
    );
    expect(result).toMatchObject({
      pass: false,
      score: 0,
      reason: expect.stringContaining('finite'),
    });
    expect(result.namedScores).toBeUndefined();
  });

  describe.each([file, pkg])('errors from %s', (source) => {
    it.each([
      ['reject', undefined, false],
      ['fail', 0, true],
    ] as const)(
      'keeps the sibling grade on %s with weight %s (#11917)',
      async (method, weight, pass) => {
        const result = await cliState.withBasePath(basePath, () =>
          runAssertions({
            test: {
              assert: [
                { type: 'contains', value: 'hello' },
                { type: 'javascript', value: `${source}:${method}`, weight },
              ],
            },
            providerResponse: { output: 'hello world' },
          }),
        );
        expect(result).toMatchObject({
          pass,
          componentResults: [
            { pass: true, score: 1 },
            { pass, score: 0, reason: 'Custom function threw error: boom' },
          ],
        });
      },
    );

    it('rejects a non-callable export as a configuration error', async () => {
      await expect(
        cliState.withBasePath(basePath, () =>
          runAssertion({
            assertion: { type: 'javascript', value: `${source}:constant` },
            test: {},
            providerResponse: { output: '' },
          }),
        ),
      ).rejects.toThrow(/must (export|be) a function/);
    });
  });
});
