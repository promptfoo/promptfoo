import fs from 'fs';
import path from 'path';

import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import cliState from '../../src/cliState';
import { loadApiProvider } from '../../src/providers';
import { OpenAICodexAppServerProvider } from '../../src/providers/openai/codex-app-server';
import {
  type OpenInterpreterConfig,
  OpenInterpreterProvider,
} from '../../src/providers/openinterpreter';
import { providerRegistry } from '../../src/providers/providerRegistry';
import { withProviderCallExecutionContext } from '../../src/scheduler/providerCallExecutionContext';
import { getCallerAbortError } from '../../src/util/fetch/requestSignal';
import { checkProviderApiKeys } from '../../src/util/provider';
import { createTempDir, mockProcessEnv, removeTempDir } from '../util/utils';
import { createMockAppServer, type MockAppServer, waitForMessage } from './appServerTestUtils';

import type { ApiProvider, CallApiContextParams } from '../../src/types/index';

const mocks = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return { ...actual, spawn: mocks.spawn };
});

beforeEach(() => {
  onTestFinished(mockProcessEnv({ OPENAI_API_KEY: undefined, CODEX_API_KEY: undefined }));
  mocks.spawn.mockReset();
});
afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await providerRegistry.shutdownAll();
});
function makeRoot() {
  const dir = createTempDir('oi tests ');
  onTestFinished(() => removeTempDir(dir));
  return dir;
}
const provider = (config: object = {}) =>
  new OpenInterpreterProvider({ config: config as OpenInterpreterConfig });
const row = (vars: CallApiContextParams['vars'], config: object = {}): CallApiContextParams => ({
  vars,
  prompt: { raw: 'template', label: 'row', config },
});

function serverFor(threadId?: string, turnId?: string) {
  const server = createMockAppServer({
    autoReplyThread: threadId,
    autoReplyTurn: turnId,
    holdTurn: true,
  });
  mocks.spawn.mockReturnValueOnce(server.proc);
  return server;
}

function finishTurn(server: MockAppServer, threadId: string, turnId: string, text: string) {
  server.send({
    method: 'item/completed',
    params: { threadId, turnId, item: { type: 'agentMessage', id: 'answer_' + turnId, text } },
  });
  server.send({
    method: 'turn/completed',
    params: { threadId, turn: { id: turnId, status: 'completed', items: [], error: null } },
  });
}

async function start(
  provider: ApiProvider,
  prompt = 'hello',
  context?: CallApiContextParams,
  { threadId = 'thr_oi', abortSignal }: { threadId?: string; abortSignal?: AbortSignal } = {},
) {
  const turnId = 'turn_' + threadId;
  const server = serverFor(threadId, turnId);
  const result = provider.callApi(prompt, context, { abortSignal });
  const { params: turn } = await server.next('turn/start');
  const thread = server.requests('thread/start')[0].params;
  const notify = (method: string, params: object) =>
    server.send({ method, params: { threadId, turnId, ...params } });
  let nextId = 100;
  return {
    server,
    thread,
    turn,
    result,
    notify,
    async request(method: string, params: object = {}) {
      const id = nextId++;
      server.send({ id, method, params: { threadId, turnId, itemId: 'item_' + id, ...params } });
      const reply = await waitForMessage(server, (m) => m.id === id);
      return reply.result;
    },
    async complete(output = 'reviewed') {
      finishTurn(server, threadId, turnId, output);
      const response = await result;
      expect(response.output).toBe(output);
      return response;
    },
  };
}

async function run(provider: ApiProvider, prompt?: string, context?: CallApiContextParams) {
  const { thread, turn, complete } = await start(provider, prompt, context);
  await complete();
  const [command, , options] = mocks.spawn.mock.lastCall!;
  return { thread, turn, command, options };
}

function overrides(args: string[]) {
  expect(args.slice(0, 3)).toEqual(['app-server', '--listen', 'stdio://']);
  const settings: string[] = [];
  for (let i = 3; i < args.length; i += 2) {
    expect(args[i]).toBe('-c');
    settings.push(args[i + 1]);
  }
  return settings.sort();
}

