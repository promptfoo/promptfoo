import fs from 'node:fs';
import path from 'node:path';
import { access } from 'fs/promises';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import cliState from '../../../src/cliState';
import * as envars from '../../../src/envars';
import { evaluate } from '../../../src/evaluator';
import logger from '../../../src/logger';
import Eval from '../../../src/models/eval';
import { withCloudProviderResolver } from '../../../src/util/cloud';
import {
  ConfigResolutionError,
  logConfigResolutionError,
  maybeReadConfig,
  readConfig,
  resolveCliProvidersWithConfig,
  resolveConfigs,
} from '../../../src/util/config/load';
import { filterProviders } from '../../../src/util/eval/filterProviders';
import { filterTests } from '../../../src/util/eval/filterTests';
import {
  sanitizeConfigForOutput,
  sanitizeTracingConfigForPersistence,
} from '../../../src/util/sanitizer';
import { receiveHttp } from '../../providers/http/receiver';
import { createTempDir, mockProcessEnv, removeTempDir } from '../utils';

vi.mock('../../../src/telemetry');
vi.mock('fs/promises', async (original) => {
  const actual = await original<typeof import('fs/promises')>();
  return { ...actual, access: vi.fn(actual.access) };
});

let directory: string;
let restoreEnv: () => void;

function file(name: string, data: unknown) {
  const destination = path.join(directory, name);
  fs.writeFileSync(destination, typeof data === 'string' ? data : JSON.stringify(data));
  return destination;
}

function resolveFiles(...sources: object[]) {
  const config = sources.map((source, i) => file(`config${i}.json`, source));
  return resolve({ config }, {});
}

function resolve(...args: Parameters<typeof resolveConfigs>) {
  return cliState.withConfig(undefined, () =>
    cliState.withBasePath(undefined, () => resolveConfigs(...args)),
  );
}

async function run({ testSuite, config }: Awaited<ReturnType<typeof resolve>>) {
  const result = await evaluate(testSuite, new Eval(config), { cache: false, maxConcurrency: 1 });
  return result.getResults();
}

const basic = { providers: ['echo'], prompts: ['Hello'] };

beforeEach(() => {
  directory = fs.realpathSync(createTempDir());
  restoreEnv = mockProcessEnv();
});
afterEach(() => {
  vi.restoreAllMocks();
  restoreEnv();
  removeTempDir(directory);
});

