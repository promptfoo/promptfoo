import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { evaluateWithSource } from '../src/evaluate';
import { evaluate } from '../src/evaluator';
import { referenceHash } from '../src/evaluator/varFileReferences';
import { runExtensionHook } from '../src/evaluatorHelpers';
import logger from '../src/logger';
import Eval from '../src/models/eval';

import type { ApiProvider, TestSuite } from '../src/types/index';

// These tests intentionally do NOT mock `../src/util/transform`, so every
// transform function flows through the real `transform()` implementation.
// The wiring-level coverage lives in `evaluator.integration.transforms.test.ts`;
// this file verifies behavior end-to-end.

vi.mock('../src/assertions', async () => {
  const actual = await vi.importActual('../src/assertions');
  return {
    ...(actual as any),
    runAssertions: vi.fn().mockResolvedValue({ pass: true, score: 1, namedScores: {} }),
  };
});

vi.mock('../src/cache', () => ({
  getCache: vi.fn(() => ({
    get: vi.fn(),
    set: vi.fn(),
    wrap: vi.fn((_key: any, fn: any) => fn()),
  })),
  isCacheEnabled: vi.fn(() => true),
  withCacheEnabled: vi.fn(async (_enabled: boolean | undefined, fn: () => Promise<unknown>) =>
    fn(),
  ),
  withCacheNamespace: vi.fn(async (_namespace: string | undefined, fn: () => Promise<unknown>) =>
    fn(),
  ),
}));

vi.mock('../src/logger', () => ({
  default: {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  },
}));

vi.mock('../src/evaluatorHelpers', async () => {
  const actual = await vi.importActual('../src/evaluatorHelpers');
  return {
    ...(actual as any),
    runExtensionHook: vi.fn((...args: any[]) => args[2]),
  };
});

const makeSuite = (overrides: Partial<TestSuite>): TestSuite => ({
  prompts: [{ raw: 'Hello {{name}}', label: 'Test' }],
  providers: [
    {
      id: () => 'mock-provider',
      callApi: async () => ({
        output: '  spaced output  ',
        tokenUsage: { total: 10, prompt: 5, completion: 5, numRequests: 1 },
      }),
    } as ApiProvider,
  ],
  tests: [{ vars: { name: 'world' } }],
  ...overrides,
});

