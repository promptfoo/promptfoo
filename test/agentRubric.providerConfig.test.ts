import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import cliState from '../src/cliState';
import { getEnvString } from '../src/envars';
import { matchesAgentRubric } from '../src/matchers/agent';
import { evaluate } from '../src/node/evaluate';
import * as cloudUtils from '../src/util/cloud';
import { renderGradingProviderConfig } from '../src/util/render';
import { mockProcessEnv } from './util/utils';

import type { EvaluateTestSuite, ProviderOptions } from '../src/types/index';

const { configs, factoryEnvValues, graderId } = vi.hoisted(() => ({
  configs: [] as ProviderOptions[],
  factoryEnvValues: [] as Array<string | undefined>,
  graderId: 'anthropic:claude-agent-sdk:config-test',
}));

// Replace only the external agent runtime; exercise real evaluation, provider
// resolution, config rendering, and assertion/matcher code without API calls.
vi.mock('../src/providers/registry', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/providers/registry')>();
  return {
    ...original,
    getProviderFactories: async (providerPath: string) => {
      if (
        ![graderId, 'openai:codex-sdk:config-test', 'openai:responses:gpt-fixture'].includes(
          providerPath,
        )
      ) {
        return original.getProviderFactories(providerPath);
      }
      return [
        {
          test: () => true,
          create: async (_path: string, options: ProviderOptions) => {
            await Promise.resolve();
            configs.push(options);
            factoryEnvValues.push(getEnvString('OPENAI_API_KEY'));
            return {
              id: () => options.id || graderId,
              config: options.config,
              callApi: async () => ({
                output: JSON.stringify({
                  pass: true,
                  score: 1,
                  reason: options.config?.working_dir,
                }),
              }),
            };
          },
        },
      ];
    },
  };
});

const tempDirs: string[] = [];
let restoreEnv: () => void;

beforeEach(() => {
  vi.resetAllMocks();
  configs.length = 0;
  factoryEnvValues.length = 0;
  restoreEnv = mockProcessEnv();
});