describe('combining configs', () => {
  it('keeps brace roots in authored order, including their recursive matches', async () => {
    for (const group of ['alpha', 'omega']) {
      fs.mkdirSync(path.join(directory, group, 'nested'), { recursive: true });
      file(`${group}/root.yaml`, {
        ...basic,
        env: { OPENAI_API_BASE_URL: `https://${group}.invalid` },
      });
      file(`${group}/nested/child.yaml`, {
        ...basic,
        env: { OPENAI_API_BASE_URL: `https://${group}-child.invalid` },
      });
    }

    for (const [roots, winner] of [
      ['{alpha,omega}', 'omega'],
      ['{omega,alpha}', 'alpha'],
    ]) {
      const config = [path.join(directory, roots, '**', '*.yaml')];
      const { testSuite } = await resolve({ config }, {});
      expect(testSuite.env?.OPENAI_API_BASE_URL).toBe(`https://${winner}-child.invalid`);
    }
  });

  it('preserves the endpoint for overlapping recursive matches', async () => {
    fs.mkdirSync(path.join(directory, 'a', 'a', 'a'), { recursive: true });
    file('a/a/parent.yaml', { ...basic, env: { OPENAI_API_BASE_URL: 'https://parent.invalid' } });
    file('a/a/a/child.yaml', { ...basic, env: { OPENAI_API_BASE_URL: 'https://child.invalid' } });

    const config = [path.join(directory, '**', 'a', 'a', '*.yaml')];
    const { testSuite } = await resolve({ config }, {});
    expect(testSuite.env?.OPENAI_API_BASE_URL).toBe('https://parent.invalid');
  });

  it('preserves endpoint precedence when multiple configs match a wildcard', async () => {
    const alpha = file('alpha.yaml', {
      ...basic,
      env: { OPENAI_API_BASE_URL: 'https://alpha.invalid' },
    });
    const omega = file('omega.yaml', { env: { OPENAI_API_BASE_URL: 'https://omega.invalid' } });

    // The previous CLI expanded a directory in reverse enumeration order.
    // The last config wins. Keep an upgrade from silently changing the target.
    const first = fs.readdirSync(directory, { withFileTypes: true })[0].name;
    const wildcard = await resolve({ config: [path.join(directory, '*.yaml')] }, {});
    expect(wildcard.testSuite.env?.OPENAI_API_BASE_URL).toBe(
      first === 'alpha.yaml' ? 'https://alpha.invalid' : 'https://omega.invalid',
    );

    const explicit = await resolve({ config: [alpha, omega] }, {});
    expect(explicit.testSuite.env?.OPENAI_API_BASE_URL).toBe('https://omega.invalid');
  });

  it('resolves settings, filters, inline defaults and tests across config files in order', async () => {
    function source(name: string, options: { prefix?: string; suffix?: string }) {
      file(`${name}.cjs`, `module.exports = (value) => '${name} ' + value`);
      return {
        description: name,
        tags: { [name]: 'tag' },
        tests: [{ vars: { source: name } }],
        scenarios: [{ description: name, config: [], tests: [] }],
        nunjucksFilters: { [name]: `${name}.cjs` },
        env: { [name]: name, latest: name },
        defaultTest: {
          description: name,
          vars: { [name]: name, current: name },
          metadata: { [name]: name },
          assert: [{ type: 'contains', value: name }],
          options,
        },
      };
    }
    file('one.txt', 'unused');
    const template = '{{first}} {{current | first | second}} {{source}}';
    file('two.txt', template);
    const prompt = { id: 'file://two.txt', label: 'review' };
    const target = { id: 'echo', label: 'selected', prompts: ['review'] };
    const hook = 'file://' + file('hook.cjs', 'module.exports = () => {}');
    const config = [
      file('a.json', {
        ...source('first', { prefix: '<' }),
        providers: 'echo',
        prompts: 'file://one.txt',
        evaluateOptions: { maxConcurrency: 1 },
        commandLineOptions: { verbose: true },
        outputPath: 'first.json',
      }),
      file('b.json', {
        ...source('second', { suffix: '>' }),
        providers: ['echo', target, target],
        prompts: ['file://./one.txt', 'plain', 'plain', prompt],
        evaluateOptions: { maxConcurrency: 2 },
        commandLineOptions: { verbose: false },
        outputPath: ['second.csv'],
        extensions: [hook],
      }),
    ];
    const resolved = await resolve({ config, filterProviders: 'selected' }, {});
    expect(resolved.config).toMatchObject({
      basePath: directory,
      description: 'first, second',
      tags: { first: 'tag', second: 'tag' },
      providers: ['echo', target],
      evaluateOptions: { maxConcurrency: 2 },
      outputPath: ['first.json', 'second.csv'],
    });
    expect(resolved.config.prompts).toContainEqual(expect.objectContaining(prompt));
    expect(resolved.commandLineOptions?.verbose).toBe(false);
    expect(resolved.testSuite).toMatchObject({
      prompts: [{ raw: 'unused' }, { raw: 'plain' }, { raw: template }],
      env: { first: 'first', second: 'second', latest: 'second' },
      scenarios: [{ description: 'first' }, { description: 'second' }],
      defaultTest: { description: 'second' },
      extensions: [hook],
    });
    const rows = await run(resolved);
    expect(rows.map((row) => row.response?.output)).toEqual([
      '<first second first second first>',
      '<first second first second second>',
    ]);
    expect(rows[0].testCase.metadata).toMatchObject({ first: 'first', second: 'second' });
    expect(rows[0].gradingResult?.componentResults).toMatchObject([
      { assertion: { value: 'first' }, pass: true },
      { assertion: { value: 'second' }, pass: true },
    ]);
  });

  it.each([
    ['filterProviders', 'id'],
    ['filterTargets', 'label'],
    ['runtime only', 'id'],
    ['filterProviders', 'unrelated'],
  ])(
    'keeps per-test selectors scoped after %s removes a provider with a matching %s',
    async (filter, owner) => {
      const model = 'openai:chat:gpt-4o';
      const primary =
        owner === 'id'
          ? { id: model, label: 'primary' }
          : { id: 'echo', label: owner === 'label' ? model : 'primary' };
      const secondary = { [model]: { id: 'external-vendor', label: 'secondary' } };
      const selectors = [model, 'openai:*', 'openai', 'external-vendor', 'secondary'];
      const resolved = await resolve(filter === 'runtime only' ? {} : { [filter]: 'secondary' }, {
        providers: [primary, secondary],
        prompts: ['{{input}}'],
        tests: selectors.map((input) => ({ providers: [input], vars: { input } })),
      });
      // The CLI filters both raw configurations and the instantiated adapters.
      const providers = filterProviders(resolved.testSuite.providers, 'secondary');
      expect(providers).toHaveLength(1);
      resolved.testSuite.providers = providers;
      const send = vi.spyOn(providers[0], 'callApi').mockResolvedValue({ output: 'ok' });
      await run(resolved);
      expect(send.mock.calls.map(([input]) => input)).toEqual(
        owner === 'unrelated' ? selectors : ['external-vendor', 'secondary'],
      );
    },
  );

  it('preserves absence and explicit empty scenarios', async () => {
    const { config } = await resolveFiles(basic, basic);
    expect(config.scenarios).toBeUndefined();
    expect(config.defaultTest).toBeUndefined();
    expect(config.sharing).toBeUndefined();
    expect(config.redteam).toBeUndefined();
    expect((await resolveFiles(basic, { ...basic, scenarios: [] })).testSuite.scenarios).toEqual(
      [],
    );
  });

  it('combines sorted red team lists and lets later scalar settings override', async () => {
    const { testSuite } = await resolveFiles(
      basic,
      {
        redteam: {
          plugins: ['ssrf', 'bola'],
          entities: ['dog', 'cat'],
          strategies: ['prompt-injection', 'jailbreak'],
          purpose: 'docs',
          numTests: 1,
        },
      },
      {
        redteam: {
          plugins: ['bfla', 'bola'],
          entities: ['ant', 'cat'],
          strategies: ['basic', 'jailbreak'],
          numTests: 2,
        },
      },
      { redteam: { strategies: [], plugins: [] } },
      basic,
    );
    expect(testSuite.redteam).toEqual({
      entities: ['ant', 'cat', 'dog'],
      strategies: ['basic', 'jailbreak', 'prompt-injection'],
      plugins: ['bfla', 'bola', 'ssrf'],
      purpose: 'docs',
      numTests: 2,
    });
  });

  it('keeps empty red team lists when only a purpose is configured', async () => {
    expect((await resolveFiles(basic, { redteam: { purpose: 'docs' } })).testSuite.redteam).toEqual(
      {
        purpose: 'docs',
        plugins: [],
        strategies: [],
      },
    );
  });

  it('respects a sharing opt-out even with a configured server', async () => {
    const sharing = {
      apiBaseUrl: 'https://api.example.com',
      appBaseUrl: 'https://app.example.com',
    };
    expect((await resolveFiles({ sharing }, basic)).config.sharing).toEqual(sharing);
    expect(
      (await resolveFiles({ ...basic, sharing: false }, { sharing }, { sharing: true })).config
        .sharing,
    ).toBe(false);
  });

  it.each([
    { first: ['a'], second: ['b'] },
    { first: ['a', 'b'], second: undefined },
  ])('warns when extensions run across configs ($first; $second)', async ({ first, second }) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { testSuite } = await resolveFiles(
      { ...basic, extensions: first },
      { extensions: second },
    );
    expect(testSuite.extensions).toEqual(['a', 'b']);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('all extensions are run across all configs'),
    );
  });

  it('uses the last file default from its own directory ahead of a later inline default', async () => {
    fs.mkdirSync(path.join(directory, 'nested'));
    file('vars.yaml', { vars: { name: 'root' } });
    file('nested/vars.yaml', { vars: { name: 'nested' } });
    const resolved = await resolveFiles(
      { ...basic, prompts: ['{{name}}'], defaultTest: 'file://absent.yaml' },
      { basePath: 'nested', defaultTest: 'file://vars.yaml' },
      { defaultTest: { vars: { name: 'inline' } } },
    );
    expect((await run(resolved))[0].response?.output).toBe('nested');
  });

  it('evaluates distinct provider and transform closures once each across module configs (#9383)', async () => {
    const first = file(
      'shared.mjs',
      `
      export function providers(tag) {
        const transform = (text) => tag + ' ' + text;
        const call = async (text) => ({ output: transform('call ' + text) });
        call.label = tag;
        return [
          call,
          { id: 'echo', transform },
          { id: './target.cjs', config: { transform } },
        ];
      }
      export const shared = providers('a');
      export default { prompts: ['Hi'], providers: shared };
    `,
    );
    file(
      'target.cjs',
      `module.exports = class {
      constructor(options) { this.decorate = options.config.transform; }
      id() { return 'nested'; }
      async callApi(text) { return { output: this.decorate('nested ' + text) }; }
    }`,
    );
    const second = file(
      'second.mjs',
      `import { providers, shared } from './shared.mjs';
      export default { prompts: ['Hi'], providers: [...providers('b'), ...providers('c'), ...shared, ...shared] };`,
    );
    const rows = await run(await resolve({ config: [first, second] }, {}));
    expect(rows.map((row) => row.response?.output)).toEqual(
      ['a', 'b', 'c'].flatMap((tag) => [`${tag} call Hi`, `${tag} Hi`, `${tag} nested Hi`]),
    );
  });

  it('preserves provider instances with the same enumerable properties but distinct private state', async () => {
    // Keep instances live through config normalization so the identity check can distinguish them.
    mockProcessEnv({ PROMPTFOO_DISABLE_TEMPLATING: 'true' });
    const filename = file(
      'classes.mjs',
      `
      class Provider {
        #name;
        constructor(name) { this.#name = name; }
        id() { return this.#name; }
        async callApi() { return { output: this.#name }; }
      }
      const x = new Provider('x');
      export default { providers: [x, new Provider('y'), x] };
    `,
    );
    const { testSuite } = await resolve({ config: [filename] }, {});
    expect(
      await Promise.all(testSuite.providers.map((provider) => provider.callApi('hello'))),
    ).toEqual([{ output: 'x' }, { output: 'y' }]);
  });
});

