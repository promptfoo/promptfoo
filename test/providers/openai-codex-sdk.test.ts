import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { setImmediate } from 'timers/promises';

import { Codex, Thread } from '@openai/codex-sdk';
import { SpanStatusCode } from '@opentelemetry/api';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import cliState from '../../src/cliState';
import * as esm from '../../src/esm';
import logger from '../../src/logger';
import { matchesAgentRubric } from '../../src/matchers/agent';
import { OpenAICodexSDKProvider } from '../../src/providers/openai/codex-sdk';
import * as compatibility from '../../src/providers/openai/codexCliCompatibility';
import {
  clearCodexDefaultProvidersForTesting,
  hasCodexDefaultCredentials,
} from '../../src/providers/openai/codexDefaults';
import { providerRegistry } from '../../src/providers/providerRegistry';
import * as genaiTracer from '../../src/tracing/genaiTracer';
import { checkProviderApiKeys } from '../../src/util/provider';
import { createDeferred, mockProcessEnv } from '../util/utils';
import {
  answer,
  type CliEvent,
  createCodexCli,
  effectiveConfig,
  flags,
  holdCodexDestruction,
} from './openai/codexFixture';
import { installTracerSpy } from './openai/tracing';
import type { CommandExecutionItem, ThreadItem, Usage } from '@openai/codex-sdk';

import type { OpenAICodexSDKConfig } from '../../src/providers/openai/codex-sdk';
import type { CallApiContextParams } from '../../src/types/index';

const mockCompatibilityPreflight = vi.fn<typeof compatibility.checkCodexCliCompatibility>();

const { requests, reply, holdReply, install } = createCodexCli();

const createProvider = (config: OpenAICodexSDKConfig = {}) =>
  new OpenAICodexSDKProvider({ config });

function promptContext(
  config: Record<string, unknown> = {},
  vars: Record<string, string> = {},
): CallApiContextParams {
  return { prompt: { raw: '{{request}}', label: 'conversation', config }, vars };
}

async function invoke(provider: OpenAICodexSDKProvider, context?: CallApiContextParams) {
  const index = requests.length;
  await expect(provider.callApi('Test prompt', context)).resolves.toMatchObject({
    output: 'Response',
  });
  expect(requests[index]).toBeDefined();
  return requests[index];
}

function command(
  id: string,
  command: string,
  aggregated_output = '',
  exit_code = 0,
): CommandExecutionItem {
  return {
    id,
    type: 'command_execution',
    command,
    status: exit_code === 0 ? 'completed' : 'failed',
    exit_code,
    aggregated_output,
  };
}

function runStream(events: CliEvent[], config: OpenAICodexSDKConfig = {}) {
  reply.mockReturnValueOnce(events);
  return createProvider({ ...config, enable_streaming: true }).callApi('Test prompt');
}

const turnCompleted = {
  type: 'turn.completed',
  usage: { input_tokens: 100, output_tokens: 40, cached_input_tokens: 0 },
} as const;

