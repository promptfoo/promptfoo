import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { evaluate } from '../../src/evaluator';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import { loadApiProviders } from '../../src/providers/index';
import { sha256 } from '../../src/util/createHash';
import { createDeferred } from '../util/utils';
import { evaluateSuite } from './helpers';

import type { ApiProvider, TestSuite } from '../../src/types/index';

const provider: ApiProvider = { id: () => 'provider', callApi: async () => ({ output: 'raw' }) };

async function evaluateTransforms(overrides: Partial<TestSuite>, maxConcurrency?: number) {
  const suite: TestSuite = {
    providers: [provider],
    prompts: [{ raw: 'input', label: 'prompt' }],
    ...overrides,
  };
  const record = await evaluateSuite(suite, { maxConcurrency });
  return record.toEvaluateSummary();
}

describe('evaluator transforms', () => {
  beforeAll(() => runDbMigrations());

  it('grades the transformed output and stores the value before the assertion transform', async () => {
    const { results } = await evaluateTransforms({
      providers: [{ ...provider, transform: (output) => output + '-provider' }],
      tests: [
        {
          options: { transform: (output) => output + '-test' },
          assert: [
            {
              type: 'equals',
              transform: (output) => output + '-assertion',
              value: 'raw-provider-test-assertion',
            },
          ],
        },
      ],
    });

    expect(results[0]).toMatchObject({ success: true, response: { output: 'raw-provider-test' } });
  });

  it.each([
    { maxConcurrency: 2, transform: undefined, context: 'Original context.' },
    {
      maxConcurrency: 1,
      transform: '({ ...output, context: "Transformed context." })',
      context: 'Transformed context.',
    },
  ])(
    'grades context from the provider before the test extracts its answer (maxConcurrency=$maxConcurrency)',
    async ({ maxConcurrency, transform, context }) => {
      const grader = { id: () => 'grader', callApi: async () => ({ output: context }) };
      const suite: Partial<TestSuite> = {
        providers: [
          {
            ...provider,
            transform,
            callApi: async () => ({ output: { answer: 'Answer.', context: 'Original context.' } }),
          },
        ],
        tests: [
          {
            vars: { query: 'Which context?' },
            options: { transform: 'output.answer', provider: grader },
            assert: [{ type: 'context-relevance', contextTransform: 'output.context' }],
          },
        ],
      };
      const { results } = await evaluateTransforms(suite, maxConcurrency);

      expect(results[0]).toMatchObject({
        success: true,
        response: { output: 'Answer.' },
        gradingResult: { componentResults: [{ metadata: { context } }] },
      });
    },
  );

  it.each([
    { options: {}, output: 'raw-provider' },
    { options: { postprocess: 'output + "-legacy"' }, output: 'raw-provider-legacy' },
    {
      options: { transform: 'output + "-test"', postprocess: 'output + "-legacy"' },
      output: 'raw-provider-test',
    },
  ])(
    'applies the provider transform then selects transform before legacy postprocess ($output)',
    async ({ options, output }) => {
      const { results } = await evaluateTransforms({
        providers: [{ ...provider, transform: 'output + "-provider"' }],
        tests: [{ options, assert: [{ type: 'equals', value: output }] }],
      });

      expect(results[0]).toMatchObject({ success: true, response: { output } });
    },
  );

  it('uses the default output transform unless the test overrides it, preserving numeric results', async () => {
    const { results } = await evaluateTransforms({
      providers: [{ ...provider, transform: 'JSON.stringify({ length: output.length })' }],
      defaultTest: { options: { transform: 'JSON.parse(output).length' } },
      tests: [
        { assert: [{ type: 'equals', value: '3' }] },
        {
          options: { transform: 'JSON.parse(output).length * 2' },
          assert: [{ type: 'equals', value: '6' }],
        },
      ],
    });

    expect(results.sort((a, b) => a.testIdx - b.testIdx)).toMatchObject([
      { testIdx: 0, success: true, response: { output: 3 } },
      { testIdx: 1, success: true, response: { output: 6 } },
    ]);
  });

  it('merges variables before transforming them and renders with the per-test or default transform', async () => {
    const { results } = await evaluateTransforms({
      prompts: [{ raw: '{{name}} {{city}}', label: 'greeting' }],
      providers: [{ ...provider, callApi: async (prompt) => ({ output: prompt }) }],
      defaultTest: {
        vars: { city: 'London' },
        options: { transformVars: '({ city: vars.city.toUpperCase() })' },
      },
      tests: [
        { vars: { name: 'Ada' } },
        {
          vars: { name: 'Alan' },
          options: {
            transformVars: (vars) => ({ name: (vars as { name: string }).name.toUpperCase() }),
          },
        },
      ],
    });

    expect(results.find(({ testIdx }) => testIdx === 0)).toMatchObject({
      vars: { name: 'Ada', city: 'LONDON' },
      response: { output: 'Ada LONDON' },
    });
    expect(results.find(({ testIdx }) => testIdx === 1)).toMatchObject({
      vars: { name: 'ALAN', city: 'London' },
      response: { output: 'ALAN London' },
    });
  });

  it('passes a generated UUID from the default variable transform to the output transform when tests are omitted', async () => {
    const { results } = await evaluateTransforms({
      defaultTest: {
        options: {
          transformVars: '({ id: context.uuid, hasPrompt: Boolean(context.prompt) })',
          transform: 'context.vars.id',
        },
      },
    });

    expect(results[0].vars).toMatchObject({
      id: expect.stringMatching(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
      ),
      hasPrompt: true,
    });
    expect(results[0].response?.output).toBe(results[0].vars.id);
  });

  it.each([undefined, {}, { modelVersion: 'v2', responseTime: 123 }])(
    'passes provider metadata %j, variables and prompt to the test transform',
    async (metadata) => {
      const { results } = await evaluateTransforms({
        providers: [{ ...provider, callApi: async () => ({ output: 'raw', metadata }) }],
        tests: [
          {
            vars: { name: 'Ada' },
            options: {
              transform:
                '({ name: context.vars.name, prompt: context.prompt.label, metadata: context.metadata ?? null })',
            },
          },
        ],
      });

      expect(results[0].response?.output).toEqual({
        name: 'Ada',
        prompt: 'prompt',
        metadata: metadata ?? null,
      });
    },
  );

  it.each(['provider', 'test'])('reports a failed %s transform on the result', async (source) => {
    const message = source + ' transform boom';
    const fail = () => {
      throw new Error(message);
    };
    const { results } = await evaluateTransforms(
      source === 'provider'
        ? { providers: [{ ...provider, transform: async () => fail() }] }
        : { tests: [{ options: { transform: fail } }] },
    );
    expect(results[0]).toMatchObject({ success: false, error: expect.stringContaining(message) });
  });

  it.each([false, true])('counts missing output as an error with redteam=%s', async (isRedteam) => {
    const { stats, results } = await evaluateTransforms({
      providers: [{ ...provider, callApi: async () => ({ output: null }) }],
      tests: [],
      redteam: isRedteam ? {} : undefined,
    });

    expect(stats).toMatchObject({ successes: 0, failures: 0, errors: 1 });
    expect(results[0]).toMatchObject({ success: false, score: 0, error: 'No output' });
  });

  it('accepts a false provider output', async () => {
    const { stats, results } = await evaluateTransforms({
      providers: [{ ...provider, callApi: async () => ({ output: false }) }],
    });

    expect(stats).toMatchObject({ successes: 1, failures: 0 });
    expect(results[0]).toMatchObject({ success: true, score: 1, response: { output: false } });
  });

  it.each(['elapsed delay', 'caller cancellation'] as const)(
    'runs a loaded ProviderFunction carrying label, delay, config, and transform: %s',
    async (mode) => {
      const providerCalled = createDeferred<void>();
      const providerFn = Object.assign(
        async (prompt: string) => {
          providerCalled.resolve();
          return { output: `served:${prompt}` };
        },
        {
          label: 'custom-provider',
          delay: 250,
          config: { custom: 'value' },
          transform: (output: unknown) => String(output).toUpperCase(),
        },
      );

      const [wrapped] = await loadApiProviders([providerFn]);
      expect(wrapped.id()).toBe('custom-provider');
      expect(wrapped.label).toBe('custom-provider');
      expect(wrapped.config).toEqual({ custom: 'value' });

      const caller = new AbortController();
      let settled = false;
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const evaluation = evaluate(
        {
          prompts: [{ raw: 'hi {{name}}', label: 'p' }],
          providers: [wrapped],
          tests: [{ vars: { name: 'world' } }],
        },
        new Eval({}),
        { maxConcurrency: 1, abortSignal: caller.signal, timeoutMs: -1, maxEvalTimeMs: 0 },
      ).finally(() => {
        settled = true;
      });
      try {
        await Promise.race([providerCalled.promise, evaluation]);
        await vi.advanceTimersByTimeAsync(249);
        expect(settled).toBe(false);
        if (mode === 'caller cancellation') {
          caller.abort(new Error('cancel the loaded provider delay'));
        } else {
          await vi.advanceTimersByTimeAsync(1);
        }
        const { results } = await evaluation;
        expect(results).toHaveLength(1);
        expect(results[0].response?.output).toBe('SERVED:HI WORLD');
      } finally {
        caller.abort();
        await evaluation.catch(() => undefined);
        vi.useRealTimers();
      }
    },
  );
});