describe('reading config files', () => {
  it('normalizes shorthand and accepts a first multi-input target or a prompt variable', async () => {
    const warn = vi.spyOn(logger, 'warn');
    const multi = { id: 'http', inputs: { document: 'uploaded document', query: 'question' } };
    const single = { id: 'echo' };
    const promptWarning = expect.stringContaining('Expected top-level "prompts"');
    const tests = [{ vars: { prompt: 'hello' } }];
    const settings = { plugins: ['bola'], strategies: ['jailbreak'] };
    expect(await readConfig(file('short.json', { targets: ['echo'], tests, ...settings }))).toEqual(
      {
        providers: ['echo'],
        tests,
        prompts: ['{{prompt}}'],
        redteam: settings,
      },
    );
    const load = (targets: object[]) => readConfig(file('config.json', { targets, tests: [] }));
    expect(await load([multi, single])).toMatchObject({
      providers: [multi, single],
      prompts: ['{{prompt}}'],
    });
    expect(warn).not.toHaveBeenCalledWith(promptWarning);
    await load([single, multi]);
    expect(warn).toHaveBeenCalledWith(promptWarning);
  });

  it('resolves config references while leaving function and tool schemas to the provider (#364)', async () => {
    const parameters = {
      $defs: { kind: { type: 'string' } },
      properties: { kind: { $ref: '#/$defs/kind' } },
    };
    const fn = { name: 'describe', parameters };
    const external = { functions: 'file://functions.yaml', tools: 'file://tools.yaml' };
    const cfg = {
      definitions: { prompt: 'Hello', temperature: 0 },
      $defs: { kind: { type: 'number' } },
      prompts: [{ $ref: '#/definitions/prompt' }],
      providers: [
        {
          id: 'openai:gpt-4',
          config: { functions: [fn], temperature: { $ref: '#/definitions/temperature' } },
        },
        { 'openai:gpt-4o': { config: { tools: [{ type: 'function', function: fn }] } } },
        { id: 'openai:gpt-5', config: external },
      ],
    };
    const result = await readConfig(file('refs.yaml', cfg));
    expect(result.prompts).toEqual(['Hello']);
    expect(result.providers).toEqual([
      { id: 'openai:gpt-4', config: { functions: [fn], temperature: 0 } },
      { 'openai:gpt-4o': { config: { tools: [{ type: 'function', function: fn }] } } },
      { id: 'openai:gpt-5', config: external },
    ]);
  });

  it.each(['providers', 'targets'])(
    'keeps YAML aliases to tool schemas intact in %s',
    async (key) => {
      const config = await readConfig(
        file(
          'aliases.yaml',
          `
x-tool: &tool
  type: function
  function:
    name: label
    parameters:
      $defs: { Input: { type: string } }
      $ref: '#/$defs/Input'
x-function: &fn
  name: inspect
  parameters: { $ref: 'missing-schema.json' }
prompt: Hello
prompts: [{ $ref: '#/prompt' }]
${key}:
  - id: openai:gpt-4
    config:
      tools: [*tool]
  - openai:gpt-4o:
      config:
        functions: [*fn]
`,
        ),
      );
      expect(config.prompts).toEqual(['Hello']);
      expect(config.providers).toMatchObject([
        { config: { tools: [{ function: { parameters: { $ref: '#/$defs/Input' } } }] } },
        {
          'openai:gpt-4o': {
            config: { functions: [{ parameters: { $ref: 'missing-schema.json' } }] },
          },
        },
      ]);
    },
  );

  it.each(['providers', 'targets'])(
    'preserves schema references alongside function and tool references in %s',
    async (key) => {
      const parameters = { $ref: '#/$defs/functionInput' };
      const toolParameters = { $ref: 'missing-tool-input.json' };
      const first = { name: 'first' };
      const shared = { name: 'shared' };
      const tool = { type: 'function', function: shared };
      const config = {
        functions: [first, { $ref: '#/shared', parameters }],
        tools: [{ $ref: '#/tool', function: { parameters: toolParameters } }],
      };
      const providers = ['echo', { id: 'openai:gpt-4', config }];
      const result = await readConfig(
        file('shared.json', { prompts: ['hello'], [key]: providers, shared, tool }),
      );
      const expected = {
        functions: [first, { ...shared, parameters }],
        tools: [{ type: 'function', function: { ...shared, parameters: toolParameters } }],
      };
      expect(result.providers).toEqual(['echo', { id: 'openai:gpt-4', config: expected }]);
    },
  );

  it('validates the tests reached through an external reference and names the invalid field', async () => {
    const warn = vi.spyOn(logger, 'warn');
    const rows = [{ vars: { question: 'hello' } }];
    const src = file('case-list.json', { rows });
    const configPath = file('refs.yaml', { ...basic, tests: { $ref: src + '#/rows' } });
    const diagnostic = expect.stringContaining(`Invalid configuration file ${configPath}`);
    expect((await readConfig(configPath)).tests).toEqual(rows);
    expect(warn).not.toHaveBeenCalledWith(diagnostic);
    file('case-list.json', { rows: 123 });
    expect((await readConfig(configPath)).tests).toBe(123);
    expect(warn).toHaveBeenCalledWith(diagnostic);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('tests'));
  });

  it('defaults an empty YAML document', async () => {
    expect(await readConfig(file('empty.yaml', ''))).toEqual({ prompts: ['{{prompt}}'] });
  });

  it('rejects an unsupported format even for a valid config body', async () => {
    await expect(readConfig(file('config.txt', basic))).rejects.toThrow(
      'Unsupported configuration file format: .txt',
    );
  });

  it('loads combined filters and tags without adding defaults for absent command options', async () => {
    const filters = {
      tags: { runId: 'ci-123', skillVersion: '1.2.3' },
      filterErrorsOnly: 'errors.json',
      filterFailing: 'failed.json',
      filterFirstN: 10,
      filterMetadata: 'tag=ci',
      filterPattern: 'pattern',
      filterProviders: 'echo',
      filterTargets: 'target1',
      filterRange: '1:3',
      filterSample: 5,
    };
    const commandLineOptions = { ...filters, filterSampleSeed: '42', suggestionsCount: '50' };
    const config = await readConfig(file('config.yaml', { commandLineOptions }));
    expect(config.commandLineOptions).toEqual({
      ...filters,
      filterSampleSeed: 42,
      suggestionsCount: 50,
    });
  });

  it.each([{ filterErrorsOnly: '' }, { filterErrorsOnly: 'true' }, { suggestionsCount: 1 }])(
    'reads the literal command option %j',
    async (commandLineOptions) => {
      expect(await readConfig(file('config.yaml', { commandLineOptions }))).toMatchObject({
        commandLineOptions,
      });
    },
  );

  it.each([
    { filterFirstN: 0 },
    { filterFirstN: -1 },
    { filterSampleSeed: 'named-seed' },
    { filterSampleSeed: 1.5 },
    { filterSampleSeed: Number.MAX_SAFE_INTEGER + 1 },
    { filterErrorsOnly: true },
    { filterRange: '3:1' },
    { filterRange: ':' },
    { suggestionsCount: 0 },
    { suggestionsCount: -1 },
    { suggestionsCount: 51 },
    { suggestionsCount: 1.5 },
    { suggestionsCount: 'abc' },
  ])('identifies the config file and invalid option %j', async (commandLineOptions) => {
    const filename = file('config.yaml', { ...basic, commandLineOptions });
    const name = Object.keys(commandLineOptions)[0];
    const result = readConfig(filename);
    await expect(result).rejects.toMatchObject({
      name: 'ConfigResolutionError',
      message: expect.stringContaining(
        `Invalid commandLineOptions in configuration file ${filename}`,
      ),
    });
    await expect(result).rejects.toThrow(name);
  });

  it.each(['EACCES', 'EPERM'])(
    'reports %s while checking optional config presence',
    async (code) => {
      const marker = path.join(directory, 'executed');
      const filename = file(
        'private.mjs',
        `
        import { writeFileSync } from 'node:fs';
        writeFileSync(${JSON.stringify(marker)}, 'loaded');
        export default {};
      `,
      );
      vi.mocked(access).mockRejectedValueOnce(Object.assign(new Error('denied'), { code }));
      await expect(maybeReadConfig(filename)).rejects.toMatchObject({ code });
      expect(fs.existsSync(marker)).toBe(false);
    },
  );

  it.each(['yaml', 'mjs'])('tolerates a missing .%s file only during discovery', async (ext) => {
    const filename = path.join(directory, `missing.${ext}`);
    await expect(readConfig(filename)).rejects.toMatchObject({ code: 'ENOENT' });
    // The file can disappear between the presence check and the read.
    vi.mocked(access).mockResolvedValueOnce(undefined);
    expect(await maybeReadConfig(filename)).toBeUndefined();
  });

  it('propagates import failure when an existing config depends on a missing module', async () => {
    const filename = file('broken.mjs', "import './missing.mjs';");
    await expect(readConfig(filename)).rejects.toMatchObject({
      code: 'ERR_MODULE_NOT_FOUND',
      message: expect.stringContaining('missing.mjs'),
    });
  });
});