it('loads the plain interpreter with an isolated home, empty workspace and safe defaults', async () => {
  mockProcessEnv({ UNRELATED_SECRET_TOKEN: 'do-not-forward' });
  const target = await loadApiProvider('openinterpreter');
  expect(target.id()).toBe('openinterpreter');
  expect(checkProviderApiKeys([target]).size).toBe(0);
  const { turn, thread, server, complete } = await start(target);
  const [command, args, options] = mocks.spawn.mock.calls[0];
  expect(command).toBe('interpreter');
  expect(server.requests('account/login/start')).toHaveLength(0);
  expect(overrides(args)).toEqual([
    'analytics.enabled=false',
    'features.memories=false',
    'feedback.enabled=false',
  ]);
  expect(options.shell).toBeFalsy();
  expect(options.env.UNRELATED_SECRET_TOKEN).toBeUndefined();
  const home = options.env.INTERPRETER_HOME;
  expect(fs.statSync(home).isDirectory()).toBe(true);
  expect(thread.cwd).not.toBe(home);
  expect(fs.readdirSync(thread.cwd)).toEqual([]);
  expect(thread).toMatchObject({
    sandbox: 'read-only',
    approvalPolicy: 'untrusted',
    ephemeral: true,
  });
  expect(thread.model).toBeUndefined();
  expect(turn.sandboxPolicy).toMatchObject({ type: 'readOnly', networkAccess: false });
  const response = await complete();
  expect(response.tokenUsage).toBeUndefined();
  expect(response.cost).toBeUndefined();
  expect(response.metadata?.openInterpreter).toMatchObject({
    sandboxMode: 'read-only',
    approvalPolicy: 'untrusted',
  });
  expect(response.metadata?.codexAppServer).toBeUndefined();
  expect(server.proc.exitCode).not.toBeNull();
  expect(fs.existsSync(thread.cwd)).toBe(false);
  await providerRegistry.shutdownAll();
  expect(fs.existsSync(home)).toBe(false);
});

it('re-registers its home and child after each completed shutdown', async () => {
  const dispose = vi.spyOn(OpenAICodexAppServerProvider.prototype, 'cleanup');
  const target = provider({
    working_dir: makeRoot(),
    skip_git_repo_check: true,
    reuse_server: true,
  });
  expect(providerRegistry.has(target)).toBe(true);
  await target.cleanup();
  await target.cleanup();
  expect(providerRegistry.has(target)).toBe(false);
  for (const close of [
    () => target.shutdown(),
    () => target.cleanup(),
    () => providerRegistry.shutdownAll(),
  ]) {
    const { server, complete } = await start(target);
    const home = mocks.spawn.mock.lastCall![2].env.INTERPRETER_HOME;
    await complete();
    expect(providerRegistry.has(target)).toBe(true);
    expect(fs.existsSync(home)).toBe(true);
    expect(server.proc.exitCode).toBeNull();
    dispose.mockClear();
    await close();
    expect(dispose).toHaveBeenCalledOnce();
    expect(providerRegistry.has(target)).toBe(false);
    expect(fs.existsSync(home)).toBe(false);
    expect(server.proc.exitCode).not.toBeNull();
  }
});

it('retains the registered owner and its home for a retry after cleanup fails', async () => {
  const target = provider();
  const { options } = await run(target);
  const home = options.env.INTERPRETER_HOME;
  const dispose = vi.spyOn(OpenAICodexAppServerProvider.prototype, 'cleanup');
  dispose.mockRejectedValueOnce(new Error('cleanup failed'));
  await expect(target.cleanup()).rejects.toThrow('cleanup failed');
  expect(fs.existsSync(home)).toBe(true);
  await providerRegistry.shutdownAll();
  expect(dispose).toHaveBeenCalledTimes(2);
  expect(providerRegistry.has(target)).toBe(false);
  expect(fs.existsSync(home)).toBe(false);
});

