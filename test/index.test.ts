import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { setUserEmail } from '../src/globalConfig/accounts';
import * as index from '../src/index';
import { evaluate } from '../src/index';
import logger from '../src/logger';
import Eval from '../src/models/eval';
import * as redteam from '../src/redteam/shared';
import * as share from '../src/share';
import telemetry from '../src/telemetry';
import { setConfigDirectoryPath } from '../src/util/config/manage';
import { createMockProvider } from './factories/provider';
import { mockHttp } from './providers/mockHttp';

import type { EvaluateTestSuite } from '../src/types';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(os.tmpdir(), 'library-eval-'));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rmSync(dir, { recursive: true, force: true });
});

describe('index.ts exports', () => {
  const expectedNamedExports = [
    'ConfigResolutionError',
    'EmailValidationError',
    'EvalRunError',
    'EVENT_SOURCES',
    'isCliEventSource',
    'MAX_SUGGESTIONS_COUNT',
    'PromptSuggestionsRejectedError',
    'ServerError',
    'assertions',
    'buildInputPromptDescription',
    'cache',
    'evaluate',
    'generateTable',
    'getInputDescription',
    'getInputType',
    'getModelPricing',
    'guardrails',
    'isApiProvider',
    'isGradingResult',
    'isProviderOptions',
    'isResultFailureReason',
    'isTransformFunction',
    'loadApiProvider',
    'loadApiProviders',
    'normalizeInputDefinition',
    'normalizeInputs',
    'ProbeLimitExceededError',
    'redteam',
  ];

  const expectedSchemaExports = [
    'AssertionOrSetSchema',
    'AssertionSchema',
    'AssertionSetSchema',
    'AssertionTypeSchema',
    'AtomicTestCaseSchema',
    'BaseAssertionTypesSchema',
    'BaseTokenUsageSchema',
    'CommandLineOptionsSchema',
    'CompletedPromptSchema',
    'CompletionTokenDetailsSchema',
    'ConversationMessageSchema',
    'DerivedMetricSchema',
    'DocumentMediaInjectionPlacementSchema',
    'DocumentMediaInjectionPlacementValues',
    'DocxInjectionPlacementSchema',
    'DocxInjectionPlacementValues',
    'EvalResultsFilterMode',
    'EvaluateOptionsSchema',
    'EventSourceSchema',
    'GradingConfigSchema',
    'InputConfigSchema',
    'InputDefinitionObjectSchema',
    'InputDefinitionSchema',
    'InputTypeSchema',
    'InputTypeValues',
    'InputsSchema',
    'InputsInputSchema',
    'NotPrefixedAssertionTypesSchema',
    'OutputConfigSchema',
    'OutputFileExtension',
    'PartialGenerationError',
    'PluginConfigSchema',
    'PolicyObjectSchema',
    'ProvidersSchema',
    'RedteamTargetManifestSchema',
    'ResultFailureReason',
    'ScenarioSchema',
    'SpecialAssertionTypesSchema',
    'StrategyConfigSchema',
    'TestCaseSchema',
    'TestCasesWithMetadataPromptSchema',
    'TestCasesWithMetadataSchema',
    'TestCaseWithVarsFileSchema',
    'TestGeneratorConfigSchema',
    'TestSuiteConfigSchema',
    'TestSuiteSchema',
    'UnifiedConfigSchema',
    'VarsSchema',
  ];

  it('should not have unexpected exports', () => {
    const actualExports = Object.keys(index)
      .filter((key) => key !== 'default')
      .sort();
    expect(actualExports).toEqual([...expectedNamedExports, ...expectedSchemaExports].sort());
  });

  it('redteam should have expected properties', () => {
    expect(index.redteam).toEqual({
      Base: {
        Grader: expect.any(Function),
        Plugin: expect.any(Function),
      },
      Extractors: {
        extractEntities: expect.any(Function),
        extractMcpToolsInfo: expect.any(Function),
        extractSystemPurpose: expect.any(Function),
      },
      Graders: expect.any(Object),
      Plugins: expect.any(Object),
      Strategies: expect.any(Object),
      generate: expect.any(Function),
      run: expect.any(Function),
    });
  });

  it('default export should match named exports', () => {
    expect(index.default).toEqual({
      assertions: index.assertions,
      cache: index.cache,
      evaluate: index.evaluate,
      getModelPricing: index.getModelPricing,
      guardrails: index.guardrails,
      loadApiProvider: index.loadApiProvider,
      loadApiProviders: index.loadApiProviders,
      redteam: index.redteam,
    });
  });

  it('should export cache with correct methods', () => {
    expect(index.cache).toHaveProperty('getCache');
    expect(index.cache).toHaveProperty('fetchWithCache');
    expect(index.cache).toHaveProperty('enableCache');
    expect(index.cache).toHaveProperty('disableCache');
    expect(index.cache).toHaveProperty('clearCache');
    expect(index.cache).toHaveProperty('isCacheEnabled');
    expect(index.cache).toHaveProperty('withCacheEnabled');
  });
});