describe('resolving an evaluation for the CLI', () => {
  it.each([
    [undefined, undefined, 'configured.json'],
    ['', undefined, 'configured.json'],
    ['top-level.json', undefined, 'top-level.json'],
    ['top-level.json', 'cli.json', 'cli.json'],
  ])('resolves outputPath %j and CLI output %j to %s', async (outputPath, cli, expected) => {
    const filename = file('config.json', {
      ...basic,
      outputPath,
      commandLineOptions: { output: ['configured.json'] },
    });
    const { config } = await resolve({ config: [filename], output: cli ? [cli] : undefined }, {});
    expect(config.outputPath).toEqual([expected]);
  });

  it('evaluates deferred variables and script assertions in imported YAML', async () => {
    fs.mkdirSync(path.join(directory, 'rows'));
    file(
      'rows/cases.yaml',
      `- vars:
    item: [file://item.cjs, file://item.py, file://item.yaml]
    doc: file://doc*.txt
    tag: file://tag.txt
  assert:
    - { type: python, value: file://item.py, threshold: 0.8 }
    - { type: javascript, value: file://grade.cjs }
    - file://expected.yaml
    - { type: not-contains, value: file://tag.txt }
- vars: { item: invalid, doc: blue, tag: new }
  assert:
    - { type: python, value: file://invalid.py }
`,
    );
    file('item.cjs', "module.exports = () => ({ output: 'JS' });");
    file(
      'grade.cjs',
      "module.exports = (output, ctx) => ['JS', 'Python'].includes(ctx.vars.item);",
    );
    file(
      'item.py',
      `def get_var(name, prompt, variables):
    return {"output": "Python"}

def get_assert(output, ctx):
    return 1 if ctx["vars"]["item"] == "Python" else 0.5
`,
    );
    file('invalid.py', 'accepted = True\nreturn accepted');
    const data = file('expected.yaml', 'type: contains\nvalue: blue');
    file('tag.txt', 'old');
    const config = file('config.yaml', {
      ...basic,
      prompts: ['{{item}} {{doc}} {{tag}}'],
      tests: ['file://rows/cases.yaml'],
    });
    const loaded = await resolve({ config: [config] }, {});
    expect(loaded.testSuite.tests?.[0].assert?.[0]).toMatchObject({ value: 'file://item.py' });
    // Assertion data is loaded with the row. Vars, including a glob, are read at evaluation.
    fs.unlinkSync(data);
    file('doc1.txt', 'blue');
    file('item.yaml', '42');
    file('tag.txt', 'new');
    const rows = await run(loaded);
    expect(
      rows.map(({ response, gradingResult }) => [
        response?.output,
        gradingResult?.componentResults?.map(({ pass }) => pass),
      ]),
    ).toEqual([
      ['JS blue new', [false, true, true, true]],
      ['Python blue new', [true, true, true, true]],
      ['42 blue new', [false, false, true, true]],
      ['invalid blue new', [false]],
    ]);
    expect(rows.at(-1)?.gradingResult?.componentResults?.[0].reason).toContain('outside function');
  });

  it.each([
    ['inline', 'openai:gpt-4', { type: 'llm-rubric', value: 'helpful' }],
    [
      'file',
      {
        embedding: {
          id: 'bedrock:embeddings:amazon.titan-embed-text-v2:0',
          config: { region: 'us-east-1', profile: 'test' },
        },
      },
      { type: 'similar', value: 'reply' },
    ],
  ])('retains the %s default vars, assertion and grader', async (source, provider, assertion) => {
    const defaults = { vars: { topic: 'AI' }, assert: [assertion], options: { provider } };
    file('default.yaml', defaults);
    const config = file('config.json', {
      ...basic,
      defaultTest: source === 'file' ? 'file://default.yaml' : defaults,
    });
    const { testSuite } = await resolve({ config: [config] }, {});
    expect(testSuite.defaultTest).toMatchObject(defaults);
  });

  it.each([false, true])(
    'replays only unchanged authored templates in an imported list (strip metadata %s)',
    async (shouldStripMetadata) => {
      file('body.txt', 'Hi {{name}}');
      file('vars.yaml', {
        name: 'Ada',
        greeting: ['file://body.txt', 'Hi {{name}}', 'Welcome {{name}}'],
      });
      const { config } = await resolveFiles({
        ...basic,
        prompts: ['{{greeting}}'],
        tests: [{ vars: 'vars.yaml' }],
      });
      const stripped = sanitizeConfigForOutput(config, { shouldStripTestVars: true });
      expect(JSON.stringify(stripped.tests)).not.toContain('varsFileTemplates');
      const [row] = JSON.parse(
        JSON.stringify(sanitizeConfigForOutput(config, { shouldStripMetadata }).tests),
      );
      expect(row.metadata.__promptfoo.varsFileTemplates).toHaveLength(2);
      const edited = structuredClone(row);
      edited.vars.greeting = ['Changed {{name}}', 'Changed {{name}}', 'file://body.txt'];
      const projected = sanitizeConfigForOutput({ tests: [edited] }, { shouldStripMetadata: true });
      expect(JSON.stringify(projected.tests)).not.toContain('varsFileTemplates');
      const replay = await resolveFiles({
        ...basic,
        prompts: ['{{greeting}}'],
        tests: [row, edited],
      });
      const rows = await run(replay);
      expect(rows.map((r) => r.response?.output)).toEqual([
        'Hi {{name}}',
        'Hi Ada',
        'Welcome Ada',
        'Changed {{name}}',
        'Changed {{name}}',
        'file://body.txt',
      ]);
      expect(rows[1].testCase.metadata?.__promptfoo?.varsFileTemplates).toBeUndefined();
    },
  );

  it('preserves mixed imported choices when cloning a file default', async () => {
    file('body.txt', 'Hi {{name}}');
    file('vars.yaml', { name: 'Ada', greeting: ['file://body.txt', 'Hi {{name}}'] });
    file('default.yaml', { vars: 'vars.yaml' });
    const config = file('config.json', {
      ...basic,
      prompts: ['{{greeting}}'],
      defaultTest: 'file://default.yaml',
      tests: [{ vars: { extra: 1 } }],
    });
    const rows = await run(await resolve({ config: [config] }, {}));
    expect(rows.map((row) => row.response?.output)).toEqual(['Hi {{name}}', 'Hi Ada']);
  });

  it('reports the YAML location of an unknown prompt in an inline test', async () => {
    const filename = file(
      'config.yaml',
      `providers:
  - echo
prompts:
  - raw: Hello
    label: Existing Prompt
tests:
  - description: Missing prompt
    prompts:
      - Missing Prompt
    vars: { topic: books }`,
    );
    const message =
      'config.yaml:9:9: Test #1 ("Missing prompt") references prompt "Missing Prompt" which does not exist';
    await expect(resolve({ config: [filename] }, {})).rejects.toThrow(message);

    const edit = file(
      'edit.cjs',
      `require('node:fs').writeFileSync(${JSON.stringify(filename)}, '{}'); module.exports = {};`,
    );
    await expect(resolve({ config: [path.join(directory, '*.yaml'), edit] }, {})).rejects.toThrow(
      message,
    );
  });

  it('fetches only the selected cloud target and gives subsequent graders its original config', async () => {
    const picked = { id: 'promptfoo://provider/picked', label: 'winner' };
    const filename = file('config.yaml', {
      ...basic,
      providers: [{ id: 'promptfoo://provider/excluded' }, picked],
    });
    const remote = vi.fn(async () => ({ id: 'echo' }));
    await cliState.withBasePath(undefined, () =>
      cliState.withConfig(undefined, async () => {
        const result = await withCloudProviderResolver(remote, () =>
          resolveConfigs({ config: [filename], filterTargets: 'picked' }, {}),
        );
        expect(result.selectedProviderConfigs).toEqual([picked]);
        expect(cliState.selectedProviderConfigs).toEqual([picked]);
        expect(cliState.basePath).toBe(directory);
        expect(result.testSuite.providers.map((p) => p.label)).toEqual(['winner']);
      }),
    );
    expect(remote).toHaveBeenCalledExactlyOnceWith('picked', expect.anything());
  });

  it('applies --providers to inline and file targets before instantiating them', async () => {
    const first = { id: 'ollama:chat:llama:8b', config: { num_ctx: 40960, temperature: 0 } };
    const second = { id: 'ollama:chat:llama:9b', config: { seed: 2 } };
    file('providers.yaml', [first, { id: 'nonexistent-provider' }]);
    const filename = file('config.yaml', {
      ...basic,
      providers: ['file://providers.yaml', second],
    });
    const result = await resolve({ config: [filename], providers: [second.id, 'llama:8b'] }, {});
    expect(result.selectedProviderConfigs).toEqual([second, first]);
    expect(result.testSuite.providers.map((p) => p.id())).toEqual([second.id, first.id]);
    expect(result.testSuite.providers).toMatchObject([
      { config: second.config },
      { config: first.config },
    ]);
  });

  it('matches exact IDs before exact labels, then the first complete suffix, in CLI order', () => {
    const suffix = { id: 'a:model', label: 'custom' };
    const label = { id: 'b:other', label: 'model' };
    const exact = { id: 'model', config: { temperature: 0 } };
    const map = { 'c:nested': { config: { seed: 1 } } };
    const configured = [suffix, label, exact, map, 'd:inline', 'openai:gpt-4o'];
    const tokens = ['nested', 'inline', 'model', 'custom', 'cust', 'gpt-4', 'odel'];
    expect(resolveCliProvidersWithConfig(tokens, configured)).toEqual([
      map,
      'd:inline',
      exact,
      suffix,
      'cust',
      'gpt-4',
      'odel',
    ]);
    expect(resolveCliProvidersWithConfig(['model'], [suffix, label])).toEqual([label]);
    expect(resolveCliProvidersWithConfig(['model'], [suffix, 'b:model'])).toEqual([suffix]);
    expect(resolveCliProvidersWithConfig(tokens, undefined)).toEqual(tokens);
    expect(resolveCliProvidersWithConfig(tokens, 'a:model')).toEqual(tokens);
  });

  it.each([0, Number.MAX_SAFE_INTEGER])(
    'samples independent, repeatable scenario streams at seed %s',
    async (seed) => {
      const rows = Array.from({ length: 50 }, (_, i) => ({ vars: { position: i } }));
      const defaults = {
        ...basic,
        commandLineOptions: { filterSample: 10, filterSampleSeed: seed },
        scenarios: ['A', 'B', 'C'].map((description) => ({
          description,
          config: [{}],
          tests: [...rows],
        })),
      };
      async function sample(options = {}) {
        const { testSuite } = await resolve(options, defaults);
        return testSuite.scenarios!.map((s) => s.tests.map((row) => row.vars?.position));
      }
      const first = await sample();
      expect(first.map((s) => s.length)).toEqual([10, 10, 10]);
      expect(first[0]).not.toEqual(first[1]);
      expect(first[1]).not.toEqual(first[2]);
      expect(await sample()).toEqual(first);
      expect(await sample({ filterSampleSeed: 1 })).not.toEqual(first);
      expect(defaults.scenarios[0].tests).toEqual(rows);
      const full = await sample({ filterSample: 50 });
      expect(new Set(full[0])).toEqual(new Set(rows.map((r) => r.vars.position)));
    },
  );

  it('gives a missing-config diagnostic to the CLI without logging twice', async () => {
    vi.spyOn(envars, 'isCI').mockReturnValue(false);
    const warn = vi.spyOn(logger, 'warn');
    await expect(resolve({}, {})).rejects.toMatchObject({
      message: 'No promptfooconfig found',
      cliMessage: expect.stringContaining('eval -c'),
      logLevel: 'warn',
    });
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    { options: {}, defaults: { prompts: ['Hello'] }, message: 'at least 1 provider' },
    { options: { assertions: 'checks.yaml' }, defaults: basic, message: '--model-outputs' },
    { options: {}, defaults: { providers: ['echo'] }, message: 'at least 1 prompt' },
    { options: { filterPrompts: 'absent' }, defaults: basic, message: 'No prompts found' },
  ])('reports $message to callers', async ({ options, defaults, message }) => {
    const log = vi.spyOn(logger, 'error');
    await expect(resolve(options, defaults)).rejects.toMatchObject({
      name: 'ConfigResolutionError',
      message: expect.stringContaining(message),
    });
    expect(log).not.toHaveBeenCalled();
  });

  it('logs the CLI message at error level for an invalid requested level', () => {
    const log = vi.spyOn(logger, 'error');
    const error = new ConfigResolutionError('error', {
      cliMessage: 'diagnostic',
      logLevel: 'debug' as never,
    });
    logConfigResolutionError(error);
    expect(log).toHaveBeenCalledWith('diagnostic');
  });
});