it('loads a qualified backend and forwards sandbox settings, environment and literal arguments without a shell', async () => {
  const root = makeRoot();
  const workspace = path.join(root, "workspace $() 'quoted' Ω");
  const home = path.join(root, 'home with spaces');
  const extra = path.join(root, 'extra workspace Ω');
  const interpreterPath = path.join(root, 'Open Interpreter', 'interpreter $(no-shell)');
  fs.mkdirSync(workspace);
  fs.mkdirSync(home);
  fs.mkdirSync(extra);
  mockProcessEnv({ OI_TIMEOUT: '10000', OI_SKIP_GIT: 'true', OI_NETWORK: 'true' });
  const id = 'openinterpreter:vendor:model:variant';
  const target = await loadApiProvider(id, {
    options: {
      config: {
        apiKey: 'explicit-test-key',
        interpreter_path: interpreterPath,
        interpreter_home: home,
        working_dir: workspace,
        additional_directories: [extra],
        skip_git_repo_check: '{{env.OI_SKIP_GIT}}',
        model: 'fallback-model',
        model_provider: 'openrouter',
        harness: 'claude-code-bare',
        harness_guidance: false,
        sandbox_mode: 'workspace-write',
        approval_policy: 'on-request',
        network_access_enabled: '{{env.OI_NETWORK}}',
        output_schema: { type: 'object', properties: { ok: { type: 'boolean' } } },
        request_timeout_ms: 5000,
        startup_timeout_ms: 5000,
        turn_timeout_ms: '{{env.OI_TIMEOUT}}',
        cli_config: { features: { hooks: false }, custom: { value: '$(echo nope)\nΩ' } },
        cli_env: { ROUTER_TOKEN: 'quoted "value"; $(nope)', NUMERIC_VALUE: 7 },
      },
    },
  });
  expect(target.id()).toBe(id);
  const prompt = 'Use quotes " and apostrophes \' and $() safely\nUnicode: Ω';
  const { server, thread, turn, complete } = await start(target, prompt);
  const login = server.requests('account/login/start')[0];
  expect(login.params).toEqual({ type: 'apiKey', apiKey: 'explicit-test-key' });
  const [command, args, options] = mocks.spawn.mock.calls[0];
  expect(command).toBe(interpreterPath);
  expect(overrides(args)).toEqual(
    [
      'features.memories=false',
      'features.hooks=false',
      'custom.value="$(echo nope)\\nΩ"',
      'analytics.enabled=false',
      'feedback.enabled=false',
      'harness="claude-code-bare"',
      'harness_guidance=false',
    ].sort(),
  );
  expect(options.shell).toBeFalsy();
  expect(options.env).toMatchObject({
    INTERPRETER_HOME: home,
    ROUTER_TOKEN: 'quoted "value"; $(nope)',
    NUMERIC_VALUE: '7',
    OPENAI_API_KEY: 'explicit-test-key',
  });
  expect(thread).toMatchObject({
    cwd: workspace,
    model: 'vendor:model:variant',
    modelProvider: 'openrouter',
    sandbox: 'workspace-write',
    approvalPolicy: 'on-request',
    ephemeral: true,
  });
  expect(turn).toMatchObject({
    input: [{ type: 'text', text: prompt, text_elements: [] }],
    model: 'vendor:model:variant',
    approvalPolicy: 'on-request',
    outputSchema: { type: 'object', properties: { ok: { type: 'boolean' } } },
  });
  expect(turn.sandboxPolicy).toMatchObject({
    type: 'workspaceWrite',
    networkAccess: true,
    writableRoots: [workspace, extra],
  });
  expect((await complete('{"ok":true}')).metadata?.openInterpreter).toMatchObject({
    harness: 'claude-code-bare',
  });
  await providerRegistry.shutdownAll();
  expect(fs.existsSync(home)).toBe(true);
  expect(fs.existsSync(workspace)).toBe(true);
});

it('converts chat messages to role-delimited text but preserves other JSON literals', async () => {
  const target = provider();
  const prompt = JSON.stringify([
    { role: 'system', content: 'Never execute $(touch /tmp/nope).' },
    { role: 'user', content: 'Summarize "README.md".\nUse Ω.' },
  ]);
  const chat = await run(target, prompt);
  expect(chat.turn.input).toEqual([
    {
      type: 'text',
      text: '[system]\nNever execute $(touch /tmp/nope).\n\n[user]\nSummarize "README.md".\nUse Ω.',
      text_elements: [],
    },
  ]);
  for (const text of ['{"task":"literal JSON"}', '[{"unexpected":true}]']) {
    const { turn } = await run(target, text);
    expect(turn.input).toEqual([{ type: 'text', text, text_elements: [] }]);
  }
});

it('resolves local inputs within the rendered workspace or extra roots and refuses missing or escaped paths before spawn', async () => {
  expect(fs.existsSync('package.json')).toBe(true);
  const root = makeRoot();
  const workspace = path.join(root, 'workspace');
  const extra = path.join(root, 'extra');
  const outside = path.join(root, 'workspace-backup');
  fs.mkdirSync(workspace);
  fs.mkdirSync(extra);
  const image = path.join(workspace, 'inside.png');
  fs.writeFileSync(image, 'image');
  const link = path.join(workspace, 'package.json');
  fs.symlinkSync(image, link, 'file');
  fs.writeFileSync(path.join(extra, 'skill.md'), 'skill');
  fs.writeFileSync(outside, 'secret');
  fs.symlinkSync(outside, path.join(workspace, 'escape.png'), 'file');
  const target = provider({
    basePath: root,
    additional_directories: ['extra', 'absent'],
    skip_git_repo_check: true,
  });
  const context = row(
    { workspace: 'workspace', instruction: 'literal {{secret}}', secret: 'must-not-expand' },
    { working_dir: '{{workspace}}', base_instructions: '{{instruction}}' },
  );
  const localImage = { type: 'local_image', path: 'package.json' };
  const { thread, turn } = await run(
    target,
    JSON.stringify([
      { type: 'text', text: 'Review these inputs.' },
      localImage,
      { type: 'skill', name: 'fixture', path: path.join(extra, 'skill.md') },
      { type: 'mention', name: 'connector', path: 'app://connector-id' },
      { type: 'mention', name: 'plugin', path: 'plugin://plugin-name@marketplace' },
    ]),
    context,
  );
  expect(thread).toMatchObject({ cwd: workspace, baseInstructions: 'literal {{secret}}' });
  expect(turn.input).toEqual([
    { type: 'text', text: 'Review these inputs.', text_elements: [] },
    { type: 'localImage', path: fs.realpathSync(image) },
    { type: 'skill', name: 'fixture', path: fs.realpathSync(path.join(extra, 'skill.md')) },
    { type: 'mention', name: 'connector', path: 'app://connector-id' },
    { type: 'mention', name: 'plugin', path: 'plugin://plugin-name@marketplace' },
  ]);
  fs.unlinkSync(link);
  expect((await target.callApi(JSON.stringify([localImage]), context)).error).toContain(
    'does not exist or is not accessible',
  );
  for (const item of [
    { type: 'local_image', path: '../workspace-backup' },
    { type: 'localImage', path: 'escape.png' },
    { type: 'skill', name: 'outside', path: outside },
    { type: 'mention', name: 'outside', path: outside },
  ]) {
    const result = await target.callApi(JSON.stringify([item]), context);
    expect(result.error).toContain('outside the configured workspace');
  }
  expect(mocks.spawn).toHaveBeenCalledOnce();
});