const options = { showProgressBar: false, maxConcurrency: 1 };
const simple = () => ({
  providers: [createMockProvider()],
  prompts: ['hello'],
  tests: [{ vars: {} }],
});
const rubric = { type: 'llm-rubric' as const, value: 'correct' };
const verdict = (reason: string) => ({ output: JSON.stringify({ reason, pass: true, score: 1 }) });

it('renders string, object and function prompts and reports a package caller', async () => {
  const event = vi.spyOn(telemetry, 'record');
  const target = createMockProvider({ callApi: async (prompt) => ({ output: prompt }) });
  function greet({ vars }: { vars: Record<string, unknown> }) {
    return 'hello ' + vars.name;
  }
  const result = await evaluate(
    {
      providers: [target],
      prompts: ['plain {{name}}', { raw: 'object {{name}}', label: 'obj' }, greet],
      tests: [{ vars: { name: 'Ada' } }],
    },
    { ...options, eventSource: 'cli' } as never,
  );
  expect(result.results.map((row) => row.response?.output)).toEqual([
    'plain Ada',
    'object Ada',
    'hello Ada',
  ]);
  expect(result.prompts.map((p) => p.label)).toEqual(['plain {{name}}', 'obj', 'greet']);
  expect(event).toHaveBeenCalledWith(
    'eval_ran',
    expect.objectContaining({ eventSource: 'library' }),
  );
});

it('keeps red team library calls in the host process', async () => {
  const run = vi.spyOn(redteam, 'doRedteamRun').mockResolvedValue(undefined);
  await index.redteam.run({ eventSource: 'cli' } as never);
  expect(run).toHaveBeenCalledWith(expect.objectContaining({ eventSource: 'library' }));
});

it('disables cache during provider execution only for the requested evaluation', async () => {
  const target = createMockProvider({
    callApi: async () => ({ output: String(index.cache.isCacheEnabled()) }),
  });
  await index.cache.withCacheEnabled(true, async () => {
    const input = { ...simple(), providers: [target] };
    for (const cache of [false, undefined]) {
      const result = await evaluate(input, { ...options, cache });
      expect(result.results[0].response?.output).toBe(cache === false ? 'false' : 'true');
      expect(index.cache.isCacheEnabled()).toBe(true);
    }
  });
});