describe('environment templates in authored config', () => {
  it('sends a request to the configured endpoint with matching cookie headers (#7079)', async () => {
    const { origin, requests } = await receiveHttp(({ body }, res) => res.end(body));
    mockProcessEnv({ CONFIG_BASE: origin, CONFIG_APP: 'wrong' });
    const config = file('endpoint.yaml', {
      env: { CONFIG_DOMAIN: '{{env.CONFIG_BASE}}/internal', CONFIG_APP: 'app', TOKEN: 'xsrf' },
      providers: [
        {
          id: '{{env.CONFIG_DOMAIN}}/{{env.CONFIG_APP}}/api',
          config: {
            method: 'POST',
            headers: {
              Cookie: 'app={{env.CONFIG_APP}}; XSRF-TOKEN={{env.TOKEN}}',
              'X-XSRF-TOKEN': '{{env.TOKEN}}',
              'Content-Type': 'application/json',
            },
            body: { question: '{{prompt}}' },
          },
        },
      ],
      prompts: ['{{env.CONFIG_APP}} {{question}}'],
      tests: [{ vars: { question: 'hello' } }],
    });
    const [result] = await run(await resolve({ config: [config] }, {}));
    expect(result.success).toBe(true);
    expect(requests).toMatchObject([
      {
        url: '/internal/app/api',
        headers: {
          cookie: 'app=app; XSRF-TOKEN=xsrf',
          'x-xsrf-token': 'xsrf',
          'content-type': 'application/json',
        },
      },
    ]);
    expect(JSON.parse(requests[0].body.toString())).toEqual({ question: 'app hello' });
  });

  it('preserves unresolved templates and uses process values for undefined JS overrides', async () => {
    mockProcessEnv({ CONFIG_APP: 'app', CONFIG_DOMAIN: undefined });
    const config = file(
      'config.mjs',
      `
      export default {
        env: { CONFIG_APP: undefined, CONFIG_DOMAIN: undefined },
        providers: [{ id: 'https://{{env.CONFIG_APP}}.{{env.CONFIG_DOMAIN}}/' }],
      };
    `,
    );
    expect((await readConfig(config)).providers).toEqual([
      { id: 'https://app.{{env.CONFIG_DOMAIN}}/' },
    ]);
  });

  it('renders paths and nested settings while preserving runtime variables and literal conversation history', async () => {
    mockProcessEnv({
      'CONFIG-PATH': '../shared',
      CONFIG_SECRET: 'test-secret',
      CONFIG_GRADER: undefined,
    });
    const conversation = [{ input: 'question', output: 'echo {{ env.CONFIG_SECRET }}' }];
    const config = file('config.json', {
      env: { DIR: '{{ env["CONFIG-PATH"] }}' },
      prompts: ['file://{{env.DIR}}/prompt.txt'],
      providers: [
        'file://{{env.DIR}}/provider.js',
        { id: 'http', config: { apiKey: '{{ env.CONFIG_SECRET }}' } },
      ],
      defaultTest: { options: { provider: "{{ env.CONFIG_GRADER | default('echo') }}" } },
      tests: [
        {
          vars: { auth: '{{ env.CONFIG_SECRET }}', _conversation: conversation },
          assert: [
            { type: 'javascript', value: 'file://{{env.DIR}}/check.js' },
            {
              type: 'equals',
              value: { result: { q: '{{ vars.question }}', key: '{{ env.CONFIG_SECRET }}' } },
            },
          ],
        },
      ],
    });
    expect(await readConfig(config)).toMatchObject({
      env: { DIR: '../shared' },
      prompts: ['file://../shared/prompt.txt'],
      providers: ['file://../shared/provider.js', { config: { apiKey: 'test-secret' } }],
      defaultTest: { options: { provider: 'echo' } },
      tests: [
        {
          vars: { auth: 'test-secret', _conversation: conversation },
          assert: [
            { value: 'file://../shared/check.js' },
            { value: { result: { q: '{{ vars.question }}', key: 'test-secret' } } },
          ],
        },
      ],
    });
  });

  it('inserts literal environment text without interpreting it a second time', async () => {
    const text = '$&.*[key]\n\t{{env.CONFIG_SECRET}} {% if true %}ok{% endif %}';
    mockProcessEnv({ CONFIG_TEXT: text, CONFIG_SECRET: 'private', CONFIG_EMPTY: '' });
    const loaded = await readConfig(
      file('config.json', {
        prompts: ['{{env.CONFIG_TEXT}}/{{env.CONFIG_EMPTY}}', 'broken {{env.CONFIG_TEXT }'],
      }),
    );
    expect(loaded.prompts).toEqual([text + '/', 'broken {{env.CONFIG_TEXT }']);
  });

  it.each(['yaml', 'mjs'])(
    'supplies runtime trace credentials and persists original references from .%s',
    async (ext) => {
      mockProcessEnv({ CONFIG_SECRET: 'short' });
      const provider = {
        id: 'tempo',
        endpoint: 'https://tempo.example.com',
        auth: { token: '{{ env.CONFIG_SECRET }}', password: '{{ env.CONFIG_SECRET | trim }}' },
        headers: {
          Authorization: 'Bearer {{ env.CONFIG_SECRET }}',
          'X-Api-Key': '{{ env["CONFIG_SECRET"] }}',
          'X-Tempo-Reader': '{{ env.CONFIG_SECRET }}',
          'X-Scope-OrgID': 'tenant-a',
        },
      };
      const content = JSON.stringify({ ...basic, tracing: { enabled: true, provider } });
      const filename = file(`config.${ext}`, ext === 'mjs' ? 'export default ' + content : content);
      const loaded = await readConfig(filename);
      expect(loaded.tracing?.provider).toMatchObject({
        auth: { token: 'short', password: 'short' },
        headers: { Authorization: 'Bearer short', 'X-Api-Key': 'short', 'X-Tempo-Reader': 'short' },
      });
      const persisted = sanitizeTracingConfigForPersistence(loaded);
      expect(persisted.tracing?.provider).toEqual(provider);
      expect(JSON.stringify(persisted)).not.toContain('short');
    },
  );

  it.each([
    { value: 'test-secret', saved: {} },
    { value: '{{ env.CONFIG_SECRET }}', saved: { READER: '{{ env.CONFIG_SECRET }}' } },
  ])(
    'protects a trace credential sourced through a config env alias ($value)',
    async ({ value, saved }) => {
      mockProcessEnv({ CONFIG_SECRET: 'test-secret' });
      const provider = {
        id: 'tempo',
        endpoint: 'https://tempo.example.com',
        auth: { token: '{{ env.READER }}' },
        headers: { 'X-Tempo-Reader': '{{ env.READER }}' },
      };
      const loaded = await readConfig(
        file('trace.yaml', {
          ...basic,
          env: { READER: value, REGION: 'west' },
          tracing: { enabled: true, provider },
        }),
      );
      expect(loaded.env).toMatchObject({ READER: 'test-secret' });
      expect(loaded.tracing?.provider?.auth?.token).toBe('test-secret');
      const persisted = sanitizeTracingConfigForPersistence(loaded);
      expect(persisted.tracing?.provider).toEqual(provider);
      expect(persisted.env).toEqual({ ...saved, REGION: 'west' });
      expect(JSON.stringify(persisted)).not.toContain('test-secret');
    },
  );

  it('protects a short custom trace header without an auth block', async () => {
    mockProcessEnv({ READER: 'xyz' });
    const headers = { 'X-Reader': '{{env.READER}}', 'X-Scope-OrgID': 'tenant-a' };
    const provider = { id: 'tempo', endpoint: 'https://tempo.example.com', headers };
    const loaded = await readConfig(
      file('trace.yaml', { ...basic, tracing: { enabled: true, provider } }),
    );
    expect(loaded.tracing?.provider?.headers?.['X-Reader']).toBe('xyz');
    expect(sanitizeTracingConfigForPersistence(loaded).tracing?.provider?.headers).toEqual(headers);
  });
});

