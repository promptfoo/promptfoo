import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import cliState from '../../src/cliState';
import * as esm from '../../src/esm';
import { evaluate } from '../../src/evaluator';
import {
  type InMemoryEvaluation,
  InMemoryEvaluationStore,
} from '../../src/evaluator/inMemoryStore';
import logger from '../../src/logger';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import { generateIdFromPrompt } from '../../src/models/prompt';
import { EvalEvaluationStore } from '../../src/node/evaluationStore';
import { nodeEvaluatorRuntime } from '../../src/node/evaluatorRuntime';
import { providerRegistry } from '../../src/providers/providerRegistry';
import { generatePrompts } from '../../src/suggestions';
import { ResultFailureReason } from '../../src/types/index';
import { promptYesNo } from '../../src/util/readline';
import { createEmptyTokenUsage } from '../../src/util/tokenUsageUtils';
import { createEvaluateResult } from '../factories/eval';
import { createMockProvider } from '../factories/provider';
import { createDeferred } from '../util/utils';
import { toPrompt } from './helpers';

import type { CompletedPrompt, Prompt, TestSuite } from '../../src/types/index';

vi.mock('../../src/suggestions', () => ({ generatePrompts: vi.fn() }));
vi.mock('../../src/util/readline', () => ({ promptYesNo: vi.fn() }));
beforeAll(() => runDbMigrations());
afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.useRealTimers();
  cliState.resume = false;
  cliState.retryMode = false;
  delete cliState._retryErrorResultIds;
});

const echo = (label?: string) =>
  createMockProvider({
    id: 'echo',
    label,
    callApi: async (input) => ({ output: input }),
  });
const target = echo();
const original = toPrompt('original');
const authored = { raw: 'hello', label: 'shared', id: 'first' };
const other = { ...authored, id: 'second' };
const singleStep = () => ({ prompts: [original], providers: [target], tests: [{}] });

function createResultWriter() {
  return {
    write: vi.fn().mockResolvedValue(undefined),
    close: vi.fn().mockResolvedValue(undefined),
  };
}

function streaming(...additionalWriters: ReturnType<typeof createResultWriter>[]) {
  const writer = createResultWriter();
  const record = new Eval({ outputPath: 'results.jsonl' });
  const createResultWriters = vi.fn(() => [writer, ...additionalWriters]);
  const run = (options: Options = {}) =>
    evaluate(singleStep(), record, options, {
      createEvaluationStore: (evaluation: Eval) => new EvalEvaluationStore(evaluation),
      createResultWriters,
    });
  return { writer, record, createResultWriters, run };
}

function memory(
  prompts: CompletedPrompt[] = [],
  persisted = true,
  writers: ReturnType<typeof createResultWriter>[] = [],
) {
  const evaluation: InMemoryEvaluation = {
    id: 'in-memory-eval',
    config: {},
    persisted,
    prompts,
    results: [],
    vars: [],
    resultPersistenceFailed: false,
    finalResults: [],
    failedResults: [],
  };
  const store = new InMemoryEvaluationStore(evaluation);
  const runtime = { createEvaluationStore: () => store, createResultWriters: vi.fn(() => writers) };
  return { evaluation, store, runtime };
}

const saved = (prompt: Prompt, provider = 'echo') => ({
  ...prompt,
  id: generateIdFromPrompt(prompt),
  provider,
});
const restore = { restorePromptColumns: true };
type Options = Parameters<typeof evaluate>[2];

function resume(
  columns: CompletedPrompt[],
  changes: Partial<TestSuite>,
  options: Options = restore,
) {
  cliState.resume = true;
  const { evaluation, runtime } = memory(columns);
  return evaluate({ ...singleStep(), ...changes }, evaluation, options, runtime);
}
const incompatible = 'saved provider/prompt columns differ. Start a new evaluation';
async function expectRefused(
  columns: CompletedPrompt[],
  changes: Partial<TestSuite>,
  message: string,
  options: Options = restore,
) {
  cliState.resume = true;
  const writer = createResultWriter();
  const { evaluation, store, runtime } = memory(structuredClone(columns), true, [writer]);
  const suite = { ...singleStep(), ...changes };
  const writes = [
    vi.spyOn(store, 'appendPrompts'),
    vi.spyOn(store, 'appendResult'),
    vi.spyOn(store, 'save'),
    writer.write,
  ];
  await expect(evaluate(suite, evaluation, options, runtime)).rejects.toThrow(message);
  for (const write of writes) {
    expect(write).not.toHaveBeenCalled();
  }
  for (const provider of suite.providers) {
    expect(provider.callApi).not.toHaveBeenCalled();
  }
  expect(writer.close).toHaveBeenCalledOnce();
  expect(evaluation.prompts).toEqual(columns);
  expect(evaluation.results).toEqual([]);
}

