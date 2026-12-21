import * as runExtensionHookModule from '../../src/evaluatorHelpers';

setupCase(() => {
  vi.spyOn(runExtensionHookModule, 'runExtensionHook');
});

import * as transformModule from '../../src/util/transform';

setupCase(() => {
  vi.spyOn(transformModule, 'transform');
});

import { randomUUID } from 'node:crypto';

import {
  expect,
  it,
  beforeAll as migrate,
  afterEach as release,
  beforeEach as setupCase,
  vi,
} from 'vitest';
import { evaluate } from '../../src/evaluator';
import {
  type InMemoryEvaluation,
  InMemoryEvaluationStore,
} from '../../src/evaluator/inMemoryStore';
import { runExtensionHook } from '../../src/evaluatorHelpers';
import { runDbMigrations as migrateDatabase } from '../../src/migrate';
import Eval from '../../src/models/eval';
import { EvalEvaluationStore } from '../../src/node/evaluationStore';
import { generatePrompts } from '../../src/suggestions';
import { type TestSuite } from '../../src/types/index';
import { transform } from '../../src/util/transform';
import { createMockProvider as providerFixture } from '../factories/provider';
import { toPrompt } from './helpers';

const mockApiProvider = providerFixture({
  id: 'test-provider',
  response: {
    output: 'Test output',
    tokenUsage: { total: 10, prompt: 5, completion: 5, cached: 0, numRequests: 1 },
  },
});

import { describe as describeEvaluator } from 'vitest';

import type { EvaluationStore, EvaluatorRuntime } from '../../src/evaluator/runtime';
import type EvalResult from '../../src/models/evalResult';
import type { ApiProvider, EvaluateResult } from '../../src/types/index';

