import * as fs from 'node:fs';
import * as path from 'node:path';

import { dump } from 'js-yaml';
import nunjucks from 'nunjucks';
import { afterEach, aroundEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AssertValidationError } from '../../../src/assertions/validateAssertions';
import cliState from '../../../src/cliState';
import { getEnvString, getProcessEnv } from '../../../src/envars';
import { evaluate as evaluateResolved } from '../../../src/evaluator';
import logger from '../../../src/logger';
import { getGradingProvider, getRemoteGradingContext } from '../../../src/matchers/providers';
import { renderLlmRubricPrompt } from '../../../src/matchers/rubric';
import Eval from '../../../src/models/eval';
import { evaluate } from '../../../src/node/evaluate';
import { nodeEvaluatorRuntime } from '../../../src/node/evaluatorRuntime';
import { loadApiProvider, loadApiProviders, resolveProvider } from '../../../src/providers/index';
import { redteamProviderManager } from '../../../src/redteam/providers/shared';
import { TestSuiteSchema } from '../../../src/types/index';
import { isApiProvider } from '../../../src/types/providers';
import { readAzureBlobText } from '../../../src/util/azureBlob';
import {
  ConfigResolutionError,
  combineConfigs,
  readConfig,
  resolveConfigs,
} from '../../../src/util/config/load';
import { getNunjucksEngineForFilePath } from '../../../src/util/file';
import { sanitizeConfigForOutput } from '../../../src/util/sanitizer';
import { getNunjucksEngine } from '../../../src/util/templates';
import { loadTestsFromGlob, readTest, readTests } from '../../../src/util/testCaseReader';
import { mockHttp } from '../../providers/mockHttp';
import { withoutCache } from '../../providers/openai/shared';
import { createDeferred, createTempDir, mockProcessEnv, removeTempDir } from '../utils';

import type { TestCase, TestSuite, UnifiedConfig } from '../../../src/types/index';

const send = mockHttp('OPENAI_');
aroundEach(withoutCache);

vi.mock('../../../src/telemetry');
vi.mock('../../../src/util/azureBlob', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/util/azureBlob')>()),
  readAzureBlobText: vi.fn(),
}));

vi.mock('../../../src/util/cloud', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/util/cloud')>()),
  getProviderFromCloud: vi.fn(async () => ({ id: 'echo' })),
}));