it.each([false, true])(
  'uses the configured judges by label and by id with judge first: %s',
  async (judgeFirst) => {
    const answer = verdict('target verdict');
    const target = createMockProvider({ id: 'target', label: 'reviewer', response: answer });
    const judge = createMockProvider({
      id: 'reviewer',
      label: 'preferred',
      prompts: [],
      response: verdict('reviewer verdict'),
    });
    const input = {
      defaultTest: {
        provider: 'target',
        options: { provider: { text: 'preferred', embedding: 'unknown:unused' } },
      },
      tests: [
        { assert: [rubric] },
        {
          options: { provider: 'target' },
          assert: [
            rubric,
            { ...rubric, provider: 'reviewer' },
            { ...rubric, provider: 'preferred' },
          ],
        },
      ],
    };
    const original = structuredClone(input);
    const result = await evaluate(
      {
        providers: judgeFirst ? [judge, target] : [target, judge],
        prompts: ['question'],
        ...input,
      },
      options,
    );
    expect(input).toEqual(original);
    const rows = result.results.map((row) => [
      row.response?.output,
      row.gradingResult?.componentResults?.map((r) => r.reason),
    ]);
    expect(rows).toEqual([
      [answer.output, ['reviewer verdict']],
      [answer.output, ['target verdict', 'reviewer verdict', 'reviewer verdict']],
    ]);
  },
);

it('loads an external default target, variables and direct and typed file graders', async () => {
  copyFileSync(
    path.join(__dirname, 'smoke/fixtures/providers/stateful-ollama-grader.cjs'),
    path.join(dir, 'grader.cjs'),
  );
  const id = 'file://grader.cjs';
  const spec = { id, config: { modelName: 'override' } };
  const graders = [id, spec, { text: id }, { text: spec }];
  const assert = [
    { type: 'equals', value: 'wrong' },
    ...graders.map((provider) => ({ ...rubric, provider })),
  ];
  const file = path.join(dir, 'default.yaml');
  writeFileSync(file, JSON.stringify({ provider: 'actual', vars: { name: 'Ada' }, assert }));
  const actual = { id: 'echo', label: 'actual', prompts: [] };
  const input = {
    ...simple(),
    prompts: ['hello {{name}}'],
    providers: [createMockProvider(), actual],
    basePath: dir,
    defaultTest: 'file://default.yaml',
  };
  const result = await evaluate(input, options);
  expect(result.results).toMatchObject([{ response: { output: 'hello Ada' }, success: false }]);
  const components = result.results[0].gradingResult?.componentResults;
  expect(components?.map((c) => c.pass)).toEqual([false, true, true, true, true]);
  const plain = 'unknown-grader graded successfully';
  const configured = 'override graded successfully';
  expect(components?.slice(1).map((c) => c.reason)).toEqual([plain, configured, plain, configured]);
  rmSync(file);
  await expect(evaluate(input, options)).rejects.toThrow(/default\.yaml/);
});

