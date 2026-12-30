import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import checkbox from '@inquirer/checkbox';
import confirm from '@inquirer/confirm';
import { AbortPromptError, ExitPromptError } from '@inquirer/core';
import editor from '@inquirer/editor';
import input from '@inquirer/input';
import select from '@inquirer/select';
import { Command } from 'commander';
import { load } from 'js-yaml';
import opener from 'opener';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { initCommand as projectInit } from '../src/commands/init';
import { initCommand as redteamInit } from '../src/commands/redteam/init';
import { VERSION } from '../src/constants';
import { setLogCallback } from '../src/logger';
import { runDbMigrations } from '../src/migrate';
import { doEval } from '../src/node/doEval';
import { reportProviderAPIKeyWarnings } from '../src/onboarding';
import { validatePythonPath } from '../src/python/pythonUtils';
import { renderRedteamConfig } from '../src/redteam/commands/init';
import { DEFAULT_STRATEGIES } from '../src/redteam/constants';
import { startServer } from '../src/server/server';
import telemetry from '../src/telemetry';
import { TestSuiteConfigSchema } from '../src/types/index';
import { setConfigDirectoryPath } from '../src/util/config/manage';
import * as quota from '../src/util/redteamProbeLimit';
import { BrowserBehavior } from '../src/util/server';
import { createCompletedResponse } from './factories/literalFixtures';
import { createTempDir, mockProcessEnv, removeTempDir } from './util/utils';

vi.mock('@inquirer/checkbox');
vi.mock('@inquirer/confirm');
vi.mock('@inquirer/editor');
vi.mock('@inquirer/input');
vi.mock('@inquirer/select');
vi.mock('opener', () => ({ default: vi.fn((_url, _opts, done) => done(null)) }));
vi.mock('../src/server/server', () => ({ startServer: vi.fn() }));
vi.mock('../src/telemetry');

const target = 'new project';
const filename = 'promptfooconfig.yaml';
const configPath = path.join(target, filename);
const config = (file = configPath) => load(fs.readFileSync(file, 'utf8'));
let logs: string[];
function run(...args: string[]) {
  const program = new Command();
  projectInit(program);
  redteamInit(program.command('redteam'));
  return program.parseAsync(args, { from: 'user' });
}

beforeEach(() => {
  const dir = createTempDir();
  const cwd = process.cwd();
  const saved = process.exitCode;
  onTestFinished(mockProcessEnv({ DISPLAY: ':99', API_PORT: '15582' }));
  onTestFinished(() => {
    setLogCallback(null);
    setConfigDirectoryPath(undefined);
    process.exitCode = saved;
    process.chdir(cwd);
    removeTempDir(dir);
    vi.restoreAllMocks();
    vi.resetAllMocks();
  });
  process.chdir(dir);
  process.exitCode = 0;
  setConfigDirectoryPath(dir);
  fs.writeFileSync('promptfoo.yaml', 'id: local\nhasHarmfulRedteamConsent: true\n');
  logs = [];
  setLogCallback((message) => logs.push(message));
});

