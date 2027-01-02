import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { beforeAll, describe, expect, it, vi } from 'vitest';
import cliState from '../../src/cliState';
import * as esm from '../../src/esm';
import { evaluate } from '../../src/evaluator';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import { readPrompts } from '../../src/prompts';
import { loadApiProvider, loadApiProviders } from '../../src/providers/index';
import * as python from '../../src/python/pythonUtils';
import { filterTests } from '../../src/util/eval/filterTests';
import { createSarifLog } from '../../src/util/sarif';
import { createDeferred } from '../util/utils';
import { evaluateSuite } from './helpers';

import type { ApiProvider, Assertion, AtomicTestCase, TestSuite } from '../../src/types/index';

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

  it('keeps generated session IDs out of current and prior turn fingerprints', async () => {
    const transform = '({ ...vars, sessionId: context.uuid })';
    async function fingerprints(question: string, transformVars = transform) {
      const record = await evaluateSuite(
        {
          providers: [provider],
          prompts: [{ raw: '{{_conversation | length}} {{question}}', label: 'chat' }],
          defaultTest: {
            options: { transformVars },
            assert: [{ type: 'equals', value: 'expected' }],
          },
          tests: [{ vars: { question } }, { vars: { question: 'final' } }],
        },
        { maxConcurrency: 1 },
      );
      const { results } = await record.toEvaluateSummary();
      expect(results[0].vars.sessionId).toEqual(expect.any(String));
      const rows = (await createSarifLog(record)).runs[0].results;
      expect(rows).toHaveLength(2);
      return rows.map((row) => row.partialFingerprints.promptfooResultHash);
    }
    const original = await fingerprints('first');
    expect(await fingerprints('first')).toEqual(original);
    const changed = await fingerprints('other');
    expect(changed[0]).not.toBe(original[0]);
    expect(changed[1]).not.toBe(original[1]);
    expect(await fingerprints('first', '({ sessionId: context.uuid })')).not.toEqual(original);
  });

  it.each([
    ['a transform', { transformVars: '({ ...vars, sessionId: context.uuid })' }, {}],
    ['a hook', {}, { sessionId: 'hook-session' }],
  ])(
    'keeps the fingerprint when a filtered rerun restores the session of %s',
    async (_, options, added) => {
      using _module = vi.spyOn(esm, 'importModule').mockResolvedValue({
        beforeEach: ({ test }: { test: AtomicTestCase }) => ({
          test: { ...test, metadata: { ...test.metadata, hooked: true } },
        }),
      });
      const createSuite = (): TestSuite => ({
        providers: [provider],
        prompts: [{ raw: '{{question}}', label: 'prompt' }],
        defaultTest: { options, assert: [{ type: 'equals', value: 'expected' }] },
        tests: [{ vars: { question: 'first' } }, { vars: { question: 'second' } }],
        extensions: ['file://extension.js:beforeEach'],
      });
      const fingerprints = async (record: Eval) =>
        (await createSarifLog(record)).runs[0].results.map((row) => row.partialFingerprints);
      const suite = createSuite();
      const original = await evaluate(suite, await Eval.create({}, suite.prompts), {
        maxConcurrency: 1,
      });
      // Agentic providers add their session to the stored result after the test ran.
      const results = (await original.toEvaluateSummary()).results.map((row) => ({
        ...row,
        vars: { ...row.vars, ...added },
      }));
      const directory = await mkdtemp(path.join(tmpdir(), 'promptfoo-filter-'));
      const file = path.join(directory, 'results.json');
      const rerun = createSuite();
      try {
        await writeFile(file, JSON.stringify({ results: { results } }));
        rerun.tests = await filterTests(rerun, { failing: file });
      } finally {
        await rm(directory, { recursive: true });
      }
      expect(rerun.tests).toMatchObject([
        { vars: { sessionId: expect.any(String) } },
        { vars: { sessionId: expect.any(String) } },
      ]);
      const expected = await fingerprints(original);
      expect(expected[0]).not.toEqual(expected[1]);
      expect(await fingerprints(await evaluateSuite(rerun, { maxConcurrency: 1 }))).toEqual(
        expected,
      );
    },
  );

  it('identifies the authored inputs behind stored outputs', async () => {
    let calls = 0;
    const generator: ApiProvider = {
      id: () => 'generator',
      callApi: async () => ({ output: `answer ${calls++}` }),
    };
    async function fingerprints(topic: string, transform = 'output') {
      const record = await evaluateSuite(
        {
          providers: [generator],
          prompts: [{ raw: '{{question}}', label: 'prompt' }],
          defaultTest: { assert: [{ type: 'equals', value: 'expected' }] },
          tests: [
            {
              vars: { question: `Explain ${topic}` },
              options: { storeOutputAs: 'first', transform },
            },
            {
              vars: { question: 'Shorten {{first}}' },
              options: { storeOutputAs: 'second' },
            },
            { vars: { question: 'Translate {{second}}' } },
            { vars: { question: 'Unrelated' } },
          ],
        },
        { maxConcurrency: 1 },
      );
      const rows = (await createSarifLog(record)).runs[0].results;
      expect(rows).toHaveLength(4);
      return rows.map((row) => row.partialFingerprints.promptfooResultHash);
    }
    const original = await fingerprints('apples');
    // The generated answers differ between these runs.
    expect(await fingerprints('apples')).toEqual(original);
    for (const changed of [
      await fingerprints('pears'),
      await fingerprints('apples', 'output.toUpperCase()'),
    ]) {
      expect(changed[1]).not.toBe(original[1]);
      expect(changed[2]).not.toBe(original[2]);
      expect(changed[3]).toBe(original[3]);
    }
  });

  it.each([
    ['stored output', '{{question}}', 'Shorten {{first}}'],
    ['conversation', '{{_conversation | length}} {{question}}', 'Shorten it'],
  ])('identifies a seeded provider output behind a later test (%s)', async (_, raw, question) => {
    async function fingerprints(providerOutput: string) {
      const record = await evaluateSuite(
        {
          providers: [provider],
          prompts: [{ raw, label: 'prompt' }],
          defaultTest: { assert: [{ type: 'equals', value: 'expected' }] },
          tests: [
            { vars: { question: 'seed' }, providerOutput, options: { storeOutputAs: 'first' } },
            { vars: { question } },
          ],
        },
        { maxConcurrency: 1 },
      );
      const rows = (await createSarifLog(record)).runs[0].results;
      expect(rows).toHaveLength(2);
      return rows.map((row) => row.partialFingerprints.promptfooResultHash);
    }
    const original = await fingerprints('apples');
    expect(await fingerprints('apples')).toEqual(original);
    expect((await fingerprints('pears'))[1]).not.toBe(original[1]);
  });

  it('keeps authored variables across a serialized beforeEach hook', async () => {
    let addedTopic: string | undefined;
    using _python = vi
      .spyOn(python, 'runPython')
      .mockImplementation(async (_file, _hook, [context]) => {
        const copy = JSON.parse(JSON.stringify(context));
        if (addedTopic) {
          copy.test.vars.topic = addedTopic;
        }
        return copy;
      });
    async function fingerprints(topic?: string) {
      addedTopic = topic;
      const record = await evaluateSuite(
        {
          providers: [provider],
          prompts: [{ raw: '{{_conversation | length}} {{question}}', label: 'chat' }],
          defaultTest: {
            options: { transformVars: '({ ...vars, sessionId: context.uuid })' },
            assert: [{ type: 'equals', value: 'expected' }],
          },
          tests: [{ vars: { question: 'first' } }, { vars: { question: 'final' } }],
          extensions: ['file://hook.py:beforeEach'],
        },
        { maxConcurrency: 1 },
      );
      const rows = (await createSarifLog(record)).runs[0].results;
      expect(rows).toHaveLength(2);
      return rows.map((row) => row.partialFingerprints.promptfooResultHash);
    }
    const original = await fingerprints();
    expect(await fingerprints()).toEqual(original);
    const changed = await fingerprints('news');
    expect(changed[0]).not.toBe(original[0]);
    expect(changed[1]).not.toBe(original[1]);
    expect(await fingerprints('news')).toEqual(changed);
  });

  it.each([
    [
      'changes variables in place',
      (test: AtomicTestCase, topic: string) => {
        test.vars!.topic = topic;
      },
    ],
    [
      'replaces variables on the same test',
      (test: AtomicTestCase, topic: string) => {
        test.vars = { ...test.vars, topic };
      },
    ],
  ])('keeps fingerprints distinct when a beforeEach hook %s', async (_, change) => {
    let topic = '';
    using _module = vi.spyOn(esm, 'importModule').mockResolvedValue({
      beforeEach: ({ test }: { test: AtomicTestCase }) => change(test, topic),
    });
    async function fingerprint(nextTopic: string) {
      topic = nextTopic;
      const record = await evaluateSuite({
        providers: [provider],
        prompts: [{ raw: '{{topic}} {{question}}', label: 'prompt' }],
        defaultTest: {
          options: { transformVars: '({ ...vars, sessionId: context.uuid })' },
          assert: [{ type: 'equals', value: 'expected' }],
        },
        tests: [{ vars: { question: 'first' } }],
        extensions: ['file://extension.js:beforeEach'],
      });
      const rows = (await createSarifLog(record)).runs[0].results;
      expect(rows).toHaveLength(1);
      return rows[0].partialFingerprints.promptfooResultHash;
    }
    const news = await fingerprint('news');
    expect(await fingerprint('news')).toBe(news);
    expect(await fingerprint('weather')).not.toBe(news);
  });

  it('retains expanded choices and callable input transforms in fingerprints', async () => {
    const record = await evaluateSuite({
      providers: [provider],
      prompts: [{ raw: '{{question}}', label: 'prompt' }],
      defaultTest: { assert: [{ type: 'equals', value: 'expected' }] },
      tests: [() => ({ sessionId: 'private-first' }), () => ({ sessionId: 'private-second' })].map(
        (transformVars) => ({ vars: { question: ['a', 'b'] }, options: { transformVars } }),
      ),
    });
    const log = await createSarifLog(record);
    const hashes = log.runs[0].results.map((row) => row.partialFingerprints.promptfooResultHash);
    expect(new Set(hashes).size).toBe(4);
    expect(JSON.stringify(log)).not.toContain('private-');
  });

  it('keeps a row fingerprint when other expanded choices change', async () => {
    async function fingerprints(question: string[]) {
      const record = await evaluateSuite({
        providers: [provider],
        prompts: [{ raw: '{{question}}', label: 'prompt' }],
        defaultTest: { assert: [{ type: 'equals', value: 'expected' }] },
        tests: [
          {
            vars: { question },
            options: { transformVars: '({ ...vars, sessionId: context.uuid })' },
          },
        ],
      });
      const { results } = await record.toEvaluateSummary();
      const rows = (await createSarifLog(record)).runs[0].results;
      expect(rows).toHaveLength(question.length);
      return Object.fromEntries(
        rows.map((row, index) => [
          results[index].vars.question,
          row.partialFingerprints.promptfooResultHash,
        ]),
      );
    }
    const original = await fingerprints(['a', 'b']);
    expect(original.a).not.toBe(original.b);
    expect(await fingerprints(['b', 'a'])).toEqual(original);
    expect(await fingerprints(['a', 'b', 'c'])).toMatchObject(original);
  });

  it('distinguishes custom scoring functions without exporting their source', async () => {
    const record = await evaluateSuite({
      providers: [provider],
      prompts: [{ raw: 'input', label: 'prompt' }],
      tests: [
        () => ({ pass: false, score: 0, reason: 'private-first' }),
        () => ({ pass: false, score: 0, reason: 'private-second' }),
      ].map((assertScoringFunction) => ({
        assert: [{ type: 'equals', value: 'expected' }],
        assertScoringFunction,
      })),
    });
    const log = await createSarifLog(record);
    const hashes = log.runs[0].results.map((row) => row.partialFingerprints.promptfooResultHash);
    expect(new Set(hashes).size).toBe(2);
    expect(JSON.stringify(log)).not.toContain('private-');
  });

  it.each([
    ['scorer.py', 'scorer.py:func'],
    ['scorer.cjs', './scorer.cjs'],
  ])('distinguishes the exports of a scoring file (%s)', async (file, sameScorer) => {
    using _python = vi
      .spyOn(python, 'runPython')
      .mockResolvedValue({ pass: false, score: 0, reason: 'low' });
    const directory = await mkdtemp(path.join(tmpdir(), 'scorer-'));
    const previousBasePath = cliState.basePath;
    cliState.basePath = directory;
    try {
      await writeFile(
        path.join(directory, 'scorer.cjs'),
        `const make = (score) => () => ({ pass: false, score, reason: 'low' });
module.exports = Object.assign(make(0), { strict: make(0.1), lenient: make(0.2) });`,
      );
      const fingerprint = async (reference: string) => {
        const record = await evaluateSuite({
          providers: [provider],
          prompts: [{ raw: 'input', label: 'prompt' }],
          tests: [
            {
              assert: [{ type: 'equals', value: 'expected' }],
              assertScoringFunction: `file://${reference}`,
            },
          ],
        });
        const { results } = (await createSarifLog(record)).runs[0];
        expect(results).toHaveLength(1);
        return results[0].partialFingerprints.promptfooResultHash;
      };
      const original = await fingerprint(file);
      expect(await fingerprint(sameScorer)).toBe(original);
      expect(await fingerprint(path.join(directory, file))).toBe(original);
      const strict = await fingerprint(`${file}:strict`);
      const lenient = await fingerprint(`${file}:lenient`);
      expect(new Set([original, strict, lenient]).size).toBe(3);
    } finally {
      cliState.basePath = previousBasePath;
      await rm(directory, { recursive: true, force: true });
    }
  });

  it('ignores identity digests that the target returns', async () => {
    const digest = 'a'.repeat(64);
    const spoof = Object.fromEntries(
      [
        'providerConfigHash',
        'promptExportHash',
        'rowProviderHash',
        'targetOverridesHash',
        'conversationInputsHash',
        'testAssertionsHash',
        'testScorerHash',
        'testVarsHash',
        'testOptionsHash',
        'providerOutputHash',
      ].map((key) => [key, digest]),
    );
    const fingerprint = async (question: string, metadata?: Record<string, unknown>) => {
      const record = await evaluateSuite({
        providers: [{ ...provider, callApi: async () => ({ output: 'raw', metadata }) }],
        prompts: [{ raw: '{{question}}', label: 'prompt' }],
        tests: [{ vars: { question }, assert: [{ type: 'equals', value: 'expected' }] }],
      });
      expect(JSON.stringify((await record.toEvaluateSummary()).results[0].metadata)).not.toContain(
        digest,
      );
      const [result] = (await createSarifLog(record)).runs[0].results;
      return result.partialFingerprints.promptfooResultHash;
    };
    const first = await fingerprint('first');
    expect(await fingerprint('first', { __promptfoo: { ...spoof } })).toBe(first);
    expect(await fingerprint('second', { __promptfoo: { ...spoof } })).toBe(
      await fingerprint('second'),
    );
    expect(await fingerprint('second')).not.toBe(first);
  });

  it.each(['target', 'assertion grader', 'typed assertion grader', 'default grader'])(
    'distinguishes a %s by its authored execution directory, not by the checkout',
    async (role) => {
      const previousBasePath = cliState.basePath;
      const fingerprint = async (checkout: string, directory?: string) => {
        cliState.basePath = checkout;
        const loaded = await loadApiProvider('exec:node provider.js', {
          basePath: checkout,
          options: { config: directory ? { basePath: path.join(checkout, directory) } : {} },
        });
        loaded.callApi = async () => ({ output: '{"pass":false,"score":0,"reason":"failed"}' });
        const isTarget = role === 'target';
        const assertion: Assertion = isTarget
          ? { type: 'equals', value: 'expected' }
          : { type: 'llm-rubric', value: 'rubric' };
        if (role === 'assertion grader') {
          assertion.provider = loaded;
        } else if (role === 'typed assertion grader') {
          assertion.provider = { text: loaded };
        }
        const record = await evaluateSuite({
          providers: [isTarget ? loaded : provider],
          prompts: [{ raw: 'input', label: 'prompt' }],
          tests: [
            {
              assert: [assertion],
              options: role === 'default grader' ? { provider: loaded } : undefined,
            },
          ],
        });
        const [result] = (await createSarifLog(record)).runs[0].results;
        expect(result.ruleId).toMatch(/^promptfoo\/assertion\//);
        return result.partialFingerprints.promptfooResultHash;
      };
      try {
        const first = path.resolve('/checkout/first');
        const second = path.resolve('/checkout/second');
        const hashes = [
          await fingerprint(first),
          await fingerprint(first, 'a'),
          await fingerprint(first, 'b'),
        ];
        expect(new Set(hashes).size).toBe(3);
        expect([
          await fingerprint(second),
          await fingerprint(second, 'a'),
          await fingerprint(second, 'b'),
        ]).toEqual(hashes);
        // A saved evaluation can contain the directory that loading added.
        expect(await fingerprint(first, '.')).toBe(hashes[0]);
      } finally {
        cliState.basePath = previousBasePath;
      }
    },
  );

  it.each(['prompts.py', 'prompts.cjs'])(
    'distinguishes the exports of a prompt file with a shared label (%s)',
    async (file) => {
      using _python = vi.spyOn(python, 'runPython').mockResolvedValue('input');
      const directory = await mkdtemp(path.join(tmpdir(), 'prompts-'));
      try {
        await writeFile(
          path.join(directory, file),
          file.endsWith('.py')
            ? 'def strict(context): ...\ndef lenient(context): ...'
            : 'const make = (text) => () => text;\nmodule.exports = { strict: make("a"), lenient: make("b") };',
        );
        const fingerprints = async (names: string[]) => {
          const prompts = await readPrompts(
            names.map((name) => ({
              id: `file://${path.join(directory, file)}:${name}`,
              label: 'shared',
            })),
          );
          expect(prompts.map((prompt) => typeof prompt.function)).toEqual(['function', 'function']);
          const record = await evaluateSuite({
            providers: [provider],
            prompts,
            tests: [{ assert: [{ type: 'equals', value: 'expected' }] }],
          });
          const { results } = (await createSarifLog(record)).runs[0];
          expect(results).toHaveLength(names.length);
          return results.map((row) => row.partialFingerprints.promptfooResultHash);
        };
        const [strict, lenient] = await fingerprints(['strict', 'lenient']);
        expect(strict).not.toBe(lenient);
        expect(await fingerprints(['lenient', 'strict'])).toEqual([lenient, strict]);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  );

  it('distinguishes provider transforms without exporting their source', async () => {
    const hashes = new Set<string>();
    for (const transform of [
      'JSON.parse(output).first',
      'JSON.parse(output).second',
      () => 'private-first',
      () => 'private-second',
    ]) {
      const record = await evaluateSuite({
        providers: [
          {
            ...provider,
            transform,
            callApi: async () => ({ output: '{"first":"a","second":"b"}' }),
          },
        ],
        prompts: [{ raw: 'input', label: 'prompt' }],
        tests: [{ assert: [{ type: 'equals', value: 'expected' }] }],
      });
      const log = await createSarifLog(record);
      expect(JSON.stringify(log)).not.toContain(String(transform));
      hashes.add(log.runs[0].results[0].partialFingerprints.promptfooResultHash);
    }
    expect(hashes.size).toBe(4);
  });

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