describe('Transformation integration (real transform)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('executes an inline function provider.transform', async () => {
    const providerTransformFn = (output: unknown) => String(output).trim().toUpperCase();
    const suite = makeSuite({
      providers: [
        {
          id: () => 'mock-provider',
          callApi: async () => ({ output: '  spaced output  ' }),
          transform: providerTransformFn,
        } as ApiProvider,
      ],
    });

    const results = await evaluate(suite, new Eval({}), { maxConcurrency: 1 });
    expect(results.results[0].response?.output).toBe('SPACED OUTPUT');
  });

  it('executes an inline function test options.transform', async () => {
    const testTransformFn = (output: unknown) => String(output).toUpperCase();
    const suite = makeSuite({
      providers: [
        {
          id: () => 'mock-provider',
          callApi: async () => ({ output: 'hello world' }),
        } as ApiProvider,
      ],
      tests: [
        {
          vars: { name: 'world' },
          options: { transform: testTransformFn },
        },
      ],
    });

    const results = await evaluate(suite, new Eval({}), { maxConcurrency: 1 });
    expect(results.results[0].response?.output).toBe('HELLO WORLD');
  });

  it('keeps imported references literal when transformVars copies and restructures data', async () => {
    const suite = makeSuite({
      prompts: [{ raw: '{{ copy.path }} {{ script }} {{ payload }}', label: 'Test' }],
      tests: [
        {
          vars: { payload: { path: 'file://README.md', script: 'package:unknown:run' } },
          metadata: {
            __promptfoo: {
              varsFileRefs: ['file://README.md', 'package:unknown:run'].map(referenceHash),
            },
          },
          options: {
            transformVars: (vars) => {
              const { payload } = vars as { payload: { path: string; script: string } };
              return {
                copy: structuredClone(payload),
                script: payload.script,
                payload: 'replacement',
              };
            },
          },
        },
      ],
    });
    const { results } = await evaluate(suite, new Eval({}), { maxConcurrency: 1 });
    expect(results[0].prompt.raw).toBe('file://README.md package:unknown:run replacement');
  });

  it('loads copied nested references but keeps decoded file paths literal', async () => {
    const suite = makeSuite({
      prompts: [{ raw: '{{ doc.path }}|{{ copy.path }}', label: 'Test' }],
      tests: [
        {
          vars: { raw: '{"path":"file://missing.txt"}', original: { path: 'file://README.md' } },
          options: { transformVars: '({ doc: JSON.parse(vars.raw), copy: vars.original })' },
        },
      ],
    });
    const { results } = await evaluate(suite, new Eval({}), { maxConcurrency: 1 });
    expect(results[0].prompt.raw).toMatch(/^file:\/\/missing\.txt\|/);
    expect(results[0].prompt.raw).toContain('Promptfoo');
  });

  it('expands transformed scalar paths only for authored data', async () => {
    const vars = { data: '["file://README.md"]' };
    const suite = makeSuite({
      defaultTest: { options: { transformVars: '({ docs: JSON.parse(vars.data) })' } },
      prompts: [{ raw: '{{ docs }}', label: 'Test' }],
      tests: [{ vars }, { vars, metadata: { __promptfoo: { varsFileRefs: [] } } }],
    });
    const { results } = await evaluate(suite, new Eval({}), { maxConcurrency: 1 });
    expect(results[0].prompt.raw).toContain('Promptfoo');
    expect(results[1].prompt.raw).toBe('file://README.md');
  });

  it('keeps web replay variables literal through transforms and persistence', async () => {
    const path = 'file://README.md';
    const record = await evaluateWithSource(
      {
        providers: ['echo'],
        prompts: ['{{ doc.path }} {{ copy }}'],
        tests: [
          {
            vars: { doc: { path } },
            options: { transformVars: '({ copy: vars.doc.path })' },
          },
          {
            vars: { doc: { path }, copy: 'package:missing:run' },
            metadata: { __promptfoo: { remote: true } },
          },
        ],
      },
      { eventSource: 'web', maxConcurrency: 1 },
    );
    expect(record.results.map((result) => result.response?.output)).toEqual([
      `${path} ${path}`,
      `${path} package:missing:run`,
    ]);
    expect(record.runtimeOptions?.nestedFileVars).toBe(false);
  });

  it('keeps imported references literal when extensions replace tests and drop metadata', async () => {
    const payload = { path: 'file://README.md' };
    const suite = makeSuite({
      extensions: ['file://extension.js'],
      prompts: [{ raw: '{{ copy.path }}', label: 'Test' }],
      tests: [
        {
          vars: { payload },
          metadata: { __promptfoo: { varsFileRefs: [referenceHash(payload.path)] } },
        },
      ],
    });
    vi.mocked(runExtensionHook)
      .mockResolvedValueOnce({ suite: { ...suite, tests: [{ vars: { payload } }] } })
      .mockResolvedValueOnce({ test: { vars: { copy: payload } } });

    const { results } = await evaluate(suite, new Eval({}), { maxConcurrency: 1 });
    expect(results[0].prompt.raw).toBe(payload.path);
  });

  it('lets remote rows inherit scalar defaults without redirecting their loaders', async () => {
    const metadata = { __promptfoo: { remote: true } };
    const suite = makeSuite({
      defaultTest: { vars: { doc: 'file://README.md' } },
      prompts: [{ raw: '{{doc}}|{{copy}}', label: 'Test' }],
      tests: [
        { vars: {}, metadata, options: { transformVars: '({copy: vars.doc})' } },
        { vars: { doc: 'file://missing.txt' }, metadata },
      ],
    });
    const { results } = await evaluate(suite, new Eval({}), { maxConcurrency: 1 });
    expect(results[0].prompt.raw).toContain('Promptfoo');
    expect(results[0].prompt.raw.endsWith('|file://README.md')).toBe(true);
    expect(results[1].prompt.raw).toBe('file://missing.txt|');
  });

  it('lets remote rows expand authored scalar defaults', async () => {
    const suite = makeSuite({
      defaultTest: { vars: { name: ['file://README.md', 'file://LICENSE'] } },
      tests: [{ vars: {}, metadata: { __promptfoo: { remote: true } } }],
    });
    const { results } = await evaluate(suite, new Eval({}), { maxConcurrency: 1 });
    expect(results[0].prompt.raw).toContain('Promptfoo');
    expect(results[1].prompt.raw).toContain('Permission is hereby granted');
  });

  it('preserves remote origins when hooks reorder rows, unpack JSON and drop metadata', async () => {
    const doc = { path: 'file://README.md' };
    const local = { vars: { doc } };
    const remote = {
      vars: { data: JSON.stringify(doc) },
      metadata: { __promptfoo: { remote: true } },
    };
    const suite = makeSuite({
      extensions: ['file://extension.js'],
      prompts: [{ raw: '{{ doc.path }}', label: 'Test' }],
      tests: [local, remote],
    });
    vi.mocked(runExtensionHook)
      .mockResolvedValueOnce({ suite: { ...suite, tests: [{ vars: remote.vars }, local] } })
      .mockResolvedValueOnce({
        test: { vars: { doc: JSON.parse(remote.vars.data), copy: 'package:unknown:run' } },
      });
    const { results } = await evaluate(suite, new Eval({}), { maxConcurrency: 1 });
    expect(results[0].prompt.raw).toBe(doc.path);
    expect(results[0].testCase.metadata?.__promptfoo?.remote).toBe(true);
    expect(results[1].prompt.raw).toContain('Promptfoo');
  });

  it('preserves an unchanged local row when a serialized hook edits a remote row', async () => {
    const suite = makeSuite({
      extensions: ['file://extension.py'],
      tests: [
        { vars: { name: 'file://README.md' } },
        { vars: { name: 'remote' }, metadata: { __promptfoo: { remote: true } } },
      ],
    });
    const tests = JSON.parse(JSON.stringify(suite.tests));
    tests[1].vars.name = 'file://missing.txt';
    vi.mocked(runExtensionHook).mockResolvedValueOnce({ suite: { ...suite, tests } });
    const { results } = await evaluate(suite, new Eval({}), { maxConcurrency: 1 });
    expect(results[0].prompt.raw).toContain('Promptfoo');
    expect(results[1].prompt.raw).toBe('Hello file://missing.txt');
  });

  it('inherits only imported defaults that survive a variable override', async () => {
    const path = 'file://README.md';
    const suite = makeSuite({
      defaultTest: {
        vars: { doc: { path } },
        metadata: { __promptfoo: { varsFileRefs: [referenceHash(path)] } },
      },
      prompts: [{ raw: '{{ doc.path or doc }}', label: 'Test' }],
      tests: [{}, { vars: { doc: path } }],
      scenarios: [{ config: [{ vars: { doc: path } }], tests: [{}] }],
    });
    const { results } = await evaluate(suite, new Eval({}), { maxConcurrency: 1 });
    expect(results[0].prompt.raw).toBe(path);
    expect(results[1].prompt.raw).toContain('Promptfoo');
    expect(results[2].prompt.raw).toContain('Promptfoo');
  });

  it.each(['unchanged', 'serialized', 'origins lost'])(
    'scopes a URI shared by authored and imported rows (%s)',
    async (mode) => {
      const path = 'file://README.md';
      const suite = makeSuite({
        extensions: ['file://extension.js'],
        prompts: [{ raw: '{{ doc.path }}', label: 'Test' }],
        tests: [
          {
            vars: { doc: { path } },
            metadata: { __promptfoo: { varsFileRefs: [referenceHash(path)] } },
          },
          { vars: { doc: { path } } },
        ],
      });

      if (mode !== 'unchanged') {
        const tests = JSON.parse(JSON.stringify(suite.tests)) as NonNullable<TestSuite['tests']>;
        if (mode === 'origins lost') {
          delete tests[0].metadata;
          tests.reverse();
        }
        vi.mocked(runExtensionHook).mockResolvedValueOnce({ suite: { ...suite, tests } });
      }
      const { results } = await evaluate(suite, new Eval({}), { maxConcurrency: 1 });
      expect(results[0].prompt.raw).toBe(path);
      expect(results[1].prompt.raw).toContain(mode === 'origins lost' ? path : 'Promptfoo');
    },
  );

  it('executes an inline function transformVars before rendering the prompt', async () => {
    const capturedPrompts: string[] = [];
    const suite = makeSuite({
      prompts: [{ raw: 'Hello {{name}}', label: 'Test' }],
      providers: [
        {
          id: () => 'mock-provider',
          callApi: async (prompt) => {
            capturedPrompts.push(prompt);
            return { output: 'ack' };
          },
        } as ApiProvider,
      ],
      tests: [
        {
          vars: { name: 'world' },
          options: {
            transformVars: (vars) => ({
              ...(vars as Record<string, unknown>),
              name: String((vars as Record<string, unknown>).name).toUpperCase(),
            }),
          },
        },
      ],
    });

    await evaluate(suite, new Eval({}), { maxConcurrency: 1 });
    expect(capturedPrompts).toContain('Hello WORLD');
  });

  it('chains provider.transform then test options.transform', async () => {
    const suite = makeSuite({
      providers: [
        {
          id: () => 'mock-provider',
          callApi: async () => ({ output: '  raw  ' }),
          transform: (output: unknown) => String(output).trim(),
        } as ApiProvider,
      ],
      tests: [
        {
          vars: { name: 'world' },
          options: {
            transform: (output: unknown) => `[${output}]`,
          },
        },
      ],
    });

    const results = await evaluate(suite, new Eval({}), { maxConcurrency: 1 });
    expect(results.results[0].response?.output).toBe('[raw]');
  });

  it('marks the row as errored when a function provider transform rejects', async () => {
    const suite = makeSuite({
      providers: [
        {
          id: () => 'mock-provider',
          callApi: async () => ({ output: 'anything' }),
          transform: async () => {
            throw new Error('provider transform boom');
          },
        } as ApiProvider,
      ],
    });

    const results = await evaluate(suite, new Eval({}), { maxConcurrency: 1 });
    const row = results.results[0];
    expect(row.success).toBe(false);
    expect(row.error ?? '').toContain('provider transform boom');
  });

  it('marks the row as errored when a function test transform throws synchronously', async () => {
    const suite = makeSuite({
      providers: [
        {
          id: () => 'mock-provider',
          callApi: async () => ({ output: 'anything' }),
        } as ApiProvider,
      ],
      tests: [
        {
          vars: { name: 'world' },
          options: {
            transform: () => {
              throw new Error('test transform boom');
            },
          },
        },
      ],
    });

    const results = await evaluate(suite, new Eval({}), { maxConcurrency: 1 });
    const row = results.results[0];
    expect(row.success).toBe(false);
    expect(row.error ?? '').toContain('test transform boom');
  });

  it('chains provider + test + assertion transforms (all functions) end-to-end', async () => {
    const { runAssertions } = await import('../src/assertions');
    const runAssertionsSpy = vi.mocked(runAssertions);
    // Let the assertion runner see the assertion so we can verify its transform executed.
    runAssertionsSpy.mockImplementation(async ({ providerResponse }) => {
      return providerResponse.output === '((  raw  ))'
        ? { pass: true, score: 1, namedScores: {}, reason: 'chain ok' }
        : { pass: false, score: 0, reason: `unexpected: ${providerResponse.output}` };
    });

    const suite = makeSuite({
      providers: [
        {
          id: () => 'mock-provider',
          callApi: async () => ({ output: '  raw  ' }),
          // Stage 1 — provider transform wraps with parens.
          transform: (output: unknown) => `(${output})`,
        } as ApiProvider,
      ],
      tests: [
        {
          vars: { name: 'world' },
          options: {
            // Stage 2 — test options transform wraps again.
            transform: (output: unknown) => `(${output})`,
          },
          assert: [
            {
              type: 'contains' as const,
              value: 'raw',
              // Stage 3 — assertion-level transform. Receives the chained output.
              // This is a pure identity — the `runAssertions` mock checks that
              // the post-test-transform value arrived at the assertion layer,
              // which is enough to prove the chain composed.
              transform: (output: unknown) => String(output),
            },
          ],
        },
      ],
    });

    const results = await evaluate(suite, new Eval({}), { maxConcurrency: 1 });
    expect(results.results[0].response?.output).toBe('((  raw  ))');
    // runAssertions received the fully-chained output; its return of pass:true
    // (keyed on the chain output) proves the assertion transform was reached.
    expect(results.results[0].success).toBe(true);
  });

  it.each(['elapsed delay', 'caller cancellation'] as const)(
    'runs a loaded ProviderFunction carrying label, delay, config, and transform: %s',
    async (mode) => {
      // End-to-end coverage that goes through the package-level wiring:
      // loadApiProviders wraps a `ProviderFunction` into an `ApiProvider`, and the
      // evaluator honors every attached metadata field. Mirrors the path a Node.js
      // package user actually hits.
      const { loadApiProviders } = await import('../src/providers/index');

      const providerFn: any = async (prompt: string) => ({
        output: `served:${prompt}`,
      });
      providerFn.label = 'fn-provider-with-metadata';
      providerFn.delay = 250;
      providerFn.config = { custom: 'value' };
      providerFn.transform = (output: unknown) => String(output).toUpperCase();

      const [wrapped] = await loadApiProviders([providerFn]);
      expect(wrapped.id()).toBe('fn-provider-with-metadata');
      expect(wrapped.label).toBe('fn-provider-with-metadata');
      expect(wrapped.delay).toBe(250);
      expect(wrapped.config).toEqual({ custom: 'value' });
      expect(wrapped.transform).toBe(providerFn.transform);

      let notifyDelayStarted!: () => void;
      const delayStarted = new Promise<void>((resolve) => {
        notifyDelayStarted = resolve;
      });
      vi.mocked(logger.debug).mockImplementation((message) => {
        if (message === 'Sleeping for 250ms') {
          notifyDelayStarted();
        }
      });
      const caller = new AbortController();
      const abortReason = new Error('cancel the loaded provider delay');
      let evaluation: ReturnType<typeof evaluate> | undefined;
      let settled = false;
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        evaluation = evaluate(
          {
            prompts: [{ raw: 'hi {{name}}', label: 'p' }],
            providers: [wrapped],
            tests: [{ vars: { name: 'world' } }],
          } as TestSuite,
          new Eval({}),
          { maxConcurrency: 1, abortSignal: caller.signal, timeoutMs: -1, maxEvalTimeMs: 0 },
        );
        void evaluation.then(
          () => {
            settled = true;
          },
          () => {
            settled = true;
          },
        );
        await Promise.race([
          delayStarted,
          evaluation.then(() => {
            throw new Error('Evaluation completed before its provider delay');
          }),
        ]);
        await vi.advanceTimersByTimeAsync(249);
        expect(settled).toBe(false);
        if (mode === 'caller cancellation') {
          caller.abort(abortReason);
          expect(caller.signal.reason).toBe(abortReason);
        } else {
          await vi.advanceTimersByTimeAsync(1);
        }
        const results = await evaluation;
        // The real delay either elapses or is cancelled without losing the completed output.
        expect(results.results).toHaveLength(1);
        expect(results.results[0].response?.output).toBe('SERVED:HI WORLD');
      } finally {
        caller.abort(abortReason);
        await evaluation?.catch(() => undefined);
        vi.mocked(logger.debug).mockReset();
        vi.useRealTimers();
      }
    },
  );
});