vi.mock('../../src/suggestions', () => ({
  generatePrompts: vi.fn(),
}));
vi.mock('../../src/util/readline', () => ({
  promptYesNo: vi.fn(),
}));
function createResultWriter() {
  return {
    write: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
  };
}
function createRuntime(resultWriters = [createResultWriter()]): EvaluatorRuntime<Eval, EvalResult> {
  return {
    createEvaluationStore: vi.fn((evaluation) => new EvalEvaluationStore(evaluation)),
    createResultWriters: vi.fn().mockReturnValue(resultWriters),
  };
}
function createEvalRecord(): Eval {
  return new Eval(
    {
      outputPath: 'results.jsonl',
    },
    {
      id: randomUUID(),
      persisted: false,
    },
  );
}
function createInMemoryRuntime(
  store: EvaluationStore<InMemoryEvaluation, EvaluateResult>,
): EvaluatorRuntime<InMemoryEvaluation, EvaluateResult> {
  return {
    createEvaluationStore: vi.fn().mockReturnValue(store),
    createResultWriters: vi.fn().mockReturnValue([]),
  };
}
function createInMemoryEvaluation(overrides: Partial<InMemoryEvaluation> = {}): InMemoryEvaluation {
  return {
    id: 'in-memory-eval',
    config: {},
    persisted: false,
    prompts: [],
    results: [],
    vars: [],
    resultPersistenceFailed: false,
    finalResults: [],
    failedResults: [],
    ...overrides,
  };
}
describeEvaluator('evaluator runtime ports', () => {
  it.each([
    {
      disableVarExpansion: false,
      expected: ['a!', 'b!'],
    },
    {
      disableVarExpansion: true,
      expected: [['a!', 'b!']],
    },
  ])(
    'prepares current synthetic scenario signatures before selection (disable expansion: $disableVarExpansion)',
    async ({ disableVarExpansion, expected }) => {
      const evaluation = createInMemoryEvaluation();
      vi.mocked(transform).mockImplementationOnce(async (_code, input) => {
        const vars = input as {
          input: string[];
        };
        return {
          ...vars,
          input: vars.input.map((value) => `${value}!`),
          added: 'current',
        };
      });
      const select = vi.fn(async (...args: unknown[]) => {
        const signatures = args[2] as Array<{
          test: {
            vars: {
              input: unknown;
              added: string;
            };
          };
        }>;
        expect(signatures?.[0]?.test).toMatchObject({
          options: {
            transformVars: '({ input: vars.input.map((value) => value + "!"), added: "current" })',
          },
        });
        expect(signatures?.map(({ test }) => test.vars.input)).toEqual(expected);
        expect(signatures?.map(({ test }) => test.vars.added)).toEqual(
          expected.map(() => 'current'),
        );
        return [];
      });
      await evaluate(
        {
          providers: [mockApiProvider],
          prompts: [toPrompt('Test {{input}}')],
          tests: [],
          defaultTest: {
            options: {
              transformVars:
                '({ input: vars.input.map((value) => value + "!"), added: "current" })',
            },
          },
          scenarios: [
            {
              config: [
                {
                  vars: {
                    input: ['a', 'b'],
                  },
                  options: {
                    disableVarExpansion,
                  },
                },
              ],
              tests: [],
            },
          ],
        },
        evaluation,
        {
          exactHistoricalSelection: {
            writeEnabled: false,
            eligible: async (cases) => cases,
            select,
          },
        },
        createInMemoryRuntime(new InMemoryEvaluationStore(evaluation)),
      );
      expect(select).toHaveBeenCalledOnce();
      expect(transform).toHaveBeenCalledOnce();
      expect(mockApiProvider.callApi).not.toHaveBeenCalled();
    },
  );
  it('rejects a required historical replay with no committed plan before provider calls', async () => {
    const evaluation = createInMemoryEvaluation({
      runtimeOptions: {
        exactHistoricalReplayRequired: true,
      },
    });
    const suite: TestSuite = {
      providers: [mockApiProvider],
      prompts: [toPrompt('Test prompt')],
      tests: [
        {
          vars: {
            input: 'a',
          },
        },
      ],
    };
    await expect(
      evaluate(
        suite,
        evaluation,
        {},
        createInMemoryRuntime(new InMemoryEvaluationStore(evaluation)),
      ),
    ).rejects.toThrow('prepared exact historical');
    expect(mockApiProvider.callApi).not.toHaveBeenCalled();
  });
  it('replays a bound synthetic scenario source with its current singular target', async () => {
    const target: ApiProvider = {
      id: () => 'qa-current-scenario-target',
      callApi: vi.fn().mockResolvedValue({
        output: 'current-target',
      }),
    };
    const suite: TestSuite = {
      providers: [mockApiProvider],
      prompts: [toPrompt('Test {{input}}')],
      tests: [],
      scenarios: [
        {
          config: [{}],
          tests: [
            {
              vars: {
                input: 'authored',
              },
              provider: target,
            },
          ],
        },
      ],
    };
    const initial = createInMemoryEvaluation();
    await evaluate(
      suite,
      initial,
      {
        exactHistoricalSelection: {
          writeEnabled: true,
          eligible: async (candidates) => candidates,
          select: async (candidates) => {
            const scenario = candidates.find((candidate) => candidate.source.kind === 'scenario')!;
            return [
              {
                source: scenario.source,
                test: {
                  ...scenario.test,
                  vars: {
                    input: 'generated',
                  },
                  provider: target,
                },
              },
            ];
          },
        },
      },
      createInMemoryRuntime(new InMemoryEvaluationStore(initial)),
    );
    const plan = initial.runtimeOptions?.exactHistoricalReplay;
    expect(plan?.cases[0].source).toEqual({
      kind: 'scenario',
      scenarioIndex: 0,
      variantIndex: 0,
      testIndex: 0,
    });
    expect(plan?.cases[0].providerIdentity).toMatchObject({
      id: 'qa-current-scenario-target',
    });
    expect(target.callApi).toHaveBeenCalledOnce();
    vi.mocked(target.callApi).mockClear();
    const resumed = createInMemoryEvaluation({
      runtimeOptions: {
        exactHistoricalReplay: plan,
      },
    });
    await evaluate(suite, resumed, {}, createInMemoryRuntime(new InMemoryEvaluationStore(resumed)));
    expect(target.callApi).toHaveBeenCalledOnce();
    expect(resumed.results[0].testCase.vars).toEqual({
      input: 'generated',
    });
  });
  it('restores a synthetic scenario variant provider on resume without authored tests', async () => {
    const target: ApiProvider = {
      id: () => 'qa-current-variant-provider',
      callApi: vi.fn().mockResolvedValue({
        output: 'current-variant',
      }),
    };
    const suite: TestSuite = {
      providers: [mockApiProvider],
      prompts: [toPrompt('Test {{input}}')],
      defaultTest: {
        provider: {
          id: 'file:///nonexistent/qa-irrelevant-default.cjs',
        },
      },
      tests: [],
      scenarios: [
        {
          config: [
            {
              provider: target,
            },
          ],
          tests: [],
        },
      ],
    };
    const initial = createInMemoryEvaluation();
    await evaluate(
      suite,
      initial,
      {
        exactHistoricalSelection: {
          writeEnabled: true,
          eligible: async (candidates) => candidates,
          select: async () => [
            {
              source: {
                kind: 'scenario',
                scenarioIndex: 0,
                variantIndex: 0,
                testIndex: -1,
              },
              test: {
                vars: {
                  input: 'generated',
                },
                provider: target,
              },
            },
          ],
        },
      },
      createInMemoryRuntime(new InMemoryEvaluationStore(initial)),
    );
    const plan = initial.runtimeOptions?.exactHistoricalReplay;
    expect(plan?.cases[0].providerIdentity).toMatchObject({
      id: 'qa-current-variant-provider',
    });
    expect(target.callApi).toHaveBeenCalledOnce();
    vi.mocked(target.callApi).mockClear();
    vi.mocked(mockApiProvider.callApi).mockClear();
    const resumed = createInMemoryEvaluation({
      runtimeOptions: {
        exactHistoricalReplay: plan,
      },
    });
    await evaluate(suite, resumed, {}, createInMemoryRuntime(new InMemoryEvaluationStore(resumed)));
    expect(target.callApi).toHaveBeenCalledOnce();
    expect(mockApiProvider.callApi).not.toHaveBeenCalled();
    vi.mocked(target.callApi).mockClear();
    const changed: ApiProvider = {
      id: () => 'qa-changed-variant-provider',
      callApi: vi.fn().mockResolvedValue({
        output: 'changed',
      }),
    };
    const changedSuite: TestSuite = {
      ...suite,
      scenarios: [
        {
          config: [
            {
              provider: changed,
            },
          ],
          tests: [],
        },
      ],
    };
    const rejected = createInMemoryEvaluation({
      runtimeOptions: {
        exactHistoricalReplay: plan,
      },
    });
    await expect(
      evaluate(
        changedSuite,
        rejected,
        {},
        createInMemoryRuntime(new InMemoryEvaluationStore(rejected)),
      ),
    ).rejects.toThrow('Could not resolve a prepared historical provider');
    expect(target.callApi).not.toHaveBeenCalled();
    expect(changed.callApi).not.toHaveBeenCalled();
  });
  it('retains the default provider for a synthetic scenario without a variant override', async () => {
    const target: ApiProvider = {
      id: () => 'qa-default-synthetic-provider',
      callApi: vi.fn().mockResolvedValue({
        output: 'default-target',
      }),
    };
    const suite: TestSuite = {
      providers: [mockApiProvider],
      prompts: [toPrompt('Test {{input}}')],
      defaultTest: {
        provider: target,
      },
      tests: [],
      scenarios: [
        {
          config: [{}],
          tests: [],
        },
      ],
    };
    const initial = createInMemoryEvaluation();
    await evaluate(
      suite,
      initial,
      {
        exactHistoricalSelection: {
          writeEnabled: true,
          eligible: async (candidates) => candidates,
          select: async () => [
            {
              source: {
                kind: 'scenario',
                scenarioIndex: 0,
                variantIndex: 0,
                testIndex: -1,
              },
              test: {
                vars: {
                  input: 'generated',
                },
                provider: target,
              },
            },
          ],
        },
      },
      createInMemoryRuntime(new InMemoryEvaluationStore(initial)),
    );
    const plan = initial.runtimeOptions?.exactHistoricalReplay;
    expect(target.callApi).toHaveBeenCalledOnce();
    vi.mocked(target.callApi).mockClear();
    const resumed = createInMemoryEvaluation({
      runtimeOptions: {
        exactHistoricalReplay: plan,
      },
    });
    await evaluate(suite, resumed, {}, createInMemoryRuntime(new InMemoryEvaluationStore(resumed)));
    expect(target.callApi).toHaveBeenCalledOnce();
  });
  it('saves effective defaults in a prepared plan and does not remerge changed defaults on replay', async () => {
    const initial = createInMemoryEvaluation();
    const suite: TestSuite = {
      providers: [mockApiProvider],
      prompts: [toPrompt('Test prompt')],
      defaultTest: {
        options: {
          prefix: 'old-',
          transformVars: '({ input: vars.input + "!" })',
        },
      },
      tests: [
        {
          vars: {
            input: 'a',
          },
          metadata: {
            role: 'keep',
          },
        },
      ],
    };
    await evaluate(
      suite,
      initial,
      {
        exactHistoricalSelection: {
          writeEnabled: true,
          eligible: async (candidates) => candidates,
          select: async (candidates) => candidates,
        },
      },
      createInMemoryRuntime(new InMemoryEvaluationStore(initial)),
    );
    const plan = initial.runtimeOptions?.exactHistoricalReplay;
    expect(plan?.cases).toHaveLength(1);
    expect(plan?.cases[0].test.options).toMatchObject({
      prefix: 'old-',
    });
    expect(plan?.cases[0].test.options?.transformVars).toBeUndefined();
    expect(plan?.cases[0].test.vars).toEqual({ input: 'a!' });
    const resumed = createInMemoryEvaluation({
      runtimeOptions: {
        exactHistoricalReplay: plan,
      },
    });
    await evaluate(
      {
        ...suite,
        defaultTest: {
          options: {
            prefix: 'new-',
            transformVars: '(() => { throw new Error("again"); })()',
          },
        },
      },
      resumed,
      {},
      createInMemoryRuntime(new InMemoryEvaluationStore(resumed)),
    );
    expect(resumed.results[0].prompt.raw).toBe('old-Test prompt');
    expect(resumed.results[0].testCase.vars).toEqual({ input: 'a!' });
  });
  it('does not load a newly configured scorer while restoring a prepared case', async () => {
    const initial = createInMemoryEvaluation();
    const suite: TestSuite = {
      providers: [mockApiProvider],
      prompts: [toPrompt('Test prompt')],
      tests: [
        {
          vars: {
            input: 'a',
          },
        },
      ],
    };
    await evaluate(
      suite,
      initial,
      {
        exactHistoricalSelection: {
          writeEnabled: true,
          eligible: async (candidates) => candidates,
          select: async (candidates) => candidates,
        },
      },
      createInMemoryRuntime(new InMemoryEvaluationStore(initial)),
    );
    const resumed = createInMemoryEvaluation({
      runtimeOptions: {
        exactHistoricalReplay: initial.runtimeOptions?.exactHistoricalReplay,
      },
    });
    await evaluate(
      {
        ...suite,
        defaultTest: {
          assertScoringFunction: 'file://./missing-current-scorer.js',
        },
      },
      resumed,
      {},
      createInMemoryRuntime(new InMemoryEvaluationStore(resumed)),
    );
    expect(resumed.results).toHaveLength(1);
    expect(resumed.results[0].testCase.assertScoringFunction).toBeUndefined();
  });
  it('keeps the saved plan unchanged when beforeEach mutates nested test values', async () => {
    const initial = createInMemoryEvaluation();
    const suite: TestSuite = {
      providers: [mockApiProvider],
      prompts: [toPrompt('Test prompt')],
      tests: [
        {
          vars: {
            input: 'original',
          },
          metadata: {
            role: 'keep',
          },
        },
      ],
    };
    await evaluate(
      suite,
      initial,
      {
        exactHistoricalSelection: {
          writeEnabled: true,
          eligible: async (candidates) => candidates,
          select: async (candidates) => candidates,
        },
      },
      createInMemoryRuntime(new InMemoryEvaluationStore(initial)),
    );
    const plan = initial.runtimeOptions?.exactHistoricalReplay;
    const resumed = createInMemoryEvaluation({
      runtimeOptions: {
        exactHistoricalReplay: plan,
      },
    });
    vi.mocked(runExtensionHook).mockImplementation(async (_extensions, hook, context) => {
      if (hook === 'beforeEach' && 'test' in context) {
        context.test.vars!.input = 'mutated';
        context.test.metadata!.role = 'changed';
      }
      return context;
    });
    await evaluate(suite, resumed, {}, createInMemoryRuntime(new InMemoryEvaluationStore(resumed)));
    expect(resumed.results[0].vars.input).toBe('mutated');
    expect(plan?.cases[0].test.vars).toEqual({
      input: 'original',
    });
    expect(plan?.cases[0].test.metadata).toEqual({
      role: 'keep',
    });
  });
  it('restores the current default target for a synthetic historical case', async () => {
    const target: ApiProvider = {
      id: () => 'current-default-target',
      callApi: vi.fn(async () => ({
        output: 'ok',
      })),
    };
    const suite: TestSuite = {
      providers: [mockApiProvider],
      prompts: [toPrompt('Test prompt')],
      tests: [],
      defaultTest: {
        provider: target,
      },
    };
    const initial = createInMemoryEvaluation();
    await evaluate(
      suite,
      initial,
      {
        exactHistoricalSelection: {
          writeEnabled: true,
          eligible: async (candidates) => candidates,
          select: async () => [
            {
              source: {
                kind: 'top-level',
                testIndex: -1,
              },
              test: {
                vars: {
                  input: 'a',
                },
              },
            },
          ],
        },
      },
      createInMemoryRuntime(new InMemoryEvaluationStore(initial)),
    );
    const plan = initial.runtimeOptions?.exactHistoricalReplay;
    expect(plan?.cases[0].providerIdentity).toEqual({
      id: 'current-default-target',
    });
    const resumed = createInMemoryEvaluation({
      runtimeOptions: {
        exactHistoricalReplay: plan,
      },
    });
    await evaluate(suite, resumed, {}, createInMemoryRuntime(new InMemoryEvaluationStore(resumed)));
    expect(target.callApi).toHaveBeenCalledTimes(2);
    const changed = createInMemoryEvaluation({
      runtimeOptions: {
        exactHistoricalReplay: plan,
      },
    });
    await expect(
      evaluate(
        {
          ...suite,
          defaultTest: {
            provider: {
              ...target,
              id: () => 'changed-target',
            },
          },
        },
        changed,
        {},
        createInMemoryRuntime(new InMemoryEvaluationStore(changed)),
      ),
    ).rejects.toThrow('Could not resolve a prepared historical provider for replay');
    expect(target.callApi).toHaveBeenCalledTimes(2);
    const removed = createInMemoryEvaluation({
      runtimeOptions: {
        exactHistoricalReplay: plan,
      },
    });
    await expect(
      evaluate(
        {
          ...suite,
          defaultTest: undefined,
        },
        removed,
        {},
        createInMemoryRuntime(new InMemoryEvaluationStore(removed)),
      ),
    ).rejects.toThrow('Could not resolve a prepared historical provider for replay');
    const withoutDefault = createInMemoryEvaluation();
    await evaluate(
      {
        ...suite,
        defaultTest: undefined,
      },
      withoutDefault,
      {
        exactHistoricalSelection: {
          writeEnabled: true,
          eligible: async (candidates) => candidates,
          select: async () => [
            {
              source: {
                kind: 'top-level',
                testIndex: -1,
              },
              test: {
                vars: {
                  input: 'a',
                },
              },
            },
          ],
        },
      },
      createInMemoryRuntime(new InMemoryEvaluationStore(withoutDefault)),
    );
    expect(
      withoutDefault.runtimeOptions?.exactHistoricalReplay?.cases[0].providerIdentity,
    ).toBeUndefined();
    const added = createInMemoryEvaluation({
      runtimeOptions: {
        exactHistoricalReplay: withoutDefault.runtimeOptions?.exactHistoricalReplay,
      },
    });
    await expect(
      evaluate(suite, added, {}, createInMemoryRuntime(new InMemoryEvaluationStore(added))),
    ).rejects.toThrow('Prepared historical provider changed before replay');
    expect(target.callApi).toHaveBeenCalledTimes(2);
  });
  it('rejects malformed prepared plans and prompt generation before provider calls', async () => {
    const suite: TestSuite = {
      providers: [mockApiProvider],
      prompts: [toPrompt('Test prompt')],
      tests: [
        {
          vars: {
            input: 'a',
          },
        },
      ],
    };
    const malformed = createInMemoryEvaluation({
      runtimeOptions: {
        exactHistoricalReplay: {
          version: 2,
          cases: [],
        } as any,
      },
    });
    await expect(
      evaluate(suite, malformed, {}, createInMemoryRuntime(new InMemoryEvaluationStore(malformed))),
    ).rejects.toThrow('Invalid prepared exact historical replay plan');
    expect(mockApiProvider.callApi).not.toHaveBeenCalled();
    const fresh = createInMemoryEvaluation();
    await expect(
      evaluate(
        suite,
        fresh,
        {
          generateSuggestions: true,
          exactHistoricalSelection: {
            writeEnabled: true,
            eligible: async (candidates) => candidates,
            select: async (candidates) => candidates,
          },
        },
        createInMemoryRuntime(new InMemoryEvaluationStore(fresh)),
      ),
    ).rejects.toThrow('Prompt suggestions cannot run');
    expect(generatePrompts).not.toHaveBeenCalled();
    expect(mockApiProvider.callApi).not.toHaveBeenCalled();
  });
  it('refuses to save a plan that the persisted strip policy would remove', async () => {
    const record = new Eval(
      {
        env: {
          PROMPTFOO_STRIP_TEST_VARS: 'true',
        },
      },
      {
        id: randomUUID(),
        persisted: false,
      },
    );
    const store = new EvalEvaluationStore(record);
    await expect(
      store.saveExactHistoricalReplay({
        version: 1,
        cases: [],
      }),
    ).rejects.toThrow('Could not safely save the prepared exact historical selection');
    expect(record.runtimeOptions?.exactHistoricalReplay).toBeUndefined();
  });
  it('keeps an existing plan when a strip policy is enabled before replay', async () => {
    const suite: TestSuite = {
      providers: [mockApiProvider],
      prompts: [toPrompt('Test prompt')],
      tests: [
        {
          vars: {
            input: 'a',
          },
        },
      ],
    };
    const initial = createInMemoryEvaluation();
    await evaluate(
      suite,
      initial,
      {
        exactHistoricalSelection: {
          writeEnabled: true,
          eligible: async (candidates) => candidates,
          select: async (candidates) => candidates,
        },
      },
      createInMemoryRuntime(new InMemoryEvaluationStore(initial)),
    );
    const plan = initial.runtimeOptions?.exactHistoricalReplay;
    expect(plan?.cases).toHaveLength(1);
    expect(mockApiProvider.callApi).toHaveBeenCalledTimes(1);
    for (const flag of [
      'PROMPTFOO_STRIP_TEST_VARS',
      'PROMPTFOO_STRIP_METADATA',
      'PROMPTFOO_STRIP_PROMPT_TEXT',
      'PROMPTFOO_STRIP_RESPONSE_OUTPUT',
      'PROMPTFOO_STRIP_GRADING_RESULT',
    ] as const) {
      for (const envSource of ['current suite', 'stored config'] as const) {
        const env = {
          [flag]: 'true',
        };
        const resumed = createInMemoryEvaluation({
          config:
            envSource === 'stored config'
              ? {
                  env,
                }
              : {},
          runtimeOptions: {
            exactHistoricalReplay: plan,
          },
        });
        await expect(
          evaluate(
            envSource === 'current suite'
              ? {
                  ...suite,
                  env,
                }
              : suite,
            resumed,
            {},
            createInMemoryRuntime(new InMemoryEvaluationStore(resumed)),
          ),
        ).rejects.toThrow('Could not safely save the prepared exact historical selection');
        expect(mockApiProvider.callApi).toHaveBeenCalledTimes(1);
        expect(resumed.runtimeOptions?.exactHistoricalReplay).toEqual(plan);
      }
    }
    const retried = createInMemoryEvaluation({
      runtimeOptions: {
        exactHistoricalReplay: plan,
      },
    });
    await evaluate(suite, retried, {}, createInMemoryRuntime(new InMemoryEvaluationStore(retried)));
    expect(mockApiProvider.callApi).toHaveBeenCalledTimes(2);
    expect(retried.runtimeOptions?.exactHistoricalReplay).toEqual(plan);
  });
  it('checks strip flags applied by beforeAll before replaying a prepared plan', async () => {
    const suite: TestSuite = {
      providers: [mockApiProvider],
      prompts: [toPrompt('Test prompt')],
      tests: [
        {
          vars: {
            input: 'a',
          },
        },
      ],
      extensions: ['file://./before-all.js'],
    };
    const plan = {
      version: 1 as const,
      cases: [
        {
          source: {
            kind: 'top-level' as const,
            testIndex: 0,
          },
          test: {
            vars: {
              input: 'a',
            },
          },
        },
      ],
    };
    vi.mocked(runExtensionHook).mockImplementation(async (_extensions, hook, context) =>
      hook === 'beforeAll' && 'suite' in context
        ? {
            ...context,
            suite: {
              ...context.suite,
              env: {
                PROMPTFOO_STRIP_TEST_VARS: 'true',
              } as TestSuite['env'],
            },
          }
        : context,
    );
    const resumed = createInMemoryEvaluation({
      runtimeOptions: {
        exactHistoricalReplay: plan,
      },
    });
    await expect(
      evaluate(suite, resumed, {}, createInMemoryRuntime(new InMemoryEvaluationStore(resumed))),
    ).rejects.toThrow('Could not safely save the prepared exact historical selection');
    expect(mockApiProvider.callApi).not.toHaveBeenCalled();
    expect(resumed.runtimeOptions?.exactHistoricalReplay).toEqual(plan);
  });
  it('rejects ambiguous current provider identities even when one case would be selected', async () => {
    const makeTarget = (marker: string): ApiProvider => ({
      id: () => 'same-target',
      label: 'same-label',
      callApi: vi.fn(async () => ({
        output: marker,
      })),
    });
    const first = makeTarget('first');
    const second = makeTarget('second');
    const suite: TestSuite = {
      providers: [mockApiProvider],
      prompts: [toPrompt('Test prompt')],
      tests: [
        {
          vars: {
            input: 'first',
          },
          provider: first,
        },
        {
          vars: {
            input: 'second',
          },
          provider: second,
        },
      ],
    };
    const evaluation = createInMemoryEvaluation();
    await expect(
      evaluate(
        suite,
        evaluation,
        {
          exactHistoricalSelection: {
            writeEnabled: true,
            eligible: async (candidates) => candidates,
            select: async (candidates) => candidates.slice(0, 1),
          },
        },
        createInMemoryRuntime(new InMemoryEvaluationStore(evaluation)),
      ),
    ).rejects.toThrow('distinct providers with the same id and label');
    expect(first.callApi).not.toHaveBeenCalled();
    expect(second.callApi).not.toHaveBeenCalled();
    const noWrite = createInMemoryEvaluation();
    await evaluate(
      suite,
      noWrite,
      {
        exactHistoricalSelection: {
          writeEnabled: false,
          eligible: async (candidates) => candidates,
          select: async (candidates) => candidates.slice(0, 1),
        },
      },
      createInMemoryRuntime(new InMemoryEvaluationStore(noWrite)),
    );
    expect(first.callApi).toHaveBeenCalledTimes(1);
    expect(second.callApi).not.toHaveBeenCalled();
  });
  it('applies the global range to the suite after beforeAll adds a scenario', async () => {
    vi.mocked(runExtensionHook).mockImplementation(async (_extensions, hook, context) => {
      if (hook === 'beforeAll' && 'suite' in context) {
        return {
          ...context,
          suite: {
            ...context.suite,
            scenarios: [
              {
                config: [{}],
                tests: [
                  {
                    vars: {
                      input: 'C',
                    },
                  },
                ],
              },
            ],
          },
        };
      }
      return context;
    });
    const evaluation = createInMemoryEvaluation();
    await evaluate(
      {
        providers: [mockApiProvider],
        prompts: [toPrompt('{{input}}')],
        tests: [
          {
            vars: {
              input: 'A',
            },
          },
          {
            vars: {
              input: 'B',
            },
          },
        ],
        extensions: ['file://./before-all.js'],
      },
      evaluation,
      {
        filterRange: '1:3',
        exactHistoricalSelection: {
          writeEnabled: false,
          eligible: async (candidates) => candidates,
          select: async (candidates) => candidates,
        },
      },
      createInMemoryRuntime(new InMemoryEvaluationStore(evaluation)),
    );
    expect(evaluation.results.map((result) => result.vars.input)).toEqual(['B', 'C']);
  });
  it('marks a normal row when its target label will be sanitized on persistence', async () => {
    const evaluation = createInMemoryEvaluation();
    const target: ApiProvider = {
      id: () => 'safe-target',
      label: 'sk-proj-QAFakeOnlyOpaqueSecret1234567890',
      callApi: vi.fn(async () => ({
        output: 'ok',
      })),
    };
    await evaluate(
      {
        providers: [mockApiProvider],
        prompts: [toPrompt('Test prompt')],
        tests: [
          {
            provider: target,
          },
        ],
      },
      evaluation,
      {},
      createInMemoryRuntime(new InMemoryEvaluationStore(evaluation)),
    );
    expect(evaluation.results).toHaveLength(1);
    expect(evaluation.results[0].success).toBe(true);
    expect(evaluation.results[0].metadata?.__promptfoo).toMatchObject({
      evalOrigin: 'top-level',
      targetIdentityRedacted: true,
    });
  });
  it('persists top-level and scenario origins when beforeEach replaces test objects', async () => {
    const evaluation = createInMemoryEvaluation();
    vi.mocked(runExtensionHook).mockImplementation(async (_extensions, hook, context) => {
      if (hook === 'beforeEach' && 'test' in context) {
        return {
          ...context,
          test: Object.freeze(Object.fromEntries(Object.entries(context.test))),
        };
      }
      if (hook === 'afterEach' && 'result' in context) {
        return {
          ...context,
          result: {
            ...context.result,
            metadata: {
              ...context.result.metadata,
              __promptfoo: {
                targetIdentityRedacted: true,
              },
            },
          },
        };
      }
      return context;
    });
    await evaluate(
      {
        providers: [mockApiProvider],
        prompts: [toPrompt('Test prompt')],
        tests: [
          {
            vars: {
              caseId: 'top',
            },
          },
        ],
        scenarios: [
          {
            config: [{}],
            tests: [
              {
                vars: {
                  caseId: 'scenario',
                },
              },
            ],
          },
        ],
        extensions: ['local hook'],
      },
      evaluation,
      {},
      createInMemoryRuntime(new InMemoryEvaluationStore(evaluation)),
    );
    expect(evaluation.results.map((result) => result.metadata?.__promptfoo?.evalOrigin)).toEqual([
      'top-level',
      'scenario',
    ]);
    expect(evaluation.results[1].testCase.metadata?.conversationId).toBe('__scenario_0__');
    expect(
      evaluation.results.every(
        (result) => result.metadata?.__promptfoo?.targetIdentityRedacted === undefined,
      ),
    ).toBe(true);
  });
  it.each([
    {
      name: 'safe target',
      id: 'slow-provider',
      label: undefined,
      redacted: false,
    },
    {
      name: 'unsafe label',
      id: 'slow-provider',
      label: 'https://example.invalid?api_key=fake-secret',
      redacted: true,
    },
    {
      name: 'unsafe ID',
      id: 'https://example.invalid?api_key=fake-secret',
      label: 'safe-label',
      redacted: true,
    },
    {
      name: 'opaque secret label',
      id: 'slow-provider',
      label: 'sk-proj-QAFakeOnlyOpaqueSecret1234567890',
      redacted: true,
    },
    {
      name: 'opaque secret ID',
      id: 'sk-proj-QAFakeOnlyOpaqueSecret1234567890',
      label: 'safe-label',
      redacted: true,
    },
  ])('persists per-call timeout rows without streaming them for $name', async (target) => {
    vi.useFakeTimers();
    const resultWriter = createResultWriter();
    const runtime = createRuntime([resultWriter]);
    const evalRecord = createEvalRecord();
    const appendResult = vi.spyOn(evalRecord, 'addResult');
    const slowProvider: ApiProvider = {
      id: () => target.id,
      label: target.label,
      callApi: vi.fn<ApiProvider['callApi']>((_prompt, _context, options) => {
        return new Promise<never>((_resolve, reject) => {
          const rejectAbort = () => {
            const error = new Error('Operation aborted');
            error.name = 'AbortError';
            reject(error);
          };
          if (options?.abortSignal?.aborted) {
            rejectAbort();
            return;
          }
          options?.abortSignal?.addEventListener('abort', rejectAbort, {
            once: true,
          });
        });
      }),
    };
    const testSuite: TestSuite = {
      providers: [mockApiProvider],
      prompts: [toPrompt('Test prompt')],
      tests: [
        {
          provider: slowProvider,
        },
      ],
    };
    try {
      const evaluation = evaluate(
        testSuite,
        evalRecord,
        {
          timeoutMs: 10,
        },
        runtime,
      );
      await vi.advanceTimersByTimeAsync(10);
      await evaluation;
      expect(appendResult).toHaveBeenCalledOnce();
      const saved = appendResult.mock.calls[0][0];
      expect(saved.metadata?.__promptfoo?.targetIdentityRedacted).toBe(
        target.redacted || undefined,
      );
      expect(saved.testCase.provider).toEqual(
        target.id.includes('api_key') || target.id.startsWith('sk-proj-')
          ? undefined
          : {
              id: target.id,
              ...(target.label &&
                !target.redacted && {
                  label: target.label,
                }),
            },
      );
      expect(JSON.stringify(saved)).not.toContain('fake-secret');
      expect(JSON.stringify(saved)).not.toContain('QAFakeOnlyOpaqueSecret');
      expect(resultWriter.write).not.toHaveBeenCalled();
      expect(resultWriter.close).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });
});

migrate(() => migrateDatabase());
setupCase(() => {
  vi.clearAllMocks();
});
release(() => {
  vi.restoreAllMocks();
});