function extension(edit: (suite: TestSuite) => TestSuite) {
  vi.spyOn(esm, 'importModule').mockResolvedValue({
    beforeAll: ({ suite }: { suite: TestSuite }) => ({ suite: edit(suite) }),
  });
  return ['file://hook.js:beforeAll'];
}

function successfulIndices(evaluation: InMemoryEvaluation) {
  for (const result of evaluation.results) {
    expect(result.success).toBe(true);
  }
  return evaluation.results.map((r) => r.promptIdx);
}

async function expectDeadlineReleased() {
  await vi.advanceTimersByTimeAsync(9999);
  const abort = vi.spyOn(AbortController.prototype, 'abort');
  vi.advanceTimersByTime(1);
  expect(abort).not.toHaveBeenCalled();
  abort.mockRestore();
}

it('resumes an in-memory evaluation without repeating completed calls or leaving its deadline armed', async () => {
  vi.useFakeTimers();
  const { evaluation, store, runtime } = memory([], false);
  evaluation.config.outputPath = 'in-memory.jsonl';
  const suite = singleStep();
  if (false) {
    // @ts-expect-error Custom evaluation records must provide their own runtime.
    void evaluate(suite, evaluation, {});
  }
  await expect(evaluate(suite, evaluation, { maxEvalTimeMs: 10_000 }, runtime)).resolves.toBe(
    evaluation,
  );
  await expectDeadlineReleased();
  expect(target.callApi.mock.calls[0][1]).toMatchObject({
    evaluationId: 'in-memory-eval',
    evaluationPersisted: false,
  });
  expect(runtime.createResultWriters).toHaveBeenCalledWith('in-memory.jsonl', { append: false });
  expect(evaluation.prompts).toHaveLength(1);
  expect(evaluation.results).toMatchObject([{ success: true, testIdx: 0, promptIdx: 0 }]);
  await store.save();
  cliState.resume = true;
  await expect(evaluate(suite, evaluation, {}, runtime)).resolves.toBe(evaluation);
  expect(target.callApi).toHaveBeenCalledOnce();
  expect(evaluation.results).toMatchObject([{ success: true, testIdx: 0, promptIdx: 0 }]);
});

const first = toPrompt('first');
const second = toPrompt('second');
const setting = (value: number) => ({ ...authored, config: { public: { setting: value } } });

it('releases the deadline after refusing a retry with fewer selected columns', async () => {
  vi.useFakeTimers();
  cliState.retryMode = true;
  await expectRefused(
    [saved(first), saved(second)],
    {
      prompts: [first, second],
      providers: [{ ...target, prompts: ['second'] }],
    },
    incompatible,
    { maxEvalTimeMs: 10000 },
  );
  await expectDeadlineReleased();
});

it.each([
  ['prompt labels', first, second, false],
  [
    'equal labels with different text',
    { ...first, label: 'shared' },
    { ...second, label: 'shared' },
    true,
  ],
  ['equal text with different nested settings', setting(1), setting(2), true],
] as const)('refuses to resume with reordered %s', async (_name, a, b, retry) => {
  cliState.retryMode = retry;
  await expectRefused([saved(a), saved(b)], { prompts: [b, a] }, incompatible, {});
});

it('refuses to resume under a different provider identity', () =>
  expectRefused([saved(first, 'previous')], { prompts: [first] }, incompatible, {}));