describe('validating loaded assertions', () => {
  const base = { providers: ['echo'], prompts: ['text'] };
  const valid = { type: 'equals', value: 'text' };
  const missing = { value: 'file://grade.py' };
  const structured = { 0: valid, length: 1000000 };

  it('reports the split items in an actual YAML assertion', async () => {
    const config = file(
      'split.yaml',
      `providers: [echo]
prompts: [text]
tests:
  - assert: [{ type: equals, value: text }]
  - assert:
      - { type: equals, value: text }
      - type: python
      - value: file://grade.py
`,
    );
    await expect(resolve({ config: [config] }, {})).rejects.toThrow(
      /tests\[1\]\.assert\[2\].*Missing required 'type'.*grade\.py.*same list item/s,
    );
  });

  it.each([
    [{ tests: [{ assert: [missing] }] }, 'tests[0].assert[0]'],
    [{ defaultTest: { assert: [missing] } }, 'defaultTest.assert[0]'],
    [{ defaultTest: { assert: [valid, missing] } }, 'defaultTest.assert[1]'],
    [
      { tests: [{ assert: [{ type: 'assert-set', assert: [valid, missing] }] }] },
      'tests[0].assert[0]',
    ],
  ])('locates invalid assertion in %j', async (config, location) => {
    await expect(resolveFiles({ ...base, ...config })).rejects.toThrow(location);
  });

  it('preserves nested assertion sets, plugin types and explicit nulls for evaluation', async () => {
    const assert = [
      { type: 'assert-set', assert: [valid, { type: 'contains', value: 'substring' }] },
      { type: 'custom-plugin', value: 'rule' },
      { type: 'equals', value: null },
    ];
    expect((await resolveFiles({ ...base, tests: [{ assert }] })).testSuite.tests).toMatchObject([
      { assert },
    ]);
  });
  it.each(['not an array', structured])(
    'rejects non-list assertions %j in a discovered config',
    async (assertions) => {
      for (const [scope, source] of [
        ['tests[0]', { tests: [{ assert: assertions }] }],
        ['defaultTest', { defaultTest: { assert: assertions } }],
      ] as const) {
        const config = await readConfig(file('default.json', { ...base, ...source }));
        await expect(resolve({}, config)).rejects.toThrow(scope + '.assert must be an array');
      }
    },
  );
});