describe('suite environment loading', () => {
  let tempDir: string;
  let restoreEnv: () => void;
  let previousConfig: typeof cliState.config;
  let previousBasePath: typeof cliState.basePath;
  let previousProviders: typeof cliState.selectedProviderConfigs;

  beforeEach(() => {
    previousConfig = cliState.config;
    previousBasePath = cliState.basePath;
    previousProviders = cliState.selectedProviderConfigs;
    cliState.config = {
      env: openAiEnv('previous'),
    };
    tempDir = createTempDir();
    restoreEnv = mockProcessEnv(
      {
        OPENAI_API_BASE_URL: 'https://process.example/v1',
        OPENAI_API_KEY: 'process-key',
        OPENCLAW_CONFIG_PATH: path.join(tempDir, 'empty.json'),
        PROMPTFOO_DISABLE_TELEMETRY: 'true',
        PROMPTFOO_DISABLE_TEMPLATING: undefined,
        PROMPTFOO_DISABLE_TEMPLATE_ENV_VARS: 'false',
      },
      { clearPrefixes: ['OPENCLAW_', 'CLAWDBOT_'] },
    );
    send.mockImplementation(async () => completion('Hello'));
  });

  afterEach(() => {
    vi.resetAllMocks();
    vi.restoreAllMocks();
    restoreEnv();
    cliState.config = previousConfig;
    cliState.basePath = previousBasePath;
    cliState.selectedProviderConfigs = previousProviders;
    removeTempDir(tempDir);
  });

  function writeFiles(files: Record<string, string>, directory = tempDir) {
    for (const [file, content] of Object.entries(files)) {
      const filename = path.join(directory, file);
      fs.mkdirSync(path.dirname(filename), { recursive: true });
      fs.writeFileSync(filename, content);
    }
  }

  function writeConfig(
    name: string,
    config: Partial<UnifiedConfig>,
    files: Record<string, string> = {},
  ) {
    const directory = path.join(tempDir, name);
    const configText = JSON.stringify({ prompts: ['Hello'], providers: ['echo'], ...config });
    writeFiles({ 'config.json': configText, ...files }, directory);
    return path.join(directory, 'config.json');
  }

  function load(...config: string[]) {
    return resolveConfigs({ config }, {});
  }

  it('combines prompt lists larger than the JavaScript function argument limit', async () => {
    const prompts = Array.from({ length: 140_000 }, (_, index) => `prompt ${index}`);
    const file = writeConfig('many-prompts', { prompts });
    expect((await combineConfigs([file])).prompts).toEqual(prompts);
  });

  it('resolves prefixed and bare prompts across globbed and explicit configs', async () => {
    const names = ['group-first', 'group-second', 'literal'];
    const configs = names.map((name) =>
      writeConfig(
        name,
        {
          prompts: ['file://prompt.txt', 'prompt.txt'],
          tests: 'tests.yaml',
        },
        { 'prompt.txt': name, 'tests.yaml': JSON.stringify([{ vars: { source: name } }]) },
      ),
    );
    const { testSuite, testSources } = await load(
      path.join(tempDir, 'group-*/config.json'),
      configs[2],
    );
    const order = testSuite.tests!.map((row) => row.vars?.source);
    expect([...order].sort()).toEqual(names);
    expect(order.at(-1)).toBe('literal');
    expect(testSuite.prompts.map((prompt) => prompt.raw)).toEqual([order[0], ...order]);
    expect(testSources?.map((source) => path.basename(source.basePath!))).toEqual(order);
  });

  function reloadSnapshot(config: Partial<UnifiedConfig>) {
    return resolveConfigs({}, JSON.parse(JSON.stringify(config)));
  }

  it('stringifies env before loading providers and validating the suite, and saves authored values', async () => {
    const env = {
      OPENCLAW_GATEWAY_PORT: 19999,
      PROMPTFOO_EVAL_TIMEOUT_MS: 10000,
      PROMPTFOO_INSECURE_SSL: true,
      FEATURE_FLAG: false,
      RATIO: 0.5,
      NAME: 'plain',
    };
    const configPath = writeConfig('env-types', {
      env: env as unknown as UnifiedConfig['env'],
      providers: ['openclaw:main'],
      tests: [{ provider: 'openclaw:row' }],
    });
    const { config, testSuite } = await load(configPath);
    for (const provider of [testSuite.providers[0], testSuite.tests?.[0].provider]) {
      const request = await call(provider);
      expect(request.url).toBe('http://127.0.0.1:19999/v1/chat/completions');
    }
    expect(testSuite.env).toEqual({
      OPENCLAW_GATEWAY_PORT: '19999',
      PROMPTFOO_EVAL_TIMEOUT_MS: '10000',
      PROMPTFOO_INSECURE_SSL: 'true',
      FEATURE_FLAG: 'false',
      RATIO: '0.5',
      NAME: 'plain',
    });
    expect(config.env).toEqual(env);
    expect(TestSuiteSchema.safeParse(testSuite).error?.issues ?? []).toEqual([]);
  });

  it('applies published tracing defaults to executable and saved file configurations', async () => {
    const input = { enabled: true, otlp: { http: {}, grpc: {} }, storage: {} };
    const configPath = writeConfig('tracing-defaults', {
      tracing: input as UnifiedConfig['tracing'],
    });
    const resolved = await load(configPath);
    const expected = {
      enabled: true,
      otlp: {
        http: {
          enabled: true,
          port: 4318,
          host: '127.0.0.1',
          acceptFormats: ['json', 'protobuf'],
        },
        grpc: { enabled: false, port: 4317 },
      },
      storage: { type: 'sqlite', retentionDays: 30 },
    };

    expect(resolved.testSuite.tracing).toEqual(expected);
    expect(resolved.config.tracing).toEqual(expected);

    const disabledPath = writeConfig('tracing-disabled', {
      tracing: { enabled: true, otlp: { http: { enabled: false } } } as UnifiedConfig['tracing'],
    });
    const disabled = await load(disabledPath);
    expect(disabled.testSuite.tracing?.otlp?.http?.enabled).toBe(false);

    const omitted = await load(writeConfig('tracing-omitted', {}));
    expect(omitted.testSuite.tracing).toBeUndefined();
  });

  function openAiEnv(name: string) {
    return { OPENAI_API_BASE_URL: `https://${name}.example/v1`, OPENAI_API_KEY: `${name}-key` };
  }

  const verdict = '{"pass":true,"score":1,"reason":"ok"}';

  function completion(content: string) {
    return Response.json({
      choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
    });
  }

  it('keeps file defaults below suite overrides without adding them to config.env', async () => {
    const configPath = writeConfig('file-defaults', {
      env: { OPENAI_API_KEY: '{{env.OPENAI_API_KEY}}' },
    });
    await cliState.withEnvFileOverrides(
      { OPENAI_API_KEY: 'file-key', OPENAI_API_BASE_URL: undefined, OPENAI_ORGANIZATION: '' },
      async () => {
        expect(getProcessEnv()).toMatchObject({
          OPENAI_API_KEY: 'file-key',
          OPENAI_API_BASE_URL: 'https://process.example/v1',
          OPENAI_ORGANIZATION: '',
        });
        const config = await readConfig(configPath);
        expect(config.env?.OPENAI_API_KEY).toBe('file-key');
        expect(cliState.env).toBeUndefined();
        for (const env of [undefined, {}, { OPENAI_API_KEY: undefined }]) {
          cliState.withEnv(env, () => {
            expect(getEnvString('OPENAI_API_KEY')).toBe('file-key');
            expect(getNunjucksEngine().renderString('{{env.OPENAI_API_KEY}}', {})).toBe('file-key');
          });
        }
        cliState.withEnv({ OPENAI_API_KEY: '' }, () => {
          expect(getEnvString('OPENAI_API_KEY')).toBe('');
          expect(getNunjucksEngine().renderString('{{env.OPENAI_API_KEY}}', {})).toBe('');
        });
      },
    );
    expect(cliState.envFileOverrides).toBeUndefined();
    expect(process.env.OPENAI_API_KEY).toBe('process-key');
  });

  it.each(['process', 'file', 'suite'] as const)(
    'honors %s restrictions when templating file defaults',
    async (source) => {
      mockProcessEnv({
        PROMPTFOO_DISABLE_TEMPLATE_ENV_VARS: source === 'process' ? 'true' : 'false',
      });
      await cliState.withEnvFileOverrides(
        {
          OPENAI_API_KEY: 'file-key',
          PROMPTFOO_DISABLE_TEMPLATE_ENV_VARS: source === 'file' ? 'true' : 'false',
        },
        () =>
          cliState.withEnv(
            { PROMPTFOO_DISABLE_TEMPLATE_ENV_VARS: source === 'suite' ? 'true' : 'false' },
            async () => {
              expect(getEnvString('OPENAI_API_KEY')).toBe('file-key');
              expect(getNunjucksEngine().renderString('{{env.OPENAI_API_KEY}}', {})).toBe('');
              expect(
                getNunjucksEngine().renderString(
                  '{% for key, value in env %}{{value}}{% endfor %}',
                  {},
                ),
              ).not.toContain('file-key');
              if (source !== 'suite') {
                const config = await readConfig(
                  writeConfig('blocked-file-defaults', {
                    env: { OPENAI_API_KEY: '{{env.OPENAI_API_KEY}}' },
                  }),
                );
                expect(config.env?.OPENAI_API_KEY).toBe('{{env.OPENAI_API_KEY}}');
              }
            },
          ),
      );
    },
  );

  function requireProvider(value: unknown) {
    if (!isApiProvider(value)) {
      throw new Error('Expected an instantiated provider');
    }
    return value;
  }

  async function call(provider: unknown) {
    send.mockClear();
    expect((await requireProvider(provider).callApi('Hello')).output).toBe('Hello');
    expect(send).toHaveBeenCalledOnce();
    return send.mock.calls[0][0];
  }

  async function expectRequest(provider: unknown, name: string) {
    const request = await call(provider);
    expect(request.url).toBe('https://' + name + '.example/v1/chat/completions');
    expect(request.headers.get('authorization')).toBe('Bearer ' + name + '-key');
    return request;
  }

  async function modelRequests() {
    const requests = await Promise.all(
      send.mock.calls.map(async ([request]) => [
        (await request.json()).model,
        request.url,
        request.headers.get('authorization'),
      ]),
    );
    return requests.sort();
  }

  it.each([undefined, {}])(
    'selects the same optional env in readers and loaders (%j)',
    async (env) => {
      await cliState.withEnv(openAiEnv('scoped'), async () => {
        const test = { provider: 'openai:chat:test-model' };
        const loaded = [
          (await readTest(test, '', false, env)).provider,
          (await readTests([test], '', env))[0].provider,
          await loadApiProvider(test.provider, { env }),
          (await loadApiProviders([test.provider], { env }))[0],
        ];
        await cliState.withEnv(openAiEnv('later'), async () => {
          for (const provider of loaded) {
            await expectRequest(provider, env ? 'later' : 'scoped');
          }
        });
        const fn = await resolveProvider(
          async () => ({ output: getEnvString('OPENAI_API_KEY') }),
          {},
          { env },
        );
        expect(
          await cliState.withEnv({ OPENAI_API_KEY: 'later-key' }, () => fn.callApi('')),
        ).toEqual({
          output: env ? 'process-key' : 'scoped-key',
        });
      });
    },
  );

  const fileEndpoint = 'https://file.example/v1/chat/completions';
  const suiteEndpoint = 'https://suite.example/v1/chat/completions';
  const rubric = { type: 'llm-rubric' as const, value: 'Correct' };

  function writeProvider(name: string, directory = '') {
    const file = name + '.yaml';
    writeFiles({ [file]: dump({ id: 'openai:chat:' + name, env: openAiEnv('file') }) });
    return 'file://' + path.join(directory, file);
  }

  const keyOnly = { OPENAI_API_KEY: 'suite-key' };
  const processEndpoint = 'https://process.example/v1/chat/completions';
  it.each([
    ['inline', keyOnly, fileEndpoint, processEndpoint],
    ['relative', keyOnly, fileEndpoint, processEndpoint],
    ['absolute', openAiEnv('suite'), suiteEndpoint, suiteEndpoint],
    ['object', openAiEnv('suite'), suiteEndpoint, suiteEndpoint],
  ] as const)(
    'selects credentials for concrete and default targets and graders on %s SDK rows',
    async (source, env, graderEndpoint, modelEndpoint) => {
      send.mockImplementation(async () => completion(verdict));
      const rows = [
        {
          provider: writeProvider('target'),
          assert: [{ ...rubric, provider: writeProvider('assertion') }],
        },
        {
          provider: 'openai:chat:test-model',
          assert: [
            { type: 'equals' as const, value: verdict },
            {
              ...rubric,
              provider: { text: writeProvider('typed'), embedding: 'file://unused.yaml' },
            },
          ],
        },
        { options: { provider: writeProvider('options') }, assert: [rubric] },
      ];
      const file = 'cases/tests.json';
      writeFiles({ [file]: JSON.stringify(rows) });
      const absolute = path.join(tempDir, file);
      const tests = { inline: rows, relative: file, absolute, object: { path: absolute } };
      const result = await evaluate(
        {
          basePath: tempDir,
          env,
          providers: ['echo'],
          defaultTest: { provider: writeProvider('default') },
          prompts: ['answer'],
          tests: tests[source],
        },
        { cache: false },
      );
      expect(await result.getResults()).toMatchObject(Array(3).fill({ success: true, score: 1 }));
      expect(await modelRequests()).toEqual([
        ['assertion', graderEndpoint, 'Bearer suite-key'],
        ['default', graderEndpoint, 'Bearer suite-key'],
        ['options', graderEndpoint, 'Bearer suite-key'],
        ['target', fileEndpoint, 'Bearer file-key'],
        ['test-model', modelEndpoint, 'Bearer suite-key'],
        ['typed', graderEndpoint, 'Bearer suite-key'],
      ]);
    },
  );

  it('refreshes typed grader credentials and retains scalar file defaults when reusing a suite', async () => {
    const graders = [
      { text: writeProvider('string', tempDir) },
      { text: { id: writeProvider('options', tempDir) } },
      writeProvider('scalar', tempDir),
    ];
    const assertions = graders.map((provider) => ({ ...rubric, provider }));
    const suite: TestSuite = {
      providers: await loadApiProviders(['echo']),
      prompts: [{ raw: 'answer', label: 'answer' }],
      tests: [{ assert: assertions }],
    };
    const original = structuredClone(assertions);
    send.mockImplementation(async () => completion(verdict));
    for (const key of ['first-key', 'second-key']) {
      suite.env = { OPENAI_API_KEY: key };
      send.mockClear();
      const result = await evaluateResolved(suite, new Eval({}), { cache: false });
      expect((await result.getResults())[0].success).toBe(true);
      expect(await modelRequests()).toEqual([
        ['options', fileEndpoint, 'Bearer ' + key],
        ['scalar', fileEndpoint, 'Bearer file-key'],
        ['string', fileEndpoint, 'Bearer ' + key],
      ]);
      expect(suite.tests?.[0].assert).toEqual(original);
    }
  });

  it.each(['sdk', 'resolved', 'cloud'] as const)(
    'isolates credentials, grader and selected target in overlapping %s evaluations',
    async (mode) => {
      const bothStarted = createDeferred<void>();
      let started = 0;
      const previous = cliState.config;
      cliState.selectedProviderConfigs = ['promptfoo://provider/stale'];
      const raw = '{{ env.OPENAI_API_KEY }}';
      const tests = [{ assert: [{ type: 'equals' as const, value: raw + ':' + raw }] }];
      const results = await Promise.all(
        ['first', 'second'].map(async (name) => {
          const target = 'promptfoo://provider/' + name;
          const key = name + '-key';
          const env = { OPENAI_API_KEY: key };
          let observed: unknown;
          const provider = {
            id: () => 'target-' + name,
            config:
              mode === 'cloud'
                ? (await loadApiProvider(target, { env: {} })).config
                : { linkedTargetId: target },
            async callApi(prompt: string) {
              if (++started === 2) {
                bothStarted.resolve();
              }
              await bothStarted.promise;
              const grader = await getGradingProvider('text', undefined, null);
              observed = {
                grader: grader?.label,
                target: getRemoteGradingContext().targetId,
                purpose: cliState.config?.redteam?.purpose,
                rubric: await renderLlmRubricPrompt(raw, {}),
              };
              return { output: prompt + ':' + getEnvString('OPENAI_API_KEY') };
            },
          };
          const config = {
            defaultTest: { options: { provider: { id: 'echo', label: name } } },
            redteam: { purpose: name },
            env,
          };
          const suite = { providers: [provider], tests, env };
          const evaluation =
            mode === 'sdk'
              ? await evaluate({ ...config, ...suite, prompts: [raw] }, { cache: false })
              : await evaluateResolved(
                  { ...suite, prompts: [{ raw, label: 'prompt' }] },
                  new Eval({ ...config, providers: ['promptfoo://provider/unselected'] }),
                  { cache: false },
                );
          return { name, observed, rows: await evaluation.getResults() };
        }),
      );
      for (const { name, observed, rows } of results) {
        expect(observed).toEqual({
          grader: name,
          target: name,
          purpose: name,
          rubric: name + '-key',
        });
        expect(rows).toMatchObject([
          { success: true, score: 1, response: { output: name + '-key:' + name + '-key' } },
        ]);
      }
      expect(cliState.config).toBe(previous);
      expect(getEnvString('OPENAI_API_KEY')).toBe('previous-key');
      expect(cliState.selectedProviderConfigs).toEqual(['promptfoo://provider/stale']);
    },
  );

  it('executes colon-named assertion scripts loaded from an external tests file', async () => {
    const config = writeConfig('colon-script', {
      tests: 'cases.json',
      prompts: ['{{ expected }}'],
    });
    const dir = path.dirname(config);
    fs.writeFileSync(
      path.join(dir, 'checks:prod.cjs'),
      "module.exports = () => 'ok';\nmodule.exports.grade = () => 'ok';\n",
    );
    fs.writeFileSync(
      path.join(dir, 'cases.json'),
      JSON.stringify([
        {
          vars: { expected: 'ok' },
          assert: [{ type: 'equals', value: 'file://checks:prod.cjs:grade' }],
        },
        { vars: { expected: 'ok' }, assert: [{ type: 'equals', value: 'file://checks:prod.cjs' }] },
      ]),
    );
    const resolved = await resolveConfigs({ config: [config] }, {});
    const result = await evaluateResolved(resolved.testSuite, new Eval({}), { cache: false });
    expect((await result.getResults()).map((row) => row.success)).toEqual([true, true]);
  });

  it.each(['yaml', 'json', 'jsonl'])(
    'keeps external %s assertion scripts scoped to their config during evaluation and replay',
    async (extension) => {
      const configs = ['first', 'second'].map((name) => {
        const config = writeConfig(name, {
          tests: `cases.${extension}`,
          prompts: ['{{ expected }}'],
        });
        const dir = path.dirname(config);
        fs.writeFileSync(path.join(dir, 'check.cjs'), `exports.check = () => '${name}';`);
        const row = {
          vars: { expected: name },
          assert: [{ type: 'equals', value: 'file://check.cjs:check' }],
        };
        fs.writeFileSync(
          path.join(dir, `cases.${extension}`),
          JSON.stringify(extension === 'jsonl' ? row : [row]),
        );
        return config;
      });
      const resolved = await resolveConfigs({ config: configs }, {});
      const replay = await resolveConfigs({}, JSON.parse(JSON.stringify(resolved.config)));
      for (const { testSuite } of [resolved, replay]) {
        const result = await evaluateResolved(testSuite, new Eval({}), { cache: false });
        expect((await result.getResults()).map((row) => row.success)).toEqual([true, true]);
      }
    },
  );

  it('keeps explicit --tests assertion scripts relative to the working directory', async () => {
    const config = writeConfig('cli-tests', { prompts: ['{{ expected }}'] });
    fs.writeFileSync(path.join(tempDir, 'check.cjs'), `exports.check = () => 'x';`);
    fs.writeFileSync(
      path.join(tempDir, 'cases.json'),
      JSON.stringify([
        {
          vars: { expected: 'x' },
          assert: [{ type: 'equals', value: 'file://check.cjs:check' }],
        },
      ]),
    );
    const previousCwd = process.cwd();
    process.chdir(tempDir);
    try {
      const resolved = await resolveConfigs({ config: [config], tests: 'cases.json' }, {});
      const result = await evaluateResolved(resolved.testSuite, new Eval({}), { cache: false });
      expect((await result.getResults()).map((row) => row.success)).toEqual([true]);
    } finally {
      process.chdir(previousCwd);
    }
  });

  it.each(['inline scenario', 'scenario tests file', 'inline default', 'default file'])(
    'keeps later config assertion scripts in a %s through combination and replay',
    async (location) => {
      const assertion = { type: 'equals', value: 'file://check.cjs:expected' } as const;
      const row = { assert: [assertion] };
      const scenario = location.includes('scenario');
      const configs = ['first', 'second'].map((name) => {
        // Author the file reference as input, before it resolves to TestCase[].
        const tests = location === 'inline scenario' ? [row] : ['file://nested/cases.yaml'];
        const settings = scenario
          ? { scenarios: [{ config: [{}], tests }] }
          : {
              tests: [{ vars: {} }],
              defaultTest: location === 'default file' ? 'file://nested/default.yaml' : row,
            };
        const dir = path.join(tempDir, name);
        const config = path.join(dir, 'config.json');
        const contents = {
          prompts: ['second'],
          providers: ['echo'],
          ...(name === 'second' && settings),
        };
        writeFiles({ 'config.json': JSON.stringify(contents) }, dir);
        fs.mkdirSync(path.join(dir, 'nested'));
        fs.writeFileSync(path.join(dir, 'nested', 'cases.yaml'), JSON.stringify([row]));
        fs.writeFileSync(path.join(dir, 'nested', 'default.yaml'), JSON.stringify(row));
        fs.writeFileSync(path.join(dir, 'check.cjs'), `exports.expected = () => '${name}';`);
        return config;
      });
      const combined = await combineConfigs(configs);
      const resolved = await resolveConfigs({ config: configs }, {});
      for (const snapshot of [combined, resolved.config]) {
        const { testSuite } = await resolveConfigs({}, JSON.parse(JSON.stringify(snapshot)));
        const result = await evaluateResolved(testSuite, new Eval({}), { cache: false });
        expect((await result.getResults()).map((row) => row.success)).toEqual([true]);
      }
    },
  );

  it('preserves non-plain scenario values when templating is disabled', async () => {
    const configPath = path.join(tempDir, 'classes.cjs');
    fs.writeFileSync(
      configPath,
      `module.exports = {
      prompts: ['hello'], providers: ['echo'], env: { PROMPTFOO_DISABLE_TEMPLATING: 'true' },
      scenarios: [{ config: [{}], tests: [{ vars: {
        date: new Date('2026-01-01'), url: new URL('https://example.com'), bytes: Buffer.from('value')
      } }] }]
    };`,
    );
    const config = await combineConfigs([configPath]);
    const first = config.scenarios?.[0];
    const vars = first && typeof first === 'object' ? first.tests?.[0].vars : undefined;
    expect(vars?.date).toBeInstanceOf(Date);
    expect(vars?.url).toBeInstanceOf(URL);
    expect(Buffer.isBuffer(vars?.bytes)).toBe(true);
  });

  function writeGradedConfig(name: string) {
    return writeConfig(
      name,
      {
        env: openAiEnv(name),
        prompts: ['{{ env.OPENAI_API_KEY }}'],
        defaultTest: { assert: [{ ...rubric, provider: 'file://grader.cjs' }] },
        tests: 'tests.yaml',
      },
      {
        'tests.yaml': '- provider: openai:chat:test-model',
        'grader.cjs': `module.exports = class {
          id() { return '${name}' }
          constructor({env}) { this.key = env.OPENAI_API_KEY; }
          async callApi(prompt) {
            const pass = this.key === '${name}-key' && prompt.includes('${name}-key');
            return { output: JSON.stringify({pass, score: Number(pass), reason: '${name}'}) };
          }
        }`,
      },
    );
  }

  it('isolates overlapping combined config loads and their deferred requests', async () => {
    const names = ['first', 'second'];
    const configs = await Promise.all(
      names.map((name) => combineConfigs([writeGradedConfig(name)])),
    );
    for (const [index, name] of names.entries()) {
      await expectRequest((configs[index].tests as TestCase[])[0].provider, name);
    }
    expect(cliState.config?.env?.OPENAI_API_KEY).toBe('previous-key');
  });

  it('retains credentials for each test provider after a new config clears the environment', async () => {
    const configPath = writeConfig(
      'suite',
      {
        env: openAiEnv('suite'),
        providers: ['openai:chat:target'],
        tests: [{ provider: 'openai:chat:inline' }, 'tests.yaml'],
        defaultTest: { provider: 'openai:chat:default' },
        scenarios: [{ config: [{}], tests: [{ provider: 'openai:chat:scenario' }] }],
      },
      { 'tests.yaml': '- provider: openai:chat:external' },
    );
    const { config, testSuite } = await load(configPath);
    const next = writeConfig('next', {
      providers: [
        { id: 'openai:chat:next', config: { apiBaseUrl: '{{ env.OPENAI_API_BASE_URL }}' } },
      ],
    });
    const withoutEnv = await load(next);
    await expectRequest(withoutEnv.testSuite.providers[0], 'process');
    const providers = {
      target: testSuite.providers[0],
      inline: testSuite.tests?.[0].provider,
      external: testSuite.tests?.[1].provider,
      default: typeof testSuite.defaultTest === 'object' && testSuite.defaultTest.provider,
      scenario: testSuite.scenarios?.[0].tests?.[0].provider,
    };
    for (const [model, provider] of Object.entries(providers)) {
      const request = await expectRequest(provider, 'suite');
      expect((await request.json()).model).toBe(model);
    }
    const restored = await reloadSnapshot(config);
    await expectRequest(restored.testSuite.providers[0], 'suite');
  });

  it('replays the sampled matching scenario rows in their selected order', async () => {
    const tests = ['excluded', 'match-one', 'match-two', 'match-three', 'match-four'].map(
      (description) => ({ description, provider: 'echo', vars: { source: description } }),
    );
    const path = writeConfig('filtered-scenario', {
      scenarios: [{ config: [{}], tests }],
      commandLineOptions: { filterSample: 2, filterSampleSeed: 0 },
    });
    const initial = await resolveConfigs(
      { config: [path], filterPattern: '^match', filterFirstN: 3 },
      {},
    );
    expect(initial.config.scenarios).toMatchObject([{ tests: [tests[2], tests[3]] }]);
    const replay = await reloadSnapshot(initial.config);
    for (const { testSuite } of [initial, replay]) {
      expect(testSuite.scenarios?.[0].tests.map((test) => test.vars?.source)).toEqual([
        'match-two',
        'match-three',
      ]);
    }
  });

  it.each(['PROMPTFOO_DISABLE_TEMPLATING', 'PROMPTFOO_DISABLE_TEMPLATE_ENV_VARS'] as const)(
    'applies config-local %s before rendering env aliases',
    async (flag) => {
      mockProcessEnv({ ACTUAL_SECRET: 'fixture-short' });
      const configPath = writeConfig('restricted-alias', {
        env: { [flag]: 'true', VISIBLE_VALUE: '{{ env.ACTUAL_SECRET }}' },
        metadata: { visible: '{{ env.VISIBLE_VALUE }}' },
      });
      const config = await readConfig(configPath);
      expect(JSON.stringify(config)).not.toContain('fixture-short');
      expect(process.env.ACTUAL_SECRET).toBe('fixture-short');
    },
  );

  it('persists dataset rows independently of their source path', async () => {
    const snapshots = [];
    for (const name of ['first', 'second']) {
      const configPath = writeConfig(
        name,
        { tests: 'file://tests.csv' },
        {
          'tests.csv': 'source\nalpha\nbeta\n',
        },
      );
      const { config } = await load(configPath);
      snapshots.push(config.tests);
    }
    expect(snapshots[0]).toEqual(snapshots[1]);
    expect(snapshots[0]).toMatchObject([
      { vars: { source: 'alpha' } },
      { vars: { source: 'beta' } },
    ]);
  });

  const privateTarget = (name: string) => `class Target {
    constructor() { this.self = this; this.privateState = 'private-runtime-value'; }
    id() { return '${name}'; }
    async callApi() { return { output: '${name}' }; }
  }`;

  it('serializes declarative default and scenario targets and replays each row once', async () => {
    const path = writeConfig(
      'replay',
      {
        defaultTest: { provider: 'file://default.cjs' },
        tests: [{ vars: { source: 'top' } }],
        scenarios: [
          {
            config: [{}],
            tests: [{ provider: 'file://scenario.cjs', vars: { source: 'scenario' } }],
          },
        ],
      },
      {
        'default.cjs': `module.exports = ${privateTarget('top')}`,
        'scenario.cjs': `module.exports = ${privateTarget('scenario')}`,
      },
    );
    const initial = await load(path);
    const replay = await reloadSnapshot(initial.config);
    for (const { config, testSuite } of [initial, replay]) {
      const result = await evaluateResolved(testSuite, new Eval(config), {});
      const rows = await result.getResults();
      expect(rows.map((row) => row.testCase.vars?.source).sort()).toEqual(['scenario', 'top']);
      for (const row of rows) {
        expect(row.success).toBe(true);
        expect(row.response?.output).toBe(row.testCase.vars?.source);
      }
      expect(JSON.stringify(config)).not.toContain('private-runtime-value');
    }
  });

  it.each(['top-level', 'scenario'])(
    'executes a %s generator’s provider instance and warns that it cannot be saved',
    async (location) => {
      const configPath = writeConfig(
        'instance-generator',
        location === 'top-level'
          ? { tests: 'file://tests.cjs' }
          : { scenarios: [{ config: [{}], tests: ['file://tests.cjs'] as unknown as TestCase[] }] },
        {
          'tests.cjs': `${privateTarget('from target')}; module.exports = () => [{ provider: new Target() }];`,
        },
      );
      const warning = vi.spyOn(logger, 'warn');
      const { config, testSuite } = await load(configPath);
      const result = await evaluateResolved(testSuite, new Eval(config), {});
      expect(await result.getResults()).toMatchObject([
        { success: true, response: { output: 'from target' } },
      ]);
      expect(JSON.stringify(config)).not.toContain('private-runtime-value');
      expect(warning).toHaveBeenCalledWith(
        expect.stringContaining('cannot be saved for resume/retry'),
      );
    },
  );

  it('reuses configured file graders across assertion, options, typed, and assertion-set forms', async () => {
    fs.writeFileSync(
      path.join(tempDir, 'judge.cjs'),
      `module.exports = class {
      constructor(options) { this.config = options.config; }
      id() { return 'file://judge.cjs'; }
      async callApi() { const pass = this.config.marker === 'configured'; return {
        output: JSON.stringify({ pass, score: pass ? 1 : 0, reason: 'configured grader reuse' })
      }; }
    }`,
    );
    const assertion = { type: 'llm-rubric' as const, value: 'ok', provider: 'file://judge.cjs' };
    const result = await evaluate(
      {
        basePath: tempDir,
        prompts: ['answer'],
        providers: [{ id: 'file://judge.cjs', config: { marker: 'configured' } }],
        tests: [
          { assert: [assertion] },
          {
            options: { provider: 'file://judge.cjs' },
            assert: [{ type: 'llm-rubric', value: 'ok' }],
          },
          { assert: [{ ...assertion, provider: { text: 'file://judge.cjs' } }] },
          { assert: [{ type: 'assert-set', assert: [assertion] }] },
        ],
      },
      { cache: false },
    );
    const rows = await result.getResults();
    expect(rows).toHaveLength(4);
    expect(rows.map(({ success, score }) => ({ success, score }))).toEqual(
      Array(4).fill({ success: true, score: 1 }),
    );
  });

  it.each(['scalar', 'array'])(
    'keeps bare vars, provider, and generator references from a %s blob source inert through replay',
    async (form) => {
      const marker = path.join(tempDir, 'executed');
      const imported = path.join(tempDir, 'imported');
      const generator = path.join(tempDir, 'generator.cjs');
      const vars = path.join(tempDir, 'vars.yaml');
      const provider = `file://${path.join(tempDir, 'provider.yaml')}`;
      writeFiles({
        'generator.cjs': `module.exports = () => {
          require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'executed');
          return [{ vars: { source: 'local' } }];
        }`,
        'vars.yaml': 'source: local',
        'provider.yaml': dump({ id: path.join(tempDir, 'provider.cjs'), label: 'local' }),
        'provider.cjs': `require('node:fs').writeFileSync(${JSON.stringify(imported)}, 'imported');
          ${providerModule('local')}`,
      });
      const metadata = { source: 'dataset', __promptfoo: { retained: 1 } };
      const data = {
        description: 'remote',
        vars,
        provider,
        assert: [{ type: 'equals', value: 'hello' }],
      };
      const rows = [
        { path: generator, vars: { source: 'remote' } },
        { ...data, metadata },
      ];

      const uri = 'az://account/container/tests.yaml';
      vi.mocked(readAzureBlobText).mockResolvedValue(dump(rows));
      const filename = writeConfig('remote', { tests: form === 'array' ? [uri] : uri });
      const first = await load(filename);
      expect(first.testSuite.tests).toMatchObject(rows);
      expect(first.testSuite.tests?.[1].metadata?.__promptfoo).toEqual({
        retained: 1,
        remote: true,
      });
      const result = await evaluate(
        { prompts: ['hello'], providers: ['echo'], tests: first.testSuite.tests },
        { cache: false },
      );
      expect(await result.getResults()).toMatchObject(
        Array(2).fill({ success: true, response: { output: 'hello' } }),
      );
      expect(await readTests(JSON.parse(JSON.stringify(first.testSuite.tests)))).toEqual(
        first.testSuite.tests,
      );

      const exported = sanitizeConfigForOutput(first.config, { shouldStripMetadata: true });
      for (const snapshot of [first.config, exported]) {
        const replay = await reloadSnapshot(snapshot);
        expect(replay.testSuite.tests).toMatchObject([rows[0], data]);
      }
      expect(readAzureBlobText).toHaveBeenCalledExactlyOnceWith(uri);
      expect(fs.existsSync(marker)).toBe(false);
      expect(fs.existsSync(imported)).toBe(false);

      // Use the same files locally after the remote checks so the module cache starts cold.
      const local = await readTests(rows as unknown as TestCase[], tempDir);
      expect(local).toMatchObject([
        { vars: { source: 'local' } },
        { vars: { source: 'local' }, provider: { label: 'local' } },
      ]);
      expect(fs.readFileSync(marker, 'utf8')).toBe('executed');
      expect(fs.existsSync(imported)).toBe(true);
    },
  );

  it('keeps the SDK environment active while reading prompts and exporting results', async () => {
    const content = path.join(tempDir, 'selected.json');
    writeFiles({
      'selected.json': JSON.stringify('suite content'),
      'prompt.yaml': 'content: file://{{ env.OPENAI_API_KEY }}\nfiltered: "{{ input | selected }}"',
      'filter.cjs': "module.exports = (value) => 'filtered:' + value;",
    });
    const outputPath = path.join(tempDir, 'sdk-results.json');
    const result = await evaluate(
      {
        basePath: path.relative(process.cwd(), tempDir),
        outputPath,
        env: { OPENAI_API_KEY: content, PROMPTFOO_STRIP_PROMPT_TEXT: 'true' },
        prompts: ['file://prompt.yaml'],
        providers: ['echo'],
        tests: [{ vars: { input: 'sdk' } }],
        nunjucksFilters: { selected: 'filter.cjs' },
      },
      { cache: false },
    );
    const [row] = await result.getResults();
    expect(JSON.parse(row.response!.output as string)).toEqual({
      content: 'suite content',
      filtered: 'filtered:sdk',
    });
    expect(result.config.basePath).toBe(tempDir);
    const exported = JSON.parse(fs.readFileSync(outputPath, 'utf8'));
    expect(exported.results.prompts.map((prompt: { raw: string }) => prompt.raw)).toEqual([
      '[prompt stripped]',
    ]);
  });

  it('loads standalone assertions against model outputs from an absolute path', async () => {
    const assertions = path.join(tempDir, 'assertions.yaml');
    const modelOutputs = path.join(tempDir, 'outputs.json');
    writeFiles({
      'assertions.yaml': '- type: contains\n  value: blue',
      'outputs.json': JSON.stringify(['blue sky', { output: 'blue sea', tags: ['a', 'b'] }]),
    });
    const { testSuite } = await resolveConfigs({ assertions, modelOutputs }, {});
    const assert = [{ type: 'contains', value: 'blue' }];
    expect(testSuite.tests).toMatchObject([
      { vars: { output: 'blue sky' }, assert },
      { vars: { output: 'blue sea', tags: 'a, b' }, assert },
    ]);

    fs.writeFileSync(assertions, '- value: blue');
    const invalid = resolveConfigs({ assertions, modelOutputs }, {});
    await expect(invalid).rejects.toThrow(assertions);
    await expect(invalid).rejects.toThrow('array of assertion objects');
  });

  it('isolates direct config reads from the previous ref-parser and template flags', async () => {
    cliState.config = {
      env: { PROMPTFOO_DISABLE_REF_PARSER: 'true', PROMPTFOO_DISABLE_TEMPLATE_ENV_VARS: 'true' },
    };
    const config = {
      definitions: { meta: { source: 'current' } },
      metadata: { $ref: '#/definitions/meta' },
      description: '{{ env.OPENAI_API_KEY }}',
    };
    const configPath = writeConfig('ref-parser', config);
    for (const result of [
      await readConfig(configPath),
      await combineConfigs([configPath]),
      (await load(configPath)).config,
    ]) {
      expect(result.metadata).toEqual({ source: 'current' });
      expect(result.description).toBe('process-key');
    }
  });

  it('keeps config value and file paths literal when templating is disabled', async () => {
    const configPath = writeConfig(
      'literal-paths',
      {
        env: { SOURCE: 'rendered', PROMPTFOO_DISABLE_TEMPLATING: 'true' },
        description: '{{ env.SOURCE }}',
        defaultTest: 'file://{{ env.SOURCE }}-default.yaml',
        scenarios: ['file://{{ env.SOURCE }}-scenario.yaml'],
      },
      {
        '{{ env.SOURCE }}-default.yaml': 'vars: { source: literal }',
        'rendered-default.yaml': 'vars: { source: wrong }',
        '{{ env.SOURCE }}-scenario.yaml':
          '- config: [{}]\n  tests: [{ vars: { source: literal } }]',
        'rendered-scenario.yaml': '- config: [{}]\n  tests: [{ vars: { source: wrong } }]',
      },
    );
    expect((await readConfig(configPath)).description).toBe('{{ env.SOURCE }}');
    const { testSuite } = await load(configPath);
    expect(testSuite.defaultTest).toMatchObject({ vars: { source: 'literal' } });
    expect(testSuite.scenarios).toMatchObject([{ tests: [{ vars: { source: 'literal' } }] }]);
  });

  it.each([
    null,
    7,
    { type: 'assert-set' },
    { type: 'assert-set', assert: null },
    { type: 'assert-set', assert: {} },
  ])('reports malformed assertion %j through assertion validation', async (assertion) => {
    const configPath = writeConfig(
      'invalid-assertion',
      { tests: 'tests.json' },
      {
        'tests.json': JSON.stringify([{ assert: [assertion] }]),
      },
    );
    await expect(load(configPath)).rejects.toBeInstanceOf(AssertValidationError);
  });

  const typo = {
    description: 'checks output',
    asssert: [{ type: 'equals', value: 'never checked' }],
  };
  it.each([
    { source: 'inline', tests: [typo] },
    { source: 'jsonl', tests: 'cases.jsonl' },
    { source: 'generator', tests: 'cases.cjs' },
    { source: 'remote', tests: 'az://account/container/rows.json' },
  ])('rejects misspelled payload fields in a described $source row', async ({ tests }) => {
    const configPath = writeConfig(
      'typo',
      { tests },
      {
        'cases.jsonl': JSON.stringify(typo),
        'cases.cjs': `module.exports = () => ${JSON.stringify([typo])}`,
      },
    );
    vi.mocked(readAzureBlobText).mockResolvedValue(JSON.stringify([typo]));
    await expect(load(configPath)).rejects.toThrow('Test case must contain');
  });

  it('retains configured grader selection from an external defaultTest', async () => {
    const configPath = writeConfig(
      'default-grader',
      { defaultTest: 'file://defaults.yaml' },
      {
        'defaults.yaml': 'options: { provider: openai:chat:configured-judge }',
      },
    );
    redteamProviderManager.clearProvider();
    try {
      await load(configPath);
      const selection = await redteamProviderManager.getProviderSelection();
      expect(selection.source).toBe('explicit');
      expect(selection.provider.id()).toBe('openai:configured-judge');
    } finally {
      redteamProviderManager.clearProvider();
    }
  });

  it('accepts a description-only generator row', async () => {
    fs.writeFileSync(
      path.join(tempDir, 'description.cjs'),
      "module.exports = () => [{ description: 'only a description' }];",
    );
    const result = await evaluate(
      {
        basePath: tempDir,
        prompts: ['hello'],
        providers: ['echo'],
        tests: { path: 'description.cjs' },
      },
      { cache: false },
    );
    expect(await result.getResults()).toMatchObject([
      {
        testCase: { description: 'only a description' },
        success: true,
        response: { output: 'hello' },
      },
    ]);
  });

  it.each(['string', 'array'] as const)('preserves a %s remote scenario source', async (form) => {
    const uri = 'az://account/container/tests.yaml';
    vi.mocked(readAzureBlobText).mockResolvedValue('- vars: { source: remote }');
    const configPath = writeConfig('remote-scenario', {
      scenarios: [
        { config: [{}], tests: (form === 'string' ? uri : [uri]) as unknown as TestCase[] },
      ],
    });
    const { testSuite } = await load(configPath);
    expect(testSuite.scenarios?.[0].tests?.map((test) => test.vars?.source)).toEqual(['remote']);
    expect(readAzureBlobText).toHaveBeenCalledExactlyOnceWith(uri);
  });

  it('replays top-level and scenario rows from two configs after deleting their generators', async () => {
    const configs = ['first', 'second'].map((name) => {
      const source = {
        path: 'cases.cjs',
        config: { value: 'file://value.json', next: ['file://next.json'] },
      };
      return writeConfig(
        name,
        {
          tests: source,
          scenarios: [
            { config: [{}], tests: [source] as unknown as TestCase[] },
            'file://scenario.yaml',
            { config: [{}], tests: ['file://cases.cjs'] as unknown as TestCase[] },
          ],
        },
        {
          'value.json': JSON.stringify(name),
          'next.json': JSON.stringify(name + '-next'),
          'cases.cjs':
            'module.exports = ({ value, next } = { value: "default", next: ["default-next"] }) => [value, ...next].map(source => ({ vars: { source } }));',
          'scenario.yaml': dump([{ config: [{}], tests: [source] }]),
        },
      );
    });
    const first = await load(...configs);
    for (const config of configs) {
      fs.unlinkSync(path.join(path.dirname(config), 'cases.cjs'));
    }
    const replay = await reloadSnapshot(first.config);
    for (const { testSuite } of [first, replay]) {
      expect(testSuite.tests?.map((test) => test.vars?.source)).toEqual([
        'first',
        'first-next',
        'second',
        'second-next',
      ]);
      expect(testSuite.scenarios?.map((s) => s.tests.map((test) => test.vars?.source))).toEqual([
        ['first', 'first-next'],
        ['first', 'first-next'],
        ['default', 'default-next'],
        ['second', 'second-next'],
        ['second', 'second-next'],
        ['default', 'default-next'],
      ]);
    }
  });

  it('retains inline vars and provider file origins during top-level and scenario replay', async () => {
    const configs = ['first', 'second'].map((name) => {
      const tests = [
        { vars: 'vars.yaml', provider: 'file://provider.yaml' },
        { vars: ['base.yaml', 'vars.yaml'], provider: { id: 'file://provider.yaml' } },
      ] as unknown as TestCase[];
      return writeConfig(
        name,
        {
          prompts: ['{{payload}}'],
          tests,
          scenarios: [{ config: [{ vars: { payload: 'file://payload.txt' } }], tests }],
        },
        {
          'payload.txt': name,
          'base.yaml': `owner: ${name}\nsource: shadow`,
          'vars.yaml': `source: ${name}`,
          'provider.yaml': `id: echo\nlabel: ${name}`,
        },
      );
    });
    const initial = await load(...configs);
    const replay = await reloadSnapshot(initial.config);
    const expected = ['first', 'second'].map((source) => [
      { vars: { source }, provider: { label: source } },
      { vars: { source, owner: source }, provider: { label: source } },
    ]);
    for (const { config, testSuite } of [initial, replay]) {
      expect(testSuite.tests).toMatchObject(expected.flat());
      expect(testSuite.scenarios?.map((scenario) => scenario.tests)).toMatchObject(expected);
      const record = await evaluateResolved({ ...testSuite, tests: [] }, new Eval(config), {});
      const rows = (await record.getResults()).sort((a, b) => a.testIdx - b.testIdx);
      expect(rows).toMatchObject(
        expected.flat().map(({ vars }) => ({
          success: true,
          testCase: { vars },
          response: { output: vars.source },
        })),
      );
    }
  });

  it('renders default, scenario, and nested test paths using the combined env before making paths absolute', async () => {
    const source = writeConfig('source', {
      defaultTest: 'file://{{ env.SHARED_DIR }}/default.yaml',
      scenarios: [
        'file://{{ env.SHARED_DIR }}/scenarios.yaml',
        {
          config: [{}],
          tests: ['file://{{ env.SHARED_DIR }}/tests.yaml'] as unknown as TestCase[],
        },
      ],
    });
    const shared = writeConfig(
      'shared',
      {
        env: {
          SHARED_DIR: path.join(tempDir, 'shared'),
          PROMPTFOO_DISABLE_TEMPLATE_ENV_VARS: 'true',
        },
      },
      {
        'default.yaml': 'vars: { source: default }',
        'scenarios.yaml': '- config: [{}]\n  tests: [{ vars: { source: scenario } }]',
        'tests.yaml': '- vars: { source: nested }',
      },
    );
    const { testSuite } = await load(source, shared);
    expect(testSuite.defaultTest).toMatchObject({ vars: { source: 'default' } });
    expect(testSuite.scenarios?.map((s) => s.tests[0].vars?.source)).toEqual([
      'scenario',
      'nested',
    ]);
  });

  it.each(['top-level', 'scenario'])(
    'reports a missing literal %s source as a config error',
    async (location) => {
      const configPath = writeConfig('missing-scenario', {
        ...(location === 'scenario'
          ? {
              scenarios: [
                { config: [{}], tests: ['file://missing.yaml'] as unknown as TestCase[] },
              ],
            }
          : { tests: ['file://missing.yaml'] }),
      });
      const result = load(configPath);
      await expect(result).rejects.toBeInstanceOf(ConfigResolutionError);
      await expect(result).rejects.toThrow(path.join(path.dirname(configPath), 'missing.yaml'));
    },
  );

  it.each([
    { flag: 'tests', file: 'tests/cases.yaml', expected: 'working-directory' },
    { flag: 'vars', file: 'tests/cases.yaml', expected: 'config-directory' },
    { flag: 'vars', file: 'only-in-config.csv', expected: 'from-csv' },
  ] as const)(
    'resolves --$flag $file from its released relative path base',
    async ({ flag, file, expected }) => {
      const configPath = writeConfig(
        'cli-path',
        { tests: ['file://ignored.cjs'] },
        {
          'ignored.cjs': "throw new Error('Ignored test source was executed');",
          'tests/cases.yaml': '- vars: {source: config-directory}',
          'only-in-config.csv': 'source\nfrom-csv\n',
        },
      );
      writeFiles({ 'tests/cases.yaml': '- vars: {source: working-directory}' });
      vi.spyOn(process, 'cwd').mockReturnValue(tempDir);
      const { testSuite } = await resolveConfigs({ config: [configPath], [flag]: file }, {});
      expect(testSuite.tests).toMatchObject([{ vars: { source: expected } }]);
    },
  );

  it('loads nested defaults from the config root and merges independent command affixes', async () => {
    const configPath = writeConfig(
      'default-runtime-file',
      {
        prompts: ['value={{value}}'],
        defaultTest: 'file://defaults/default.yaml',
        tests: [{ description: 'echo' }],
      },
      {
        'defaults/default.yaml':
          "vars: vars.yaml\nprovider: file://provider.yaml\noptions: { suffix: ':CONFIG' }",
        'vars.yaml': 'value: from-file',
        'defaults/vars.yaml': 'value: wrong-shadow',
        'provider.yaml': 'id: echo\nlabel: root',
        'defaults/provider.yaml': 'id: echo\nlabel: wrong-shadow',
      },
    );
    const { config, testSuite } = await resolveConfigs(
      { config: [configPath], promptPrefix: 'CLI:', promptSuffix: ':CLI' },
      {},
    );
    expect(testSuite.defaultTest).toMatchObject({ provider: { label: 'root' } });
    const result = await evaluateResolved(testSuite, new Eval(config), { cache: false });
    expect(await result.getResults()).toMatchObject([
      {
        success: true,
        response: { output: 'CLI:value=from-file:CONFIG' },
      },
    ]);
  });

  it.each([
    ['no configured default', undefined, '[value=inline]'],
    ['metadata-only default', { metadata: { purpose: 'control' } }, '[value=inline]'],
    [
      'configured prefix and command suffix',
      { vars: { inherited: true }, options: { prefix: 'CONFIG:' } },
      'CONFIG:value=inline]',
    ],
  ] as const)(
    'evaluates %s without losing independent command affixes',
    async (_, defaults, output) => {
      const configPath = writeConfig('default-runtime-inline', {
        prompts: ['value={{value}}'],
        ...(defaults && { defaultTest: defaults }),
        tests: [{ vars: { value: 'inline' } }],
      });
      const { config, testSuite } = await resolveConfigs(
        { config: [configPath], promptPrefix: '[', promptSuffix: ']' },
        {},
      );

      const result = await evaluateResolved(testSuite, new Eval(config), { cache: false });
      expect((await result.getResults())[0]).toMatchObject({
        success: true,
        response: { output },
      });
    },
  );

  it('uses each resolved suite’s own credentials and deferred grader after another config loads', async () => {
    const suites = [
      await load(writeGradedConfig('first')),
      await load(writeGradedConfig('second')),
    ];
    send.mockImplementation(async (request) =>
      completion(request.headers.get('authorization') ?? ''),
    );
    const results = await Promise.all(
      suites.map(async ({ config, testSuite }) => {
        const evaluation = await evaluateResolved(testSuite, new Eval(config), { cache: false });
        return (await evaluation.getResults())[0];
      }),
    );
    expect(results).toMatchObject(
      ['first', 'second'].map((name) => ({
        success: true,
        score: 1,
        response: { output: 'Bearer ' + name + '-key' },
        gradingResult: { componentResults: [{ reason: name }] },
      })),
    );
  });

  it('keeps the previous suite’s target, credentials and directory if resolution fails', async () => {
    cliState.selectedProviderConfigs = ['promptfoo://provider/previous'];
    cliState.basePath = tempDir;
    const configPath = writeConfig('invalid', {
      prompts: ['file://missing-prompt.txt'],
      env: openAiEnv('rejected'),
    });
    await expect(load(configPath)).rejects.toThrow('missing-prompt.txt');
    expect(getRemoteGradingContext()).toEqual({ targetId: 'previous' });
    expect(cliState.basePath).toBe(tempDir);
    await expectRequest(await loadApiProvider('openai:chat:target'), 'previous');
  });

  describe.each([
    ['readTests', readTests],
    ['loadTestsFromGlob', loadTestsFromGlob],
  ] as const)('%s standalone environment', (_name, loadTests) => {
    it('uses the supplied base path while expanding nested file references', async () => {
      const wrongBase = path.join(tempDir, 'previous');
      writeFiles({
        'previous/value.json': '"wrong suite"',
        'value.json': '"selected suite"',
        'cases.yaml': '- metadata: { value: file://value.json }',
      });
      const [test] = await cliState.withBasePath(wrongBase, () => loadTests('cases.yaml', tempDir));
      expect(test.metadata?.value).toBe('selected suite');
    });

    it('parses CSV with the supplied, inherited or explicitly empty environment', async () => {
      mockProcessEnv({ PROMPTFOO_CSV_DELIMITER: ',' });
      fs.writeFileSync(path.join(tempDir, 'cases.csv'), 'first,second;third\none,two;three\n');
      const read = async (env?: Record<string, string>) =>
        (await loadTests('cases.csv', tempDir, env))[0].vars;
      cliState.config = { env: { PROMPTFOO_CSV_DELIMITER: '|' } };
      expect(await read({ PROMPTFOO_CSV_DELIMITER: ';' })).toEqual({
        'first,second': 'one,two',
        third: 'three',
      });
      expect(getEnvString('PROMPTFOO_CSV_DELIMITER')).toBe('|');
      await cliState.withEnv({ PROMPTFOO_CSV_DELIMITER: ';' }, async () => {
        expect(await read()).toEqual({ 'first,second': 'one,two', third: 'three' });
        expect(await read({})).toEqual({ first: 'one', 'second;third': 'two;three' });
      });
    });
  });

  it.each([{}, { OPENAI_API_KEY: 'replacement-key' }])(
    'isolates provider URL templates with explicit env %j',
    async (env) => {
      const [provider] = await loadApiProviders(
        [
          {
            id: 'openai:chat:test-model',
            config: { apiBaseUrl: '{{ env.OPENAI_API_BASE_URL }}' },
          },
        ],
        { env },
      );
      const request = await cliState.withEnv(openAiEnv('later'), () => call(provider));
      expect(request.url).toBe('https://process.example/v1/chat/completions');
      expect(request.headers.get('authorization')).toBe(
        'Bearer ' + (env.OPENAI_API_KEY ?? 'later-key'),
      );
    },
  );

  it.each([false, true])(
    'ignores undefined template env overrides with process access disabled=%s',
    (disabled) => {
      const engine = getNunjucksEngine();
      cliState.withEnv(
        {
          OPENAI_API_KEY: undefined,
          OPENAI_API_BASE_URL: '',
          PROMPTFOO_DISABLE_TEMPLATE_ENV_VARS: String(disabled),
        },
        () => {
          const env = engine.getGlobal('env');
          expect(engine.renderString('{{ env.OPENAI_API_KEY }}', {})).toBe(
            disabled ? '' : 'process-key',
          );
          expect('OPENAI_API_KEY' in env).toBe(!disabled);
          expect(Object.keys(env).includes('OPENAI_API_KEY')).toBe(!disabled);
          expect(env.OPENAI_API_BASE_URL).toBe('');
          expect('OPENAI_API_BASE_URL' in env).toBe(true);
        },
      );
    },
  );

  it('refreshes template flags for both synchronous and callback renders on the same engine', async () => {
    const engine = getNunjucksEngine();
    const template = '{{ env.OPENAI_API_KEY }}';
    for (const { env, expected } of [
      { env: { PROMPTFOO_DISABLE_TEMPLATING: 'true' }, expected: template },
      { env: { PROMPTFOO_DISABLE_TEMPLATE_ENV_VARS: 'true' }, expected: '' },
      { env: { OPENAI_API_KEY: 'suite-key' }, expected: 'suite-key' },
    ]) {
      await cliState.withEnv(env, async () => {
        expect(engine.renderString(template, {})).toBe(expected);
        const output = await new Promise((resolve, reject) => {
          engine.renderString(template, (error: Error | null, value: string | null) =>
            error ? reject(error) : resolve(value),
          );
        });
        expect(output).toBe(expected);
      });
    }
  });

  it.each(['', ' with context'])('refreshes env in cached imported macros%s', (context) => {
    const engine = getNunjucksEngine();
    vi.spyOn(nunjucks.FileSystemLoader.prototype, 'getSource').mockReturnValue({
      src: '{% macro key() %}{{ env.OPENAI_API_KEY }}{% endmacro %}',
      path: 'macros.njk',
      noCache: false,
    });
    const template = `{% import "macros.njk" as m${context} %}{{ m.key() }}`;
    for (const key of ['first-key', 'second-key']) {
      expect(
        cliState.withEnv({ OPENAI_API_KEY: key }, () => engine.renderString(template, {})),
      ).toBe(key);
    }
  });

  it.each(['PROMPTFOO_SELF_HOSTED', 'PROMPTFOO_DISABLE_TEMPLATE_ENV_VARS'] as const)(
    'keeps operator restrictions when a suite sets %s=false',
    (flag) => {
      mockProcessEnv({
        PROMPTFOO_SELF_HOSTED: 'true',
        PROMPTFOO_DISABLE_TEMPLATE_ENV_VARS: undefined,
      });
      cliState.withEnv({ [flag]: 'false' }, () => {
        expect(getNunjucksEngine().renderString('{{ env.OPENAI_API_KEY }}', {})).toBe('');
        expect(getNunjucksEngineForFilePath().renderString('{{ env.OPENAI_API_KEY }}', {})).toBe(
          '',
        );
        const resolved = nodeEvaluatorRuntime.resolveRuntimeTestSuite!({
          providers: [],
          prompts: [],
          tracing: {
            enabled: true,
            provider: {
              id: 'tempo',
              endpoint: 'https://tempo.example.com',
              auth: { token: '{{ env.OPENAI_API_KEY }}' },
            },
          },
        });
        expect(resolved.tracing?.provider?.auth?.token).toBe('{{ env.OPENAI_API_KEY }}');
      });
    },
  );

  it('does not enumerate process.env for ordinary renders', () => {
    const ownKeys = vi.fn(Reflect.ownKeys);
    const engine = getNunjucksEngine();
    vi.stubGlobal('process', { ...process, env: new Proxy(process.env, { ownKeys }) });
    try {
      expect(engine.renderString('{{ env.OPENAI_API_KEY }}', {})).toBe('previous-key');
      expect(ownKeys).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it.each([
    ['inherits config env when omitted', undefined, 'previous-key'],
    ['replaces config env when empty', {}, 'process-key'],
  ] as const)('resolved evaluation %s', async (_name, env, expectedKey) => {
    const result = await evaluateResolved(
      {
        ...(env && { env }),
        prompts: [{ raw: 'Hello', label: 'Hello' }],
        providers: [
          { id: () => 'echo', callApi: async () => ({ output: getEnvString('OPENAI_API_KEY') }) },
        ],
        tests: [{ assert: [{ type: 'equals', value: expectedKey }] }],
      },
      new Eval({}),
      {},
    );
    expect((await result.getResults())[0]).toMatchObject({ success: true, score: 1 });
    expect(getEnvString('OPENAI_API_KEY')).toBe('previous-key');
  });

  it('isolates cached engines during overlapping async renders', async () => {
    const engine = getNunjucksEngine();
    engine.addFilter(
      'defer',
      (value, callback) => {
        void Promise.resolve().then(() => callback(null, value));
      },
      true,
    );
    const results = await Promise.all(
      ['first', 'second'].map((name) =>
        cliState.withEnv(
          {
            OPENAI_API_KEY: `${name}-key`,
            PROMPTFOO_DISABLE_TEMPLATE_ENV_VARS: String(name === 'second'),
          },
          () =>
            new Promise<string>((resolve, reject) => {
              engine.renderString(
                '{{ "" | defer }}{{ env.OPENAI_API_KEY }}:{{ env.OPENAI_API_BASE_URL | default("hidden") }}',
                {},
                (error, output) => (error ? reject(error) : resolve(output ?? '')),
              );
            }),
        ),
      ),
    );
    expect(results).toEqual(['first-key:https://process.example/v1', 'second-key:hidden']);
  });

  it.each([
    ['single', { OPENAI_API_KEY: 'function-key' }, 'function-key'],
    ['array', { OPENAI_API_KEY: 'function-key' }, 'function-key'],
    ['single', {}, 'process-key'],
    ['single', undefined, 'process-key'],
  ] as const)(
    'retains %s function-provider env %j in a later scope',
    async (form, env, expected) => {
      const callback = async () => ({ output: getEnvString('OPENAI_API_KEY') });
      const [provider] = await cliState.withEnv(undefined, () =>
        loadApiProviders(form === 'single' ? callback : [callback], { env }),
      );
      const response = await cliState.withEnv({ OPENAI_API_KEY: 'later-key' }, () =>
        provider.callApi('Hello'),
      );
      expect(response.output).toBe(expected);
      expect(getEnvString('OPENAI_API_KEY')).toBe('previous-key');
    },
  );

  it.each(['inline', 'file'] as const)(
    'inherits credentials past undefined %s provider overrides',
    async (form) => {
      const providerFile = path.join(tempDir, 'provider.yaml');
      fs.writeFileSync(
        providerFile,
        'id: openai:chat:test-model\nenv:\n  OPENAI_API_KEY: file-key',
      );
      const provider = await loadApiProvider(
        form === 'file' ? `file://${providerFile}` : 'openai:chat:test-model',
        {
          env: openAiEnv('suite'),
          options: { env: { OPENAI_API_KEY: undefined } },
        },
      );
      await cliState.withEnv(openAiEnv('later'), () => expectRequest(provider, 'suite'));
    },
  );

  it('passes provider overrides through registry wrappers and constructor env reads', async () => {
    const provider = await loadApiProvider('cloudflare-ai:chat:test-model', {
      env: { CLOUDFLARE_API_KEY: 'suite-key', CLOUDFLARE_ACCOUNT_ID: 'suite-account' },
      options: {
        env: { CLOUDFLARE_API_KEY: 'provider-key', CLOUDFLARE_ACCOUNT_ID: 'provider-account' },
        config: { accountIdEnvar: 'CLOUDFLARE_ACCOUNT_ID' },
      },
    });
    const request = await call(provider);
    expect(request.url).toBe(
      'https://api.cloudflare.com/client/v4/accounts/provider-account/ai/v1/chat/completions',
    );
    expect(request.headers.get('authorization')).toBe('Bearer provider-key');
  });

  it('uses suite env while expanding nested prompt files', async () => {
    writeFiles({ 'previous.json': '"previous content"', 'suite.json': '"suite content"' });
    cliState.config = { env: { OPENAI_API_KEY: path.join(tempDir, 'previous.json') } };
    const configPath = writeConfig(
      'prompt',
      {
        env: { OPENAI_API_KEY: path.join(tempDir, 'suite.json') },
        prompts: ['file://prompt.yaml'],
      },
      { 'prompt.yaml': 'content: file://{{ env.OPENAI_API_KEY }}' },
    );
    const { testSuite } = await load(configPath);
    expect(JSON.parse(testSuite.prompts[0].raw)).toEqual({ content: 'suite content' });
  });

  it.each(['inline', 'file'] as const)(
    'uses the supplied environment and config root when expanding nested %s vars files',
    async (form) => {
      writeFiles({
        'current/test.yaml': 'vars: nested/vars.yaml',
        'current/nested/vars.yaml': 'value: file://{{ env.OPENAI_API_KEY }}',
        'current/selected.json': '"selected"',
        'current/nested/selected.json': '"wrong vars root"',
        'current/previous.json': '"wrong suite env"',
        'selected.json': '"wrong suite root"',
      });
      cliState.basePath = tempDir;
      cliState.config = { env: { OPENAI_API_KEY: 'previous.json' } };
      const test = await readTest(
        form === 'file' ? 'test.yaml' : { vars: 'nested/vars.yaml' },
        path.join(tempDir, 'current'),
        false,
        { OPENAI_API_KEY: 'selected.json' },
      );
      expect(test.vars).toEqual({ value: 'selected' });
      expect(cliState.basePath).toBe(tempDir);
      expect(getEnvString('OPENAI_API_KEY')).toBe('previous.json');
    },
  );

  function providerModule(name: string) {
    return `module.exports = class {
      id() { return '${name}'; }
      async callApi() { return { output: '${name}' }; }
    }`;
  }

  function formatRows(extension: string, rows: unknown[]) {
    if (extension === 'yaml') {
      return dump(rows);
    }
    if (extension === 'jsonl') {
      return rows.map((row) => JSON.stringify(row)).join('\n');
    }
    return JSON.stringify(rows);
  }

  it.each([
    ['yaml', 'nested/cases.yaml'],
    ['json', ['nested/cases.json']],
    ['jsonl', 'nested/case*.jsonl'],
  ] as const)(
    'loads and replays imported %s row values and providers from their owning directories (#11283)',
    async (extension, source) => {
      const filename = `nested/cases.${extension}`;
      const rows = [
        { vars: 'vars.yaml', provider: 'file://grader.yaml' },
        { vars: { doc: 'file://doc.txt' }, provider: './provider.cjs' },
        { provider: { id: './provider.cjs', label: 'nested-module' } },
        { provider: 'file://provider.py:custom_call' },
        { provider: 'python:provider.py:custom_call' },
        { provider: { id: 'file://provider.py:custom_call', config: { limit: 0 } } },
      ];
      const sources = {
        first: typeof source === 'string' ? source : [...source],
        second: [filename],
      };
      const paths = Object.entries(sources).map(([name, tests]) =>
        writeConfig(
          name,
          { tests },
          {
            [filename]: formatRows(extension, rows),
            'vars.yaml': 'source: wrong-root',
            'nested/vars.yaml': `source: ${name}`,
            'nested/grader.yaml': 'id: echo\nlabel: wrong-shadow',
            'grader.yaml': `id: file://grader.cjs\nlabel: ${name}`,
            'grader.cjs': providerModule('wrong-root'),
            'nested/grader.cjs': providerModule(name + '-grader'),
            'provider.cjs': providerModule('wrong-root'),
            'nested/provider.cjs': `module.exports = class {
            constructor(options) { this.options = options; }
            id() { return this.options.id; }
            async callApi() { return { output: ['${name}', this.options.config.basePath] }; }
          }`,
          },
        ),
      );

      cliState.basePath = tempDir;
      const initial = await load(...paths);
      for (const config of paths) {
        fs.unlinkSync(path.join(path.dirname(config), filename));
      }
      const replay = await reloadSnapshot(initial.config);
      for (const { testSuite, config } of [initial, replay]) {
        expect(testSuite.tests).toHaveLength(rows.length * paths.length);
        for (const [i, pathToConfig] of paths.entries()) {
          const root = path.dirname(pathToConfig);
          const name = path.basename(root);
          const basePath = path.join(root, 'nested');
          const start = i * rows.length;
          const [grader, bare, named, ...python] = testSuite.tests!.slice(
            start,
            start + rows.length,
          );
          expect(grader).toMatchObject({ vars: { source: name }, provider: { label: name } });
          expect(requireProvider(grader.provider).id()).toBe(`${name}-grader`);
          expect(bare.vars).toEqual({ doc: `file://${path.join(root, 'doc.txt')}` });
          for (const { provider } of [bare, named]) {
            expect(requireProvider(provider).id()).toBe('./provider.cjs');
            expect(await requireProvider(provider).callApi('hello')).toEqual({
              output: [name, basePath],
            });
          }
          expect((config.tests as TestCase[])[start + 3].provider).toBe(
            `file://${path.join(basePath, 'provider.py')}:custom_call`,
          );
          for (const { provider } of python) {
            expect(provider).toMatchObject({
              scriptPath: 'provider.py',
              functionName: 'custom_call',
              options: { config: { basePath } },
            });
          }
          expect(python[2].provider).toMatchObject({ options: { config: { limit: 0 } } });
        }
      }
    },
  );

  it.each([false, true])(
    'replays nested JS and Python row providers after exporting long paths (strip metadata: %s)',
    async (stripMetadata) => {
      // >=64 base64-like characters trigger the generic sanitizer's token heuristic on POSIX.
      const configPath = writeConfig(
        'exported-provider-origins-' + 'd'.repeat(40),
        {
          tests: ['nested/cases.yaml'],
          env: { PROMPTFOO_STRIP_METADATA: String(stripMetadata) },
        },
        {
          'nested/cases.yaml': '- rows/case.yaml\n- vars: {}\n  provider: python:provider.py',
          'nested/rows/case.yaml':
            'vars: values.yaml\nprovider: ./provider.cjs\nmetadata: { note: private-note }',
          'nested/rows/values.yaml': 'source: selected',
          'provider.cjs': providerModule('wrong root'),
          'nested/provider.cjs': providerModule('wrong parent'),
          'nested/rows/provider.cjs': providerModule('selected'),
        },
      );
      const nested = path.join(path.dirname(configPath), 'nested');
      const initial = await load(configPath);
      fs.unlinkSync(path.join(nested, 'rows/case.yaml'));
      const exported = await new Eval(initial.config).toResultsFile();
      expect(JSON.stringify(exported.config).includes('private-note')).toBe(!stripMetadata);
      const replay = await reloadSnapshot(exported.config);
      for (const { testSuite } of [initial, replay]) {
        const [js, python] = testSuite.tests!;
        expect(js.vars).toEqual({ source: 'selected' });
        expect(await requireProvider(js.provider).callApi('hello')).toEqual({ output: 'selected' });
        expect(python.provider).toMatchObject({
          scriptPath: 'provider.py',
          options: { config: { basePath: nested } },
        });
      }
    },
  );

  it.each(['cjs', 'py'])(
    'rejects file://provider.%s without a function suffix',
    async (extension) => {
      const file = 'provider.' + extension;
      const configPath = writeConfig(
        'unsupported-provider',
        { tests: 'nested/cases.yaml' },
        {
          [file]: extension === 'cjs' ? providerModule('wrong-root') : 'def call_api(): pass',
          'nested/cases.yaml': '- vars: {}\n  provider: file://' + file,
        },
      );
      await expect(load(configPath)).rejects.toThrow('Could not identify provider:');
    },
  );

  it.each([
    'nested/cases.json',
    'nested/cases.jsonl',
    'nested/cases.cjs',
    { path: 'nested/cases.json', config: {} },
  ])('keeps standalone %j row providers relative to the config', async (tests) => {
    const row = JSON.stringify({ vars: {}, provider: 'python:provider.py:custom_call' });
    const configPath = writeConfig(
      'standalone-provider',
      { tests },
      {
        'nested/cases.json': '[' + row + ']',
        'nested/cases.jsonl': row,
        'nested/cases.cjs': "module.exports = () => require('./cases.json');",
      },
    );
    const { testSuite } = await load(configPath);
    expect(testSuite.tests?.[0].provider).toMatchObject({
      scriptPath: 'provider.py',
      functionName: 'custom_call',
      options: { config: { basePath: path.dirname(configPath) } },
    });
  });

  it('loads labeled file prompts from each config and shares one inline prompt', async () => {
    const paths = ['first', 'second'].map((name) =>
      writeConfig(
        name,
        { prompts: { 'file://prompt.txt': name, 'Inline prompt': 'inline' } },
        {
          'prompt.txt': name,
        },
      ),
    );
    const { testSuite } = await load(...paths);
    expect(testSuite.prompts.map(({ raw, label }) => ({ raw, label }))).toEqual(
      expect.arrayContaining([
        { raw: 'first', label: expect.stringMatching(/^first: /) },
        { raw: 'second', label: expect.stringMatching(/^second: /) },
        { raw: 'Inline prompt', label: 'inline' },
      ]),
    );
    expect(testSuite.prompts).toHaveLength(3);
  });
});