it.each([
  {
    name: 'same filtered column',
    previous: { ...second, id: 'legacy' },
    prompts: [first, second],
    selectors: ['second'],
  },
  { name: 'equivalent nested settings', previous: setting(1), prompts: [setting(1)] },
  {
    name: 'empty label and a legacy ID',
    previous: { raw: 'hello', label: '', id: 'custom' },
    prompts: [{ raw: 'hello', label: '' }],
  },
])('resumes a matching route with $name', async ({ previous, prompts, selectors }) => {
  const record = await resume(
    [{ ...previous, provider: 'echo' }],
    { prompts, providers: [{ ...target, prompts: selectors }] },
    {},
  );
  expect(record.prompts).toMatchObject([{ raw: previous.raw, label: previous.label }]);
  expect(record.results).toMatchObject([
    { success: true, promptIdx: 0, response: { output: previous.raw } },
  ]);
  expect(target.callApi).toHaveBeenCalledOnce();
});

it.each([
  ['changed', 'Original {{ name }}', 'Updated {{ name }}'],
  ['added', undefined, 'Updated {{ name }}'],
  ['removed', 'Original {{ name }}', undefined],
  ['empty', '', 'Updated {{ name }}'],
] as const)(
  'uses the saved template for both providers when it was %s',
  async (_, previous, current) => {
    const prompt = { raw: 'Hello {{ name }}', label: 'greeting', id: 'authored' };
    const providers = [echo(), echo()];
    const column = { ...saved(prompt), template: previous };
    const record = await resume([column, { ...column }], {
      providers,
      prompts: [{ ...prompt, template: current }],
      tests: [{ vars: { name: 'world' }, prompts: ['authored'] }],
    });
    for (const p of providers) {
      expect(p.callApi).toHaveBeenCalledOnce();
      const [input, context] = p.callApi.mock.calls[0];
      expect(input).toBe('Hello world');
      expect(context?.prompt.template).toBe(previous ?? prompt.raw);
    }
    expect(record.prompts.map((p) => p.template)).toEqual([previous, previous]);
    expect(successfulIndices(record).sort()).toEqual([0, 1]);
  },
);

it.each(['text', 'template'])('loads saved %s for both extension and provider', async (change) => {
  const callback = () => 'callback result';
  const previous = {
    raw: 'saved',
    label: 'saved',
    config: { public: { setting: 'old' }, callback },
    template: 'old template',
  };
  const current = {
    ...(change === 'text' ? setting(2) : previous),
    id: 'authored',
    template: 'edited template',
  };
  const extensions = extension((suite) => {
    expect(suite.prompts).toMatchObject([previous]);
    const prompt = suite.prompts[0];
    expect(prompt.config.callback()).toBe('callback result');
    const selectors = [prompt.id ?? prompt.label];
    suite.providerPromptMap!.echo = selectors;
    suite.tests = [{ prompts: selectors, assert: [{ type: 'equals', value: prompt.raw }] }];
    return suite;
  });
  const record = await resume([saved(previous)], { prompts: [current], extensions, tests: [] });
  expect(successfulIndices(record)).toEqual([0]);
  expect(target.callApi).toHaveBeenCalledOnce();
  const [input, context] = target.callApi.mock.calls[0];
  expect(input).toBe('saved');
  expect(context?.prompt).toMatchObject({ template: previous.template, config: previous.config });
  expect(current.template).toBe('edited template');
  expect(record.prompts).toMatchObject([previous]);
});

it('recovers one live callable after a JSON hook and executes it for both providers', async () => {
  const callable = vi.fn(async () => 'live output');
  const extensions = extension((suite) => {
    expect(suite.prompts).toMatchObject([{ id: 'first', function: callable }]);
    suite.tests = [
      { prompts: [suite.prompts[0].id!], assert: [{ type: 'equals', value: 'live output' }] },
    ];
    return JSON.parse(JSON.stringify(suite));
  });
  const record = await resume([saved(authored), saved(authored)], {
    prompts: [{ ...authored, function: callable }],
    providers: [echo(), echo()],
    extensions,
    tests: [],
  });
  expect(callable).toHaveBeenCalledTimes(2);
  expect(successfulIndices(record)).toEqual([0, 1]);
});