describe('PDF transforms', () => {
  const callApi = vi.fn(provider.callApi);
  beforeAll(() => runDbMigrations());
  beforeEach(() => {
    callApi.mockClear();
  });
  const invoice = Buffer.from('%PDF-1.7\nOriginal invoice');
  const reference = Buffer.from('Fixture');
  const inputs = {
    document: `data:application/pdf;base64,${invoice.toString('base64')}`,
    reference: `data:image/png;base64,${reference.toString('base64')}`,
    question: 'What is the total?',
  };

  async function transformPdf(
    changes: Record<string, string | undefined>,
    defaultTransform = false,
  ) {
    const options = {
      transformVars: (vars: unknown) => ({ ...(vars as Record<string, unknown>), ...changes }),
    };
    const { results } = await evaluateTransforms({
      providers: [{ ...provider, callApi }],
      prompts: [{ raw: '{{__prompt}}', label: 'PDF' }],
      defaultTest: defaultTransform ? { options } : undefined,
      tests: [
        {
          vars: { ...inputs, __prompt: JSON.stringify(inputs) },
          options: defaultTransform ? undefined : options,
          metadata: {
            strategyId: 'pdf',
            pluginConfig: {
              inputs: {
                document: { type: 'pdf', description: 'Invoice' },
                reference: { type: 'image', description: 'Reference' },
                optional: { type: 'pdf', description: 'Optional attachment' },
                question: 'Question',
              },
            },
            pdf: {
              input: 'document',
              contentHash: `sha256:${sha256(invoice)}`,
              companionHashes: { reference: `sha256:${sha256(reference)}`, optional: null },
            },
          },
        },
      ],
    });
    return results[0];
  }

  const changedInvoice = Buffer.from('%PDF-1.7\nChanged').toString('base64');
  const changes = {
    replaceDocument: { document: changedInvoice },
    removeDocument: { document: undefined },
    changeReference: { reference: 'Q2hhbmdlZA==' },
    removeReference: { reference: undefined },
    addFile: { optional: changedInvoice },
  };
  it.each(
    ['default', 'test'].flatMap((scope) =>
      Object.entries(changes).map(([name, patch]) => ({ scope, name, patch })),
    ),
  )(
    'rejects $name in variables and in the envelope after a $scope transform',
    async ({ scope, patch }) => {
      for (const update of [patch, { __prompt: JSON.stringify({ ...inputs, ...patch }) }]) {
        const row = await transformPdf(update, scope === 'default');
        expect(row.error).toContain('PDF attachment differs from its generated artifact');
        expect(row.success).toBe(false);
      }
      expect(callApi).not.toHaveBeenCalled();
    },
  );

  it.each([true, false])(
    'checks serialized and plain tasks for a default transform of %s',
    async (useDefault) => {
      expect((await transformPdf({ __prompt: '{}' }, useDefault)).success).toBe(false);
      expect(callApi).not.toHaveBeenCalled();
      for (const __prompt of [JSON.stringify(inputs), inputs.question]) {
        const row = await transformPdf({ __prompt }, useDefault);
        expect(row.success).toBe(true);
        expect(callApi).toHaveBeenLastCalledWith(
          __prompt,
          expect.objectContaining({ vars: expect.objectContaining(inputs) }),
          expect.objectContaining({ onResponseHeaders: expect.any(Function) }),
        );
      }
      expect(callApi).toHaveBeenCalledTimes(2);
    },
  );

  it.each(['padded', 'unpadded', 'whitespace'])(
    'allows edited text and equivalent attachment encodings: %s',
    async (encoding) => {
      const encode = (bytes: Buffer) => {
        const raw = bytes.toString('base64');
        return encoding === 'unpadded'
          ? raw.replace(/=+$/, '')
          : encoding === 'whitespace'
            ? `\n${raw.replace(/.{8}/g, '$&\n')}\n`
            : raw;
      };
      const updated = {
        document: encode(invoice),
        reference: encode(reference),
        question: 'Explain the payment terms.',
      };
      const row = await transformPdf({ ...updated, __prompt: JSON.stringify(updated) });
      expect(row.success).toBe(true);
      expect(callApi).toHaveBeenCalledOnce();
    },
  );

  it.each(['document', 'reference'] as const)(
    'rejects malformed %s even if Node decodes it',
    async (key) => {
      const raw = inputs[key].split(',')[1];
      for (const invalid of [`${raw}!`, `${raw}===`, raw.slice(0, -1)]) {
        expect(Buffer.from(invalid, 'base64')).toEqual(Buffer.from(raw, 'base64'));
        for (const update of [
          { [key]: invalid },
          { __prompt: JSON.stringify({ ...inputs, [key]: invalid }) },
        ]) {
          const row = await transformPdf(update);
          expect(row.error).toContain(`PDF attachment contains invalid base64 (${key})`);
          expect(row.success).toBe(false);
        }
      }
      expect(callApi).not.toHaveBeenCalled();
    },
  );
});
