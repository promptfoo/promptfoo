import childProcess, { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import type { SpawnOptions } from 'node:child_process';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearCache, disableCache, enableCache, isCacheEnabled } from '../../src/cache';
import { type AgentWorkspace, createAgentWorkspace } from '../../src/providers/agentWorkspace';
import { ClaudeCodeSDKProvider } from '../../src/providers/claude-agent-sdk';
import { OpenAICodexSDKProvider } from '../../src/providers/openai/codex-sdk';
import { type OpenCodeSDKConfig, OpenCodeSDKProvider } from '../../src/providers/opencode-sdk';
import { createTempDir, mockProcessEnv, removeTempDir } from '../util/utils';
import { interceptOpenCode } from './opencodeFixture';

const prompt = 'Inspect the staged file';
const notAnEvalStep = 'This call was not made by an eval step';
const incompatibleEnv = 'OpenCode SDK does not support replacing that environment';
const fixtureResponse = 'local SDK fixture response';
let root: string;
let source: string;
let workspace: AgentWorkspace;
let restoreEnv: () => void;
let cacheWasEnabled: boolean;
const providers: Array<{ cleanup(): Promise<void> }> = [];

function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv) {
  return execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
}

function stage(dir: string, content: string) {
  fs.writeFileSync(path.join(dir, 'file.txt'), content);
  git(dir, ['add', 'file.txt']);
}

function selectors(dir: string) {
  return {
    GIT_DIR: path.join(dir, '.git'),
    GIT_WORK_TREE: dir,
    GIT_INDEX_FILE: path.join(dir, '.git', 'index'),
    AGENT_WORKSPACE_TEST_VALUE: 'preserved',
  };
}

function context() {
  return {
    prompt: { raw: prompt, label: 'inspect', config: { working_dir: workspace.dir } },
    vars: {},
  };
}

// All calls inspect the two staged indexes. Only this setup writes to them.
beforeAll(async () => {
  restoreEnv = mockProcessEnv({
    GIT_DIR: undefined,
    GIT_WORK_TREE: undefined,
    GIT_INDEX_FILE: undefined,
    CLAUDE_CODE_USE_BEDROCK: undefined,
    CLAUDE_CODE_USE_VERTEX: undefined,
  });
  root = fs.realpathSync.native(createTempDir('workspace + #'));
  source = path.join(root, 'source');
  fs.mkdirSync(source);
  git(source, ['init', '--quiet']);
  stage(source, 'original');
  const temp = vi.spyOn(os, 'tmpdir').mockReturnValue(root);
  try {
    workspace = await createAgentWorkspace(source, 'copy');
  } finally {
    temp.mockRestore();
  }
  stage(workspace.dir, 'in workspace');
  cacheWasEnabled = isCacheEnabled();
  enableCache();
});

beforeEach(() => mockProcessEnv({}));

afterEach(async () => {
  try {
    await Promise.all(providers.splice(0).map((p) => p.cleanup()));
  } finally {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    vi.unstubAllGlobals();
    await clearCache();
  }
});

afterAll(async () => {
  restoreEnv();
  await workspace?.remove();
  removeTempDir(root);
  if (!cacheWasEnabled) {
    disableCache();
  }
});

type Launch = { cwd: string; env: NodeJS.ProcessEnv };
function expectWorkspaceIndex({ cwd, env }: Launch) {
  expect(git(cwd, ['show', ':file.txt'], env)).toBe('in workspace');
  const root = git(cwd, ['rev-parse', '--show-toplevel'], env);
  expect(fs.realpathSync.native(root)).toBe(fs.realpathSync.native(workspace.dir));
  expect(env.AGENT_WORKSPACE_TEST_VALUE).toBe('preserved');
}