const history = async ({ vars }: Parameters<NonNullable<Prompt['function']>>[0]) => {
  const turns = (vars._conversation ?? []) as { output: string }[];
  return [...turns.map((turn) => turn.output), vars.question].join(' > ');
};
// Prompts loaded from files wrap the call, so only `raw` names the variable.
const loaded: typeof history = (context) => history(context);
it.each([
  { name: 'JavaScript', raw: String(history), callable: loaded, resumed: false },
  {
    name: 'Python',
    raw: 'def build(c):\n  c["vars"].get("_conversation")',
    callable: loaded,
    resumed: false,
  },
  { name: 'inline', raw: 'Chat history', callable: history, resumed: false },
  { name: 'resumed JavaScript', raw: String(history), callable: loaded, resumed: true },
])('gives $name prompt functions the previous turns', async ({ raw, callable, resumed }) => {
  const prompt = { raw, label: 'history', function: callable };
  // Saved columns come back from the database without their function.
  const columns = resumed ? JSON.parse(JSON.stringify([saved(prompt)])) : [];
  const provider = echo();
  await resume(
    columns,
    {
      prompts: [prompt],
      providers: [provider],
      tests: [{ vars: { question: 'first' } }, { vars: { question: 'second' } }],
    },
    { ...restore, maxConcurrency: 2 },
  );
  expect(provider.callApi.mock.calls.map(([input]) => input)).toEqual(['first', 'first > second']);
});

it.each(['echo', 'saved target'])(
  'restores distinct templates when the hook overrides the %s selector',
  async (mapKey) => {
    const label = 'saved target';
    const providers = [echo(label), echo(label)];
    const templates = ['first saved', 'second saved'];
    const extensions = extension((suite) => {
      expect(suite.prompts.map((p) => [p.id, p.template])).toEqual([
        ['first', 'first saved'],
        ['first', 'second saved'],
      ]);
      for (const provider of suite.providers) {
        provider.prompts = ['excluded'];
      }
      suite.providerPromptMap = { [mapKey]: ['first'] };
      suite.tests = [{ prompts: ['first'], assert: [{ type: 'equals', value: 'hello' }] }];
      return suite;
    });
    const columns = templates.map((template) => ({ ...saved(authored, label), template }));
    const record = await resume(columns, {
      providers,
      prompts: [{ ...authored, template: 'current' }],
      extensions,
      tests: [],
    });
    expect(successfulIndices(record)).toEqual([0, 1]);
    expect(providers.map((p) => p.callApi.mock.calls[0][1]?.prompt.template)).toEqual(templates);
  },
);

it('refuses to send a saved prompt excluded by the provider', () =>
  expectRefused(
    [saved(authored)],
    { prompts: [authored], providers: [{ ...target, prompts: ['second'] }] },
    'provider prompt selectors exclude saved columns',
  ));

it('selects the saved provider and effective default after the beforeAll hook', async () => {
  const unrelated = createMockProvider({ id: 'other' });
  const extensions = extension((suite) => {
    suite.providers.push(target);
    suite.defaultTest = { prompts: [suite.prompts[0].id!] };
    suite.tests = [{ assert: [{ type: 'equals', value: suite.prompts[0].raw }] }];
    return suite;
  });
  const record = await resume([saved(authored)], {
    prompts: [authored],
    providers: [unrelated],
    extensions,
    defaultTest: { prompts: ['ignored'] },
    tests: [{ prompts: ['old'] }],
  });
  expect(unrelated.callApi).not.toHaveBeenCalled();
  expect(target.callApi).toHaveBeenCalledOnce();
  expect(successfulIndices(record)).toEqual([0]);
});

it('refuses to write a hook-edited saved definition', () => {
  const extensions = extension((suite) => {
    suite.prompts[0].config.public.setting = 2;
    return suite;
  });
  return expectRefused(
    [saved(setting(1))],
    { extensions },
    'beforeAll changed saved prompt definitions',
  );
});

it('generates initial suggestions before any columns were saved', async () => {
  vi.mocked(generatePrompts).mockResolvedValueOnce({
    prompts: ['generated'],
    tokensUsed: createEmptyTokenUsage(),
  });
  vi.mocked(promptYesNo).mockResolvedValueOnce(true);
  const record = await resume([], {}, { ...restore, generateSuggestions: true });
  expect(generatePrompts).toHaveBeenCalledWith('original', 1, undefined);
  expect(record.prompts.map((p) => p.raw)).toEqual(['original', 'generated']);
  expect(successfulIndices(record)).toEqual([0, 1]);
});