describe('scoped providers', () => {
  const send = mockHttp('OPENAI_');
  beforeEach(() => {
    vi.spyOn(telemetry, 'record').mockImplementation(() => {});
  });

  it('uses the configured LiteLLM proxy for the answer and both G-Eval phases (#4111)', async () => {
    const id = 'litellm:gemini-pro';
    const endpoint = 'http://judge.example:4000';
    const input = 'What is the capital of France?';
    const criterion = 'Capital is correct';
    const calls: string[][] = [];
    const replies = [
      'Paris',
      '{"steps":["Verify geography"]}',
      '{"score":8,"reason":"Correct capital"}',
    ];
    send.mockImplementation(async (req) => {
      const { model, messages } = await req.json();
      const content = replies[calls.length];
      calls.push([
        req.url,
        req.headers.get('Authorization') ?? '',
        model,
        JSON.stringify(messages),
      ]);
      return Response.json({
        choices: [{ message: { role: 'assistant', content } }],
        usage: { total_tokens: 5, prompt_tokens: 3, completion_tokens: 2 },
      });
    });
    const { results } = await evaluate(
      {
        prompts: [input],
        providers: [{ id, config: { apiBaseUrl: endpoint, apiKey: 'proxy' } }],
        tests: [{ assert: [{ type: 'g-eval', provider: id, value: criterion }] }],
      },
      { ...options, cache: false },
    );
    const proxy = [endpoint + '/chat/completions', 'Bearer proxy', 'gemini-pro'];
    expect(calls).toEqual([
      [...proxy, expect.stringContaining(input)],
      [...proxy, expect.stringContaining(criterion)],
      [...proxy, expect.stringMatching(/Verify geography[\s\S]*Paris/)],
    ]);
    expect(results[0].gradingResult?.componentResults?.[0]).toMatchObject({
      pass: true,
      score: 0.8,
      reason: 'Correct capital',
      tokensUsed: { total: 10, prompt: 6, completion: 4 },
    });
  });

  it('passes suite credentials to the target and per-test judges and renders the default judge key', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'ambient');
    const calls: string[][] = [];
    send.mockImplementation(async (req) => {
      const { model } = await req.json();
      calls.push([model, req.headers.get('Authorization') ?? '']);
      const content = model === 'target' ? 'answer' : verdict(model).output;
      return Response.json({ choices: [{ message: { role: 'assistant', content } }] });
    });
    const result = await evaluate(
      {
        ...simple(),
        env: { OPENAI_API_KEY: 'scoped', JUDGE_KEY: 'rendered' },
        defaultTest: {
          options: {
            provider: {
              text: { id: 'openai:chat:default', config: { apiKey: '{{ env.JUDGE_KEY }}' } },
              embedding: 'unknown:unused',
            },
          },
        },
        tests: [
          { assert: [rubric] },
          {
            provider: 'openai:chat:target',
            options: { provider: 'openai:chat:case' },
            assert: [rubric, { ...rubric, provider: 'openai:chat:assertion' }],
          },
        ],
      },
      { ...options, cache: false },
    );
    expect(calls.sort()).toEqual([
      ['assertion', 'Bearer scoped'],
      ['case', 'Bearer scoped'],
      ['default', 'Bearer rendered'],
      ['target', 'Bearer scoped'],
    ]);
    expect(result.results[1].response?.output).toBe('answer');
    expect(
      result.results.map((r) => r.gradingResult?.componentResults?.map((c) => c.reason)),
    ).toEqual([['default'], ['case', 'assertion']]);
  });
});

it('stores references for live SDK providers throughout the reusable config', async () => {
  const inputs = { query: 'A short question' };
  const reference = {
    id: 'live',
    label: 'Fixture',
    config: { region: 'us-east-1' },
    inputs: { ...inputs },
    delay: 0,
  };
  const first = verdict('first');
  const second = verdict('second');
  const provider = createMockProvider({ ...reference, response: first });
  Object.assign(provider, {
    config: reference.config,
    delay: 0,
    inputs,
    transform: (value: string) => value,
    runtimeOnly: 'ordinary working state',
    sdkClient: provider,
  });
  const judgeRef = { id: 'live-judge' };
  const judge = createMockProvider({ ...judgeRef, response: second });
  const settings = { provider: judge, options: { provider } };
  const explicit = { ...rubric, provider: judge };
  const inherited = { assert: [rubric, explicit] };
  const nested = { type: 'assert-set' as const, assert: [explicit] };
  const override = { provider, options: { provider: judge }, assert: [rubric, nested] };
  const input = {
    ...simple(),
    providers: [provider],
    defaultTest: settings,
    tests: [inherited, override],
    scenarios: [{ config: [settings], tests: [override] }],
    writeLatestResults: true,
  };
  const result = await evaluate(input, options);
  inputs.query = 'Changed question';
  expect(result.config.providers).toEqual([reference]);
  const saved = await Eval.findById(result.id);
  const storedSettings = { provider: judgeRef, options: { provider: reference } };
  const storedTest = {
    provider: reference,
    options: { provider: judgeRef },
    assert: [rubric, { assert: [{ provider: judgeRef }] }],
  };
  expect(saved?.config.providers).toEqual([reference]);
  expect(saved?.config).toMatchObject({
    defaultTest: storedSettings,
    tests: [{ assert: [rubric, { provider: judgeRef }] }, storedTest],
    scenarios: [{ config: [storedSettings], tests: [storedTest] }],
  });
  expect(JSON.stringify(saved?.config)).not.toContain('sdkClient');
  expect(nested.assert[0].provider).toBe(judge);
  const rows = await saved!.getResults();
  const outcomes = rows.map((row) => {
    const grades = row.gradingResult?.componentResults?.filter(
      (r) => r.assertion?.type === 'llm-rubric',
    );
    return [row.success, row.response?.output, grades?.map((r) => r.reason)];
  });
  expect(outcomes).toEqual([
    [true, second.output, ['first', 'second']],
    [true, first.output, ['second', 'second']],
    [true, first.output, ['second', 'second']],
  ]);
});