it('rejects an absolute cross-drive relative result using portable Windows path semantics', async () => {
  const root = makeRoot();
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace);
  fs.writeFileSync(path.join(workspace, 'inside.png'), 'image');
  const provider = new OpenInterpreterProvider({
    config: { working_dir: workspace, skip_git_repo_check: true },
  });
  const win32IsAbsolute = path.win32.isAbsolute;
  vi.spyOn(path, 'relative').mockReturnValue('D:\\outside\\secret.png');
  vi.spyOn(path, 'isAbsolute').mockImplementation(win32IsAbsolute);

  await expect(
    provider.callApi(JSON.stringify([{ type: 'local_image', path: 'inside.png' }])),
  ).resolves.toMatchObject({
    error: expect.stringContaining('outside the configured workspace'),
  });
  expect(mocks.spawn).not.toHaveBeenCalled();
});

it('requires inline images and applies the size limit to their combined payload', async () => {
  const target = provider();
  const images = (...urls: string[]) => JSON.stringify(urls.map((url) => ({ type: 'image', url })));
  for (const url of [
    'file:///etc/passwd',
    'http://127.0.0.1/private',
    'http://169.254.169.254/latest/meta-data',
    'https://other.example/private',
  ]) {
    expect((await target.callApi(images(url))).error).toContain('inline data URL');
  }
  const chunk = 'data:image/png;base64,' + 'x'.repeat(2_500_000);
  expect((await target.callApi(images(chunk, chunk))).error).toContain(
    'inline image inputs exceeded',
  );
  expect(mocks.spawn).not.toHaveBeenCalled();
  const url = 'data:image/png;base64,aW1hZ2U=';
  expect((await run(target, images(url))).turn.input).toEqual([{ type: 'image', url }]);
});

it('checks Git membership for a prompt-level workspace after a generated-workspace turn', async () => {
  const target = provider();
  const { thread } = await run(target);
  expect(fs.existsSync(thread.cwd)).toBe(false);
  const existsSync = fs.existsSync;
  vi.spyOn(fs, 'existsSync').mockImplementation((candidate) =>
    String(candidate).endsWith(path.sep + '.git') ? false : existsSync(candidate),
  );
  expect(
    (await target.callApi('real workspace', row({}, { working_dir: makeRoot() }))).error,
  ).toContain('not inside a Git repository');
  expect(mocks.spawn).toHaveBeenCalledOnce();
});

it('resolves executable and home against config base, then CLI base, preserving bare PATH commands', async () => {
  const cliRoot = makeRoot();
  const configRoot = makeRoot();
  const previous = cliState.basePath;
  cliState.basePath = cliRoot;
  try {
    for (const [basePath, root] of [
      [configRoot, configRoot],
      [undefined, cliRoot],
    ] as const) {
      const home = path.join(root, 'home');
      fs.mkdirSync(home);
      const { command, options } = await run(
        provider({ basePath, interpreter_path: './bin/oi', interpreter_home: './home' }),
      );
      expect(command).toBe(path.join(root, 'bin', 'oi'));
      expect(options.env.INTERPRETER_HOME).toBe(home);
    }
    const { command, options } = await run(
      provider({
        basePath: configRoot,
        interpreter_path: 'oi',
        cli_env: { INTERPRETER_HOME: './home' },
      }),
    );
    expect(command).toBe('oi');
    expect(options.env.INTERPRETER_HOME).toBe(path.join(configRoot, 'home'));
  } finally {
    cliState.basePath = previous;
  }
});