const providerA = echo('a');
const providerB = echo('b');
const paired = [saved(authored, 'a'), saved(authored, 'b')];
const callable = async () => 'live output';
it.each([
  { name: 'removed provider', columns: paired, providers: [providerA] },
  { name: 'reversed providers', columns: paired, providers: [providerB, providerA] },
  {
    name: 'extra provider with the same label',
    columns: [paired[0]],
    providers: [providerA, echo('a')],
  },
  {
    name: 'changed live function',
    columns: paired,
    providers: [providerA, providerB],
    prompt: { ...authored, raw: 'changed', function: callable },
  },
])('refuses a CLI replay with $name', ({ columns, providers, prompt }) =>
  expectRefused(columns, { providers, prompts: [prompt ?? authored] }, 'Cannot resume evaluation'),
);

const fromFile = { raw: 'hello', label: '../prompt.js', function: callable };
const changed = { ...authored, raw: 'changed', function: callable };
const unlabeled = { ...authored, label: '' };
it.each([
  { name: 'working-directory label', previous: authored, prompts: [authored, fromFile] },
  { name: 'changed function text', previous: authored, prompts: [authored, changed] },
  {
    name: 'unknown snapshot',
    previous: authored,
    prompts: [original, { ...fromFile, raw: 'changed' }],
  },
  {
    name: 'changed function with empty label',
    previous: unlabeled,
    prompts: [unlabeled, { ...changed, label: '' }],
  },
])('refuses to interpret a callable with $name as saved text', ({ previous, prompts }) =>
  expectRefused(
    [{ raw: previous.raw, label: previous.label, provider: 'echo' }],
    { prompts },
    incompatible,
  ),
);

const same = [authored, other];
const selector = { prompts: ['first'] };
const column = saved(authored);
it.each([
  {
    name: 'duplicate prompts by position',
    columns: [column, saved(other)],
    test: { prompts: ['second'] },
    expected: [1],
  },
  {
    name: 'unique saved text next to an excluded callable',
    prompts: [authored, { ...original, id: 'second', function: callable }],
    test: selector,
    expected: [0],
  },
  {
    name: 'ambiguous prompts by label',
    test: { prompts: ['shared'] },
    expected: [0],
  },
  {
    name: 'empty selector',
    test: { prompts: [''] },
    expected: [],
  },
  {
    name: 'excluded provider',
    test: { ...selector, providers: ['other'] },
    expected: [],
  },
])(
  'routes $name to its saved indices',
  async ({ columns = [column], prompts = same, test, expected }) => {
    const headers = structuredClone(columns);
    const record = await resume(headers, { prompts, tests: [test] });
    expect(record.prompts).toMatchObject(columns);
    expect(successfulIndices(record)).toEqual(expected);
    expect(target.callApi).toHaveBeenCalledTimes(expected.length);
  },
);

it.each([
  { name: 'test selector', suite: { tests: [selector] } },
  { name: 'default selector', suite: { defaultTest: selector } },
  {
    name: 'scenario selector',
    suite: { tests: [], scenarios: [{ config: [selector], tests: [{}] }] },
  },
  {
    name: 'missing authored ID',
    suite: { prompts: [authored, { ...other, id: undefined }], tests: [selector] },
  },
  {
    name: 'generated column',
    suite: { prompts: [authored], tests: [selector] },
    columns: [column, saved(original)],
  },
])('refuses an unresolved authored ID from $name', ({ suite, columns }) =>
  expectRefused(
    columns ?? [column],
    { prompts: same, ...suite },
    'saved prompt IDs cannot be matched to test filters',
  ),
);

it('commits the winning comparison through the supplied store', async () => {
  const { evaluation, runtime } = memory();
  await evaluate(
    {
      providers: [target],
      prompts: [toPrompt('hello A'), toPrompt('hello B')],
      tests: [{ assert: [{ type: 'contains', value: 'hello' }, { type: 'max-score' }] }],
    },
    evaluation,
    {},
    runtime,
  );
  const rows = [...evaluation.results].sort((a, b) => a.promptIdx - b.promptIdx);
  expect(rows).toMatchObject([
    { promptIdx: 0, response: { output: 'hello A' }, success: true },
    {
      promptIdx: 1,
      response: { output: 'hello B' },
      success: false,
      failureReason: ResultFailureReason.ASSERT,
    },
  ]);
});