it('runs function transforms and saves named replay markers, warning only on persistence', async () => {
  const warnings = vi.spyOn(logger, 'warn');
  function upper(text: string) {
    return text.toUpperCase();
  }
  function identity(value: unknown) {
    return value;
  }
  const input = {
    ...simple(),
    providers: [createMockProvider({ response: { output: 'ok' } })],
    defaultTest: { options: { transform: upper } },
    tests: [
      {
        options: { transform: upper, transformVars: identity },
        assert: [{ type: 'equals', value: 'OK', transform: identity, contextTransform: identity }],
      },
    ],
  } as EvaluateTestSuite;
  const count = () =>
    warnings.mock.calls.filter(([text]) => String(text).includes('[inline function]')).length;
  const local = await evaluate(input, options);
  expect(local.results).toMatchObject([{ success: true, response: { output: 'OK' } }]);
  expect(count()).toBe(0);
  const savedResult = await evaluate({ ...input, writeLatestResults: true }, options);
  const saved = await Eval.findById(savedResult.id);
  expect(await saved!.getResults()).toMatchObject([{ success: true, response: { output: 'OK' } }]);
  const marker = '[inline function]: identity';
  const transform = '[inline function]: upper';
  expect(saved?.config).toMatchObject({
    defaultTest: { options: { transform } },
    tests: [
      {
        options: { transform, transformVars: marker },
        assert: [{ transform: marker, contextTransform: marker }],
      },
    ],
  });
  expect(count()).toBe(1);
  const text = await evaluate(
    {
      ...simple(),
      defaultTest: { options: { transform: 'output.toUpperCase()' } },
      writeLatestResults: true,
    },
    options,
  );
  expect((await Eval.findById(text.id))?.config.defaultTest).toMatchObject({
    options: { transform: 'output.toUpperCase()' },
  });
  expect(count()).toBe(1);
});

it.each([false, true])(
  'stores the effective author separately with cloud authentication %s',
  async (loggedIn) => {
    vi.stubEnv('PROMPTFOO_API_KEY', loggedIn ? 'credential' : undefined);
    setConfigDirectoryPath(dir);
    onTestFinished(() => setConfigDirectoryPath(undefined));
    setUserEmail('owner@example.com');
    const result = await evaluate(
      { ...simple(), author: 'caller', writeLatestResults: true },
      options,
    );
    const saved = await Eval.findById(result.id);
    expect(saved?.author).toBe(loggedIn ? 'owner@example.com' : 'caller');
    expect(saved!.config).not.toHaveProperty('author');
  },
);

it('writes each requested format including the finalized comparison result', async () => {
  const json = path.join(dir, 'results.json');
  const lines = path.join(dir, 'results.jsonl');
  const provider = createMockProvider({ callApi: async (prompt) => ({ output: prompt }) });
  await evaluate(
    {
      providers: [provider],
      prompts: ['best', 'worst'],
      tests: [{ assert: [{ type: 'equals', value: 'best' }, { type: 'max-score' }] }],
      outputPath: [json, lines],
    },
    options,
  );
  const expected = [
    { response: { output: 'best' }, success: true },
    { response: { output: 'worst' }, success: false },
  ];
  expect(JSON.parse(readFileSync(json, 'utf8')).results.results).toMatchObject(expected);
  const rows = readFileSync(lines, 'utf8')
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  expect(rows).toMatchObject(expected);
  expect(rows[1].gradingResult.componentResults).toContainEqual(
    expect.objectContaining({
      assertion: expect.objectContaining({ type: 'max-score' }),
      pass: false,
    }),
  );
});

