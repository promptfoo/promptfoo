import fs from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleEquals } from '../../src/assertions/equals';
import { runAssertion } from '../../src/assertions/index';
import cliState from '../../src/cliState';
import { withFetchRetryContext } from '../../src/util/fetch/retryContext';
import { createMockProvider } from '../factories/provider';
import { mockHttp } from '../providers/mockHttp';
import { createTempDir, removeTempDir } from '../util/utils';

import type { Assertion, AssertionValue, ProviderResponse } from '../../src/types/index';

function grade(assertion: Assertion, output: ProviderResponse['output']) {
  return runAssertion({ assertion, test: {}, providerResponse: { output } });
}

describe('runAssertion', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('text matching', () => {
    const colors = ['red', 'blue'];
    it.each([
      ['equals', '["red","blue"]', colors],
      ['not-equals', { foo: 'bar' }, 'hello world'],
      ['not-equals', 'plain', 'plain text'],
      ['not-contains', 'red', 'dark RED'],
      ['icontains', 'rEd', 'dark RED'],
      ['contains-any', colors, 'dark blue'],
      ['icontains-any', colors, 'dark BLUE'],
      ['contains-all', colors, 'red and blue'],
      ['icontains-all', colors, 'RED blue'],
      ['regex', '\\d+', 'item 12'],
      ['not-regex', '\\d+', 'item'],
      ['starts-with', 'red', 'red flag'],
    ] as const)('%s %j accepts %j', async (type, value, output) => {
      expect((await grade({ type, value }, output)).pass).toBe(true);
    });

    it.each([
      ['equals', { foo: 'bar' }, 'hello world', '{"foo":"bar"}'],
      ['not-equals', 'red', 'red', 'not equal "red"'],
      ['not-contains', 'red', 'dark red', 'not contain "red"'],
      ['not-icontains', 'red', 'dark RED', 'not contain "red"'],
      ['contains-any', colors, 'dark BLUE', 'one of "red, blue"'],
      ['contains-all', colors, 'red BLUE', 'Missing: [blue]'],
      ['icontains-all', colors, 'RED', 'Missing: [blue]'],
      ['regex', '\\d+', 'item', 'to match regex "\\d+"'],
      ['not-regex', '\\d+', 'item 12', 'not match regex "\\d+"'],
      ['starts-with', 'red', 'dark red', 'to start with "red"'],
    ] as const)('%s %j explains rejection of %j', async (type, value, output, reason) => {
      await expect(grade({ type, value }, output)).resolves.toMatchObject({
        pass: false,
        reason: expect.stringContaining(reason),
      });
    });

    it('compares object outputs structurally and reports differing values', async () => {
      const assertion = { type: 'equals', value: { a: 1, b: 2 } } as const;
      await expect(grade(assertion, { b: 2, a: 1 })).resolves.toMatchObject({ pass: true });
      await expect(grade(assertion, { b: 3, a: 1 })).resolves.toMatchObject({
        pass: false,
        reason: expect.stringContaining('"b":3'),
      });
    });
  });

  describe('JSON equality comparisons', () => {
    it('records the exact rendered pair with canonical keys and signed zero', async () => {
      const result = await handleEquals({
        assertion: { type: 'equals', value: 'file://expected.json' },
        renderedValue: { z: -0, a: 'expected' },
        outputString: '{"z":0,"a":"actual"}',
        inverse: false,
      });
      expect(result.pass).toBe(false);
      expect(result.metadata?.jsonComparison).toEqual({
        expected: '{\n  "a": "expected",\n  "z": -0\n}',
        actual: '{\n  "a": "actual",\n  "z": 0\n}',
      });
      const saved = JSON.parse(JSON.stringify(result));
      expect(Object.is(JSON.parse(saved.metadata.jsonComparison.expected).z, -0)).toBe(true);
    });

    it.each([
      { expected: { a: 1 }, actual: '{"a":1}', inverse: false },
      { expected: { a: 1 }, actual: '{"a":1}', inverse: true },
      { expected: { a: 1 }, actual: 'not JSON', inverse: false },
      { expected: { a: 'x'.repeat(20_001) }, actual: '{}', inverse: false },
      { expected: { a: Infinity }, actual: '{}', inverse: false },
      { expected: Object.assign(Object.create(null), { a: 1 }), actual: '{"a":1}', inverse: false },
      { expected: { [Symbol('only difference')]: 1 }, actual: '{}', inverse: false },
      { expected: Array.from({ length: 600 }, (_, i) => i), actual: '[]', inverse: false },
      {
        expected: Array.from({ length: 30 }).reduce<unknown>((value) => ({ value }), 1),
        actual: '{}',
        inverse: false,
      },
    ])(
      'omits comparison metadata outside bounded failed positive equality: %#',
      async ({ expected, actual, inverse }) => {
        const result = await handleEquals({
          assertion: { type: inverse ? 'not-equals' : 'equals' },
          renderedValue: expected as AssertionValue,
          outputString: actual,
          inverse,
        });
        expect(result.metadata?.jsonComparison).toBeUndefined();
      },
    );

    it('skips comparison metadata for zero-weight equality failures', async () => {
      const result = await runAssertion({
        assertion: { type: 'equals', value: { a: 1 }, weight: 0 },
        test: {},
        providerResponse: { output: '{}' },
      });
      expect(result.pass).toBe(true);
      expect(result.metadata?.jsonComparison).toBeUndefined();
    });

    it('records transformed output without rendering literal object fields', async () => {
      const assertion: Assertion = {
        type: 'equals',
        value: { name: '{{ name }}', path: 'file://literal' },
        transform: 'JSON.parse(output).record',
      };
      const result = await runAssertion({
        prompt: 'Hello',
        provider: createMockProvider(),
        assertion,
        test: { vars: { name: 'Resolved name' } },
        providerResponse: {
          output: '{"record":{"name":"Actual name","path":"file://literal"},"ignored":true}',
        },
      });
      expect(result.pass).toBe(false);
      expect(JSON.parse(result.metadata!.jsonComparison!.expected)).toEqual(assertion.value);
      expect(JSON.parse(result.metadata!.jsonComparison!.actual)).toEqual({
        name: 'Actual name',
        path: 'file://literal',
      });
      expect(result.metadata?.renderedAssertionValue).toBeUndefined();
    });
  });

  describe('provider measurements', () => {
    function measure(
      assertion: Assertion,
      {
        latencyMs,
        ...response
      }: Pick<ProviderResponse, 'cost' | 'logProbs'> & { latencyMs?: number },
    ) {
      return runAssertion({
        assertion,
        latencyMs,
        providerResponse: { output: 'text', ...response },
        test: {},
      });
    }

    it.each([
      ['latency', 0, { latencyMs: 0 }],
      ['latency', 1000, { latencyMs: 500 }],
      ['not-latency', 1000, { latencyMs: 1500 }],
      ['cost', 0, { cost: 0 }],
      ['cost', 0.01, { cost: 0.005 }],
      ['not-cost', 0.01, { cost: 0.02 }],
    ] as const)('%s threshold %s accepts %j', async (type, threshold, sample) => {
      expect(await measure({ type, threshold }, sample)).toMatchObject({ pass: true, score: 1 });
    });

    const atCutoff = { logProbs: [-Math.log(5)] };
    const certain = { logProbs: [0, 0] };
    it.each([
      ['latency', 0, { latencyMs: 1 }, 'Latency 1ms is greater than threshold 0ms'],
      [
        'not-latency',
        1000,
        { latencyMs: 500 },
        'Latency 500ms is less than or equal to threshold 1000ms',
      ],
      ['not-cost', 0.01, { cost: 0.005 }, 'Cost 0.0050 is less than or equal to threshold 0.01'],
      ['not-perplexity', 5, certain, 'Perplexity 1.00 is less than or equal to threshold 5'],
      [
        'not-latency',
        1000,
        { latencyMs: 1000 },
        'Latency 1000ms is less than or equal to threshold 1000ms',
      ],
      ['cost', 0, { cost: 0.002 }, 'Cost 0.0020 is greater than threshold 0'],
      ['not-cost', 0.01, { cost: 0.01 }, 'Cost 0.010 is less than or equal to threshold 0.01'],
      ['not-perplexity', 5, atCutoff, 'Perplexity 5.00 is less than or equal to threshold 5'],
    ] as const)('%s threshold %s rejects %j', async (type, threshold, sample, reason) => {
      expect(await measure({ type, threshold }, sample)).toMatchObject({
        pass: false,
        score: 0,
        reason,
      });
    });

    it.each([
      ['latency', 'cached results'],
      ['cost', 'do not return cost'],
      ['perplexity', 'do not return logProbs'],
      ['perplexity-score', 'do not return logProbs'],
    ] as const)('%s rejects a missing measurement', async (type, message) => {
      await expect(grade({ type, threshold: 1 }, 'text')).rejects.toThrow(message);
    });

    it.each([NaN, Infinity, -Infinity, -1])('rejects invalid threshold cost %s', async (cost) => {
      for (const type of ['cost', 'not-cost'] as const) {
        await expect(measure({ type, threshold: 1 }, { cost })).rejects.toThrow(
          'finite, non-negative provider cost',
        );
      }
    });

    const measurement = { type: 'cost', metric: 'inference_cost', weight: 0 } as const;
    it.each([0, 2])('records a raw cost of %s without a threshold', async (cost) => {
      expect(await measure(measurement, { cost })).toMatchObject({
        pass: true,
        score: cost,
        assertion: measurement,
      });
    });

    it.each([undefined, NaN, Infinity, -1])(
      'rejects an invalid cost measurement %s',
      async (cost) => {
        await expect(measure(measurement, { cost })).rejects.toThrow(
          'finite, non-negative provider cost',
        );
      },
    );

    it.each([
      { type: 'latency' },
      { type: 'cost' },
      { type: 'cost', weight: 0 },
      { ...measurement, weight: 1 },
      { ...measurement, type: 'not-cost' },
    ] as const)('requires a threshold for %j', async (assertion) => {
      await expect(measure(assertion, { cost: 0.005, latencyMs: 100 })).rejects.toThrow(
        'must have a threshold',
      );
    });

    // Mean log probability -ln(3) gives perplexity 3 and normalized score 0.25.
    it.each([
      ['perplexity', undefined, true, 1],
      ['perplexity', 0, false, 0],
      ['perplexity', 3, true, 1],
      ['not-perplexity', 2, true, 1],
      ['perplexity-score', undefined, true, 0.25],
      ['perplexity-score', 0.25, true, 0.25],
      ['not-perplexity-score', 0, false, 0.75],
      ['not-perplexity-score', 0.25, false, 0.75],
    ] as const)('%s with threshold %s', async (type, threshold, pass, score) => {
      const result = await measure({ type, threshold }, { logProbs: [0, -Math.log(9)] });
      expect(result.pass).toBe(pass);
      expect(result.score).toBeCloseTo(score, 6);
    });

    it('inverts the normalized score of a low-probability token', async () => {
      const sample = { logProbs: [-2] };
      expect(await measure({ type: 'perplexity-score', threshold: 0.5 }, sample)).toMatchObject({
        pass: false,
        score: expect.closeTo(0.1192, 4),
        reason: expect.stringContaining('less than threshold 0.5'),
      });
      expect(await measure({ type: 'not-perplexity-score', threshold: 0.5 }, sample)).toMatchObject(
        {
          pass: true,
          score: expect.closeTo(0.8808, 4),
        },
      );
    });
  });

  describe('similarity scoring', () => {
    it('reports the raw ROUGE-N comparison alongside the inverted score', async () => {
      const assertion = { type: 'not-rouge-n', value: 'red blue', threshold: 0.6 } as const;
      // One matching token out of two in the reference and six in the output.
      await expect(grade(assertion, 'red green orange pink black white')).resolves.toMatchObject({
        pass: true,
        score: 0.75,
        reason: 'ROUGE-N score 0.25 is less than threshold 0.6',
      });
      await expect(grade(assertion, 'red blue')).resolves.toMatchObject({
        pass: false,
        score: 0,
        reason: 'ROUGE-N score 1.00 is greater than or equal to threshold 0.6',
      });
    });

    it('distinguishes ROUGE-L and ROUGE-S for reordered sentences', async () => {
      const value = 'the cat sat. a dog ran.';
      const output = 'a dog ran. the cat sat.';
      await expect(grade({ type: 'rouge-l', value }, output)).resolves.toMatchObject({
        pass: true,
        score: 1,
      });
      const skip = await grade({ type: 'not-rouge-s', value }, output);
      expect(skip.pass).toBe(true);
      expect(skip.score).toBeCloseTo(15 / 28, 6);
    });
  });

  describe('javascript', () => {
    it('uses the assertion config even with an invalid index into test.assert', async () => {
      const assertion = {
        type: 'javascript',
        value: 'output.length <= context.config.maxSize',
        config: { maxSize: 3 },
      } as const;
      const result = await runAssertion({
        assertion,
        assertIndex: 45,
        test: { assert: [{ ...assertion, config: { maxSize: 1 } }] },
        providerResponse: { output: 'abc' },
      });
      expect(result).toMatchObject({ pass: true, score: 1 });
      await expect(grade(assertion, 'abcd')).resolves.toMatchObject({
        pass: false,
        score: 0,
        reason: expect.stringContaining(assertion.value),
      });
    });

    it('preserves a raw numeric score when applying a threshold', async () => {
      const assertion = { type: 'javascript', value: 'output.length', threshold: 3 } as const;
      await expect(grade(assertion, 'abcd')).resolves.toMatchObject({ pass: true, score: 4 });
      await expect(grade(assertion, 'ab')).resolves.toMatchObject({ pass: false, score: 2 });
    });
  });

  describe('webhook', () => {
    const send = mockHttp('WEBHOOK_');
    const url = 'https://example.com/webhook';

    it('posts the output and grading context to the configured URL', async () => {
      send.mockResolvedValueOnce(Response.json({ pass: true }));
      const result = await runAssertion({
        assertion: { type: 'webhook', value: url },
        prompt: 'Greet the user',
        test: { vars: { name: 'Sam' } },
        providerResponse: { output: 'Hello, Sam!' },
      });
      const [request] = send.mock.calls[0];
      expect(request.url).toBe(url);
      expect(request.method).toBe('POST');
      expect(request.headers.get('content-type')).toBe('application/json');
      expect(await request.json()).toEqual({
        output: 'Hello, Sam!',
        context: { prompt: 'Greet the user', vars: { name: 'Sam' } },
      });
      expect(result).toMatchObject({ pass: true, score: 1 });
    });

    const check = (type: 'webhook' | 'not-webhook', json: string, status = 200) => {
      send.mockResolvedValueOnce(new Response(json, { status }));
      return withFetchRetryContext(0, () => grade({ type, value: url }, 'answer'));
    };

    it.each([
      ['webhook', '{"pass":false}', false, 0, 'Webhook returned false'],
      ['webhook', '{"pass":true,"score":0}', true, 0, 'Assertion passed'],
      ['webhook', '{"pass":false,"score":0.25,"reason":"partial"}', false, 0.25, 'partial'],
      ['not-webhook', '{"pass":false}', true, 1, 'Assertion passed'],
      ['not-webhook', '{"pass":false,"score":0.25,"reason":"partial"}', true, 0.75, 'partial'],
      ['not-webhook', '{"pass":true,"score":0.25,"reason":"partial"}', false, 0.75, 'partial'],
      ['not-webhook', '{"pass":true,"score":1}', false, 0, 'Webhook returned true'],
    ] as const)('%s grades %s', async (type, json, pass, score, reason) => {
      await expect(check(type, json)).resolves.toMatchObject({ pass, score, reason });
    });

    it.each([
      ['webhook', '{"pass":"false"}'],
      ['webhook', '{"pass":"true"}'],
      ['webhook', '{"pass":1}'],
      ['not-webhook', '{"pass":0}'],
      ['not-webhook', '{"pass":null}'],
      ['not-webhook', '{"error":"Grader unavailable"}'],
      ['not-webhook', 'null'],
      ['not-webhook', '[]'],
      ['webhook', 'true'],
    ] as const)('%s rejects %s without a boolean pass', async (type, json) => {
      await expect(check(type, json)).resolves.toMatchObject({
        pass: false,
        score: 0,
        reason: expect.stringContaining('boolean "pass" property'),
      });
    });

    it.each([
      ['webhook', 'null'],
      ['webhook', '"0.5"'],
      ['not-webhook', 'false'],
      ['webhook', '-0.1'],
      ['not-webhook', '1.1'],
      ['not-webhook', '1e400'],
    ] as const)('%s rejects invalid score %s', async (type, score) => {
      const pass = type === 'webhook';
      await expect(check(type, `{"pass":${pass},"score":${score}}`)).resolves.toMatchObject({
        pass: false,
        score: 0,
        reason: expect.stringContaining('"score" must be a finite number between 0 and 1'),
      });
    });

    it('fails on an HTTP error even if the payload gives a passing grade', async () => {
      await expect(check('webhook', '{"pass":true}', 500)).resolves.toMatchObject({
        pass: false,
        reason: expect.stringContaining('status: 500'),
      });
    });
  });

  describe('file references', () => {
    let directory: string;

    beforeEach(() => {
      directory = createTempDir();
    });
    afterEach(() => {
      removeTempDir(directory);
    });

    it('binds a named CommonJS grader method and diagnoses a missing named export', async () => {
      const filename = path.join(directory, 'check.cjs');
      fs.writeFileSync(
        filename,
        "exports.grade = { expected: 'hello', default(output) { return output === this.expected; } };",
      );
      await cliState.withBasePath(directory, async () => {
        const assertion = { type: 'javascript', value: 'file://check.cjs:grade' } as const;
        expect((await grade(assertion, 'hello')).pass).toBe(true);
        expect((await grade(assertion, 'goodbye')).pass).toBe(false);
        await expect(
          grade({ ...assertion, value: 'file://check.cjs:missing' }, 'hello'),
        ).rejects.toThrow(
          'Assertion malformed: ' + filename + ' must export a function named "missing"',
        );
      });
    });

    it.each([
      ['g-eval', false],
      ['g-eval', true],
      ['not-g-eval', false],
      ['not-g-eval', true],
      ['pi', false],
    ] as const)('renders file criteria for %s (array=%s)', async (type, array) => {
      const matchers = await import('../../src/matchers/llmGrading');
      const spy = vi
        .spyOn(matchers, type === 'pi' ? 'matchesPiScore' : 'matchesGEval')
        .mockResolvedValue({ pass: true, score: 1, reason: 'ok' });
      const file = path.join(directory, 'criteria.txt');
      fs.writeFileSync(file, 'Judge {{topic}}');
      const value = 'file://' + file;
      await runAssertion({
        prompt: 'Question',
        provider: createMockProvider(),
        assertion: { type, value: array ? [value] : value },
        test: { vars: { topic: 'capybaras' } },
        providerResponse: { output: 'candidate' },
      });
      expect(spy.mock.calls[0][0]).toBe('Judge capybaras');
    });

    it('renders a file-backed rubric for the grader but keeps literal comparisons unchanged', async () => {
      const value = 'file://criteria.txt';
      fs.writeFileSync(path.join(directory, 'criteria.txt'), 'Judge {{topic}}');
      await cliState.withBasePath(directory, async () => {
        const provider = createMockProvider({
          response: { output: JSON.stringify({ pass: true, score: 1, reason: 'ok' }) },
        });
        const context = {
          test: { vars: { topic: 'capybaras' } },
          providerResponse: { output: 'Judge {{topic}}' },
        };
        const grade = await runAssertion({
          ...context,
          assertion: { type: 'llm-rubric', value, provider },
        });
        expect(provider.callApi.mock.calls[0][0]).toContain('Judge capybaras');
        expect(grade.metadata?.renderedAssertionValue).toBe('Judge capybaras');
        for (const assertion of [
          { type: 'equals', value },
          { type: 'contains-any', value: [value] },
        ] as Assertion[]) {
          expect((await runAssertion({ ...context, assertion })).pass).toBe(true);
        }
      });
    });

    it('resolves relative text files alongside literal alternatives', async () => {
      fs.writeFileSync(path.join(directory, 'expected.txt'), 'answer from file\n');
      const value = 'file://expected.txt';
      await cliState.withBasePath(directory, async () => {
        expect((await grade({ type: 'equals', value }, 'answer from file')).pass).toBe(true);
        const assertion: Assertion = { type: 'contains-any', value: ['literal', value] };
        expect((await grade(assertion, 'answer from file')).pass).toBe(true);
        expect((await grade(assertion, 'literal')).pass).toBe(true);
      });
    });

    it.each([
      ['expected.json', '{"a": 1, "b": 2}'],
      ['expected.yaml', 'a: 1\nb: 2'],
      ['expected.yml', 'a: 1\nb: 2'],
    ])(
      'parses an absolute reference to %s without a configured base path',
      async (filename, content) => {
        const filePath = path.join(directory, filename);
        fs.writeFileSync(filePath, content);
        const assertion = { type: 'equals', value: `file://${filePath}` } as const;
        await cliState.withBasePath(undefined, async () => {
          expect((await grade(assertion, '{"b":2,"a":1}')).pass).toBe(true);
          expect((await grade(assertion, '{"b":2,"a":9}')).pass).toBe(false);
        });
      },
    );

    it('rejects unsupported file types', async () => {
      fs.writeFileSync(path.join(directory, 'answer.unsupported'), 'answer');
      await cliState.withBasePath(directory, async () => {
        await expect(
          grade({ type: 'equals', value: 'file://answer.unsupported' }, 'answer'),
        ).rejects.toThrow('Unsupported file type');
      });
    });

    it.each(['is-json', 'contains-json'] as const)('%s uses the external schema', async (type) => {
      fs.writeFileSync(
        path.join(directory, 'schema.json'),
        '{"type":"object","required":["price"]}',
      );
      const assertion = { type, value: 'file://schema.json' };
      await cliState.withBasePath(directory, async () => {
        expect((await grade(assertion, '{"price":1}')).pass).toBe(true);
        await expect(grade(assertion, '{}')).resolves.toMatchObject({
          pass: false,
          reason: expect.stringContaining('price'),
        });
      });
    });
  });

  describe('context grading', () => {
    const context = 'Paris is the capital of France.';
    const vars = { query: 'What is the capital of France?', context };

    it('grades relevance using the resolved context and retains it in metadata', async () => {
      const provider = createMockProvider({ response: { output: context } });
      const result = await runAssertion({
        assertion: { type: 'context-relevance', provider },
        test: { vars: { ...vars, context: 'file://docs/france.md' } },
        vars,
        providerResponse: { output: 'Paris' },
      });
      expect(result).toMatchObject({ pass: true, score: 1, metadata: { context } });
      expect(provider.callApi.mock.calls[0]?.[0]).toContain(context);
    });

    it('grades faithfulness using the test context', async () => {
      const provider = createMockProvider();
      provider.callApi
        .mockResolvedValueOnce({ output: 'The capital is Paris.' })
        .mockResolvedValueOnce({ output: 'Verdict: yes' });
      const result = await runAssertion({
        assertion: { type: 'context-faithfulness', provider },
        test: { vars },
        providerResponse: { output: 'Paris' },
      });
      expect(result).toMatchObject({ pass: true, score: 1, metadata: { context } });
      expect(provider.callApi.mock.calls[1]?.[0]).toContain(context);
    });

    it.each(['context-relevance', 'context-faithfulness'] as const)(
      '%s rejects a query without context',
      async (type) => {
        await expect(
          runAssertion({
            assertion: { type, provider: createMockProvider() },
            test: { vars: { query: vars.query } },
            providerResponse: { output: 'Paris' },
          }),
        ).rejects.toThrow('Context is required');
      },
    );

    it('rejects object output for faithfulness grading', async () => {
      await expect(
        runAssertion({
          assertion: { type: 'context-faithfulness' },
          test: { vars },
          providerResponse: { output: { city: 'Paris' } },
        }),
      ).rejects.toThrow('requires string output');
    });
  });

  describe('transforms', () => {
    it('passes the prompt, variables and provider metadata to a string transform', async () => {
      const result = await runAssertion({
        assertion: {
          type: 'equals',
          value: 'query Paris 42',
          transform: '[context.prompt.label, context.vars.city, context.metadata.doc.id].join(" ")',
        },
        prompt: 'query',
        test: { vars: { city: 'Paris' } },
        providerResponse: { output: 'raw', metadata: { doc: { id: 42 } } },
      });
      expect(result.pass).toBe(true);
    });

    it.each([
      [undefined, 'absent'],
      [{}, '{}'],
    ] as const)('passes through metadata %j', async (metadata, value) => {
      const result = await runAssertion({
        assertion: {
          type: 'equals',
          value,
          transform: 'JSON.stringify(context.metadata) ?? "absent"',
        },
        test: {},
        providerResponse: { output: 'raw', metadata },
      });
      expect(result.pass).toBe(true);
    });

    it('awaits an inline transform using the output and provider metadata', async () => {
      const result = await runAssertion({
        assertion: {
          type: 'equals',
          value: 'raw doc',
          transform: async (output, context) => `${output} ${context.metadata?.source}`,
        },
        test: {},
        providerResponse: { output: 'raw', metadata: { source: 'doc' } },
      });
      expect(result.pass).toBe(true);
    });

    it.each([
      [
        'synchronous',
        () => {
          throw new Error('transform failed');
        },
      ],
      ['asynchronous', () => Promise.reject(new Error('transform failed'))],
    ] as const)('propagates %s transform errors', async (_kind, transform) => {
      await expect(grade({ type: 'equals', value: 'raw', transform }, 'raw')).rejects.toThrow(
        'transform failed',
      );
    });
  });

  describe('rendered values', () => {
    it('omits rendered metadata for a literal value', async () => {
      const result = await grade({ type: 'contains', value: 'static' }, 'static');
      expect(result.metadata?.renderedAssertionValue).toBeUndefined();
    });

    it('keeps the template and merges its rendered value into a failed script result', async () => {
      const value = '({ pass: false, score: 0, reason: "{{reason}}", metadata: { item: 3 } })';
      const result = await runAssertion({
        assertion: { type: 'javascript', value },
        test: { vars: { reason: 'missing' } },
        providerResponse: { output: 'answer' },
      });
      expect(result).toMatchObject({
        pass: false,
        reason: 'missing',
        assertion: { value },
        metadata: {
          item: 3,
          renderedAssertionValue:
            '({ pass: false, score: 0, reason: "missing", metadata: { item: 3 } })',
        },
      });
    });

    it('runs a script value as written in a test with literal vars and still renders other values', async () => {
      const test = {
        vars: { input: 'answer' },
        metadata: { __promptfoo: { literalVars: ['input'] } },
      };
      const script = await runAssertion({
        assertion: {
          type: 'javascript',
          value: 'context.vars.input === output && "{{input}}" === "{" + "{input}}"',
        },
        test,
        providerResponse: { output: 'answer' },
      });
      expect(script.pass).toBe(true);
      expect(script.metadata?.renderedAssertionValue).toBeUndefined();
      const text = await runAssertion({
        assertion: { type: 'equals', value: '{{input}}' },
        test,
        providerResponse: { output: 'answer' },
      });
      expect(text).toMatchObject({ pass: true, metadata: { renderedAssertionValue: 'answer' } });
    });

    // Regression for #7861.
    it('sends the rendered rubric to the assertion-specific grader', async () => {
      const provider = createMockProvider({
        id: 'assertion-grader',
        response: { output: JSON.stringify({ pass: true, score: 1, reason: 'graded' }) },
      });
      const fallback = createMockProvider({
        id: 'test-grader',
        response: { error: 'wrong grader' },
      });
      const value = 'Does the output reference {{myVar}}?';
      const result = await runAssertion({
        assertion: { type: 'llm-rubric', value, provider },
        provider: createMockProvider({ id: 'target', response: { error: 'wrong grader' } }),
        test: { vars: { myVar: 'hello world' }, options: { provider: fallback } },
        providerResponse: { output: 'static model output' },
      });
      const renderedValue = 'Does the output reference hello world?';
      expect(result).toMatchObject({
        pass: true,
        reason: 'graded',
        assertion: { value },
        metadata: { renderedAssertionValue: renderedValue },
      });
      expect(provider.callApi.mock.calls[0]?.[0]).toContain(renderedValue);
      expect(provider.callApi.mock.calls[0]?.[0]).not.toContain('{{myVar}}');
    });

    it('should pass and store the rendered value for a complex contains template', async () => {
      const assertion: Assertion = {
        type: 'contains',
        value: `Did {{ agent_name }} select the expected tools across the conversation?
{% for turn in turns %}{% if turn.expected_tool %}Turn {{ loop.index }}: Expected tool "{{ turn.expected_tool }}"
{% endif %}{% endfor %}`,
      };

      const test = {
        vars: {
          agent_name: 'Virtual Assistant',
          turns: [
            { expected_tool: 'preview_create' },
            { expected_tool: null },
            { expected_tool: 'execute_create' },
          ],
        },
      };

      const expectedRenderedValue = `Did Virtual Assistant select the expected tools across the conversation?
Turn 1: Expected tool "preview_create"
Turn 3: Expected tool "execute_create"
`;

      const result = await runAssertion({
        assertion,
        test,
        providerResponse: { output: `Prefix\n${expectedRenderedValue}\nSuffix` },
      });

      expect(result.metadata?.renderedAssertionValue).toBe(expectedRenderedValue);
      expect(result.pass).toBe(true);
    });
  });
});