it.each([false, true])('streams the row before closing its writer (resume: %s)', async (resume) => {
  cliState.resume = resume;
  const { writer, record, run, createResultWriters } = streaming();
  writer.write.mockImplementation(async () => {
    expect(record.results).toMatchObject([{ response: { output: 'original' } }]);
    expect(writer.close).not.toHaveBeenCalled();
  });

  await run();
  expect(createResultWriters).toHaveBeenCalledWith('results.jsonl', { append: resume });
  expect(writer.write).toHaveBeenCalledOnce();
  expect(writer.write.mock.calls[0][0].response.output).toBe('original');
  expect(writer.close).toHaveBeenCalledOnce();
});

it('rejects output failures after closing writers', async () => {
  const { writer, run } = streaming();
  writer.write.mockRejectedValue(new Error('output unavailable'));
  await expect(run()).rejects.toThrow('output unavailable');
  expect(writer.close).toHaveBeenCalledOnce();
});

it('warns after a close failure with saved rows and finishes closing writers and registered resources', async () => {
  const healthy = createResultWriter();
  const { writer: failing, record, run } = streaming(healthy);
  failing.close.mockRejectedValue(new Error('close unavailable'));
  const resource = { shutdown: vi.fn(async () => {}) };
  target.callApi.mockImplementationOnce(async () => {
    providerRegistry.register(resource);
    return { output: 'saved' };
  });
  const warn = vi.spyOn(logger, 'warn');
  try {
    await run();
    expect(record.results).toMatchObject([{ response: { output: 'saved' } }]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('close unavailable'));
    expect(failing.close).toHaveBeenCalledOnce();
    expect(healthy.close).toHaveBeenCalledOnce();
    expect(resource.shutdown).toHaveBeenCalledOnce();
  } finally {
    warn.mockRestore();
    providerRegistry.unregister(resource);
  }
});

it.each([true, false])(
  'still streams the row after persistence failure and surfaces a close failure (close fails: %s)',
  async (closeFails) => {
    const { writer, record, run } = streaming();
    if (closeFails) {
      writer.close.mockRejectedValue(new Error('close unavailable'));
    }
    vi.spyOn(record, 'addResult').mockRejectedValue(new Error('database unavailable'));
    const pending = run();
    if (closeFails) {
      await expect(pending).rejects.toThrow('close unavailable');
    } else {
      await pending;
    }
    expect(record.resultPersistenceFailed).toBe(true);
    expect(writer.write).toHaveBeenCalledOnce();
    expect(writer.write.mock.calls[0][0].response.output).toBe('original');
    expect(writer.close).toHaveBeenCalledOnce();
  },
);

it('persists per-call timeout rows without streaming them', async () => {
  vi.useFakeTimers();
  const { writer, record, run } = streaming();
  target.callApi.mockImplementationOnce(
    (_prompt, _ctx, options) =>
      new Promise((_resolve, reject) => {
        options?.abortSignal?.addEventListener('abort', () => reject(options.abortSignal?.reason), {
          once: true,
        });
      }),
  );
  const pending = run({ timeoutMs: 10 });
  await vi.advanceTimersByTimeAsync(10);
  await pending;
  expect(record.results).toMatchObject([
    { success: false, error: expect.stringContaining('timed out after 10ms') },
  ]);
  expect(writer.write).not.toHaveBeenCalled();
  expect(writer.close).toHaveBeenCalledOnce();
});