it.each([false, true])(
  'replays an authored plain choice with an inherited source (scenario: %s)',
  async (scenario) => {
    file('vars.yaml', { choice: ['file://body.txt', 'plain'] });
    const document = 'file://' + file('body.txt', 'authorized');
    const tests = [{ vars: 'vars.yaml' }];
    const { config } = await resolveFiles({
      ...basic,
      prompts: ['{{document}}|{{choice}}'],
      defaultTest: { vars: { document } },
      ...(scenario ? { scenarios: [{ config: [{}], tests }] } : { tests }),
    });
    const vars = { document, choice: 'plain' };
    const filterFailing = file('failed.json', {
      results: { version: 2, results: [{ success: false, vars, testCase: { vars } }] },
    });
    const filtered = await resolve({ filterFailing }, JSON.parse(JSON.stringify(config)));
    if (!scenario) {
      filtered.testSuite.tests = await filterTests(filtered.testSuite, { failing: filterFailing });
    }
    const rows = await run(filtered);
    expect(rows.map((row) => row.response?.output)).toEqual(['authorized|plain']);
  },
);

it.each([false, true, 'suite'] as const)(
  'matches the failed scenario assertions for scalar and list files (disable defaults: %s)',
  async (disableDefaultAsserts) => {
    const document = 'file://' + file('body.txt', 'original');
    const inherited = { type: 'contains', value: 'ori' };
    const scenario = { type: 'contains', value: 'gin' };
    const failed = { type: 'equals', value: 'wrong' };
    const options = disableDefaultAsserts === 'suite' ? {} : { disableDefaultAsserts };
    const vars = { document };
    const testCase = {
      vars,
      options,
      assert: [...(disableDefaultAsserts ? [] : [inherited]), scenario, failed],
    };
    const filterFailing = file('failed.json', {
      results: { version: 2, results: [{ success: false, vars, testCase }] },
    });
    for (const value of [document, [document, 'other']]) {
      const config = file('suite.json', {
        ...basic,
        prompts: ['{{document}}'],
        defaultTest: {
          assert: [inherited],
          options: { disableDefaultAsserts: disableDefaultAsserts === 'suite' },
        },
        scenarios: [
          {
            config: [{ assert: [scenario] }],
            tests: [{ type: 'equals', value: 'original' }, failed].map((assert) => ({
              vars: { document: value },
              options,
              assert: [assert],
            })),
          },
        ],
      });
      const rows = await run(await resolve({ config: [config], filterFailing }, {}));
      expect(rows).toHaveLength(1);
      expect(rows[0].success).toBe(false);
      expect(rows[0].response?.output).toBe('original');
      expect(rows[0].testCase.assert).toEqual(testCase.assert);
    }
  },
);