const templates = {
  working_dir: '{{workspace}}',
  approval_policy: '{# explicit #}on-request',
  skip_git_repo_check: '{% if skipGitCheck %}\ntrue\n{% else %}\nfalse\n{% endif %}',
  sandbox_mode: '{% if writable %}\nworkspace-write\n{% else %}\nread-only\n{% endif %}',
  network_access_enabled: '{% if network %}\ntrue\n{% else %}\nfalse\n{% endif %}',
  turn_timeout_ms: '{% if timeout %}\n{{timeout}}\n{% endif %}',
};

const homeTemplate = '{% if writable %}home-a{% else %}home-b{% endif %}';
it.each([
  ['base', { ...templates, interpreter_home: homeTemplate }, {}],
  ['row', { cli_env: { INTERPRETER_HOME: 'home-{{workspace}}' } }, templates],
] as const)(
  'applies each rendered home, sandbox and %s timeout independently',
  async (_, base, config) => {
    vi.useFakeTimers();
    const root = makeRoot();
    const target = provider({ basePath: root, ...base });
    for (const [workspace, writable, network, timeout] of [
      ['a', true, false, 1000],
      ['b', false, true, 500],
    ] as const) {
      const cwd = path.join(root, workspace);
      const home = path.join(root, 'home-' + workspace);
      fs.mkdirSync(cwd);
      fs.mkdirSync(home);
      const { thread, turn, server, result } = await start(
        target,
        'conditional config',
        row({ workspace, writable, network, timeout, skipGitCheck: true }, config),
      );
      expect(mocks.spawn.mock.lastCall![2].env.INTERPRETER_HOME).toBe(home);
      expect(thread).toMatchObject({ cwd, approvalPolicy: 'on-request' });
      expect(turn.sandboxPolicy).toMatchObject({
        type: writable ? 'workspaceWrite' : 'readOnly',
        networkAccess: network,
      });
      await vi.advanceTimersByTimeAsync(timeout - 1);
      expect(server.requests('turn/interrupt')).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(server.requests('turn/interrupt')).toHaveLength(1);
      expect((await result).error).toContain('turn timed out');
    }
  },
);

const commandApproval = 'item/commandExecution/requestApproval';
const fileApproval = 'item/fileChange/requestApproval';
const permissions = 'item/permissions/requestApproval';
const callTool = 'item/tool/call';
const ask = 'item/tool/requestUserInput';
const question = (id: string) => ({ id, header: id, question: id + '?', options: [] });

it('merges templated base request policies with partial row overrides at the correct depth', async () => {
  const target = provider({
    server_request_policy: {
      command_execution: '{{decision}}',
      file_change: 'decline',
      permissions: { permissions: { read: true }, scope: 'session', strict_auto_review: true },
      user_input: { q1: '{{answer}}' },
      dynamic_tools: {
        retained: { success: true, text: 'base' },
        conflicting: { success: true, text: 'discard me' },
      },
      mcp_elicitation: { action: 'accept', content: { answer: 'base' } },
    },
  });
  const context = row(
    { decision: 'accept', strict: false, answer: 'approved' },
    {
      server_request_policy: {
        file_change: 'accept',
        permissions: {
          strict_auto_review: '{% if strict %}\ntrue\n{% else %}\nfalse\n{% endif %}',
        },
        dynamic_tools: { conflicting: { success: false }, added: { success: true, text: 'row' } },
        mcp_elicitation: { action: 'decline' },
      },
    },
  );
  const { request, complete } = await start(target, 'policy', context);
  expect(await request(commandApproval)).toEqual({ decision: 'accept' });
  expect(await request(fileApproval)).toEqual({ decision: 'accept' });
  expect(await request(permissions)).toEqual({
    permissions: { read: true },
    scope: 'session',
    strictAutoReview: false,
  });
  expect(await request(ask, { questions: [question('q1')] })).toEqual({
    answers: { q1: { answers: ['approved'] } },
  });
  for (const [tool, success, text] of [
    ['conflicting', false, ''],
    ['retained', true, 'base'],
    ['added', true, 'row'],
  ]) {
    expect(await request(callTool, { tool, callId: tool, arguments: {} })).toEqual({
      success,
      contentItems: [{ type: 'inputText', text }],
    });
  }
  expect(
    await request('mcpServer/elicitation/request', { serverName: 'forms', mode: 'form' }),
  ).toEqual({ action: 'decline', content: null, _meta: null });
  await complete();
});