it('backfills a per-call timeout if its storage write fails at the suite deadline', async () => {
  vi.useFakeTimers();
  const { evaluation, store, runtime } = memory([], false);
  const firstWrite = createDeferred<void>();
  const append = vi.spyOn(store, 'appendResult').mockImplementationOnce(() => firstWrite.promise);
  target.callApi.mockImplementationOnce(
    (_prompt, _ctx, options) =>
      new Promise((_resolve, reject) => {
        options?.abortSignal?.addEventListener('abort', () => reject(options.abortSignal?.reason), {
          once: true,
        });
      }),
  );

  const pending = evaluate(
    singleStep(),
    evaluation,
    { timeoutMs: 10, maxEvalTimeMs: 100 },
    runtime,
  );
  await vi.advanceTimersByTimeAsync(10);
  expect(append).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(90);
  firstWrite.reject(new Error('first write failed'));
  await pending;

  expect(append).toHaveBeenCalledTimes(2);
  expect(evaluation.results).toMatchObject([
    { testIdx: 0, error: 'Evaluation exceeded max duration of 100ms' },
  ]);
});

it('does not inherit Node suite resolution when an explicit runtime omits it', async () => {
  const resolver = vi
    .spyOn(nodeEvaluatorRuntime, 'resolveRuntimeTestSuite')
    .mockImplementation(() => {
      throw new Error('Unexpected Node resolver fallback');
    });
  const { evaluation, runtime } = memory([], false);
  await expect(evaluate(singleStep(), evaluation, {}, runtime)).resolves.toBe(evaluation);
  expect(resolver).not.toHaveBeenCalled();
});

it('excludes errors recorded after retry began', async () => {
  const { evaluation, runtime } = memory();
  const error = { failureReason: ResultFailureReason.ERROR, success: false };
  evaluation.results.push(
    createEvaluateResult({ id: 'selected', testIdx: 0, ...error }),
    createEvaluateResult({ id: 'new', testIdx: 1, ...error }),
  );
  cliState.resume = true;
  cliState.retryMode = true;
  cliState._retryErrorResultIds = ['selected'];
  await evaluate({ ...singleStep(), tests: [{}, {}] }, evaluation, {}, runtime);
  expect(target.callApi).toHaveBeenCalledOnce();
  expect(evaluation.results.map((row) => row.testIdx)).toEqual([0, 1, 0]);
});

it('refuses to retry if a selected error disappeared during setup', async () => {
  const { evaluation, runtime } = memory();
  cliState.resume = true;
  cliState.retryMode = true;
  cliState._retryErrorResultIds = ['missing'];
  await expect(evaluate(singleStep(), evaluation, {}, runtime)).rejects.toThrow(
    'ERROR rows changed',
  );
  expect(target.callApi).not.toHaveBeenCalled();
});

it('retries only recorded errors, leaving genuinely pending pairs for resume', async () => {
  const { evaluation, runtime } = memory();
  const error = { failureReason: ResultFailureReason.ERROR, success: false };
  evaluation.results.push(
    createEvaluateResult({ testIdx: 0, ...error }),
    createEvaluateResult({ testIdx: 1, ...error }),
    createEvaluateResult({ testIdx: 1 }),
  );
  cliState.resume = true;
  cliState.retryMode = true;
  await evaluate({ ...singleStep(), tests: [{}, {}, {}] }, evaluation, {}, runtime);
  expect(target.callApi).toHaveBeenCalledOnce();
  expect(evaluation.results.map((row) => row.testIdx)).toEqual([0, 1, 1, 0]);
});

it.each([false, true])(
  'refuses to replay without a reliable result index (retry: %s)',
  async (retry) => {
    const { evaluation, store, runtime } = memory();
    vi.spyOn(store, 'readCompletedIndexPairs').mockRejectedValue(new Error('lookup failed'));
    cliState.resume = true;
    cliState.retryMode = retry;
    await expect(evaluate(singleStep(), evaluation, {}, runtime)).rejects.toThrow('lookup failed');
    expect(target.callApi).not.toHaveBeenCalled();
  },
);

it('preserves step order on resume', async () => {
  const { evaluation, store, runtime } = memory();
  evaluation.results.push(createEvaluateResult({ testIdx: 1 }));
  const readCompletedIndexPairs = vi.spyOn(store, 'readCompletedIndexPairs');
  cliState.resume = true;
  cliState.retryMode = false;

  const suite = { ...singleStep(), tests: [{}, {}, {}] };
  await evaluate(suite, evaluation, { maxConcurrency: 1 }, runtime);

  expect(readCompletedIndexPairs).toHaveBeenCalledWith({ excludeErrors: false });
  expect(evaluation.results.map((row) => row.testIdx)).toEqual([1, 0, 2]);
});