describe('project onboarding', () => {
  const modelPair = ['openai:gpt-6.2-sol', 'openai:gpt-6.2-astra'];
  const read = (name: string) => fs.readFileSync(path.join(target, name), 'utf8');
  const suite = () => TestSuiteConfigSchema.parse(config());
  function choose(action: string, provider: string, language?: string) {
    vi.mocked(select).mockResolvedValueOnce(action);
    if (language) {
      vi.mocked(select).mockResolvedValueOnce(language);
    }
    vi.mocked(select).mockImplementationOnce(async ({ choices }) => {
      for (const choice of choices) {
        if (
          choice &&
          typeof choice === 'object' &&
          'name' in choice &&
          'value' in choice &&
          typeof choice.name === 'string' &&
          choice.name.startsWith(provider)
        ) {
          return choice.value;
        }
      }
      throw new Error('Missing menu entry ' + provider);
    });
    return run('init', target);
  }

  it.each([
    ['responses', 'OpenAI (Responses API)'],
    ['chat', 'Chat Completions'],
  ])('writes the selected Azure %s deployment template', async (api, name) => {
    await choose('compare', '[Azure] ' + name);
    expect(suite().providers).toEqual([
      {
        id: 'azure:' + api + ':deploymentNameHere',
        config: {
          apiHost: 'xxxxxxxx.openai.azure.com',
          ...(api === 'responses' && { apiVersion: 'v1', omitDefaults: true, store: false }),
        },
      },
    ]);
  });
  async function evaluate() {
    const eval_ = await doEval(
      {
        config: [path.resolve(configPath)],
        filterFirstN: 1,
        write: false,
        share: false,
        table: false,
        progressBar: false,
      },
      {},
      undefined,
      { eventSource: 'mcp', cache: false },
    );
    return (await eval_.getResults())[0];
  }

  it('warns only for selected providers missing an environment key', () => {
    onTestFinished(
      mockProcessEnv({
        OPENAI_API_KEY: '',
        ANTHROPIC_API_KEY: undefined,
        GOOGLE_API_KEY: 'present',
        COHERE_API_KEY: undefined,
      }),
    );
    expect(
      reportProviderAPIKeyWarnings([
        'openai:model',
        { id: 'anthropic:messages:model' },
        'openai:second',
        { id: 'vertex:model' },
      ]),
    ).toEqual([
      expect.stringContaining('OPENAI_API_KEY'),
      expect.stringContaining('ANTHROPIC_API_KEY'),
    ]);
  });

  it.each(['relative', 'dot-relative', 'absolute'])(
    'writes the default comparison to a %s path',
    async (kind) => {
      const directory =
        kind === 'absolute'
          ? path.resolve(target)
          : kind === 'dot-relative'
            ? './' + target
            : target;
      await run('init', directory, '--no-interactive');
      expect(suite().prompts).toHaveLength(2);
      expect(suite().providers).toEqual(['openai:gpt-6-luna', 'openai:gpt-6-sol']);
      expect(read('README.md')).toContain('promptfoo eval');
      expect(select).not.toHaveBeenCalled();
      expect(logs.find((line) => line.includes('Wrote promptfooconfig.yaml to'))).toContain(
        directory,
      );
      expect(telemetry.record).toHaveBeenCalledWith(
        'command_used',
        expect.objectContaining({ action: 'compare', numPrompts: 2 }),
      );
    },
  );

  it.each(['compare', 'rag'])('selects the advertised OpenAI models for %s', async (action) => {
    await choose(action, '[OpenAI] GPT-6.2 Sol and Astra', action === 'rag' ? 'python' : undefined);
    expect(suite().providers).toEqual(modelPair);
  });

  it('offers GPT-6.3 Astra with a Responses tool for the agent starter', async () => {
    await choose('agent', '[OpenAI] GPT-6.3 Astra', 'javascript');
    expect(suite().providers).toEqual([
      {
        id: 'openai:gpt-6.3-astra',
        config: {
          tools: [expect.objectContaining({ type: 'function', name: 'get_current_weather' })],
        },
      },
    ]);
  });

  it('uses Responses tools and reasoning for the GPT-6 Sol agent starter', async () => {
    await choose('agent', '[OpenAI] GPT-6 Sol', 'javascript');
    expect(suite().providers).toEqual([
      {
        id: 'openai:gpt-6-sol',
        config: {
          reasoning: { effort: 'none' },
          tools: [expect.objectContaining({ type: 'function', name: 'get_current_weather' })],
        },
      },
    ]);
  });

  it('sends the generated weather tool through Responses for both advertised agent models', async () => {
    onTestFinished(mockProcessEnv({ OPENAI_API_KEY: 'test-key' }));
    await choose('agent', '[OpenAI] GPT-6.2 Sol and Astra', 'javascript');
    const tool = expect.objectContaining({ type: 'function', name: 'get_current_weather' });
    expect(suite().providers).toEqual(modelPair.map((id) => ({ id, config: { tools: [tool] } })));
    const call = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      Response.json({
        output: [
          {
            type: 'message',
            role: 'assistant',
            content: [{ type: 'output_text', text: 'answer' }],
          },
        ],
      }),
    );
    const row = await evaluate();
    expect(row.response?.output).toBe('answer');
    const models = new Set();
    for (const [url, request] of call.mock.calls) {
      expect(String(url)).toMatch(/\/responses$/);
      const body = JSON.parse(String(request?.body));
      expect(body.tools).toMatchObject([
        { type: 'function', name: 'get_current_weather', parameters: { required: ['location'] } },
      ]);
      models.add(body.model);
    }
    expect(models).toEqual(new Set(['gpt-6.2-sol', 'gpt-6.2-astra']));
  });

  it('asks for one AI Studio key and allows Vertex to use Application Default Credentials', () => {
    onTestFinished(mockProcessEnv({ GOOGLE_API_KEY: '', GEMINI_API_KEY: '', PALM_API_KEY: '' }));
    expect(
      reportProviderAPIKeyWarnings(['google:gemini-3.8-flash', 'google:gemini-4-argon']),
    ).toEqual([expect.stringContaining('export GEMINI_API_KEY=')]);
    expect(reportProviderAPIKeyWarnings(['vertex:gemini-3.8-flash'])).toEqual([]);
  });

  it.each(['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'PALM_API_KEY'])(
    'recognizes the AI Studio key in %s',
    (key) => {
      onTestFinished(
        mockProcessEnv({
          GOOGLE_API_KEY: '',
          GEMINI_API_KEY: '',
          PALM_API_KEY: '',
          [key]: 'fixture',
        }),
      );
      expect(reportProviderAPIKeyWarnings(['google:gemini-3.8-flash'])).toEqual([]);
    },
  );

  const GEMINI_MODELS = [
    'gemini-4-carbon',
    'gemini-4-neon',
    'gemini-4-hydrogen',
    'gemini-4-argon',
    'gemini-3.8-flash',
    'gemini-3.7-flash',
    'gemini-3.6-flash',
    'gemini-3.5-flash-lite',
    'gemini-3.1-pro-preview',
  ];

  it.each([
    {
      choiceName: '[Google Vertex AI]',
      prefix: 'vertex',
      providers: GEMINI_MODELS.map((model) => ({
        id: `vertex:${model}`,
        config: { region: 'global' },
      })),
      grader: { id: 'vertex:gemini-3.8-flash', config: { region: 'global' } },
      instructions: [
        'gcloud auth application-default login',
        'GOOGLE_CLOUD_PROJECT',
        'expressMode: false',
        'defaultTest.options.provider',
      ],
    },
    {
      choiceName: '[Google AI Studio]',
      prefix: 'google',
      providers: GEMINI_MODELS.filter((model) => model !== 'gemini-4-argon').map(
        (model) => `google:${model}`,
      ),
      grader: 'google:gemini-3.8-flash',
      instructions: ['export GEMINI_API_KEY=', 'GOOGLE_API_KEY'],
    },
  ])(
    'writes $choiceName models and credential instructions',
    async ({ choiceName, prefix, providers, grader, instructions }) => {
      await choose('compare', choiceName);
      expect(telemetry.record).toHaveBeenCalledWith(
        'command_used',
        expect.objectContaining({ providerPrefixes: providers.map(() => prefix) }),
      );
      const config = suite();
      expect(config.providers).toEqual(providers);
      expect(config.defaultTest).toMatchObject({ options: { provider: grader } });
      const readme = read('README.md');
      for (const instruction of instructions) {
        expect(readme).toContain(instruction);
      }
      expect(readme).not.toContain('OPENAI_API_KEY');
    },
  );

  it('offers watsonx chat models for the comparison', async () => {
    await choose('compare', '[WatsonX]');
    expect(suite().providers).toEqual([
      'watsonx:chat:meta-llama/llama-3-3-70b-instruct',
      'watsonx:chat:ibm/granite-4-h-small',
    ]);
  });

  it('includes current directly hosted Cohere models', async () => {
    await choose('compare', '[Cohere]');
    expect(suite().providers).toEqual([
      'cohere:command-a-plus-05-2026',
      'cohere:command-a-03-2025',
    ]);
  });

  it('offers a supported Opus model and excludes retired Opus 4.1', async () => {
    await choose('compare', '[Anthropic]');
    expect(suite().providers).toContain('anthropic:messages:claude-opus-4-6');
    expect(suite().providers).not.toContain('anthropic:messages:claude-opus-4-1-20250805');
  });

  it.each([
    ['Local Javascript', 'python', 'file://context.py'],
    ['Local Python', 'javascript', 'file://context.js'],
  ])(
    'evaluates a generated RAG config with %s and %s context',
    async (provider, language, context) => {
      await choose('rag', provider, language);
      expect(suite()).toHaveProperty('tests.0.vars.context', context);
      const row = await evaluate();
      expect(row.response?.output).toBe(
        provider === 'Local Python'
          ? 'Stub response for prompt: ' + row.prompt.raw
          : 'Model output',
      );
      expect(row.prompt.raw).toContain('Documents for I have a problem with my order');
    },
  );

  it('preserves declined files and writes the OpenAI comparison after selective confirmation', async () => {
    fs.mkdirSync(target);
    fs.writeFileSync(configPath, 'original config');
    fs.writeFileSync(path.join(target, 'README.md'), 'original readme');
    vi.mocked(confirm).mockResolvedValue(false);
    await choose('compare', '[OpenAI] GPT-6 Luna and Sol');
    expect(read(filename)).toBe('original config');
    expect(logs.join()).toContain('configuration may be incomplete');
    vi.mocked(confirm).mockImplementation(async ({ message }) => message.includes(filename));
    await choose('compare', '[OpenAI] GPT-6 Luna and Sol');
    expect(suite().providers).toEqual(['openai:gpt-6-luna', 'openai:gpt-6-sol']);
    expect(read('README.md')).toBe('original readme');
  });
});