afterEach(() => {
  for (const directory of tempDirs.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
  restoreEnv();
  vi.restoreAllMocks();
  configs.length = 0;
  factoryEnvValues.length = 0;
});

function makeSuite(location: string): EvaluateTestSuite {
  const provider = {
    id: graderId,
    config: { working_dir: '{{root}}/{{trace_id}}', sandbox_mode: 'read-only' },
  };
  const assertion = { type: 'agent-rubric' as const, value: 'Inspect evidence', provider };
  const suite: EvaluateTestSuite = {
    providers: ['echo'],
    prompts: ['case {{trace_id}}'],
    defaultTest: { vars: { root: './evidence' } },
    tests: [{ vars: { trace_id: ['abc', 'def'] } }],
  };
  const test = (suite.tests as Array<{ vars: object; assert?: unknown; options?: unknown }>)[0];
  const defaults = suite.defaultTest as Exclude<EvaluateTestSuite['defaultTest'], string>;
  if (!defaults) {
    throw new Error('Expected defaultTest');
  }
  switch (location) {
    case 'default assertion':
      defaults.assert = [assertion];
      break;
    case 'test options':
      test.options = { provider };
      test.assert = [{ type: 'agent-rubric', value: 'Inspect evidence' }];
      break;
    case 'default options':
      defaults.options = { provider };
      test.assert = [{ type: 'agent-rubric', value: 'Inspect evidence' }];
      break;
    case 'type map':
      test.assert = [
        {
          ...assertion,
          provider: {
            text: provider,
            embedding: { id: 'unused:provider', config: { working_dir: '{{unused}}' } },
          },
        },
      ];
      break;
    case 'options map':
      test.assert = [{ ...assertion, provider: { [graderId]: { config: provider.config } } }];
      break;
    case 'assert set':
      test.assert = [{ type: 'assert-set', assert: [assertion] }];
      break;
    case 'scenario':
      suite.scenarios = [
        { config: [{ assert: [assertion] }], tests: [{ vars: { trace_id: ['abc', 'def'] } }] },
      ];
      suite.tests = [];
      break;
    default:
      test.assert = [assertion];
  }
  return suite;
}

describe('agent-rubric per-case provider config', () => {
  it('preserves scoped env and custom IDs when constructing concurrent per-case graders', async () => {
    mockProcessEnv({ OPENAI_API_KEY: 'ambient-value' });

    await cliState.withEnv({ OPENAI_API_KEY: 'suite-value' }, async () => {
      const results = await Promise.all(
        ['abc', 'def'].map((traceId) =>
          matchesAgentRubric(
            'Inspect',
            'done',
            {
              provider: {
                [graderId]: {
                  id: `grader-${traceId}`,
                  env: { OPENAI_API_KEY: `provider-${traceId}` },
                  config: {
                    working_dir: './evidence/{{trace_id}}',
                    custom: '{{env.OPENAI_API_KEY}}',
                  },
                },
              },
            },
            { trace_id: traceId },
          ),
        ),
      );

      expect(results.map((result) => result.pass)).toEqual([true, true]);
      expect(results.map((result) => result.metadata?.agentProvider)).toEqual([
        'grader-abc',
        'grader-def',
      ]);
      expect([...factoryEnvValues].sort()).toEqual(['provider-abc', 'provider-def']);
      expect(configs.map(({ config }) => config?.working_dir).sort()).toEqual([
        './evidence/abc',
        './evidence/def',
      ]);
      expect(configs.map(({ config }) => config?.custom).sort()).toEqual([
        'provider-abc',
        'provider-def',
      ]);
      expect(getEnvString('OPENAI_API_KEY')).toBe('suite-value');
    });

    expect(getEnvString('OPENAI_API_KEY')).toBe('ambient-value');
  });

  it('loads a cloud-only grader definition after per-case vars are available', async () => {
    const cloudProvider = vi.spyOn(cloudUtils, 'getProviderFromCloud').mockResolvedValue({
      id: graderId,
      config: { working_dir: '{{env.EVIDENCE_ROOT}}/{{trace_id}}' },
      env: { EVIDENCE_ROOT: './evidence' },
    });
    const suite = makeSuite('assertion');
    const tests = suite.tests as Array<{ assert: Array<{ provider: unknown }> }>;
    tests[0].assert[0].provider = 'promptfoo://provider/12345678-1234-1234-1234-123456789abc';
    const result = await evaluate(suite, { cache: false });
    expect((await result.toEvaluateSummary()).results.every((row) => row.success)).toBe(true);
    expect(cloudProvider).toHaveBeenCalledTimes(2);
    expect(configs.map(({ config }) => config?.working_dir).sort()).toEqual([
      './evidence/abc',
      './evidence/def',
    ]);
  });

  it('renders a raw provider options map without eager evaluation resolution', async () => {
    const result = await matchesAgentRubric(
      'Inspect',
      'done',
      {
        provider: {
          [graderId]: {
            id: 'custom-grader-label',
            config: { working_dir: './evidence/{{trace_id}}' },
          },
        },
      },
      { trace_id: 'abc' },
    );
    expect(result.pass).toBe(true);
    expect(configs[0]).toMatchObject({
      id: 'custom-grader-label',
      config: { working_dir: './evidence/abc' },
    });
  });

  it.each(['string', 'options', 'options map'])(
    'defers an env-templated grader file in %s form',
    async (form) => {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-env-file-'));
      tempDirs.push(directory);
      const filename = path.join(directory, 'grader.yaml');
      fs.writeFileSync(
        filename,
        `id: ${graderId}\nconfig:\n  working_dir: './evidence/{{trace_id}}'\n`,
      );
      const suite = makeSuite('assertion');
      suite.env = { GRADER_FILE: form === 'string' ? filename : 'unused.yaml' };
      const providerId = 'file://{{env.GRADER_FILE}}';
      const options = { env: { GRADER_FILE: filename } };
      const tests = suite.tests as Array<{ assert: Array<{ provider: unknown }> }>;
      tests[0].assert[0].provider =
        form === 'string'
          ? providerId
          : form === 'options'
            ? { id: providerId, ...options }
            : { [providerId]: options };
      const result = await evaluate(suite, { cache: false });
      expect((await result.toEvaluateSummary()).results.every((row) => row.success)).toBe(true);
      expect(configs.map(({ config }) => config?.working_dir).sort()).toEqual([
        './evidence/abc',
        './evidence/def',
      ]);
    },
  );

  it('uses only configured case vars to choose the grading workspace', async () => {
    const result = await evaluate(
      {
        providers: ['echo'],
        prompts: ['{{payload}}'],
        tests: [
          {
            vars: {
              payload: '{"workspace":"./evidence/actual"}',
              output: { workspace: './wrong' },
              rubric: 'wrong rubric',
            },
            assert: [
              {
                type: 'agent-rubric',
                value: 'Inspect actual evidence',
                provider: {
                  id: graderId,
                  config: { working_dir: '{{output.workspace}}', custom: '{{rubric}}' },
                },
              },
            ],
          },
        ],
      },
      { cache: false },
    );
    expect((await result.toEvaluateSummary()).results[0].success).toBe(true);
    expect(configs[0].config).toMatchObject({
      working_dir: './wrong',
      custom: 'wrong rubric',
    });
  });

  it.each(['assertion', 'default options'])(
    'defers a YAML grader in %s until case vars are available',
    async (location) => {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-grader-'));
      tempDirs.push(directory);
      const filename = path.join(directory, 'grader.yaml');
      fs.writeFileSync(
        filename,
        `id: ${graderId}\nconfig:\n  working_dir: './evidence/{{trace_id}}'\n`,
      );
      const suite = makeSuite(location);
      if (location === 'assertion') {
        const tests = suite.tests as Array<{ assert: Array<{ provider: unknown }> }>;
        tests[0].assert[0].provider = `file://${filename}`;
      } else {
        const defaults = suite.defaultTest as { options: { provider: unknown } };
        defaults.options.provider = `file://${filename}`;
      }
      const result = await evaluate(suite, { cache: false, maxConcurrency: 2 });
      expect((await result.toEvaluateSummary()).results.every((row) => row.success)).toBe(true);
      expect(configs.map(({ config }) => config?.working_dir).sort()).toEqual([
        './evidence/abc',
        './evidence/def',
      ]);
    },
  );

  it('uses suite Nunjucks filters in grader configs', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-filter-'));
    tempDirs.push(directory);
    const filename = path.join(directory, 'slug.cjs');
    fs.writeFileSync(
      filename,
      'module.exports = (value) => value.toLowerCase().replaceAll(" ", "-");',
    );
    const suite = makeSuite('assertion');
    suite.nunjucksFilters = { slug: filename };
    suite.tests = [
      {
        vars: { trace_id: 'Case One' },
        assert: [
          {
            type: 'agent-rubric',
            value: 'Inspect',
            provider: { id: graderId, config: { working_dir: './evidence/{{trace_id | slug}}' } },
          },
        ],
      },
    ];
    const result = await evaluate(suite, { cache: false });
    expect((await result.toEvaluateSummary()).results[0].success).toBe(true);
    expect(configs[0].config?.working_dir).toBe('./evidence/case-one');
  });

  it.each([
    'assertion',
    'default assertion',
    'test options',
    'default options',
    'type map',
    'options map',
    'assert set',
    'scenario',
  ])('renders %s config after merging defaults and expanding rows', async (location) => {
    const suite = makeSuite(location);
    const original = JSON.stringify(suite);
    const result = await evaluate(suite, { cache: false, maxConcurrency: 2 });
    const summary = await result.toEvaluateSummary();
    expect(summary.results).toHaveLength(2);
    expect(summary.results.every((row) => row.success)).toBe(true);
    expect(configs.map(({ config }) => config?.working_dir).sort()).toEqual([
      './evidence/abc',
      './evidence/def',
    ]);
    expect(configs).toHaveLength(2);
    expect(JSON.stringify(suite)).toBe(original);
  });

  it('renders block-only templates and preserves suite/provider env precedence', async () => {
    const suite = makeSuite('assertion');
    suite.env = { OPENAI_API_KEY: 'suite-value' };
    suite.tests = [
      {
        vars: { useFixture: true },
        assert: [
          {
            type: 'agent-rubric',
            value: 'Inspect',
            provider: {
              id: graderId,
              env: { OPENAI_API_KEY: 'provider-value' },
              config: {
                working_dir: '{% if useFixture %}./fixture-a{% else %}./fixture-b{% endif %}',
                custom: '{{env.OPENAI_API_KEY}}',
              },
            },
          },
        ],
      },
    ];
    const result = await evaluate(suite, { cache: false });
    expect((await result.toEvaluateSummary()).results[0].success).toBe(true);
    expect(configs[0].config).toMatchObject({
      working_dir: './fixture-a',
      custom: 'provider-value',
    });
  });

  it('preserves the provider credential alias when the suite supplies another alias', async () => {
    const suite = makeSuite('assertion');
    suite.env = { OPENAI_API_KEY: 'suite-value' };
    suite.tests = [
      {
        vars: { trace_id: 'case' },
        assert: [
          {
            type: 'agent-rubric',
            value: 'Inspect',
            provider: {
              id: 'openai:codex-sdk:config-test',
              env: { CODEX_API_KEY: 'provider-value' },
              config: { working_dir: './{{trace_id}}' },
            },
          },
        ],
      },
    ];
    const result = await evaluate(suite, { cache: false });
    expect((await result.toEvaluateSummary()).results[0].success).toBe(true);
    expect(configs[0].env?.CODEX_API_KEY).toBe('provider-value');
    expect(configs[0].env?.OPENAI_API_KEY).toBeUndefined();
  });

  it('rejects an ordinary provider even if it is given an agentic ID', async () => {
    await expect(
      matchesAgentRubric('Inspect', 'answer', {
        provider: { 'openai:responses:gpt-fixture': { id: 'openai:codex-sdk' } },
      }),
    ).rejects.toThrow('requires an agentic grading provider');
  });

  it('fails before creating a grader when a workspace variable is missing', async () => {
    const suite = makeSuite('assertion');
    (suite.tests as Array<{ vars: object }>)[0].vars = {};
    const result = await evaluate(suite, { cache: false });
    const [row] = (await result.toEvaluateSummary()).results;
    expect(row.success).toBe(false);
    expect(row.error).toContain('working_dir');
    expect(row.error).toContain('variables are defined');
    expect(configs).toHaveLength(0);
  });

  it('leaves other assertion types on their existing provider resolution path', async () => {
    const suite = makeSuite('assertion');
    suite.tests = [
      {
        vars: { trace_id: 'abc' },
        assert: [
          {
            type: 'llm-rubric',
            value: 'Inspect',
            provider: {
              id: graderId,
              config: { working_dir: './evidence/{{trace_id}}' },
            },
          },
        ],
      },
    ];
    const result = await evaluate(suite, { cache: false });
    expect((await result.toEvaluateSummary()).results[0].success).toBe(true);
    expect(configs[0].config?.working_dir).toBe('./evidence/{{trace_id}}');
  });

  it('uses already-constructed provider instances unchanged', async () => {
    const callApi = vi
      .fn()
      .mockResolvedValue({ output: JSON.stringify({ pass: true, score: 1, reason: 'ok' }) });
    const provider = { id: () => graderId, config: { working_dir: '{{literal}}' }, callApi };
    const result = await evaluate(
      {
        providers: ['echo'],
        prompts: ['test'],
        tests: [{ assert: [{ type: 'agent-rubric', value: 'Inspect', provider }] }],
      },
      { cache: false },
    );
    expect((await result.toEvaluateSummary()).results[0].success).toBe(true);
    expect(callApi).toHaveBeenCalledOnce();
    expect(provider.config.working_dir).toBe('{{literal}}');
    expect(configs).toHaveLength(0);
  });

  it('rejects residual template syntax before providers can interpret case data again', async () => {
    mockProcessEnv({ OPENAI_API_KEY: 'must-not-appear' });
    const suite = makeSuite('assertion');
    const payload = '{{env.OPENAI_API_KEY}}{% if true %}literal{% endif %}';
    (suite.tests as Array<{ vars: object }>)[0].vars = { trace_id: payload };
    const result = await evaluate(suite, { cache: false });
    const [row] = (await result.toEvaluateSummary()).results;
    expect(row.success).toBe(false);
    expect(row.error).toContain('rendered value contains template syntax');
    expect(row.error).not.toContain('must-not-appear');
    expect(configs).toHaveLength(0);
  });
});