it('matches a saved scenario choice against its own config and the authored list', async () => {
  file('body.txt', 'Hi {{name}}');
  file('vars.yaml', { name: 'Ada', greeting: ['file://body.txt', 'Welcome {{name}}'] });
  const first = 'file://' + file('first.txt', 'first');
  const second = 'file://' + file('second.txt', 'second');
  const { config } = await resolveFiles({
    ...basic,
    prompts: ['{{document}} {{greeting}}'],
    scenarios: [
      { config: [], tests: [{ vars: { greeting: 'unused' } }] },
      {
        config: [{ vars: { document: first } }, { vars: { document: second } }],
        tests: [{ vars: 'vars.yaml' }],
      },
    ],
  });
  const vars = { document: second, name: 'Ada', greeting: 'Welcome {{name}}' };
  const testCase = { vars, metadata: { conversationId: '__scenario_1__' } };
  const filterFailing = file('failed.json', {
    results: { version: 2, results: [{ success: false, vars, testCase }] },
  });
  const filtered = await resolve({ filterFailing }, JSON.parse(JSON.stringify(config)));
  filtered.testSuite.tests = await filterTests(filtered.testSuite, { failing: filterFailing });
  const rows = await run(filtered);
  expect(rows.map((row) => row.response?.output)).toEqual(['second Welcome Ada']);
});

it('uses the configured matrix when replaying an expanded scenario row', async () => {
  const options = { transformVars: '({count: vars.count ?? vars.input.length})' };
  const vars = { input: 'a', count: 2 };
  const filterFailing = file('failed.json', {
    results: { version: 2, results: [{ success: false, vars, testCase: { vars, options } }] },
  });
  const config = file('matrix.json', {
    providers: ['echo'],
    prompts: ['{{input}}|{{count}}'],
    scenarios: [{ config: [{}], tests: [{ vars: { input: ['a', 'b'] }, options }] }],
  });
  const filtered = await resolve({ config: [config], filterFailing }, {});
  const rows = await run(filtered);
  expect(rows.map((row) => row.response?.output)).toEqual(['a|2']);
  const restored = await run(await resolve({}, JSON.parse(JSON.stringify(filtered.config))));
  expect(restored.map((row) => row.response?.output)).toContain('a|2');
});

it('isolates an empty runtime scenario list from its authored and saved configs', async () => {
  const authored = { ...basic, scenarios: [] };
  const { testSuite, config } = await resolve({}, authored);
  expect(testSuite.scenarios).toEqual([]);
  testSuite.scenarios!.push({ config: [], tests: [] });
  expect(authored.scenarios).toEqual([]);
  expect(config.scenarios).toEqual([]);
});