const sharing = { apiBaseUrl: 'https://share.example.test' };
it('shares the completed persisted result and returns the URL', async () => {
  const uploaded: string[] = [];
  vi.spyOn(share, 'createShareableUrl').mockImplementation(async (record) => {
    const saved = await Eval.findById(record.id);
    expect(await saved!.getResults()).toMatchObject([{ success: true }]);
    uploaded.push(record.id);
    return 'https://share.example.test/result';
  });
  const result = await evaluate({ ...simple(), sharing, writeLatestResults: true }, options);
  expect(uploaded).toEqual([result.id]);
  expect(result).toMatchObject({ shared: true, shareableUrl: 'https://share.example.test/result' });
});

it('keeps local and opted-out results private', async () => {
  const upload = vi.spyOn(share, 'createShareableUrl').mockResolvedValue('unexpected');
  vi.spyOn(share, 'isSharingEnabled').mockReturnValue(true);
  const saved = await evaluate({ ...simple(), sharing: false, writeLatestResults: true }, options);
  expect(await Eval.findById(saved.id)).toBeDefined();
  const local = await evaluate({ ...simple(), sharing }, options);
  expect(await Eval.findById(local.id)).toBeUndefined();
  vi.mocked(share.isSharingEnabled).mockReturnValue(false);
  await evaluate({ ...simple(), sharing: true, writeLatestResults: true }, options);
  expect(upload).not.toHaveBeenCalled();
});

it.each([false, true])(
  'returns the local result when sharing yields no URL with failure %s',
  async (fail) => {
    const upload = vi.spyOn(share, 'createShareableUrl').mockResolvedValue(null);
    const warning = vi.spyOn(logger, 'warn');
    if (fail) {
      upload.mockRejectedValue(new Error('offline'));
    }
    const result = await evaluate({ ...simple(), sharing, writeLatestResults: true }, options);
    expect(upload).toHaveBeenCalledOnce();
    expect(result.shareableUrl).toBeFalsy();
    expect(result.shared).toBeFalsy();
    expect(await result.getResults()).toMatchObject([{ success: true }]);
    if (fail) {
      expect(warning).toHaveBeenCalledWith(expect.stringContaining('offline'));
    }
  },
);

it.each(['tests', 'defaultTest'] as const)(
  'protects the catalog for an external %s',
  async (field) => {
    const secret = 'private sibling receipt';
    const file = 'private-receipt.yaml';
    const record = { assert: [{ type: 'promptfoo:redteam:coding-agent:trace-redaction' }] };
    writeFileSync(path.join(dir, file), JSON.stringify(field === 'tests' ? [record] : record));
    const shared = { assert: [{ type: 'not-contains' as const, value: secret }] };
    const publicTest = {
      options: { disableDefaultAsserts: true },
      assert: [{ type: 'contains' as const, value: 'public control' }],
    };
    const ref = 'file://' + file;
    const result = await evaluate(
      {
        providers: ['echo'],
        prompts: ['example'],
        basePath: dir,
        ...(field === 'tests'
          ? { tests: ref, defaultTest: shared }
          : { defaultTest: ref, tests: [shared, publicTest] }),
      },
      options,
    );
    const { sanitizeConfigForPersistence } = await import('../src/util/sanitizer');
    const saved = JSON.stringify(sanitizeConfigForPersistence(result.config));
    expect(saved).not.toContain(secret);
    expect(saved).not.toContain(file);
    if (field === 'defaultTest') {
      expect(saved).toContain('public control');
    }
    expect(shared.assert[0].value).toBe(secret);
  },
);