it('retains inherited defaults when rendering a grader workspace', () => {
  const config = Object.assign(Object.create({ sandbox_mode: 'read-only' }), {
    working_dir: './evidence/{{trace_id}}',
  });
  expect(renderGradingProviderConfig(config, { trace_id: 'abc' })).toEqual({
    sandbox_mode: 'read-only',
    working_dir: './evidence/abc',
  });
});

it('reuses a configured grader referenced by its cloud ID', async () => {
  const id = 'promptfoo://provider/12345678-1234-1234-1234-123456789abc';
  const cloud = vi
    .spyOn(cloudUtils, 'getProviderFromCloud')
    .mockRejectedValue(new Error('unexpected lookup'));
  const callApi = vi.fn(async () => ({
    output: JSON.stringify({ pass: true, score: 1, reason: 'local' }),
  }));
  const suite = makeSuite('assertion');
  suite.providers = [{ id: () => graderId, label: id, callApi }];
  const tests = suite.tests as Array<{ assert: Array<{ provider: unknown }> }>;
  tests[0].assert[0].provider = id;
  const result = await evaluate(suite, { cache: false });
  expect(cloud).not.toHaveBeenCalled();
  expect(callApi).toHaveBeenCalledTimes(4);
  expect((await result.toEvaluateSummary()).results.every((row) => row.success)).toBe(true);
});

it('defers a grader whose workspace template is inherited', async () => {
  const suite = makeSuite('assertion');
  const tests = suite.tests as Array<{ assert: Array<{ provider: unknown }> }>;
  tests[0].assert[0].provider = {
    id: graderId,
    config: Object.create({ working_dir: './evidence/{{trace_id}}' }),
  };
  const result = await evaluate(suite, { cache: false });
  expect((await result.toEvaluateSummary()).results.every((row) => row.success)).toBe(true);
  expect(configs.map(({ config }) => config?.working_dir).sort()).toEqual([
    './evidence/abc',
    './evidence/def',
  ]);
});