describe.each(['claude', 'codex'])('%s workspace', (kind) => {
  const fixture = path.resolve('test/fixtures/package-artifact/coding-sdks/' + kind + '.mjs');
  let launches: Launch[];
  beforeEach(() => {
    launches = [];
    // Keep the installed SDK's CLI arguments, cwd and env while serving its normal protocol offline.
    const launch = childProcess.spawn;
    vi.spyOn(childProcess, 'spawn').mockImplementation(((
      _cmd: string,
      args: string[],
      options: SpawnOptions,
    ) => {
      const cwd = kind === 'codex' ? args[args.indexOf('--cd') + 1] : String(options.cwd);
      launches.push({ cwd, env: options.env ?? process.env });
      return launch(process.execPath, [fixture, ...args], options);
    }) as typeof childProcess.spawn);
    syncBuiltinESMExports();
  });

  function provider(copy_working_dir?: boolean, env?: Record<string, string>) {
    const config = { working_dir: source, copy_working_dir };
    const instance =
      kind === 'claude'
        ? new ClaudeCodeSDKProvider({
            config: { ...config, env, path_to_claude_code_executable: fixture },
            env: { ANTHROPIC_API_KEY: 'synthetic' },
          })
        : new OpenAICodexSDKProvider({
            config: {
              ...config,
              inherit_process_env: true,
              cli_env: env,
              codex_path_override: fixture,
              skip_codex_version_check: true,
            },
            env: { OPENAI_API_KEY: 'synthetic' },
          });
    providers.push(instance);
    return instance;
  }

  it('rejects direct calls against the source before launching the CLI', async () => {
    await expect(provider(true).callApi(prompt)).rejects.toThrow(notAnEvalStep);
    expect(launches).toHaveLength(0);
  });

  it.each(['process', 'config', 'grader'])(
    'isolates inherited Git settings from %s',
    async (location) => {
      const env = selectors(source);
      if (location !== 'config') {
        mockProcessEnv(env);
      }
      const sdk = provider(
        location === 'grader' ? undefined : true,
        location === 'config' ? env : undefined,
      );
      const turn = () => sdk.callApi(prompt, context());
      await expect(turn()).resolves.toMatchObject({ output: fixtureResponse });
      expect(launches[0].cwd).toBe(workspace.dir);
      expectWorkspaceIndex(launches[0]);
      expect(launches[0].env.GIT_DIR).toBeUndefined();
      expect(launches[0].env.GIT_WORK_TREE).toBeUndefined();
      expect(launches[0].env.GIT_INDEX_FILE).toBeUndefined();
      if (location !== 'config') {
        expect(process.env.GIT_DIR).toBe(env.GIT_DIR);
      }
      if (kind === 'claude' && location === 'process') {
        expect((await turn()).cached).toBeFalsy();
        expect(launches).toHaveLength(2);
        expectWorkspaceIndex(launches[1]);
      }
    },
  );

  it('honors git selectors pointing at another index on an ordinary call', async () => {
    const env = selectors(workspace.dir);
    mockProcessEnv(env);
    await expect(provider(false).callApi(prompt)).resolves.toMatchObject({
      output: fixtureResponse,
    });
    expect(launches[0].cwd).toBe(source);
    expectWorkspaceIndex(launches[0]);
    expect(launches[0].env).toMatchObject(env);
  });
});

describe('OpenCode workspace', () => {
  function provider(config: OpenCodeSDKConfig = {}) {
    const instance = new OpenCodeSDKProvider({
      config: { working_dir: source, copy_working_dir: true, ...config },
    });
    providers.push(instance);
    return instance;
  }

  it('rejects the source and inherited Git selectors before starting a local server', async () => {
    const { servers, requests } = interceptOpenCode();
    const allocate = vi.spyOn(fs, 'mkdtempSync');
    const standalone = provider({ working_dir: undefined });
    await expect(standalone.callApi(prompt)).rejects.toThrow(notAnEvalStep);
    const sdk = provider();
    await expect(sdk.callApi(prompt)).rejects.toThrow(notAnEvalStep);
    const env = selectors(source);
    mockProcessEnv(env);
    await expect(sdk.callApi(prompt, context())).rejects.toThrow(incompatibleEnv);
    expect(process.env.GIT_DIR).toBe(env.GIT_DIR);
    expect(allocate).not.toHaveBeenCalled();
    expect(servers).toHaveLength(0);
    expect(requests).toHaveLength(0);
  });

  it('refuses to reuse an ordinary server with Git selectors for a grader', async () => {
    const { servers, requests } = interceptOpenCode();
    const sdk = provider({ copy_working_dir: undefined });
    const restore = mockProcessEnv(selectors(workspace.dir));
    await expect(sdk.callApi(prompt)).resolves.toMatchObject({ output: 'ok' });
    expectWorkspaceIndex({ cwd: source, env: servers[0].env });
    restore();
    const count = requests.length;
    await expect(sdk.callApi(prompt, context())).rejects.toThrow(incompatibleEnv);
    expect(servers).toHaveLength(1);
    expect(requests).toHaveLength(count);
  });

  it('routes both sessions to the isolated directory on one server', async () => {
    const { servers, create, prompt: message } = interceptOpenCode();
    const sdk = provider();
    await expect(sdk.callApi(prompt, context())).resolves.toMatchObject({ output: 'ok' });
    await expect(sdk.callApi(prompt, context())).resolves.toMatchObject({ output: 'ok' });
    expect(servers).toHaveLength(1);
    expect(
      create.mock.calls.map(
        ([{ body }]) => (body.location as { directory?: string } | undefined)?.directory,
      ),
    ).toEqual([workspace.dir, workspace.dir]);
    expect(message).toHaveBeenCalledTimes(2);
    for (const [{ url }] of message.mock.calls) {
      expect(url.searchParams.get('directory')).toBeNull();
    }
  });

  it('uses the external server even with local Git selectors', async () => {
    mockProcessEnv(selectors(source));
    const { servers, create, prompt: message } = interceptOpenCode();
    const origin = 'http://localhost:1234';
    await expect(provider({ baseUrl: origin }).callApi(prompt, context())).resolves.toMatchObject({
      output: 'ok',
    });
    const createCall = create.mock.calls[0][0];
    expect(createCall.url.origin).toBe(origin);
    expect(createCall.body.location).toEqual({ directory: workspace.dir });
    const { url } = message.mock.calls[0][0];
    expect(url.origin).toBe(origin);
    expect(url.searchParams.get('directory')).toBeNull();
    expect(servers).toHaveLength(0);
  });
});