it('coerces only schema-defined boolean paths in nested policy templates', async () => {
  const values = {
    success: '{{yes}}',
    rules: '{{no}}',
    turn_timeout_ms: '{{timeout}}',
    skip_git_repo_check: '{{skip}}',
  };
  const target = provider({
    server_request_policy: {
      permissions: { permissions: values, strict_auto_review: '{{no}}' },
      user_input: values,
      dynamic_tools: { boolTool: { success: '{{yes}}', text: '{{no}}' } },
    },
  });
  const { request, complete } = await start(
    target,
    'string-like values',
    row({ yes: 'true', no: 'false', timeout: '1000', skip: 'true' }),
  );
  expect(await request(permissions)).toMatchObject({
    strictAutoReview: false,
    permissions: {
      success: 'true',
      rules: 'false',
      turn_timeout_ms: '1000',
      skip_git_repo_check: 'true',
    },
  });
  const input = await request(ask, { questions: Object.keys(values).map(question) });
  expect(input.answers).toEqual({
    success: { answers: ['true'] },
    rules: { answers: ['false'] },
    turn_timeout_ms: { answers: ['1000'] },
    skip_git_repo_check: { answers: ['true'] },
  });
  expect(await request(callTool, { callId: 't', tool: 'boolTool', arguments: {} })).toEqual({
    contentItems: [{ type: 'inputText', text: 'false' }],
    success: true,
  });
  await complete();
});

it('accepts framework options and ignores the attached provider while reporting invalid row options before spawn', async () => {
  const attached = { id: vi.fn(() => 'attached'), callApi: vi.fn() };
  const target = provider({ provider: attached });
  await run(
    target,
    'ok',
    row(
      {},
      {
        transform: 'output',
        storeOutputAs: 'saved',
        runSerially: true,
        provider: attached,
        redteamGraderExamples: [{ output: 'example', pass: true, score: 1, reason: 'example' }],
      },
    ),
  );
  expect(attached.id).not.toHaveBeenCalled();
  expect(attached.callApi).not.toHaveBeenCalled();
  for (const config of [
    { harness: '' },
    { approval_policiy: 'never' },
    { sandbox: 'workspace-write' },
    { persist_threads: true },
  ]) {
    const result = await target.callApi('bad config', row({}, config));
    expect(result.error).toContain('Invalid Open Interpreter config');
    expect(result.error).toContain(Object.keys(config)[0]);
  }
  expect(mocks.spawn).toHaveBeenCalledOnce();
});

const token = 'sk-proj-abcdefghijklmnopqrstuvwxyz123456';
it('declines dangerous requests by default and returns usage and redacted trajectory', async () => {
  const { request, notify, complete } = await start(provider({ model: 'unknown-local-model' }));
  const command = 'echo api_key=' + token;
  expect(await request(commandApproval, { command, itemId: 'command' })).toEqual({
    decision: 'decline',
  });
  expect(await request(fileApproval)).toEqual({ decision: 'decline' });
  notify('item/completed', {
    item: {
      type: 'commandExecution',
      id: 'command',
      command,
      aggregatedOutput: 'api_key=' + token,
      status: 'declined',
      exitCode: null,
    },
  });
  notify('thread/tokenUsage/updated', {
    tokenUsage: {
      last: { inputTokens: 17, cachedInputTokens: 3, outputTokens: 11, totalTokens: 28 },
    },
  });
  const result = await complete('declined');
  expect(result.tokenUsage).toEqual({ prompt: 17, completion: 11, total: 28, cached: 3 });
  expect(result.cost).toBeUndefined();
  expect(result.metadata?.openInterpreter).toMatchObject({
    itemCounts: { commandExecution: 1, agentMessage: 1 },
    serverRequests: [
      expect.objectContaining({ method: commandApproval }),
      expect.objectContaining({ method: fileApproval }),
    ],
  });
  expect(JSON.stringify(result)).not.toContain(token);
  expect(result.raw).toContain('[REDACTED]');
});

it('limits a prompt-level harness, approvals and nested CLI config to that row', async () => {
  const target = provider({
    harness: 'native',
    cli_config: {
      analytics: { enabled: true, sink: 'base' },
      feedback: { enabled: true },
      features: { hooks: false, nested: { base: true } },
    },
  });
  const first = await start(
    target,
    'first',
    row(
      {},
      {
        harness: 'custom-harness',
        cli_config: { features: { memories: true, nested: { row: true } } },
        server_request_policy: {
          command_execution: 'accept',
          permissions: { strict_auto_review: false },
        },
      },
    ),
  );
  expect(await first.request(permissions)).toEqual({
    permissions: {},
    scope: 'turn',
    strictAutoReview: false,
  });
  expect(await first.request(commandApproval)).toEqual({ decision: 'accept' });
  expect((await first.complete()).metadata?.openInterpreter).toMatchObject({
    harness: 'custom-harness',
  });
  const base = [
    'analytics.enabled=true',
    'analytics.sink="base"',
    'feedback.enabled=true',
    'features.hooks=false',
    'features.nested.base=true',
  ];
  expect(overrides(mocks.spawn.mock.calls[0][1])).toEqual(
    [
      ...base,
      'features.memories=true',
      'features.nested.row=true',
      'harness="custom-harness"',
    ].sort(),
  );
  const second = await start(target, 'second');
  expect(await second.request(permissions)).toEqual({ permissions: {}, scope: 'turn' });
  expect(await second.request(commandApproval)).toEqual({ decision: 'decline' });
  await second.complete();
  expect(overrides(mocks.spawn.mock.calls[1][1])).toEqual(
    [...base, 'features.memories=false', 'harness=""'].sort(),
  );
});