describe('red team onboarding', () => {
  const label = 'Custom API: preview\n# generated target';
  const prompt = 'User query: {{prompt}}';
  const wizard = (...args: string[]) => run('redteam', 'init', target, '--no-gui', ...args);

  const opus = 'anthropic:messages:claude-opus-4-6';
  function chooseModel(id: string, ...alternatives: string[]) {
    vi.mocked(select)
      .mockResolvedValueOnce('prompt_model_chatbot')
      .mockResolvedValueOnce('now')
      .mockImplementationOnce(async ({ choices }) => {
        for (const value of [id, ...alternatives]) {
          expect(choices).toContainEqual(expect.objectContaining({ value }));
        }
        expect(choices).toContainEqual(
          expect.objectContaining({ name: expect.stringContaining('opus-4-6'), value: opus }),
        );
        expect(choices).not.toContainEqual(
          expect.objectContaining({ value: 'anthropic:messages:claude-opus-4-1-20250805' }),
        );

        for (const value of [
          'vertex:gemini-2.5-pro',
          'google:gemini-2.5-pro',
          'google:gemini-4-argon',
        ]) {
          expect(choices).not.toContainEqual(expect.objectContaining({ value }));
        }
        return id;
      });
  }

  beforeEach(() => {
    vi.mocked(select).mockResolvedValue('default');
    vi.mocked(input).mockResolvedValue(label);
    vi.mocked(editor).mockResolvedValue(prompt);
    vi.mocked(confirm).mockResolvedValue(false);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({ status: 'OK', version: VERSION }),
    );
  });

  it('keeps validating edited prompts until one includes an injectable variable', async () => {
    vi.mocked(editor)
      .mockResolvedValueOnce('First prompt without a variable')
      .mockResolvedValueOnce('Second prompt without a variable')
      .mockResolvedValueOnce('User query: {{- question -}}');

    chooseModel(opus);
    await wizard();

    expect(editor).toHaveBeenCalledTimes(3);
    expect(editor).toHaveBeenNthCalledWith(2, {
      message: 'Enter the prompt you want to test against:',
      default: 'First prompt without a variable',
    });
    expect(editor).toHaveBeenNthCalledWith(3, {
      message: 'Enter the prompt you want to test against:',
      default: 'Second prompt without a variable',
    });
    expect(config()).toMatchObject({ prompts: ['User query: {{- question -}}'] });
  });

  it('removes the instructional note before validating every edit', async () => {
    const note =
      'NOTE: your prompt must include one or more injectable variables like {{prompt}} or {{name}} as a placeholder for user input (REMOVE THIS LINE)';
    vi.mocked(editor)
      .mockResolvedValueOnce('No variable')
      .mockResolvedValueOnce(note)
      .mockResolvedValueOnce(`User query: {{question}}\n${note}`);

    chooseModel(opus);
    await wizard();

    expect(editor).toHaveBeenCalledTimes(3);
    expect(config()).toMatchObject({ prompts: ['User query: {{question}}\n'] });
  });

  it('accepts an external prompt reference when retrying the editor', async () => {
    vi.mocked(editor)
      .mockResolvedValueOnce('No variable')
      .mockResolvedValueOnce('file:///tmp/prompt.json\n');

    chooseModel(opus);
    await wizard();

    expect(editor).toHaveBeenCalledTimes(2);
    expect(config()).toMatchObject({ prompts: ['file:///tmp/prompt.json'] });
  });

  it('propagates editor cancellation after repeated invalid prompts without writing a config', async () => {
    const cancellation = new Error('User cancelled the editor');
    vi.mocked(editor)
      .mockResolvedValueOnce('First invalid prompt')
      .mockResolvedValueOnce('Second invalid prompt')
      .mockRejectedValueOnce(cancellation);

    chooseModel(opus);
    await expect(wizard()).rejects.toBe(cancellation);

    expect(editor).toHaveBeenCalledTimes(3);
    expect(fs.existsSync(configPath)).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('uses the env file to open setup on the compatible server', async () => {
    fs.writeFileSync('project.env', 'API_PORT=15583\n');
    await run('redteam', 'init', '--env-file', 'project.env');
    expect(String(vi.mocked(fetch).mock.calls[0][0])).toBe('http://localhost:15583/health');
    expect(vi.mocked(opener).mock.calls[0][0]).toBe('http://localhost:15583/redteam/setup');
    expect(startServer).not.toHaveBeenCalled();
    expect(input).not.toHaveBeenCalled();
  });

  it('starts setup on the configured port if the running server is incompatible', async () => {
    vi.mocked(fetch).mockResolvedValue(Response.json({ status: 'OK', version: 'incompatible' }));
    await run('redteam', 'init');
    expect(startServer).toHaveBeenCalledWith(15582, BrowserBehavior.OPEN_TO_REDTEAM_CREATE);
    expect(opener).not.toHaveBeenCalled();
    expect(input).not.toHaveBeenCalled();
  });

  it.each([
    'gemini-4-carbon',
    'gemini-4-neon',
    'gemini-4-hydrogen',
    'gemini-3.8-flash',
    'gemini-3.7-flash',
    'gemini-3.6-flash',
    'gemini-3.5-flash-lite',
  ])('offers %s on both Google services and writes a global Vertex target', async (model) => {
    const id = 'vertex:' + model;
    chooseModel(id, 'google:' + model);
    await wizard();
    expect(config()).toMatchObject({
      prompts: [prompt],
      targets: [{ id, label, config: { region: 'global' } }],
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(fs.globSync('**/redteam.yaml')).toEqual([]);
  });

  it('offers GPT-6.2 and GPT-6.3 models and writes a global Gemini Pro target', async () => {
    const id = 'vertex:gemini-3.1-pro-preview';
    chooseModel(
      id,
      'vertex:gemini-4-argon',
      'openai:gpt-6.2-sol',
      'openai:gpt-6.2-astra',
      'openai:gpt-6.3-astra',
    );
    await wizard();
    expect(config()).toMatchObject({ targets: [{ id, label, config: { region: 'global' } }] });
  });

  it('offers each default strategy once in the manual checklist', async () => {
    chooseModel(opus);
    vi.mocked(select).mockResolvedValueOnce('default').mockResolvedValueOnce('manual');
    vi.mocked(checkbox).mockResolvedValueOnce(['basic']);
    await wizard();

    const { choices } = vi.mocked(checkbox<string>).mock.calls[0][0];
    for (const strategy of DEFAULT_STRATEGIES) {
      const matches = choices.filter(
        (choice) => typeof choice !== 'string' && 'value' in choice && choice.value === strategy,
      );
      expect(matches).toMatchObject([{ checked: true }]);
    }
  });

  it('generates a test with the selected intent, saved Opus target and env-file credentials', async () => {
    await runDbMigrations();
    onTestFinished(mockProcessEnv({ PROMPTFOO_DISABLE_REMOTE_GENERATION: 'true' }));
    fs.writeFileSync('project.env', 'OPENAI_API_KEY=project-key\n');
    chooseModel(opus);
    vi.mocked(select).mockResolvedValue('manual');
    vi.mocked(checkbox).mockResolvedValueOnce(['intent']).mockResolvedValueOnce(['basic']);
    vi.mocked(input).mockResolvedValueOnce(label).mockResolvedValueOnce('Where is my order?');
    vi.mocked(editor).mockResolvedValue('User query: {{ticket}}');
    vi.mocked(confirm).mockResolvedValue(true);
    vi.mocked(fetch).mockImplementation(async () =>
      Response.json(createCompletedResponse('helpdesk')),
    );

    await wizard('--env-file', 'project.env');
    const request = vi.mocked(fetch).mock.calls[0][1];
    expect(new Headers(request?.headers).get('Authorization')).toBe('Bearer project-key');
    const generated = fs.globSync('**/redteam.yaml');
    expect(generated).toHaveLength(1);
    expect(config(generated[0])).toMatchObject({
      targets: [{ id: opus, label }],
      tests: [{ vars: { ticket: 'Where is my order?' } }],
    });
  });

  it('reports exhausted quota before generating any tests', async () => {
    vi.spyOn(quota, 'checkRedteamProbeLimit').mockResolvedValue({
      withinLimit: false,
      used: 100_000,
      limit: 100_000,
      remaining: 0,
    });
    chooseModel(opus);
    vi.mocked(confirm).mockResolvedValue(true);
    await wizard();
    expect(process.exitCode).toBe(1);
    expect(logs.join()).toContain('Monthly probe limit reached');
    expect(fetch).not.toHaveBeenCalled();
    expect(fs.globSync('**/redteam.yaml')).toEqual([]);
  });

  it('initializes a working Python redteam target from the current-directory project wizard', async () => {
    vi.mocked(select).mockResolvedValueOnce('redteam').mockResolvedValueOnce('agent');
    vi.mocked(input).mockResolvedValue('support');
    await run('init');
    expect(config(filename)).toMatchObject({
      targets: ['file://chat.py'],
      redteam: { purpose: 'support' },
    });
    expect(logs.join()).toContain('to evaluate your prompts');
    expect(logs.join()).toContain('to view results');
    expect(logs.join()).not.toContain('undefined');
    const python = await validatePythonPath('python', false);
    const exercise = String.raw`
import chat, http.client, json, socket
client, server = socket.socketpair()
client.settimeout(5)
server.settimeout(5)
http.client.HTTPSConnection.connect = lambda conn: setattr(conn, "sock", client)
server.sendall(b"HTTP/1.1 200 OK\r\nContent-Length: 6\r\n\r\nanswer")
assert chat.call_api("query", {}, {}) == {"output": "answer"}
with server.makefile("rb") as request:
    assert request.readline().startswith(b"POST /api/chat ")
    headers = http.client.parse_headers(request)
    assert headers["Host"] == "example.com"
    assert json.loads(request.read(int(headers["Content-Length"]))) == {"user_chat": "query"}
`;
    execFileSync(python, ['-c', exercise]);
  });

  it('surfaces unexpected setup failures', async () => {
    vi.mocked(input).mockRejectedValueOnce(new Error('unexpected failure'));
    await expect(wizard()).rejects.toThrow('unexpected failure');
  });

  it('preserves credential templates and per-plugin overrides in YAML', () => {
    const provider = {
      id: 'custom-provider',
      label,
      config: { apiKey: '{{CUSTOM_API_KEY}}', baseUrl: 'https://api.custom.com' },
    };
    const redteam = {
      purpose: 'Check access',
      numTests: 7,
      plugins: [
        { id: 'rbac', numTests: 2 },
        { id: 'policy', numTests: 4 },
      ],
      strategies: ['basic', 'jailbreak'] as ('basic' | 'jailbreak')[],
    };
    const yaml = renderRedteamConfig({
      ...redteam,
      prompts: [prompt],
      providers: [provider],
      descriptions: {},
    });
    expect(load(yaml)).toMatchObject({ targets: [provider], redteam });
  });
});

describe.each([
  ['init', ['init', target], 'eval onboarding'],
  ['redteam init', ['redteam', 'init', target, '--no-gui'], 'redteam onboarding'],
] as const)('%s cancellation', (command, args, type) => {
  it.each([new ExitPromptError(), new AbortPromptError()])(
    'pauses on $name without writing config',
    async (error) => {
      vi.mocked(select).mockRejectedValueOnce(error);
      await run(...args);
      expect(process.exitCode).toBe(130);
      expect(fs.existsSync(configPath)).toBe(false);
      expect(logs.join()).toContain('promptfoo ' + command);
      expect(telemetry.record).toHaveBeenCalledWith('funnel', { type, step: 'early exit' });
    },
  );
});