describe('bundled Codex model metadata', () => {
  it('includes the supported Codex reasoning modes offline', () => {
    const bundledCodexCli = createRequire(import.meta.resolve('@openai/codex-sdk')).resolve(
      '@openai/codex/bin/codex.js',
    );
    const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-codex-models-'));
    try {
      const output = execFileSync(
        process.execPath,
        [bundledCodexCli, 'debug', 'models', '--bundled'],
        {
          cwd: codexHome,
          encoding: 'utf8',
          env: { ...process.env, CODEX_HOME: codexHome, CODEX_API_KEY: '', OPENAI_API_KEY: '' },
          maxBuffer: 10 * 1024 * 1024,
        },
      );
      const catalog = JSON.parse(output) as {
        models: Array<{ slug: string; supported_reasoning_levels: Array<{ effort: string }> }>;
      };
      const modelEfforts = (slug: string) =>
        catalog.models
          .find((model) => model.slug === slug)
          ?.supported_reasoning_levels.map(({ effort }) => effort);
      for (const model of ['gpt-6.2-astra', 'gpt-6.2-sol']) {
        expect(modelEfforts(model)).toEqual(['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
      }
      expect(modelEfforts('gpt-6-sol')).toEqual(expect.arrayContaining(['high', 'max', 'ultra']));
      expect(modelEfforts('gpt-6-luna')).toEqual(expect.arrayContaining(['high', 'max']));
      expect(modelEfforts('gpt-6-luna')).not.toContain('ultra');
    } finally {
      fs.rmSync(codexHome, { recursive: true, force: true });
    }
  });
});

describe('OpenAICodexSDKProvider', () => {
  let originalBasePath: string | undefined;
  let restoreEnv: () => void;

  beforeEach(() => {
    originalBasePath = cliState.basePath;
    cliState.basePath = undefined;
    restoreEnv = mockProcessEnv({ OPENAI_API_KEY: undefined, CODEX_API_KEY: undefined });
    install();
    vi.spyOn(compatibility, 'checkCodexCliCompatibility').mockImplementation(
      mockCompatibilityPreflight,
    );
  });

  afterEach(async () => {
    try {
      await providerRegistry.shutdownAll();
    } finally {
      vi.restoreAllMocks();
      vi.resetAllMocks();
      cliState.basePath = originalBasePath;
      restoreEnv();
    }
  });

  it('loads the config-local SDK before the cwd SDK, then the installed package', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-packages-'));
    const imported = path.join(dir, 'sdk-imported');
    function install(subdir: string, version: string | null) {
      const root = path.join(dir, subdir);
      const pkg = path.join(root, 'node_modules', '@openai', 'codex-sdk');
      const dist = path.join(pkg, 'dist');
      fs.mkdirSync(dist, { recursive: true });
      fs.writeFileSync(
        path.join(pkg, 'package.json'),
        JSON.stringify({ name: '@openai/codex-sdk', version, exports: './dist/main.mjs' }),
      );
      fs.writeFileSync(
        path.join(dist, 'main.mjs'),
        `import fs from 'node:fs';
        fs.writeFileSync(${JSON.stringify(imported)}, 'loaded');
        export class Codex {
          startThread() { return this; }
          run() { return { items: [], finalResponse: "${subdir}" }; }
        }`,
      );
      if (subdir === 'malformed') {
        fs.writeFileSync(path.join(dist, 'package.json'), '{');
      }
      return root;
    }
    const call = () => createProvider({ skip_git_repo_check: true }).callApi('test');
    const available = () => hasCodexDefaultCredentials({ CODEX_API_KEY: 'key' });
    const cwd = vi.spyOn(process, 'cwd');
    try {
      cwd.mockReturnValue(install('cwd', '0.156.1'));
      for (const version of [
        '0.154.0',
        '0.156.0',
        '0.166.0-beta.1',
        '0.180.0',
        '1.0.0',
        'invalid',
        null,
      ]) {
        cliState.basePath = install('config-' + version, version);
        expect(available()).toBe(false);
        const { error } = await call();
        expect(error).toContain(
          'requires @openai/codex-sdk@>=0.156.1 <0.180.0 (found ' + (version ?? 'unknown') + ')',
        );
        expect(error).toContain('npm install promptfoo "@openai/codex-sdk@>=0.156.1 <0.180.0"');
      }
      expect(fs.existsSync(imported)).toBe(false);
      cliState.basePath = install('malformed', '0.156.1');
      expect(available()).toBe(false);
      fs.writeFileSync(path.join(dir, 'auth.json'), '{"ok":true}');
      for (const version of [
        '0.157.0',
        '0.165.0',
        '0.166.0',
        '0.169.1',
        '0.170.0',
        '0.171.0',
        '0.172.0',
        '0.173.0',
        '0.174.0',
        '0.175.0',
        '0.176.0',
        '0.177.4',
        '0.178.0',
        '0.179.0',
      ]) {
        const name = 'supported-' + version;
        cliState.basePath = install(name, version);
        expect(hasCodexDefaultCredentials({ CODEX_HOME: dir })).toBe(true);
        await expect(call()).resolves.toMatchObject({ output: name });
      }
      cliState.basePath = dir;
      await expect(call()).resolves.toMatchObject({ output: 'cwd' });
      cwd.mockReturnValue(dir);
      await expect(call()).resolves.toMatchObject({ output: 'Response' });
    } finally {
      clearCodexDefaultProvidersForTesting();
      cwd.mockRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe('configuration', () => {
    it('accepts scheduler and linked target metadata in strict provider config', () => {
      const config = {
        maxRetries: 5,
        linkedTargetId: 'promptfoo://provider/12345678-1234-1234-1234-123456789abc',
      };
      expect(createProvider(config).config).toMatchObject(config);
    });

    it('uses the configured provider id or the registry default', () => {
      expect(new OpenAICodexSDKProvider().id()).toBe('openai:codex-sdk');
      expect(new OpenAICodexSDKProvider({ id: 'custom' }).id()).toBe('custom');
    });

    it.each([
      ['unknown-model', 'OpenAI'],
      ['gpt-5-codex', undefined],
      ['gpt-5.1-codex', undefined],
      ['gpt-5.1-codex-max', undefined],
      ['gpt-5.1-codex-mini', undefined],
      ['gpt-5.2-codex', undefined],
      ['gpt-5.3-codex-spark', undefined],
    ])('warns for an unknown or retired model %s', (model, model_provider) => {
      const warn = vi.spyOn(logger, 'warn');
      createProvider({ model, model_provider });
      expect(warn).toHaveBeenCalledWith('Using unknown model for OpenAI Codex SDK: ' + model);
    });

    it('accepts the advertised OpenAI models without warnings', () => {
      const warn = vi.spyOn(logger, 'warn');
      for (const model of [
        'gpt-5.2',
        'gpt-5.3-codex',
        'gpt-5.4',
        'gpt-5.4-mini',
        'gpt-5.4-pro',
        'gpt-5.5',
        'gpt-5.5-pro',
        'gpt-5.6-sol',
        'gpt-5.6-terra',
        'gpt-5.6-luna',
        'gpt-6.1-sol',
        'gpt-6.1-terra',
        'gpt-6.3-astra',
        'gpt-6.2-astra',
        'gpt-6.2-sol',
        'gpt-6-astra',
        'gpt-6-sol',
        'gpt-6-luna',
      ]) {
        createProvider({ model });
      }
      expect(warn).not.toHaveBeenCalled();
    });

    it('allows custom model names when the backend is set through the provider or raw CLI config', () => {
      const warn = vi.spyOn(logger, 'warn');
      const backend = { model_provider: 'amazon-bedrock' };
      createProvider({ model: 'openai.gpt-5.5', ...backend });
      createProvider({ model: 'openai.gpt-5.4', cli_config: backend });
      expect(warn).not.toHaveBeenCalled();
    });

    it('should reject malformed provider config', () => {
      expect(
        () =>
          new OpenAICodexSDKProvider({
            config: {
              sandbox_mode: 'readonly',
            } as any,
          }),
      ).toThrow(/Invalid OpenAI Codex SDK config: sandbox_mode/);
    });

    it('should reject unknown provider config keys', () => {
      expect(
        () =>
          new OpenAICodexSDKProvider({
            config: {
              sandboxMode: 'read-only',
            } as any,
          }),
      ).toThrow(/Invalid OpenAI Codex SDK config: \(root\)/);
    });
  });

  describe('requests and responses', () => {
    it('decodes a structured text and local image prompt', async () => {
      const input = [
        { type: 'text', text: 'Describe this screenshot' },
        { type: 'local_image', path: '/tmp/screenshot.png' },
      ];
      await createProvider().callApi(JSON.stringify(input));
      expect(requests[0].input).toBe('Describe this screenshot');
      expect(flags(requests[0].args, '--image')).toEqual(['/tmp/screenshot.png']);
    });

    it.each([
      { role: 'user', content: 'Keep this as JSON' },
      { type: 'text', text: 'hello', id: 123 },
      { type: 'local_image', path: '/tmp/screenshot.png', mimeType: 'image/png' },
    ])('keeps non-Codex JSON as plain text for %j', async (item) => {
      const prompt = JSON.stringify([item]);
      await createProvider().callApi(prompt);
      expect(requests[0].input).toBe(prompt);
    });

    it('does not classify unrelated errors containing a tpm path as throttling', async () => {
      const message = 'Unable to read /tmp/tpm/output.json';
      reply.mockReturnValue([{ type: 'turn.failed', error: { message } }]);
      const result = await createProvider().callApi('test');
      expect(result.error).toBe('Error calling OpenAI Codex SDK: ' + message);
      expect(result.metadata).toBeUndefined();
    });

    it.each([
      [
        'Rate limit reached for gpt-5.5 on tokens per min (TPM). Please try again in 1.25s.',
        '1250',
        ' [retry after 1s]',
        '',
      ],
      [
        'exceeded retry limit, last status: 429 Too Many Requests, request id: req_test',
        '60000',
        '',
        '',
      ],
      [
        'rate_limit_exceeded: Reached 1000 TPM. Retry after 12s',
        '12000',
        ' [retry after 12s]',
        ' (code: rate_limit_exceeded)',
      ],
    ])('sets the scheduler retry delay for %s', async (message, delay, timing, code) => {
      reply.mockReturnValue([{ type: 'turn.failed', error: { message } }]);
      const result = await createProvider().callApi('test');
      expect(result.error).toBe(
        'Rate limit exceeded: HTTP 429 Too Many Requests' + code + ' ' + message + timing,
      );
      expect(result.metadata).toEqual({
        rateLimitKind: 'rate_limit',
        http: {
          status: 429,
          statusText: 'Too Many Requests',
          headers: { 'retry-after-ms': delay },
        },
      });
    });

    it('omits an overflowed duration from the retry advice', async () => {
      const message = '429 Too Many Requests. Retry after ' + '9'.repeat(305) + ' minutes';
      reply.mockReturnValue([{ type: 'turn.failed', error: { message } }]);
      const result = await createProvider().callApi('test');
      expect(result.error).toBe('Rate limit exceeded: HTTP 429 Too Many Requests ' + message);
    });

    it.each([
      ['Quota exceeded. Check your plan and billing details.', 'insufficient_quota'],
      ['You have no credits remaining ...', 'credit_balance_exhausted'],
      ['insufficient_quota: request refused', 'insufficient_quota'],
    ])('reports hard quota exhaustion for %s', async (message, code) => {
      reply.mockReturnValue([{ type: 'turn.failed', error: { message } }]);
      const result = await createProvider().callApi('test');
      expect(result.error).toBe(
        `Quota exceeded: HTTP 429 Too Many Requests (code: ${code}) ${message}. Retries will not help — check your billing or daily quota.`,
      );
      expect(result.metadata).toEqual({
        rateLimitKind: 'quota',
        http: { status: 429, statusText: 'Too Many Requests', headers: {} },
      });
    });

    it.each([
      ['new_billing_code', 'insufficient_quota'],
      ['credit_balance_exhausted', undefined],
    ])('retains the SDK error code %s when reporting a hard quota', async (code, type) => {
      vi.spyOn(Thread.prototype, 'run').mockRejectedValue(
        Object.assign(new Error('Request refused'), { status: 429, code, type }),
      );
      const result = await createProvider().callApi('test');
      expect(result.error).toBe(
        `Quota exceeded: HTTP 429 Too Many Requests (code: ${code}) Request refused. Retries will not help — check your billing or daily quota.`,
      );
      expect(result.metadata?.rateLimitKind).toBe('quota');
      expect(result.metadata?.http?.headers).toEqual({});
    });

    it('permits CLI-managed auth and uses the bundled binary by default', async () => {
      const provider = createProvider();
      expect(checkProviderApiKeys([provider]).size).toBe(0);
      const { env, args, executable } = await invoke(provider);
      expect(env.OPENAI_API_KEY).toBeUndefined();
      expect(env.CODEX_API_KEY).toBeUndefined();
      expect(flags(args, '--cd')).toEqual([process.cwd()]);
      expect(args).not.toContain('--skip-git-repo-check');
      expect(args).not.toContain('--model');
      expect(args).not.toContain('--sandbox');
      expect(args).not.toContain('--add-dir');
      expect(args).not.toContain('--output-schema');
      expect(effectiveConfig(args)).toEqual([]);
      expect(path.basename(executable)).toMatch(/^codex(\.exe)?$/);
      expect(mockCompatibilityPreflight).not.toHaveBeenCalled();
    });

    it('reports distinct skill paths from the workspace, repository, system and user roots', async () => {
      mockProcessEnv({ HOME: undefined, USERPROFILE: 'C:\\Users\\promptfoo' });
      const workingDir = path.resolve('test');
      const local = path.join(workingDir, '.agents', 'skills', 'local', 'SKILL.md');
      const repo = path.resolve('.agents', 'skills', 'repo', 'SKILL.md');
      const home = 'C:\\custom\\\\root\\skills\\deploy\\SKILL.md';
      const system = '/etc/codex/skills/deploy/SKILL.md';
      const profile = 'C:/Users/promptfoo/.codex/skills/profile/SKILL.md';
      const relative = '.agents/skills/relative/SKILL.md';
      reply.mockReturnValue(
        answer('ok', undefined, [
          command('workspace', 'cat "' + local + '" "' + repo + '"'),
          command('configured', 'cat "' + home + '" ' + system),
          command('profile', 'cat ' + profile),
          command('quoted', "/bin/bash -lc 'cat .agents/skills/quoted/SKILL.md'"),
          command('current-directory', 'cat ./.agents/skills/current/SKILL.md ./' + relative),
          command('repeated', 'echo "`cat ' + relative + '`" "$(cat ' + relative + ')"'),
        ]),
      );
      const provider = createProvider({
        working_dir: workingDir,
        cli_env: { CODEX_HOME: 'C:\\custom\\\\root\\\\' },
      });
      const result = await provider.callApi('Read skills');
      expect(result.metadata).toEqual({
        skillCalls: [
          { name: 'local', path: local.replace(/\\/g, '/'), source: 'heuristic' },
          { name: 'repo', path: repo.replace(/\\/g, '/'), source: 'heuristic' },
          { name: 'deploy', path: 'C:/custom//root/skills/deploy/SKILL.md', source: 'heuristic' },
          { name: 'deploy', path: system, source: 'heuristic' },
          { name: 'profile', path: profile, source: 'heuristic' },
          { name: 'quoted', path: '.agents/skills/quoted/SKILL.md', source: 'heuristic' },
          { name: 'current', path: '.agents/skills/current/SKILL.md', source: 'heuristic' },
          { name: 'relative', path: relative, source: 'heuristic' },
        ],
      });
    });

    it('ignores listings, globs and skills outside configured roots', async () => {
      reply.mockReturnValue(
        answer('ok', undefined, [
          command(
            'nested',
            'cat ../.agents/skills/parent/SKILL.md ./other/.agents/skills/nested/SKILL.md',
          ),
          command('listing', 'find .agents -type f', '.agents/skills/listed/SKILL.md'),
          command('glob', 'cat .agents/skills/*/SKILL.md'),
          command('repo', 'cat /tmp/other/.agents/skills/foreign/SKILL.md'),
          command('home', 'cat /tmp/other/.codex/skills/foreign/SKILL.md'),
          command('outside', 'cat /tmp/other/skills/foreign/SKILL.md'),
          command('lookalike', 'cat /etc/codex-extra/skills/outside/SKILL.md'),
          command('empty', 'cat /skills/empty/SKILL.md'),
        ]),
      );
      const provider = createProvider({ cli_env: { CODEX_HOME: '////' } });
      const result = await provider.callApi('List skills');
      expect(result.output).toBe('ok');
      expect(result.metadata).toBeUndefined();
    });

    it('orders skill attempts and successes independently across retries', async () => {
      const [a, b, c] = ['a', 'b', 'c'].map((name) => ({
        name,
        path: '.agents/skills/' + name + '/SKILL.md',
        source: 'heuristic',
      }));
      reply.mockReturnValue(
        answer('ok', undefined, [
          { ...command('first', a.path, '', 1), status: 'completed' },
          command('second', b.path),
          command('retry', a.path),
          { ...command('third', c.path), status: 'failed' },
        ]),
      );
      const { metadata } = await createProvider().callApi('Read skills');
      expect(metadata).toEqual({ skillCalls: [b, a], attemptedSkillCalls: [a, b, c] });
      expect(metadata?.skillCalls[1]).not.toBe(metadata?.attemptedSkillCalls[0]);
    });

    it('reports a failed skill read only as an attempt', async () => {
      const skillPath = '.agents/skills/token-skill/SKILL.md';
      reply.mockReturnValue(
        answer('ok', undefined, [
          command('read', 'cat ' + skillPath, 'cat: command not found', 127),
        ]),
      );
      const result = await createProvider().callApi('Read skill');
      expect(result.metadata).toEqual({
        attemptedSkillCalls: [{ name: 'token-skill', path: skillPath, source: 'heuristic' }],
      });
    });
  });

  describe('working directory', () => {
    it.each(['inline', 'file'])(
      'preserves grader env through real Codex construction (%s)',
      async (form) => {
        mockProcessEnv({ OPENAI_API_KEY: 'ambient-key', CODEX_API_KEY: undefined });
        reply.mockReturnValue(answer(JSON.stringify({ pass: true, score: 1, reason: 'ok' })));
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-grader-env-'));
        const filename = path.join(directory, 'grader.yaml');
        fs.writeFileSync(
          filename,
          'id: openai:codex-sdk\nenv:\n  OPENAI_API_KEY: grader-only-key\nconfig:\n  working_dir: ./test/{{trace_id}}\n',
        );
        try {
          const result = await matchesAgentRubric(
            'Inspect',
            'done',
            {
              provider:
                form === 'file'
                  ? `file://${filename}`
                  : {
                      id: 'openai:codex-sdk',
                      env: { OPENAI_API_KEY: 'grader-only-key' },
                      config: { working_dir: './test/{{trace_id}}' },
                    },
            },
            { trace_id: 'providers' },
          );
          expect(result.pass).toBe(true);
          expect(requests[0].env.CODEX_API_KEY).toBe('grader-only-key');
          expect(requests[0].env.OPENAI_API_KEY).toBe('grader-only-key');
          expect(flags(requests[0].args, '--cd')).toEqual([path.resolve('./test/providers')]);
        } finally {
          fs.rmSync(directory, { recursive: true, force: true });
        }
      },
    );

    it('grades with a custom ID while validating the actual Codex factory identity', async () => {
      reply.mockReturnValue(answer(JSON.stringify({ pass: true, score: 1, reason: 'ok' })));
      const result = await matchesAgentRubric(
        'Inspect',
        'done',
        {
          provider: {
            'openai:codex-sdk': {
              id: 'custom-grader',
              config: { working_dir: './test/{{trace_id}}' },
            },
          },
        },
        { trace_id: 'providers' },
      );
      expect(result.pass).toBe(true);
      expect(result.metadata?.agentProvider).toBe('custom-grader');
      expect(flags(requests[0].args, '--cd')).toEqual([path.resolve('./test/providers')]);
    });

    it.each(['{{missing}}', '{{env.OPENAI_API_KEY}}', '{% if true %}changed{% endif %}'])(
      'rejects case data containing %s before a real Codex provider can render it again',
      async (traceId) => {
        await expect(
          matchesAgentRubric(
            'Inspect',
            'done',
            {
              provider: {
                id: 'openai:codex-sdk',
                config: { working_dir: './test/{{trace_id}}' },
              },
            },
            { trace_id: traceId },
          ),
        ).rejects.toThrow('rendered value contains template syntax');
        expect(requests).toHaveLength(0);
      },
    );

    it('resolves relative directories from the config folder and accepts a repository subdirectory', async () => {
      cliState.basePath = path.join(process.cwd(), 'test');
      const provider = createProvider({
        working_dir: './providers',
        additional_directories: ['./extra', '../src', process.cwd()],
      });
      const { args } = await invoke(provider);
      expect(flags(args, '--cd')).toEqual([path.join(process.cwd(), 'test', 'providers')]);
      expect(flags(args, '--add-dir')).toEqual([
        path.join(process.cwd(), 'test', 'extra'),
        path.join(process.cwd(), 'src'),
        process.cwd(),
      ]);
    });

    it.each([
      ['missing-codex-workspace', 'does not exist'],
      ['package.json', 'is not a directory'],
    ])('rejects %s before starting a thread', async (name, message) => {
      const working_dir = path.resolve(name);
      const result = await createProvider({ working_dir }).callApi('test');
      expect(result.error).toContain('Working directory ' + working_dir + ' ' + message);
      expect(requests).toHaveLength(0);
    });

    it('validates the cwd and explicit workspaces, allowing an explicit git check opt-out', async () => {
      const exists = fs.existsSync;
      vi.spyOn(fs, 'existsSync').mockImplementation(
        (p) => !p.toString().endsWith('.git') && exists(p),
      );
      const working_dir = path.join(process.cwd(), 'test');
      for (const directory of [undefined, working_dir]) {
        const result = await createProvider({ working_dir: directory }).callApi('test');
        expect(result.error).toContain('is not inside a Git repository');
      }
      expect(requests).toHaveLength(0);
      const { args } = await invoke(
        createProvider({ working_dir, skip_git_repo_check: true, additional_directories: [] }),
      );
      expect(args).toContain('--skip-git-repo-check');
      expect(flags(args, '--cd')).toEqual([working_dir]);
      expect(args).not.toContain('--add-dir');
    });
  });

  describe('thread management', () => {
    it('uses a new session for the same prompt by default', async () => {
      const provider = createProvider();
      expect((await provider.callApi('prompt')).sessionId).toBe('thread-1');
      expect((await provider.callApi('prompt')).sessionId).toBe('thread-2');
    });

    it('isolates concurrent turns with different credentials', async () => {
      const gate = holdReply();
      const provider = createProvider();
      const first = provider.callApi('same prompt', promptContext({ apiKey: 'first' }));
      await gate.started;
      const second = provider.callApi('same prompt', promptContext({ apiKey: 'second' }));
      try {
        await setImmediate();
        expect(requests.map(({ env }) => env.CODEX_API_KEY)).toEqual(['first', 'second']);
        await expect(second).resolves.toMatchObject({ sessionId: 'thread-2' });
      } finally {
        gate.resolve();
      }
      await expect(first).resolves.toMatchObject({ sessionId: 'thread-1' });
    });

    it.each(['before', 'while'])('serializes template turns on abort %s waiting', async (when) => {
      const gate = holdReply();
      const provider = createProvider({ persist_threads: true });
      const turn = (request: string, abortSignal?: AbortSignal) =>
        provider.callApi(request, promptContext({}, { request }), { abortSignal });
      const first = turn('Remember BLUE-OTTER-19');
      await gate.started;
      const controller = new AbortController();
      const cancelled = turn('Forget it', controller.signal);
      if (when === 'while') {
        await setImmediate();
      }
      controller.abort();
      await expect(cancelled).resolves.toEqual({ error: 'OpenAI Codex SDK call aborted' });
      const next = turn('What did I ask you to remember?');
      await setImmediate();
      expect(requests.map((r) => r.input)).toEqual(['Remember BLUE-OTTER-19']);
      gate.resolve();
      await expect(first).resolves.toMatchObject({ sessionId: 'thread-1' });
      await expect(next).resolves.toMatchObject({ sessionId: 'thread-1' });
      expect(requests[1].input).toBe('What did I ask you to remember?');
    });

    it('serializes the same explicit thread across client changes', async () => {
      const gate = holdReply();
      const provider = createProvider({ thread_id: 'existing-thread' });
      const first = provider.callApi('first', promptContext({ cli_config: { profile: 'A' } }));
      await gate.started;
      const next = provider.callApi('second', promptContext({ cli_config: { profile: 'B' } }));
      await setImmediate();
      expect(requests).toHaveLength(1);
      expect(effectiveConfig(requests[0].args)).toContain('profile="A"');
      gate.resolve();
      await expect(first).resolves.toMatchObject({ sessionId: 'existing-thread' });
      await expect(next).resolves.toMatchObject({ sessionId: 'existing-thread' });
      expect(effectiveConfig(requests[1].args)).toContain('profile="B"');
    });

    it('keeps authority changes within the requested thread family', async () => {
      const provider = createProvider({
        persist_threads: true,
        sandbox_mode: 'danger-full-access',
        approval_policy: 'never',
      });
      const resume = vi.spyOn(Codex.prototype, 'resumeThread');
      const turn = (thread_id: string, config = {}) =>
        invoke(provider, promptContext({ thread_id, ...config }));
      await turn('thread:a');
      await turn('thread');
      const { args } = await turn('thread', {
        sandbox_mode: 'read-only',
        approval_policy: 'on-request',
      });
      expect(args.slice(-3)).toEqual(['resume', '--', 'thread']);
      expect(flags(args, '--sandbox')).toEqual(['read-only']);
      expect(effectiveConfig(args)).toContain('approval_policy="on-request"');
      await turn('thread:a');
      const broad = await turn('thread');
      expect(flags(broad.args, '--sandbox')).toEqual(['danger-full-access']);
      expect(effectiveConfig(broad.args)).toContain('approval_policy="never"');
      expect(resume.mock.calls.map(([id]) => id)).toEqual([
        'thread:a',
        'thread',
        'thread',
        'thread',
      ]);
    });

    it('evicts the oldest template when the thread pool reaches capacity', async () => {
      const provider = createProvider({ persist_threads: true, thread_pool_size: 2 });
      const sessions = [];
      for (const prompt of ['a', 'b', 'c', 'b', 'a']) {
        sessions.push((await provider.callApi(prompt)).sessionId);
      }
      expect(sessions).toEqual(['thread-1', 'thread-2', 'thread-3', 'thread-2', 'thread-5']);
    });
  });

  describe('turn configuration', () => {
    it.each([
      ['gpt-6.3-astra', 'max'],
      ['gpt-6.2-astra', 'ultra'],
      ['gpt-6.2-sol', 'max'],
    ] as const)('forwards %s reasoning effort %s to the CLI', async (model, effort) => {
      const { args } = await invoke(createProvider({ model, model_reasoning_effort: effort }));
      expect(flags(args, '--model')).toEqual([model]);
      expect(effectiveConfig(args)).toContain('model_reasoning_effort="' + effort + '"');
    });

    it('chooses the requested model and permissions, honoring explicit network denial', async () => {
      const { args } = await invoke(
        createProvider({
          model: 'gpt-6-sol',
          model_reasoning_effort: 'ultra',
          sandbox_mode: 'read-only',
          approval_policy: 'never',
          network_access_enabled: false,
          web_search_mode: 'cached',
          web_search_enabled: true,
        }),
      );
      expect(flags(args, '--model')).toEqual(['gpt-6-sol']);
      expect(flags(args, '--sandbox')).toEqual(['read-only']);
      expect(effectiveConfig(args)).toEqual(
        expect.arrayContaining([
          'model_reasoning_effort="ultra"',
          'approval_policy="never"',
          'sandbox_workspace_write.network_access=false',
          'web_search="cached"',
        ]),
      );
    });

    it.each([
      [true, 'live'],
      [false, 'disabled'],
    ] as const)(
      'honors legacy web search %s independently of network access',
      async (enabled, search) => {
        const { args } = await invoke(
          createProvider({
            network_access_enabled: true,
            web_search_enabled: enabled,
            model_reasoning_effort: 'max',
          }),
        );
        expect(effectiveConfig(args)).toEqual(
          expect.arrayContaining([
            'sandbox_workspace_write.network_access=true',
            'web_search="' + search + '"',
            'model_reasoning_effort="max"',
          ]),
        );
      },
    );

    it('writes the merged schema and renders workspace, model and environment templates', async () => {
      const attached: Record<string, unknown> = { id: () => 'attached-provider' };
      attached.self = attached;
      const provider = createProvider({
        model: 'gpt-5.2',
        working_dir: path.join(process.cwd(), '{{dir}}'),
        output_schema: { type: 'object' },
        cli_env: { CUSTOM_VAR: '{{secret}}' },
      });
      const vars = { model: 'gpt-6-sol', secret: 'rendered', dir: 'test' };
      const first = await invoke(provider, promptContext({}, vars));
      expect(first.schema).toEqual({ type: 'object' });
      expect(flags(first.args, '--cd')).toEqual([path.join(process.cwd(), 'test')]);
      expect(flags(first.args, '--model')).toEqual(['gpt-5.2']);
      const schema = { type: 'object', properties: { summary: { type: 'string' } } };
      const context = promptContext(
        {
          working_dir: path.join(process.cwd(), '{{dir}}', 'providers'),
          model: '{{model}}',
          output_schema: schema,
          timeout: 1000,
          transform: 'output',
          storeOutputAs: 'result',
          provider: attached,
        },
        vars,
      );
      const signal = new AbortController().signal;
      reply.mockReturnValue(answer('{"summary":"All good"}'));
      await expect(
        provider.callApi('summarize', context, { abortSignal: signal }),
      ).resolves.toMatchObject({ output: '{"summary":"All good"}' });
      expect(requests[1]).toMatchObject({ schema, env: { CUSTOM_VAR: 'rendered' } });
      expect(requests[1].signal).toBe(signal);
      expect(flags(requests[1].args, '--cd')).toEqual([
        path.join(process.cwd(), 'test', 'providers'),
      ]);
      expect(flags(requests[1].args, '--model')).toEqual(['gpt-6-sol']);
    });

    it('reports malformed prompt-level config before starting a turn', async () => {
      const result = await createProvider().callApi(
        'test',
        promptContext({ web_search_mode: 'always-online' }),
      );
      expect(result.error).toContain('Invalid OpenAI Codex SDK config: web_search_mode');
      expect(requests).toHaveLength(0);
    });

    it('separates clients with different prompt-level base URLs', async () => {
      const provider = createProvider();
      for (const base_url of ['https://proxy-one.example.com', 'https://proxy-two.example.com']) {
        const options = await invoke(provider, promptContext({ base_url }));
        expect(effectiveConfig(options.args)).toContain('openai_base_url="' + base_url + '"');
      }
    });
  });

  describe('abort signal', () => {
    it('should handle pre-aborted signal', async () => {
      const provider = createProvider();

      const abortController = new AbortController();
      abortController.abort();

      const result = await provider.callApi('Test prompt', undefined, {
        abortSignal: abortController.signal,
      });

      expect(result.error).toBe('OpenAI Codex SDK call aborted before it started');
      expect(requests).toHaveLength(0);
    });

    it('should handle abort during execution', async () => {
      const warn = vi.spyOn(logger, 'warn');
      reply.mockRejectedValue(new DOMException('The operation was aborted', 'AbortError'));
      expect((await createProvider().callApi('test')).error).toBe('OpenAI Codex SDK call aborted');
      expect(warn).toHaveBeenCalledWith('OpenAI Codex SDK call aborted');
    });
  });

  describe('environment and credentials', () => {
    it.each(['OPENAI_API_KEY', 'CODEX_API_KEY'])(
      'passes %s under both aliases and excludes arbitrary host variables',
      async (key) => {
        mockProcessEnv({ PROMPTFOO_PROCESS_ONLY: 'present' });
        const warn = vi.spyOn(logger, 'warn');
        const { env } = await invoke(
          new OpenAICodexSDKProvider({
            env: {
              [key]: 'provider-key',
              CODEX_HOME: '/provider/home',
              PROMPTFOO_PROVIDER_ONLY: 'secret',
            },
          }),
        );
        expect(env).toMatchObject({
          OPENAI_API_KEY: 'provider-key',
          CODEX_API_KEY: 'provider-key',
        });
        expect(env.PROMPTFOO_PROCESS_ONLY).toBeUndefined();
        expect(env.PROMPTFOO_PROVIDER_ONLY).toBeUndefined();
        expect(env.CODEX_HOME).toBeUndefined();
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('config.cli_env'), {
          envKeys: expect.arrayContaining(['CODEX_HOME']),
        });
      },
    );

    it('prefers prompt then configured credentials over provider and process keys', async () => {
      mockProcessEnv({ OPENAI_API_KEY: 'process-key' });
      const provider = new OpenAICodexSDKProvider({
        config: { apiKey: 'config-key' },
        env: { OPENAI_API_KEY: 'provider-env-key' },
      });
      expect(provider.apiKey).toBe('config-key');
      expect((await invoke(provider)).env).toMatchObject({
        OPENAI_API_KEY: 'config-key',
        CODEX_API_KEY: 'config-key',
      });
      const { env } = await invoke(provider, promptContext({ apiKey: 'prompt-key' }));
      expect(env).toMatchObject({ OPENAI_API_KEY: 'prompt-key', CODEX_API_KEY: 'prompt-key' });
    });

    it('overrides raw CLI config and strips ambient credentials when switching backends', async () => {
      mockProcessEnv({
        OPENAI_API_KEY: 'host-openai',
        CODEX_API_KEY: 'host-codex',
        PROMPTFOO_TEST_EXISTING: 'present',
        CODEX_HOME: '/process/home',
      });
      const provider = new OpenAICodexSDKProvider({
        env: { OPENAI_API_KEY: 'ambient' },
        config: {
          cli_config: {
            model_provider: 'openai',
            model_providers: { 'amazon-bedrock': { timeout: 30 } },
            collaboration_mode: 'coding',
          },
        },
      });
      const timeout = 'model_providers.amazon-bedrock.timeout=30';
      const original = await invoke(provider);
      expect(effectiveConfig(original.args)).toEqual(
        expect.arrayContaining(['model_provider="openai"', 'collaboration_mode="coding"', timeout]),
      );
      const backend = { model_provider: 'amazon-bedrock', collaboration_mode: 'plan' };
      const restricted = await invoke(provider, promptContext(backend));
      expect(effectiveConfig(restricted.args)).toEqual(
        expect.arrayContaining([
          'model_provider="amazon-bedrock"',
          'collaboration_mode="plan"',
          timeout,
        ]),
      );
      expect(restricted.env.OPENAI_API_KEY).toBeUndefined();
      expect(restricted.env.CODEX_API_KEY).toBeUndefined();
      const { env } = await invoke(
        provider,
        promptContext({
          ...backend,
          inherit_process_env: true,
          cli_env: { CODEX_HOME: '/cli/home' },
        }),
      );
      expect(env).toMatchObject({ PROMPTFOO_TEST_EXISTING: 'present', CODEX_HOME: '/cli/home' });
      expect(env.OPENAI_API_KEY).toBeUndefined();
      expect(env.CODEX_API_KEY).toBeUndefined();
      const explicit = await invoke(
        provider,
        promptContext({ ...backend, apiKey: 'explicit-key' }),
      );
      expect(explicit.env).toMatchObject({
        OPENAI_API_KEY: 'explicit-key',
        CODEX_API_KEY: 'explicit-key',
      });
    });

    it.each([false, true])(
      'warns about omitted home and network-relevant SSH variables (network=%s)',
      async (network_access_enabled) => {
        mockProcessEnv({ CODEX_HOME: '/tmp/process-home', SSH_AUTH_SOCK: '/tmp/ssh-agent.sock' });
        const warn = vi.spyOn(logger, 'warn');
        const { env } = await invoke(
          createProvider({ network_access_enabled, web_search_mode: 'disabled' }),
        );
        expect(env.CODEX_HOME).toBeUndefined();
        expect(env.SSH_AUTH_SOCK).toBeUndefined();
        const message = expect.stringContaining('inherit_process_env');
        expect(warn).toHaveBeenCalledWith(message, {
          envKeys: expect.arrayContaining(['CODEX_HOME']),
        });
        const ssh = { envKeys: expect.arrayContaining(['SSH_AUTH_SOCK']) };
        if (network_access_enabled) {
          expect(warn).toHaveBeenCalledWith(message, ssh);
        } else {
          expect(warn).not.toHaveBeenCalledWith(message, ssh);
        }
      },
    );
  });

  describe('deep tracing', () => {
    const traceId = '0af7651916cd43dd8448eb211c80319c';
    const spanId = 'b7ad6b7169203331';
    const traceparent = '00-' + traceId + '-' + spanId + '-01';
    const resourceAttributes =
      'promptfoo.trace_id=' + traceId + ',promptfoo.parent_span_id=' + spanId;

    it('replaces stale resource attributes and selects the default receiver', async () => {
      const provider = createProvider({
        deep_tracing: true,
        cli_env: {
          OTEL_RESOURCE_ATTRIBUTES:
            'deployment.environment=test,promptfoo.trace_id=stale,promptfoo.parent_span_id=stale',
        },
      });
      const options = await invoke(provider, { ...promptContext(), traceparent });
      expect(options.env).toMatchObject({
        TRACEPARENT: traceparent,
        OTEL_RESOURCE_ATTRIBUTES: 'deployment.environment=test,' + resourceAttributes,
      });
      expect(effectiveConfig(options.args)).toEqual(
        expect.arrayContaining([
          'otel.trace_exporter.otlp-http.endpoint="http://127.0.0.1:4318/v1/traces"',
          'otel.trace_exporter.otlp-http.protocol="json"',
        ]),
      );
    });

    it.each([
      ['json', 'http/json', 'json'],
      ['protobuf', 'http/protobuf', 'binary'],
    ] as const)(
      'routes native spans to the active %s receiver',
      async (format, protocol, exporterProtocol) => {
        const { env, args } = await cliState.withRequestTracingConfig(
          {
            enabled: true,
            otlp: {
              http: { enabled: true, host: '127.0.0.2', port: 14318, acceptFormats: [format] },
            },
          },
          () => invoke(createProvider({ deep_tracing: true })),
        );
        expect(env).toMatchObject({
          OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.2:14318',
          OTEL_EXPORTER_OTLP_PROTOCOL: protocol,
        });
        expect(effectiveConfig(args)).toEqual(
          expect.arrayContaining([
            'otel.trace_exporter.otlp-http.endpoint="http://127.0.0.2:14318/v1/traces"',
            'otel.trace_exporter.otlp-http.protocol="' + exporterProtocol + '"',
          ]),
        );
      },
    );

    it.each([
      [traceparent, '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01'],
      ['00-00000000000000000000000000000000-b7ad6b7169203331-01', traceparent],
      ['00-0af7651916cd43dd8448eb211c80319c-0000000000000000-01', traceparent],
    ])(
      'selects the active traceparent if valid (%s), otherwise the evaluator trace',
      async (active, evaluator) => {
        vi.spyOn(genaiTracer, 'getTraceparent').mockReturnValue(active);
        const { env } = await invoke(createProvider({ deep_tracing: true }), {
          ...promptContext(),
          traceparent: evaluator,
        });
        expect(env).toMatchObject({
          TRACEPARENT: traceparent,
          OTEL_RESOURCE_ATTRIBUTES: resourceAttributes,
        });
      },
    );
  });

  describe('custom CLI compatibility', () => {
    it('sends credentials and trace identity only to the custom turn after its version probe', async () => {
      const traceparent = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';
      const provider = createProvider({
        codex_path_override: '/custom/path/to/codex',
        cli_env: { LD_LIBRARY_PATH: '/custom/lib' },
        apiKey: 'test-api-key',
        deep_tracing: true,
      });
      const turn = await invoke(provider, { ...promptContext(), traceparent });
      expect(mockCompatibilityPreflight).toHaveBeenCalledWith({
        sdkEntryPoint: expect.stringMatching(/@openai[/\\]codex-sdk/),
        codexPathOverride: '/custom/path/to/codex',
        env: expect.any(Object),
        signal: expect.any(AbortSignal),
      });
      const preflightEnv = mockCompatibilityPreflight.mock.calls[0][0].env;
      expect(preflightEnv).not.toHaveProperty('CODEX_API_KEY');
      expect(preflightEnv).not.toHaveProperty('OPENAI_API_KEY');
      expect(preflightEnv).not.toHaveProperty('TRACEPARENT');
      expect(preflightEnv).not.toHaveProperty('OTEL_RESOURCE_ATTRIBUTES');
      expect(preflightEnv).toHaveProperty('LD_LIBRARY_PATH', '/custom/lib');
      expect(turn).toMatchObject({
        executable: '/custom/path/to/codex',
        env: { CODEX_API_KEY: 'test-api-key', TRACEPARENT: traceparent },
      });
    });

    it('should allow an explicit custom-binary version-check opt-out', async () => {
      const provider = createProvider({
        codex_path_override: '/custom/path/to/codex',
        skip_codex_version_check: true,
      });

      await provider.callApi('Test prompt');

      expect(mockCompatibilityPreflight).not.toHaveBeenCalled();
      expect(requests[0].executable).toBe('/custom/path/to/codex');
    });

    it('should not start compatibility preflight after aborting during SDK import', async () => {
      const sdkImport = createDeferred<{ Codex: typeof Codex }>();
      const mockImportModule = vi.spyOn(esm, 'importModule').mockReturnValueOnce(sdkImport.promise);
      const abortController = new AbortController();
      const provider = createProvider({ codex_path_override: '/custom/codex' });

      const resultPromise = provider.callApi('Test prompt', undefined, {
        abortSignal: abortController.signal,
      });
      await setImmediate();
      expect(mockImportModule).toHaveBeenCalledOnce();
      abortController.abort();
      sdkImport.resolve({ Codex });

      await expect(resultPromise).resolves.toEqual({ error: 'OpenAI Codex SDK call aborted' });
      expect(mockCompatibilityPreflight).not.toHaveBeenCalled();
      expect(requests).toHaveLength(0);
    });

    it('waits for owned preflight settlement during cleanup', async () => {
      const preflight = createDeferred<void>();
      const started = createDeferred<void>();
      let signal: AbortSignal | undefined;
      mockCompatibilityPreflight.mockImplementation((options) => {
        signal = options.signal;
        started.resolve();
        return preflight.promise;
      });
      const provider = createProvider({ codex_path_override: '/custom/codex' });
      const result = provider.callApi('Test prompt');
      await started.promise;
      expect(mockCompatibilityPreflight).toHaveBeenCalledOnce();
      let cleanupSettled = false;
      const cleanup = provider.cleanup().then(() => {
        cleanupSettled = true;
      });
      try {
        await setImmediate();
        expect(signal?.aborted).toBe(true);
        expect(cleanupSettled).toBe(false);
      } finally {
        preflight.resolve();
        await Promise.all([result, cleanup]);
      }
      expect(cleanupSettled).toBe(true);
      expect(requests).toHaveLength(0);
    });

    it('registers preflight ownership before starting the helper', async () => {
      const provider = createProvider({ codex_path_override: '/custom/codex' });
      let cleanup: Promise<void> | undefined;
      mockCompatibilityPreflight.mockImplementation(({ signal }) => {
        cleanup = provider.cleanup();
        expect(signal?.aborted).toBe(true);
        return Promise.reject(signal?.reason);
      });
      await expect(provider.callApi('Test prompt')).resolves.toEqual({
        error: 'OpenAI Codex SDK call aborted',
      });
      await cleanup;
      expect(requests).toHaveLength(0);
    });

    it('owns separate preflight cancellation for concurrent callers', async () => {
      const probes = [createDeferred<void>(), createDeferred<void>()];
      const started = [createDeferred<void>(), createDeferred<void>()];
      const signals: Array<AbortSignal | undefined> = [];
      mockCompatibilityPreflight.mockImplementation((options) => {
        const pending = probes[signals.length];
        started[signals.length].resolve();
        signals.push(options.signal);
        options.signal?.addEventListener(
          'abort',
          () => pending.reject(new DOMException('Probe aborted', 'AbortError')),
          { once: true },
        );
        return pending.promise;
      });
      const provider = createProvider({ codex_path_override: '/custom/codex' });
      const controller = new AbortController();
      const first = provider.callApi('First prompt', undefined, {
        abortSignal: controller.signal,
      });
      await started[0].promise;
      const second = provider.callApi('Second prompt');
      try {
        await started[1].promise;
        expect(mockCompatibilityPreflight).toHaveBeenCalledTimes(2);
        controller.abort();
        await expect(first).resolves.toEqual({ error: 'OpenAI Codex SDK call aborted' });
        expect(requests).toHaveLength(0);
        expect(signals[0]?.aborted).toBe(true);
        expect(signals[1]?.aborted).toBe(false);
        probes[1].resolve();
        await expect(second).resolves.toMatchObject({ output: 'Response' });
        expect(requests).toHaveLength(1);
      } finally {
        probes.forEach((probe) => probe.resolve());
        await Promise.allSettled([first, second]);
      }
    });

    it('should reject an incompatible SDK and CLI before starting a Codex turn', async () => {
      mockCompatibilityPreflight.mockRejectedValue(
        new compatibility.CodexCliCompatibilityError(
          '@openai/codex-sdk supports Codex CLI/event schema 0.130.0, but /custom/429/codex reports 0.429.0',
        ),
      );

      const provider = createProvider({ codex_path_override: '/custom/codex' });

      const result = await provider.callApi('Test prompt');

      expect(result.error).toContain(
        '@openai/codex-sdk supports Codex CLI/event schema 0.130.0, but /custom/429/codex reports 0.429.0',
      );
      expect(result.metadata?.rateLimitKind).toBeUndefined();
      expect(result.metadata?.http).toBeUndefined();
      expect(requests).toHaveLength(0);
    });
  });

  describe('billing', () => {
    const usage = { input_tokens: 2000, cached_input_tokens: 500, output_tokens: 1000 };
    const custom = { codex_path_override: '/custom/codex' };
    const bedrock = { model_provider: 'amazon-bedrock' };
    const bedrockViaCli = { cli_config: bedrock };

    // The installed SDK fills missing cache-write counts with zero in its JSONL reader.
    it.each([
      [undefined, undefined],
      [200, { reasoning: 200 }],
    ] as const)(
      'handles an SDK reporting %s reasoning tokens and no cache-write count',
      async (reasoning_output_tokens, details) => {
        async function* events() {
          yield {
            type: 'turn.completed' as const,
            usage: { ...usage, reasoning_output_tokens } as Usage,
          };
        }
        vi.spyOn(Thread.prototype, 'runStreamed').mockResolvedValue({ events: events() });
        const result = await createProvider({
          model: 'gpt-6-astra',
          enable_streaming: true,
        }).callApi('test');
        expect(result.tokenUsage?.total).toBe(3000);
        expect(result.tokenUsage?.completionDetails).toEqual(details);
        expect(result.cost).toBeUndefined();
      },
    );

    it('reports cache writes and reasoning tokens separately and prices Astra usage', async () => {
      reply.mockReturnValue(
        answer('ok', {
          ...usage,
          cache_write_input_tokens: 250,
          reasoning_output_tokens: 200,
        }),
      );
      const result = await createProvider({ model: 'gpt-6-astra' }).callApi('test');
      expect(result.tokenUsage).toEqual({
        prompt: 2000,
        cached: 500,
        completion: 1000,
        total: 3000,
        completionDetails: { cacheCreationInputTokens: 250, reasoning: 200 },
      });
      expect(result.cost).toBeCloseTo(0.066125, 10);
      expect(JSON.parse(result.raw as string)).toMatchObject({
        usage: { cache_write_input_tokens: 250 },
      });
    });

    it.each([
      ['gpt-5.1-codex-mini', {}, undefined, 0.0023875],
      ['gpt-5-codex-mini', {}, undefined, 0.002775],
      ['gpt-5.1-codex', {}, undefined, 0.0119375],
      ['gpt-5.2-codex', {}, undefined, 0.0167125],
      ['openai.gpt-5.4', bedrock, undefined, 0.0207625],
      ['openai.gpt-5.5', bedrockViaCli, undefined, 0.041525],
      ['openai.gpt-5.6-sol', bedrock, 250, 0.04186875],
      ['gpt-5.6-sol', custom, 250, 0.02645],
      ['gpt-5.6-sol', {}, undefined, 0.0262],
    ] as const)(
      'prices %s with %j and %s reported cache writes',
      async (model, config, cache_write_input_tokens, cost) => {
        reply.mockReturnValue(answer('ok', { ...usage, cache_write_input_tokens }));
        const result = await createProvider({ model, ...config }).callApi('test');
        expect(result.cost).toBeCloseTo(cost, 10);
        expect(flags(requests[0].args, '--model')).toEqual([model]);
      },
    );

    it.each([
      ['unknown-model', {}, usage],
      ['gpt-5.3-codex-spark', {}, usage],
      ['gpt-5.1-codex', {}, undefined],
      ['openai.gpt-5.6-sol', { ...bedrock, ...custom }, usage],
      ['openai.gpt-5.6-sol', { ...bedrockViaCli, ...custom }, usage],
      ['gpt-5.6-sol', custom, usage],
    ] as const)(
      'leaves cost unset without reliable pricing or usage for %s %j %j',
      async (model, config, tokens) => {
        reply.mockReturnValue(answer('ok', tokens));
        const result = await createProvider({ model, ...config }).callApi('test');
        expect(result.output).toBe('ok');
        expect(result.cost).toBeUndefined();
      },
    );
  });

  describe('streaming', () => {
    const throttle =
      'Rate limit reached for gpt-5.5 on tokens per min (TPM): Limit 36000000, Used 36000000';

    it.each([
      { label: 'a final agent message', finalText: 'Follow-up response' },
      { label: 'no final agent message', finalText: undefined },
    ])('matches buffered SDK results across turns with $label', async ({ finalText }) => {
      const firstUsage = {
        input_tokens: 100,
        cached_input_tokens: 25,
        cache_write_input_tokens: 10,
        output_tokens: 40,
        reasoning_output_tokens: 12,
      };
      const secondUsage = {
        input_tokens: 70,
        cached_input_tokens: 15,
        cache_write_input_tokens: 4,
        output_tokens: 20,
        reasoning_output_tokens: 8,
      };
      const firstMessage = { type: 'agent_message' as const, id: 'first', text: 'First response' };
      const followUp = command('follow-up', 'printf done', 'done');
      const finalMessage = {
        type: 'agent_message' as const,
        id: 'final',
        text: finalText ?? '',
      };
      const genericItems: ThreadItem[] = [
        { id: 'tool', type: 'tool_call', tool: 'read_file' },
        { id: 'supplied-output', type: 'function_call_output', name: 'result' },
        { id: 'hook', type: 'hook_prompt' },
        { id: 'subagent', type: 'sub_agent_activity', kind: 'completed' },
        {
          id: 'collaboration',
          type: 'collab_tool_call',
          tool: 'wait',
          sender_thread_id: 'parent',
          receiver_thread_ids: ['worker'],
          prompt: null,
          agents_states: { worker: { status: 'completed', message: 'Worker completed' } },
          status: 'completed',
        },
        {
          id: 'failed-collaboration',
          type: 'collab_tool_call',
          tool: 'wait',
          sender_thread_id: 'parent',
          receiver_thread_ids: ['failed-worker'],
          prompt: null,
          agents_states: { 'failed-worker': { status: 'errored', message: 'Worker failed' } },
          status: 'failed',
        },
      ];
      const items = [
        firstMessage,
        followUp,
        ...genericItems,
        ...(finalText === undefined ? [] : [finalMessage]),
      ];
      // The real SDK accumulates usage in its first event object, so each invocation gets
      // its own event payloads. Both paths still read the installed SDK's JSONL reader.
      reply.mockImplementation((): CliEvent[] => [
        { type: 'turn.started' },
        { type: 'item.completed', item: firstMessage },
        { type: 'turn.completed', usage: { ...firstUsage } },
        { type: 'turn.started' },
        { type: 'item.completed', item: followUp },
        ...genericItems.map((item) => ({ type: 'item.completed' as const, item })),
        ...(finalText === undefined
          ? []
          : [{ type: 'item.completed' as const, item: finalMessage }]),
        { type: 'turn.completed', usage: { ...secondUsage } },
      ]);
      const buffered = await createProvider({
        model: 'gpt-6-astra',
        enable_streaming: false,
      }).callApi('Test prompt');
      const spans = installTracerSpy();
      const streamed = await createProvider({
        model: 'gpt-6-astra',
        enable_streaming: true,
      }).callApi('Test prompt');
      const expectedUsage = {
        input_tokens: 170,
        cached_input_tokens: 40,
        cache_write_input_tokens: 14,
        output_tokens: 60,
        reasoning_output_tokens: 20,
      };
      for (const result of [buffered, streamed]) {
        expect(result.error).toBeUndefined();
        expect(result.output).toBe(finalText ?? '');
        expect(result.tokenUsage).toEqual({
          prompt: 170,
          cached: 40,
          completion: 60,
          total: 230,
          completionDetails: { cacheCreationInputTokens: 14, reasoning: 20 },
        });
        expect(JSON.parse(result.raw as string)).toMatchObject({
          finalResponse: finalText ?? '',
          usage: expectedUsage,
        });
        expect(JSON.parse(result.raw as string).items).toEqual(items);
      }
      expect(buffered.cost).toBeGreaterThan(0);
      expect(streamed.cost).toBe(buffered.cost);
      for (const item of genericItems) {
        expect(spans.find((span) => span.attributes['codex.item.id'] === item.id)).toMatchObject({
          ended: true,
          attributes: { 'codex.item.type': item.type, 'gen_ai.turn.index': 2 },
          status: {
            code:
              item.type === 'collab_tool_call' && item.status === 'failed'
                ? SpanStatusCode.ERROR
                : SpanStatusCode.OK,
          },
        });
      }
      expect(spans.filter((span) => span.name.startsWith('gen_ai.turn '))).toMatchObject([
        {
          ended: true,
          attributes: {
            'gen_ai.turn.index': 1,
            'gen_ai.usage.input_tokens': 100,
            'gen_ai.usage.output_tokens': 40,
            'gen_ai.usage.cache_read.input_tokens': 25,
            'gen_ai.usage.cache_creation.input_tokens': 10,
            'gen_ai.usage.reasoning.output_tokens': 12,
          },
        },
        {
          ended: true,
          attributes: {
            'gen_ai.turn.index': 2,
            'gen_ai.usage.input_tokens': 70,
            'gen_ai.usage.output_tokens': 20,
            'gen_ai.usage.cache_read.input_tokens': 15,
            'gen_ai.usage.cache_creation.input_tokens': 4,
            'gen_ai.usage.reasoning.output_tokens': 8,
          },
        },
      ]);
    });

    it.each([
      { label: 'absent from both turns', first: {}, second: {}, details: undefined },
      {
        label: 'reported only in the first turn',
        first: { cache_write_input_tokens: 10, reasoning_output_tokens: 12 },
        second: {},
        details: { cacheCreationInputTokens: 10, reasoning: 12 },
      },
      {
        label: 'reported only in the second turn',
        first: {},
        second: { cache_write_input_tokens: 4, reasoning_output_tokens: 8 },
        details: { cacheCreationInputTokens: 4, reasoning: 8 },
      },
    ])('preserves optional usage fields $label', async ({ first, second, details }) => {
      // Older supported SDKs can omit these fields; bypass only the installed reader's
      // cache-write normalization, as the existing single-turn compatibility test does.
      async function* events() {
        yield { type: 'turn.started' as const };
        yield {
          type: 'turn.completed' as const,
          usage: {
            input_tokens: 100,
            cached_input_tokens: 25,
            output_tokens: 40,
            ...first,
          } as Usage,
        };
        yield { type: 'turn.started' as const };
        yield {
          type: 'turn.completed' as const,
          usage: {
            input_tokens: 70,
            cached_input_tokens: 15,
            output_tokens: 20,
            ...second,
          } as Usage,
        };
      }
      vi.spyOn(Thread.prototype, 'runStreamed').mockResolvedValue({ events: events() });
      const result = await createProvider({ enable_streaming: true }).callApi('Test prompt');
      expect(result.error).toBeUndefined();
      expect(result.tokenUsage).toEqual({
        prompt: 170,
        cached: 40,
        completion: 60,
        total: 230,
        ...(details === undefined ? {} : { completionDetails: details }),
      });
      expect(JSON.parse(result.raw as string).usage).toEqual({
        input_tokens: 170,
        cached_input_tokens: 40,
        output_tokens: 60,
        ...(details === undefined
          ? {}
          : {
              cache_write_input_tokens: details.cacheCreationInputTokens,
              reasoning_output_tokens: details.reasoning,
            }),
      });
    });

    it.each([undefined, 'Follow-up transport disconnected'])(
      'rejects an unfinished follow-up turn with error %s',
      async (message) => {
        const spans = installTracerSpy();
        const result = await runStream([
          { type: 'turn.started' },
          { type: 'error', message: 'Earlier recovered connection error' },
          { type: 'item.completed', item: { type: 'agent_message', id: 'first', text: 'Done' } },
          turnCompleted,
          { type: 'turn.started' },
          ...(message === undefined ? [] : [{ type: 'error' as const, message }]),
        ]);
        expect(result.error).toContain(
          message === undefined
            ? 'Codex stream ended before turn completion'
            : 'Codex stream ended after error: ' + message,
        );
        expect(result.error).not.toContain('Earlier recovered connection error');
        expect(result.output).toBeUndefined();
        expect(spans.find((span) => span.name === 'gen_ai.turn 2')).toMatchObject({
          ended: true,
          status: { code: SpanStatusCode.ERROR },
        });
      },
    );

    it('does not attach a recovered throttle to a failed follow-up turn', async () => {
      const result = await runStream([
        { type: 'turn.started' },
        { type: 'error', message: throttle },
        turnCompleted,
        { type: 'turn.started' },
        { type: 'turn.failed', error: { message: 'Follow-up model failed' } },
      ]);
      expect(result.error).toContain('Codex turn failed: Follow-up model failed');
      expect(result.error).not.toContain(throttle);
      expect(result.metadata?.rateLimitKind).toBeUndefined();
      expect(result.metadata?.http).toBeUndefined();
    });

    it('reports the last assistant message and usage after a recoverable error', async () => {
      const result = await runStream([
        { type: 'error', message: 'Reconnecting... 2/5 (' + throttle + ')' },
        { type: 'item.completed', item: { type: 'agent_message', id: '1', text: 'Progress' } },
        { type: 'item.completed', item: { type: 'agent_message', id: '2', text: 'Recovered' } },
        {
          type: 'turn.completed',
          usage: {
            input_tokens: 100,
            output_tokens: 40,
            cached_input_tokens: 25,
            reasoning_output_tokens: 12,
          },
        },
      ]);
      expect(result.error).toBeUndefined();
      expect(result.output).toBe('Recovered');
      expect(result.tokenUsage).toEqual({
        prompt: 100,
        completion: 40,
        total: 140,
        cached: 25,
        completionDetails: { cacheCreationInputTokens: 0, reasoning: 12 },
      });
    });

    it('stops consuming a stream when the caller aborts after partial output', async () => {
      const controller = new AbortController();
      async function* events(): AsyncGenerator<CliEvent> {
        yield { type: 'item.completed', item: { type: 'agent_message', id: '1', text: 'Partial' } };
        await setImmediate();
        controller.abort();
        yield turnCompleted;
      }
      reply.mockReturnValue(events());
      const result = await createProvider({ enable_streaming: true }).callApi('test', undefined, {
        abortSignal: controller.signal,
      });
      expect(requests[0].signal).toBe(controller.signal);
      expect(result).toEqual({ error: 'OpenAI Codex SDK call aborted' });
    });

    it('forwards the reset hint from a failed streamed turn', async () => {
      const result = await runStream([
        { type: 'turn.failed', error: { message: throttle + '. Please try again in 250ms.' } },
      ]);
      expect(result.metadata).toEqual({
        rateLimitKind: 'rate_limit',
        http: {
          status: 429,
          statusText: 'Too Many Requests',
          headers: { 'retry-after-ms': '250' },
        },
      });
    });

    it.each([
      ['insufficient_quota: credit_balance_exhausted', 'credit_balance_exhausted'],
      ['rate_limit_exceeded: billing_not_active', 'billing_not_active'],
      ['insufficient_quota: no credits remaining', 'credit_balance_exhausted'],
      [
        'stream disconnected before completion: api_key_spend_limit_exceeded',
        'billing_hard_limit_reached',
      ],
      ['project_spend_limit_exceeded', 'billing_hard_limit_reached'],
      ['organization_spend_limit_exceeded', 'billing_hard_limit_reached'],
      ['Your API key has reached its spend limit.', 'billing_hard_limit_reached'],
      ['Your API project has reached its spend limit.', 'billing_hard_limit_reached'],
      ['Your API organization has reached its spend limit.', 'billing_hard_limit_reached'],
    ])('keeps mixed billing messages non-retryable: %s', async (message, code) => {
      const result = await runStream([
        { type: 'error', message: 'rate_limit_exceeded: Please try again in 250ms.' },
        { type: 'turn.failed', error: { message } },
      ]);
      expect(result.metadata?.rateLimitKind).toBe('quota');
      expect(result.metadata?.http?.headers).toEqual({});
      expect(result.error).toContain(message);
      expect(result.error).toContain('(code: ' + code + ')');
      expect(result.error).toContain('Retries will not help');
    });

    it('retains a transient error when the stream ends during reconnect', async () => {
      const result = await runStream([
        { type: 'error', message: 'Reconnecting... 5/5 (' + throttle + ')' },
      ]);
      expect(result.error).toContain('Rate limit exceeded: HTTP 429 Too Many Requests');
      expect(result.metadata?.http?.headers).toEqual({ 'retry-after-ms': '60000' });
    });

    it('preserves the earlier throttle and the terminal error when reconnect fails', async () => {
      const message = 'Turn terminated after reconnect attempts';
      const result = await runStream([
        { type: 'error', message: throttle },
        { type: 'turn.failed', error: { message } },
      ]);
      expect(result.error).toContain('Rate limit exceeded: HTTP 429 Too Many Requests');
      expect(result.error).toContain(message);
      expect(result.metadata?.http?.headers).toEqual({ 'retry-after-ms': '60000' });
    });
  });

  describe('streamed spans', () => {
    it.each([
      { label: 'warning', fields: { severity: 'warning' as const }, status: SpanStatusCode.OK },
      { label: 'ordinary error', fields: {}, status: SpanStatusCode.ERROR },
      {
        label: 'warning with failed status',
        fields: { severity: 'warning' as const, status: 'failed' },
        status: SpanStatusCode.ERROR,
      },
      {
        label: 'warning with a separate error',
        fields: { severity: 'warning' as const, error: { message: 'Nested failure' } },
        status: SpanStatusCode.ERROR,
      },
    ])(
      'traces $label diagnostics without hiding independent failures',
      async ({ fields, status }) => {
        const spans = installTracerSpy();
        const email = ['user', 'example.com'].join('@');
        const item = {
          id: 'diagnostic',
          type: 'error' as const,
          message: 'Diagnostic for ' + email,
          ...fields,
        };
        const result = await runStream([
          { type: 'turn.started' },
          { type: 'item.completed', item },
          { type: 'item.completed', item: { id: 'final', type: 'agent_message', text: 'Done' } },
          turnCompleted,
        ]);
        expect(result.error).toBeUndefined();
        expect(result.output).toBe('Done');
        expect(JSON.parse(result.raw as string).items[0]).toEqual(item);
        expect(
          spans.find((span) => span.attributes['codex.item.id'] === 'diagnostic'),
        ).toMatchObject({
          ended: true,
          status: { code: status },
          attributes: { 'codex.error': 'Diagnostic for [REDACTED]' },
        });
      },
    );

    it('attributes items and usage to one turn when the stream omits turn.started', async () => {
      const spans = installTracerSpy();
      const item = command('ls', 'ls');
      const result = await runStream([
        { type: 'item.started', item },
        { type: 'item.completed', item },
        {
          type: 'turn.completed',
          usage: {
            input_tokens: 100,
            output_tokens: 40,
            cached_input_tokens: 25,
            cache_write_input_tokens: 10,
            reasoning_output_tokens: 12,
          },
        },
      ]);
      expect(result.error).toBeUndefined();
      expect(spans.filter((s) => s.name.startsWith('gen_ai.turn '))).toMatchObject([
        {
          ended: true,
          attributes: {
            'gen_ai.turn.index': 1,
            'gen_ai.usage.input_tokens': 100,
            'gen_ai.usage.output_tokens': 40,
            'gen_ai.usage.cache_read.input_tokens': 25,
            'gen_ai.usage.cache_creation.input_tokens': 10,
            'gen_ai.usage.reasoning.output_tokens': 12,
          },
        },
      ]);
      expect(spans.filter((s) => s.attributes['codex.item.id'] === 'ls')).toMatchObject([
        {
          ended: true,
          attributes: { 'gen_ai.turn.index': 1 },
        },
      ]);
    });

    it.each([
      [
        { type: 'turn.failed', error: { message: 'Model overloaded' } },
        'Codex turn failed: Model overloaded',
        'Model overloaded',
      ],
      [
        { type: 'error', message: 'Stream transport failed' },
        'Codex stream ended after error: Stream transport failed',
        'Stream transport failed',
      ],
    ] as const)('reports %j and closes its turn span with ERROR', async (event, error, message) => {
      const spans = installTracerSpy();
      const result = await runStream([event]);
      expect(result.error).toContain(error);
      expect(spans.find((s) => s.name === 'gen_ai.turn 1')).toMatchObject({
        ended: true,
        status: { code: SpanStatusCode.ERROR, message: expect.stringContaining(message) },
      });
    });

    it('closes dangling item and turn spans with ERROR and preserves the last update', async () => {
      const spans = installTracerSpy();
      const item = {
        id: 'ls',
        type: 'command_execution',
        status: 'in_progress',
        command: 'ls',
        aggregated_output: '',
      } as const;
      const result = await runStream([
        { type: 'turn.started' },
        { type: 'item.started', item },
        { type: 'item.updated', item: { ...item, aggregated_output: 'partial listing' } },
      ]);
      expect(result.error).toContain('Codex stream ended before turn completion');
      const closed = {
        ended: true,
        status: {
          code: SpanStatusCode.ERROR,
          message: expect.stringContaining('not properly closed'),
        },
      };
      expect(spans.find((s) => s.name === 'gen_ai.turn 1')).toMatchObject(closed);
      expect(spans.find((s) => s.attributes['codex.item.id'] === 'ls')).toMatchObject({
        ...closed,
        attributes: { 'codex.output': 'partial listing' },
      });
    });

    it('redacts MCP arguments and errors, including updated inputs at completion', async () => {
      const spans = installTracerSpy();
      const email = ['user', 'example.com'].join('@');
      const args = {
        query: 'quantum computing',
        limit: 3,
        email,
        apiKey: 'test-secret',
        headers: { Authorization: 'test-secret' },
      };
      const start = {
        id: 'search',
        type: 'mcp_tool_call',
        status: 'in_progress',
        server: 'inventory',
        tool: 'search_inventory',
        arguments: args,
      } as const;
      const legacy = { ...start, arguments: undefined, input: args };
      const completed = {
        ...legacy,
        status: 'completed',
        input: '{"password":"secret","query":"quantum computing"}',
      } as const;
      const plain = { ...completed, id: 'plain', input: email, error: null };
      const fallback = { ...legacy, id: 'fallback', input: email };
      const result = await runStream([
        { type: 'item.started', item: start },
        { type: 'item.completed', item: { ...start, arguments: undefined, status: 'completed' } },
        { type: 'item.started', item: { ...legacy, id: 'legacy' } },
        { type: 'item.completed', item: { ...completed, id: 'legacy' } },
        { type: 'item.started', item: { ...start, id: 'plain' } },
        // @ts-expect-error The CLI serializes a missing error as null, outside the SDK type.
        { type: 'item.completed', item: plain },
        { type: 'item.started', item: fallback },
        {
          type: 'item.completed',
          item: {
            ...start,
            id: 'fallback',
            status: 'failed',
            arguments: undefined,
            error: { message: 'Mcp error: -32603: Cannot search ' + email },
          },
        },
        turnCompleted,
      ]);
      expect(result.error).toBeUndefined();
      const tools = spans.filter((s) => s.attributes['codex.item.type'] === 'mcp_tool_call');
      expect(tools[2].status.code).toBe(SpanStatusCode.OK);
      expect(tools[3].status.code).toBe(SpanStatusCode.ERROR);
      expect(tools.map((s) => s.attributes)).toMatchObject([
        {
          'codex.status': 'completed',
          'codex.mcp.server': 'inventory',
          'codex.mcp.tool': 'search_inventory',
          'gen_ai.operation.name': 'execute_tool',
          'gen_ai.tool.name': 'search_inventory',
          'codex.mcp.input':
            '{"query":"quantum computing","limit":3,"email":"[REDACTED]","apiKey":"[REDACTED]","headers":{"Authorization":"[REDACTED]"}}',
        },
        { 'codex.mcp.input': '{"password":"[REDACTED]","query":"quantum computing"}' },
        { 'codex.mcp.input': '[REDACTED]' },
        {
          'codex.mcp.input': '[REDACTED]',
          'codex.error': 'Mcp error: -32603: Cannot search [REDACTED]',
        },
      ]);
    });

    it('redacts sensitive command, output, message and reasoning text from item spans', async () => {
      const spans = installTracerSpy();
      const email = ['user', 'example.com'].join('@');
      const key = ['sk', 'x'.repeat(32)].join('-');
      const bearer = ['Bearer', 'token'.repeat(12)].join(' ');
      const cmd =
        'curl -H "Authorization: ' + bearer + '" https://example.test?api_key=' + key + ' ' + email;
      const result = await runStream([
        {
          type: 'item.completed',
          item: command('cmd', cmd, 'token=' + key + '\nowner=' + email + '\n'),
        },
        {
          type: 'item.completed',
          item: {
            type: 'agent_message',
            id: 'message',
            text: 'Send results to ' + email + ' with api_key=' + key,
          },
        },
        {
          type: 'item.completed',
          item: {
            type: 'reasoning',
            id: 'reason',
            text: 'I should not expose ' + email + ' or token=' + key,
          },
        },
        turnCompleted,
      ]);
      expect(result.error).toBeUndefined();
      const attrs = spans.filter((s) => s.attributes['codex.item.id']).map((s) => s.attributes);
      expect(attrs).toMatchObject([
        {
          'codex.command':
            'curl -H "Authorization: [REDACTED]" https://example.test?api_key=[REDACTED] [REDACTED]',
          'codex.status': 'completed',
          'codex.exit_code': 0,
          'codex.output': 'token=[REDACTED]\nowner=[REDACTED]\n',
        },
        { 'codex.message': 'Send results to [REDACTED] with api_key=[REDACTED]' },
        { 'codex.reasoning': 'I should not expose [REDACTED] or token=[REDACTED]' },
      ]);
      for (const value of [email, key, bearer]) {
        expect(JSON.stringify(attrs)).not.toContain(value);
      }
    });

    it('tags only successful skill reads in the configured home and repo', async () => {
      const spans = installTracerSpy();
      const home = '/tmp/promptfoo-codex-home/skills/token-skill/SKILL.md';
      const repo = '.agents/skills/repo-skill/SKILL.md';
      const failed = command('failed', 'cat ' + repo, 'cat: command not found', 127);
      const result = await runStream(
        [
          { type: 'item.completed', item: command('success', 'cat ' + home + ' && cat ' + repo) },
          {
            type: 'item.started',
            item: { ...failed, status: 'in_progress', exit_code: undefined, aggregated_output: '' },
          },
          { type: 'item.completed', item: failed },
          {
            type: 'item.completed',
            item: command('unrelated', 'cat /tmp/unrelated/skills/foreign/SKILL.md'),
          },
          turnCompleted,
        ],
        { cli_env: { CODEX_HOME: '/tmp/promptfoo-codex-home' } },
      );
      expect(result.error).toBeUndefined();
      const attrs = spans.filter((s) => s.attributes['codex.item.id']).map((s) => s.attributes);
      expect(attrs).toMatchObject([
        {
          'codex.item.id': 'success',
          'promptfoo.skill.count': 2,
          'promptfoo.skill.names': 'token-skill,repo-skill',
          'promptfoo.skill.paths': home + ',' + repo,
        },
        {
          'codex.item.id': 'failed',
          'codex.status': 'failed',
          'codex.exit_code': 127,
          'codex.output': 'cat: command not found',
        },
        { 'codex.item.id': 'unrelated' },
      ]);
      for (const item of attrs.slice(1)) {
        expect(Object.keys(item).some((key) => key.startsWith('promptfoo.skill.'))).toBe(false);
      }
    });
  });

  describe('cleanup', () => {
    it.each([
      [undefined, true],
      [undefined, false],
      ['explicit-thread', true],
      ['explicit-thread', false],
    ] as const)(
      'interrupts queued turns during cleanup (thread_id=%s, finishCleanupFirst=%s)',
      async (thread_id, finishCleanupFirst) => {
        const gate = holdReply();
        const destruction = holdCodexDestruction();
        const provider = createProvider({ persist_threads: true, thread_id });
        const turn = () => provider.callApi('Shared prompt');
        const first = turn();
        await gate.started;
        const queued = turn();
        await setImmediate();
        expect(requests).toHaveLength(1);
        const cleanup = provider.cleanup();
        if (finishCleanupFirst) {
          destruction.resolve();
          await cleanup;
        }
        gate.resolve();
        await expect(first).resolves.toMatchObject({ sessionId: thread_id ?? 'thread-1' });
        const result = await queued;
        destruction.resolve();
        await cleanup;
        expect(providerRegistry.has(provider)).toBe(false);
        expect(result.error).toContain('interrupted by cleanup');
        expect(requests).toHaveLength(1);
        await expect(turn()).resolves.toMatchObject({ sessionId: thread_id ?? 'thread-2' });
        expect(providerRegistry.has(provider)).toBe(true);
      },
    );

    it('re-registers after repeated cleanup and releases sessions on shutdown', async () => {
      const provider = createProvider({ persist_threads: true });
      expect(providerRegistry.has(provider)).toBe(true);
      await provider.cleanup();
      await provider.cleanup();
      expect(providerRegistry.has(provider)).toBe(false);
      for (const sessionId of ['thread-1', 'thread-2']) {
        await expect(provider.callApi('same prompt')).resolves.toMatchObject({ sessionId });
        expect(providerRegistry.has(provider)).toBe(true);
        await provider.shutdown();
        expect(providerRegistry.has(provider)).toBe(false);
      }
    });

    it.each([false, true])(
      'interrupts a pending SDK import before probing or constructing a client (deep_tracing=%s)',
      async (deep_tracing) => {
        const module = createDeferred<{ Codex: typeof Codex }>();
        const mockImportModule = vi.spyOn(esm, 'importModule').mockReturnValueOnce(module.promise);
        const config = deep_tracing ? { deep_tracing } : { codex_path_override: '/custom/codex' };
        const provider = createProvider(config);
        const pending = provider.callApi('Pending call');
        await setImmediate();
        expect(mockImportModule).toHaveBeenCalledOnce();
        await provider.cleanup();
        module.resolve({ Codex });
        expect((await pending).error).toContain('interrupted by cleanup');
        expect(mockCompatibilityPreflight).not.toHaveBeenCalled();
        expect(requests).toHaveLength(0);
        expect(providerRegistry.has(provider)).toBe(false);
        await expect(provider.callApi('Fresh call')).resolves.toMatchObject({ output: 'Response' });
        expect(requests).toHaveLength(1);
        expect(providerRegistry.has(provider)).toBe(true);
      },
    );

    it.each(['cleanup', 'shutdown', 'shutdownAll'] as const)(
      'preserves fresh instances acquired during %s',
      async (method) => {
        const { destroy, resolve } = holdCodexDestruction();
        const provider = createProvider({ persist_threads: true });
        await invoke(provider);
        const cleanup =
          method === 'shutdownAll' ? providerRegistry.shutdownAll() : provider[method]();
        const context =
          method === 'cleanup'
            ? undefined
            : promptContext({ base_url: 'https://proxy.example.test' });
        const turn = () => provider.callApi('Test prompt', context);
        try {
          expect(destroy).toHaveBeenCalledOnce();
          expect(providerRegistry.has(provider)).toBe(false);
          await expect(turn()).resolves.toMatchObject({ sessionId: 'thread-2' });
        } finally {
          resolve();
          await cleanup;
        }
        expect(destroy).toHaveBeenCalledOnce();
        expect(providerRegistry.has(provider)).toBe(true);
        await expect(turn()).resolves.toMatchObject({ sessionId: 'thread-2' });
        await providerRegistry.shutdownAll();
        expect(destroy).toHaveBeenCalledTimes(2);
        expect(destroy.mock.contexts[1]).not.toBe(destroy.mock.contexts[0]);
        expect(providerRegistry.has(provider)).toBe(false);
      },
    );
  });
});