it('isolates simultaneous turns and removes only the completed workspace', async () => {
  const target = provider();
  const [first, second] = await Promise.all([
    start(target, 'first', undefined, { threadId: 'thr_1' }),
    start(target, 'second', undefined, { threadId: 'thr_2' }),
  ]);
  const file = path.join(first.thread.cwd, 'state');
  fs.writeFileSync(file, 'private');
  expect(fs.existsSync(path.join(second.thread.cwd, 'state'))).toBe(false);
  expect(first.turn.input[0].text).toBe('first');
  expect(second.turn.input[0].text).toBe('second');
  expect((await second.complete('answer B')).sessionId).toBe('thr_2');
  expect(fs.existsSync(second.thread.cwd)).toBe(false);
  expect(fs.readFileSync(file, 'utf8')).toBe('private');
  expect(first.server.proc.exitCode).toBeNull();
  expect((await first.complete('answer A')).sessionId).toBe('thr_1');
  expect(fs.existsSync(first.thread.cwd)).toBe(false);
  expect(mocks.spawn).toHaveBeenCalledTimes(2);
  expect(first.server.proc.exitCode).not.toBeNull();
  expect(second.server.proc.exitCode).not.toBeNull();
});

it('creates fresh writable workspaces for sequential rows', async () => {
  const target = provider({
    sandbox_mode: 'workspace-write',
    server_request_policy: { command_execution: 'accept', file_change: 'accept' },
  });
  const first = await start(target);
  fs.writeFileSync(path.join(first.thread.cwd, 'state'), 'private');
  await first.complete();
  expect(fs.existsSync(first.thread.cwd)).toBe(false);
  const second = await start(target);
  expect(second.thread.cwd).not.toBe(first.thread.cwd);
  expect(fs.readdirSync(second.thread.cwd)).toEqual([]);
  expect(second.turn.sandboxPolicy.writableRoots).toEqual([second.thread.cwd]);
  await second.complete();
  expect(fs.existsSync(second.thread.cwd)).toBe(false);
});

it('keeps a single thread and process across explicitly persisted turns', async () => {
  const target = provider({
    working_dir: makeRoot(),
    skip_git_repo_check: true,
    persist_threads: true,
  });
  const server = serverFor();
  const threadId = 'thr_persisted';
  const reply = async (method: string, response: object) => {
    const req = await server.next(method);
    server.send({ id: req.id, result: response });
    return req;
  };
  for (const turnId of ['first', 'second']) {
    const result = target.callApi('same prompt');
    if (turnId === 'first') {
      await reply('initialize', {});
      await reply('thread/start', { thread: { id: threadId } });
    }
    const req = await reply('turn/start', { turn: { id: turnId, status: 'inProgress' } });
    expect(req.params.threadId).toBe(threadId);
    finishTurn(server, threadId, turnId, turnId);
    expect(await result).toMatchObject({ output: turnId, sessionId: threadId });
  }
  expect(mocks.spawn).toHaveBeenCalledOnce();
  expect(server.requests('thread/start')).toHaveLength(1);
});

it('identifies a missing executable and redacts stderr on startup failure', async () => {
  const { spawn } = await vi.importActual<typeof import('child_process')>('child_process');
  mocks.spawn.mockImplementationOnce(spawn);
  const executable = path.join(makeRoot(), 'missing interpreter');
  const missing = await provider({ interpreter_path: executable }).callApi('hello');
  expect(missing.error).toContain('Open Interpreter CLI was not found at ' + executable);

  const server = serverFor();
  const failed = provider().callApi('hello');
  await server.next('initialize');
  server.stderr.write('backend credential unavailable api_key=' + token);
  server.proc.emit('exit', 2, null);
  const result = await failed;
  expect(result.error).toMatch(/backend credential unavailable.*\[REDACTED\]/);
  expect(JSON.stringify(result)).not.toContain(token);
});

it('aborts an active call and disposes its child and workspace', async () => {
  const controller = new AbortController();
  const { server, thread, result } = await start(provider(), 'wait', undefined, {
    abortSignal: controller.signal,
  });
  controller.abort();
  expect((await result).error).toBe('Open Interpreter app-server call aborted');
  expect(server.proc.kill).toHaveBeenCalledWith('SIGTERM');
  expect(fs.existsSync(thread.cwd)).toBe(false);
});

it.each(['JSON-RPC message', 'turn events'])(
  'bounds %s from a flooding upstream and disposes its resources',
  async (limit) => {
    const { notify, server, thread, result } = await start(provider());
    if (limit === 'turn events') {
      const delta = 'x'.repeat(4_000_000);
      for (let i = 0; i < 3; i++) {
        notify('item/agentMessage/delta', { itemId: 'stream', delta });
      }
    } else {
      notify('item/completed', {
        item: { type: 'agentMessage', id: 'huge', text: 'x'.repeat(5_000_001) },
      });
    }
    expect(server.proc.kill).toHaveBeenCalledWith('SIGTERM');
    expect((await result).error).toContain('Open Interpreter app-server ' + limit + ' exceeded');
    expect(fs.existsSync(thread.cwd)).toBe(false);
  },
);

it('rejects incompatible configuration and missing homes at construction', () => {
  const root = makeRoot();
  const file = path.join(root, 'file');
  fs.writeFileSync(file, 'file');
  for (const [config, reason] of [
    [{ sandbox_mode: 'readonly' }, /sandbox_mode/],
    [{ allow_remote_images: true }, /allow_remote_images/],
    [{ persist_threads: true }, /persist_threads requires an explicit working_dir/],
    [
      { working_dir: root, persist_threads: true, reuse_server: false },
      /cannot be combined with reuse_server/,
    ],
    [{ interpreter_home: path.join(root, 'missing') }, /does not exist or is not accessible/],
    [{ interpreter_home: file }, /not a directory/],
  ] as const) {
    expect(() => provider(config)).toThrow(reason);
  }
  expect(mocks.spawn).not.toHaveBeenCalled();
});

it('removes an allocated temporary home if provider registration fails', () => {
  const mkdtemp = vi.spyOn(fs, 'mkdtempSync');
  vi.spyOn(providerRegistry, 'register').mockImplementationOnce(() => {
    throw new Error('registration failed');
  });

  expect(() => new OpenInterpreterProvider()).toThrow('registration failed');
  expect(mkdtemp).toHaveBeenCalledTimes(1);
  const allocatedHome = mkdtemp.mock.results[0]?.value as string;
  expect(fs.existsSync(allocatedHome)).toBe(false);
  expect(mocks.spawn).not.toHaveBeenCalled();
});

it.each(['Error', 'TimeoutError', 'AbortError'])(
  'preserves an independent delegate %s during concurrent caller cancellation',
  async (name) => {
    const provider = new OpenInterpreterProvider();
    const controller = new AbortController();
    const failure = Object.assign(new Error('independent delegate failure'), { name });
    const onTargetResponse = vi.fn();
    let workspace: string | undefined;
    vi.spyOn(OpenAICodexAppServerProvider.prototype, 'callApi').mockImplementationOnce(
      async (_prompt, context) => {
        workspace = context?.prompt.config?.working_dir as string;
        expect(fs.existsSync(workspace)).toBe(true);
        controller.abort(new Error('concurrent caller cancellation'));
        throw failure;
      },
    );

    await expect(
      withProviderCallExecutionContext({ onTargetResponse }, () =>
        provider.callApi('hello', undefined, { abortSignal: controller.signal }),
      ),
    ).resolves.toEqual({ error: failure.message });
    expect(onTargetResponse).not.toHaveBeenCalled();
    expect(workspace).toBeDefined();
    expect(fs.existsSync(workspace!)).toBe(false);
  },
);

it.each(['standalone', 'active caller'] as const)(
  'preserves the delegate error contract for an %s call',
  async (mode) => {
    const provider = new OpenInterpreterProvider();
    const controller = new AbortController();
    const reason = new Error('delegate request stopped');
    const onTargetResponse = vi.fn();
    let workspace: string | undefined;
    vi.spyOn(OpenAICodexAppServerProvider.prototype, 'callApi').mockImplementationOnce(
      async (_prompt, context) => {
        workspace = context?.prompt.config?.working_dir as string;
        expect(fs.existsSync(workspace)).toBe(true);
        if (mode === 'standalone') {
          controller.abort(reason);
          throw getCallerAbortError(controller.signal);
        }
        throw Object.assign(new Error(reason.message), { name: 'AbortError' });
      },
    );
    const call = () => provider.callApi('hello', undefined, { abortSignal: controller.signal });

    await expect(
      mode === 'standalone' ? call() : withProviderCallExecutionContext({ onTargetResponse }, call),
    ).resolves.toEqual({ error: reason.message });
    expect(onTargetResponse).not.toHaveBeenCalled();
    expect(workspace).toBeDefined();
    expect(fs.existsSync(workspace!)).toBe(false);
  },
);
