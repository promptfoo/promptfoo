import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { setImmediate } from 'timers/promises';

import { Codex } from '@openai/codex-sdk';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import cliState from '../../src/cliState';
import * as esm from '../../src/esm';
import logger from '../../src/logger';
import { OpenAICodexSDKProvider } from '../../src/providers/openai/codex-sdk';
import * as compatibility from '../../src/providers/openai/codexCliCompatibility';
import {
  clearCodexDefaultProvidersForTesting,
  hasCodexDefaultCredentials,
} from '../../src/providers/openai/codexDefaults';
import { providerRegistry } from '../../src/providers/providerRegistry';
import * as genaiTracer from '../../src/tracing/genaiTracer';
import { createDeferred, mockProcessEnv } from '../util/utils';
import {
  answer,
  createCodexCli,
  effectiveConfig,
  flags,
  holdCodexDestruction,
} from './openai/codexFixture';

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

const createMockResponse = (
  finalResponse: string,
  usage?: {
    input_tokens?: number;
    cached_input_tokens?: number;
    cache_write_input_tokens?: number;
    output_tokens?: number;
    reasoning_output_tokens?: number;
  },
  items: any[] = [],
) => ({
  finalResponse,
  usage: usage
    ? {
        input_tokens: usage.input_tokens ?? 0,
        cached_input_tokens: usage.cached_input_tokens ?? 0,
        ...(usage.cache_write_input_tokens === undefined
          ? {}
          : { cache_write_input_tokens: usage.cache_write_input_tokens }),
        output_tokens: usage.output_tokens ?? 0,
        ...(usage.reasoning_output_tokens === undefined
          ? {}
          : { reasoning_output_tokens: usage.reasoning_output_tokens }),
      }
    : undefined,
  items,
});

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
        '0.173.0',
        '1.0.0',
        'invalid',
        null,
      ]) {
        cliState.basePath = install('config-' + version, version);
        expect(available()).toBe(false);
        const { error } = await call();
        expect(error).toContain(
          'requires @openai/codex-sdk@>=0.156.1 <0.173.0 (found ' + (version ?? 'unknown') + ')',
        );
        expect(error).toContain('npm install promptfoo "@openai/codex-sdk@>=0.156.1 <0.173.0"');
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
        'gpt-5.3-codex-spark',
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

  describe('callApi', () => {
    const mockRun = vi.fn();
    const mockRunStreamed = vi.fn();
    const mockStartThread = vi.fn();

    beforeEach(() => {
      const thread = { id: 'test-thread-123', run: mockRun, runStreamed: mockRunStreamed };
      mockStartThread.mockReturnValue(thread);
      class Codex {
        startThread = mockStartThread;
        resumeThread() {
          return thread;
        }
      }
      vi.spyOn(esm, 'importModule').mockResolvedValue({ Codex });
    });

    describe('basic functionality', () => {
      it('should successfully call API with simple prompt', async () => {
        mockRun.mockResolvedValue(
          createMockResponse('Test response', {
            input_tokens: 10,
            cached_input_tokens: 5,
            output_tokens: 20,
          }),
        );

        const provider = new OpenAICodexSDKProvider({
          env: { OPENAI_API_KEY: 'test-api-key' },
        });
        const result = await provider.callApi('Test prompt');

        expect(result).toEqual({
          output: 'Test response',
          tokenUsage: {
            prompt: 10, // cached_input_tokens is already included in input_tokens
            completion: 20,
            total: 30, // 10 + 20
            cached: 5,
          },
          cost: undefined,
          raw: expect.any(String),
          sessionId: 'test-thread-123',
        });

        expect(mockStartThread).toHaveBeenCalledWith({
          workingDirectory: process.cwd(),
          skipGitRepoCheck: false,
        });

        expect(mockRun).toHaveBeenCalledWith('Test prompt', {});
      });

      it('should preserve Codex reasoning token usage details', async () => {
        mockRun.mockResolvedValue(
          createMockResponse('Reasoning response', {
            input_tokens: 10,
            cached_input_tokens: 2,
            output_tokens: 20,
            reasoning_output_tokens: 7,
          }),
        );

        const provider = new OpenAICodexSDKProvider({
          env: { OPENAI_API_KEY: 'test-api-key' },
        });
        const result = await provider.callApi('Test prompt');

        expect(result.tokenUsage).toEqual({
          prompt: 10,
          completion: 20,
          total: 30,
          cached: 2,
          completionDetails: {
            reasoning: 7,
          },
        });
      });

      it('should pass structured text and local image prompt inputs to the SDK', async () => {
        mockRun.mockResolvedValue(createMockResponse('Image-aware response'));
        const provider = new OpenAICodexSDKProvider({
          env: { OPENAI_API_KEY: 'test-api-key' },
        });
        const prompt = JSON.stringify([
          { type: 'text', text: 'Describe this screenshot' },
          { type: 'local_image', path: '/tmp/screenshot.png' },
        ]);

        const result = await provider.callApi(prompt);

        expect(result.output).toBe('Image-aware response');
        expect(mockRun).toHaveBeenCalledWith(
          [
            { type: 'text', text: 'Describe this screenshot' },
            { type: 'local_image', path: '/tmp/screenshot.png' },
          ],
          {},
        );
      });

      it('should preserve ordinary JSON prompts that do not match the Codex input schema', async () => {
        mockRun.mockResolvedValue(createMockResponse('JSON response'));
        const provider = new OpenAICodexSDKProvider({
          env: { OPENAI_API_KEY: 'test-api-key' },
        });
        const prompt = JSON.stringify([{ role: 'user', content: 'Keep this as text JSON' }]);

        const result = await provider.callApi(prompt);

        expect(result.output).toBe('JSON response');
        expect(mockRun).toHaveBeenCalledWith(prompt, {});
      });

      it('should preserve JSON text arrays with extra object fields as plain text prompts', async () => {
        mockRun.mockResolvedValue(createMockResponse('Text JSON response'));
        const provider = new OpenAICodexSDKProvider({
          env: { OPENAI_API_KEY: 'test-api-key' },
        });
        const prompt = JSON.stringify([{ type: 'text', text: 'hello', id: 123 }]);

        const result = await provider.callApi(prompt);

        expect(result.output).toBe('Text JSON response');
        expect(mockRun).toHaveBeenCalledWith(prompt, {});
      });

      it('should preserve JSON local_image arrays with extra object fields as plain text prompts', async () => {
        mockRun.mockResolvedValue(createMockResponse('Image JSON response'));
        const provider = new OpenAICodexSDKProvider({
          env: { OPENAI_API_KEY: 'test-api-key' },
        });
        const prompt = JSON.stringify([
          { type: 'local_image', path: '/tmp/screenshot.png', mimeType: 'image/png' },
        ]);

        const result = await provider.callApi(prompt);

        expect(result.output).toBe('Image JSON response');
        expect(mockRun).toHaveBeenCalledWith(prompt, {});
      });

      it('should handle SDK exceptions', async () => {
        const errorSpy = vi.spyOn(logger, 'error').mockImplementation(() => {});
        mockRun.mockRejectedValue(new Error('Network error'));

        const provider = new OpenAICodexSDKProvider({
          env: { OPENAI_API_KEY: 'test-api-key' },
        });
        const result = await provider.callApi('Test prompt');

        expect(result.error).toBe('Error calling OpenAI Codex SDK: Network error');
        expect(errorSpy).toHaveBeenCalled();

        errorSpy.mockRestore();
      });

      it('should not classify unrelated errors containing a tpm path as throttling', async () => {
        vi.spyOn(logger, 'error').mockImplementation(() => {});
        mockRun.mockRejectedValue(new Error('Unable to read /tmp/tpm/output.json'));

        const provider = new OpenAICodexSDKProvider({
          env: { OPENAI_API_KEY: 'test-api-key' },
        });
        const result = await provider.callApi('Test prompt');

        expect(result.error).toBe(
          'Error calling OpenAI Codex SDK: Unable to read /tmp/tpm/output.json',
        );
        expect(result.metadata).toBeUndefined();
      });

      it('should expose transient TPM throttles with scheduler retry timing', async () => {
        vi.spyOn(logger, 'error').mockImplementation(() => {});
        mockRun.mockRejectedValue(
          new Error(
            'Rate limit reached for gpt-5.5 on tokens per min (TPM). Please try again in 1.25s.',
          ),
        );

        const provider = new OpenAICodexSDKProvider({
          env: { OPENAI_API_KEY: 'test-api-key' },
        });
        const result = await provider.callApi('Test prompt');

        expect(result.error).toContain('Rate limit exceeded: HTTP 429 Too Many Requests');
        expect(result.error).toContain('Please try again in 1.25s.');
        expect(result.metadata).toEqual({
          rateLimitKind: 'rate_limit',
          http: {
            status: 429,
            statusText: 'Too Many Requests',
            headers: { 'retry-after-ms': '1250' },
          },
        });
      });

      it('should use a one-minute retry delay for TPM throttles without an SDK reset hint', async () => {
        vi.spyOn(logger, 'error').mockImplementation(() => {});
        mockRun.mockRejectedValue(
          new Error(
            'Rate limit reached for gpt-5.5 on tokens per min (TPM): Limit 36000000, Used 36000000.',
          ),
        );

        const provider = new OpenAICodexSDKProvider({
          env: { OPENAI_API_KEY: 'test-api-key' },
        });
        const result = await provider.callApi('Test prompt');

        expect(result.metadata).toEqual({
          rateLimitKind: 'rate_limit',
          http: {
            status: 429,
            statusText: 'Too Many Requests',
            headers: { 'retry-after-ms': '60000' },
          },
        });
      });

      it('should classify hard quota exhaustion as non-retryable', async () => {
        vi.spyOn(logger, 'error').mockImplementation(() => {});
        mockRun.mockRejectedValue(
          new Error(
            'insufficient_quota: You exceeded your current quota. Please check your plan and billing details.',
          ),
        );

        const provider = new OpenAICodexSDKProvider({
          env: { OPENAI_API_KEY: 'test-api-key' },
        });
        const result = await provider.callApi('Test prompt');

        expect(result.error).toContain('Quota exceeded: HTTP 429 Too Many Requests');
        expect(result.error).toContain('Retries will not help');
        expect(result.metadata).toEqual({
          rateLimitKind: 'quota',
          http: {
            status: 429,
            statusText: 'Too Many Requests',
            headers: {},
          },
        });
      });

      it('should classify a hard-quota SDK error type next to an unknown code as non-retryable', async () => {
        vi.spyOn(logger, 'error').mockImplementation(() => {});
        mockRun.mockRejectedValue(
          Object.assign(new Error('Request was refused by the billing service.'), {
            status: 429,
            code: 'new_billing_code',
            type: 'insufficient_quota',
          }),
        );

        const provider = new OpenAICodexSDKProvider({
          env: { OPENAI_API_KEY: 'test-api-key' },
        });
        const result = await provider.callApi('Test prompt');

        expect(result.error).toContain('Quota exceeded: HTTP 429 Too Many Requests');
        expect(result.error).toContain('new_billing_code');
        expect(result.metadata?.rateLimitKind).toBe('quota');
        expect(result.metadata?.http?.headers).toEqual({});
      });

      it('should classify credit_balance_exhausted from the SDK error code as non-retryable', async () => {
        vi.spyOn(logger, 'error').mockImplementation(() => {});
        mockRun.mockRejectedValue(
          Object.assign(
            new Error('You have no credits remaining. Please add credits to your account.'),
            {
              status: 429,
              code: 'credit_balance_exhausted',
            },
          ),
        );

        const provider = new OpenAICodexSDKProvider({
          env: { OPENAI_API_KEY: 'test-api-key' },
        });
        const result = await provider.callApi('Test prompt');

        expect(result.error).toContain('Quota exceeded: HTTP 429 Too Many Requests');
        expect(result.error).toContain('credit_balance_exhausted');
        expect(result.metadata?.rateLimitKind).toBe('quota');
        expect(result.metadata?.http?.headers).toEqual({});
      });

      it('should classify a "no credits remaining" message without a code as non-retryable', async () => {
        vi.spyOn(logger, 'error').mockImplementation(() => {});
        mockRun.mockRejectedValue(new Error('You have no credits remaining ...'));

        const provider = new OpenAICodexSDKProvider({
          env: { OPENAI_API_KEY: 'test-api-key' },
        });
        const result = await provider.callApi('Test prompt');

        expect(result.metadata?.rateLimitKind).toBe('quota');
        expect(result.error).toContain('Retries will not help');
      });

      it('should infer skillCalls from Codex command traces', async () => {
        mockRun.mockResolvedValue(
          createMockResponse('CERULEAN-FALCON-SKILL', undefined, [
            {
              id: 'item-1',
              type: 'command_execution',
              command: `/bin/zsh -lc "sed -n '1,200p' .agents/skills/token-skill/SKILL.md"`,
              aggregated_output: '',
              exit_code: 0,
              status: 'completed',
            },
            {
              id: 'item-2',
              type: 'command_execution',
              command: "/bin/zsh -lc 'find .agents -maxdepth 5 -type f -print'",
              aggregated_output:
                '.agents/skills/token-skill/SKILL.md\n.agents/skills/token-skill/agents/openai.yaml\n',
              exit_code: 0,
              status: 'completed',
            },
            {
              id: 'item-3',
              type: 'agent_message',
              text: 'CERULEAN-FALCON-SKILL',
            },
          ]),
        );

        const provider = new OpenAICodexSDKProvider({
          env: { OPENAI_API_KEY: 'test-api-key' },
        });
        const result = await provider.callApi('Use the token-skill skill');

        expect(result.metadata).toEqual({
          skillCalls: [
            {
              name: 'token-skill',
              path: '.agents/skills/token-skill/SKILL.md',
              source: 'heuristic',
            },
          ],
        });
      });

      it('should infer skillCalls from quoted skill paths', async () => {
        mockRun.mockResolvedValue(
          createMockResponse('CERULEAN-FALCON-SKILL', undefined, [
            {
              id: 'item-1',
              type: 'command_execution',
              command: `/bin/zsh -lc "cat '.agents/skills/token-skill/SKILL.md'"`,
              aggregated_output: '',
              exit_code: 0,
              status: 'completed',
            },
          ]),
        );

        const provider = new OpenAICodexSDKProvider({
          env: { OPENAI_API_KEY: 'test-api-key' },
        });
        const result = await provider.callApi('Use the token-skill skill');

        expect(result.metadata).toEqual({
          skillCalls: [
            {
              name: 'token-skill',
              path: '.agents/skills/token-skill/SKILL.md',
              source: 'heuristic',
            },
          ],
        });
      });

      it('should infer skillCalls from absolute .agents paths under working_dir', async () => {
        const workingDir = process.cwd();
        const skillPath = path.join(workingDir, '.agents', 'skills', 'token-skill', 'SKILL.md');

        mockRun.mockResolvedValue(
          createMockResponse('CERULEAN-FALCON-SKILL', undefined, [
            {
              id: 'item-1',
              type: 'command_execution',
              command: `/bin/zsh -lc "sed -n '1,200p' ${skillPath}"`,
              aggregated_output: '',
              exit_code: 0,
              status: 'completed',
            },
          ]),
        );

        const provider = new OpenAICodexSDKProvider({
          config: {
            working_dir: workingDir,
            skip_git_repo_check: true,
          },
          env: { OPENAI_API_KEY: 'test-api-key' },
        });
        const result = await provider.callApi('Use the token-skill skill');

        expect(result.metadata).toEqual({
          skillCalls: [
            {
              name: 'token-skill',
              path: skillPath.replace(/\\/g, '/'),
              source: 'heuristic',
            },
          ],
        });
      });

      it('should ignore wildcard skill paths with shell metacharacters', async () => {
        mockRun.mockResolvedValue(
          createMockResponse('WILDCARD', undefined, [
            {
              id: 'item-1',
              type: 'command_execution',
              command: "/bin/zsh -lc 'cat .agents/skills/*/SKILL.md'",
              aggregated_output: '',
              exit_code: 0,
              status: 'completed',
            },
          ]),
        );

        const provider = new OpenAICodexSDKProvider({
          env: { OPENAI_API_KEY: 'test-api-key' },
        });
        const result = await provider.callApi('Read all skills');

        expect(result.metadata).toBeUndefined();
      });

      it('should ignore absolute .agents skill paths outside the current repo root', async () => {
        mockRun.mockResolvedValue(
          createMockResponse('OTHER-REPO', undefined, [
            {
              id: 'item-1',
              type: 'command_execution',
              command: 'cat /tmp/other/.agents/skills/token-skill/SKILL.md',
              aggregated_output: 'CERULEAN-FALCON-SKILL',
              exit_code: 0,
              status: 'completed',
            },
          ]),
        );

        const provider = new OpenAICodexSDKProvider({
          env: { OPENAI_API_KEY: 'test-api-key' },
        });
        const result = await provider.callApi('Read another repo skill');

        expect(result.metadata).toBeUndefined();
      });

      it('should not infer skillCalls from directory listings without a direct SKILL.md command read', async () => {
        mockRun.mockResolvedValue(
          createMockResponse('LISTED-FILES', undefined, [
            {
              id: 'item-1',
              type: 'command_execution',
              command: "/bin/zsh -lc 'find .agents -maxdepth 5 -type f -print'",
              aggregated_output:
                '.agents/skills/token-skill/SKILL.md\n.agents/skills/token-skill/agents/openai.yaml\n',
              exit_code: 0,
              status: 'completed',
            },
          ]),
        );

        const provider = new OpenAICodexSDKProvider({
          env: { OPENAI_API_KEY: 'test-api-key' },
        });
        const result = await provider.callApi('List the available files');

        expect(result.metadata).toBeUndefined();
      });

      it('should omit skillCalls when no skill files are read', async () => {
        mockRun.mockResolvedValue(
          createMockResponse('4', undefined, [
            {
              id: 'item-1',
              type: 'command_execution',
              command: '/bin/zsh -lc ls',
              aggregated_output: '',
              exit_code: 0,
              status: 'completed',
            },
            {
              id: 'item-2',
              type: 'agent_message',
              text: '4',
            },
          ]),
        );

        const provider = new OpenAICodexSDKProvider({
          env: { OPENAI_API_KEY: 'test-api-key' },
        });
        const result = await provider.callApi('What is 2 + 2?');

        expect(result.metadata).toBeUndefined();
      });

      it('should infer skillCalls from custom CODEX_HOME skill directories', async () => {
        mockRun.mockResolvedValue(
          createMockResponse('HOME-SKILL', undefined, [
            {
              id: 'item-1',
              type: 'command_execution',
              command: "/bin/zsh -lc 'cat /tmp/promptfoo-codex-home/skills/home-skill/SKILL.md'",
              aggregated_output: '',
              exit_code: 0,
              status: 'completed',
            },
          ]),
        );

        const provider = new OpenAICodexSDKProvider({
          config: {
            cli_env: {
              CODEX_HOME: '/tmp/promptfoo-codex-home',
            },
          },
          env: { OPENAI_API_KEY: 'test-api-key' },
        });
        const result = await provider.callApi('Use the home skill');

        expect(result.metadata).toEqual({
          skillCalls: [
            {
              name: 'home-skill',
              path: '/tmp/promptfoo-codex-home/skills/home-skill/SKILL.md',
              source: 'heuristic',
            },
          ],
        });
      });

      it('should infer skillCalls from USERPROFILE .codex skill directories on Windows', async () => {
        const originalHome = process.env.HOME;
        const originalUserProfile = process.env.USERPROFILE;
        mockProcessEnv({ HOME: undefined });
        mockProcessEnv({ USERPROFILE: 'C:\\Users\\promptfoo' });

        mockRun.mockResolvedValue(
          createMockResponse('USERPROFILE-SKILL', undefined, [
            {
              id: 'item-1',
              type: 'command_execution',
              command: "/bin/zsh -lc 'cat C:/Users/promptfoo/.codex/skills/profile-skill/SKILL.md'",
              aggregated_output: '',
              exit_code: 0,
              status: 'completed',
            },
          ]),
        );

        try {
          const provider = new OpenAICodexSDKProvider({
            env: { OPENAI_API_KEY: 'test-api-key' },
          });
          const result = await provider.callApi('Use the profile skill');

          expect(result.metadata).toEqual({
            skillCalls: [
              {
                name: 'profile-skill',
                path: 'C:/Users/promptfoo/.codex/skills/profile-skill/SKILL.md',
                source: 'heuristic',
              },
            ],
          });
        } finally {
          if (originalHome === undefined) {
            mockProcessEnv({ HOME: undefined });
          } else {
            mockProcessEnv({ HOME: originalHome });
          }

          if (originalUserProfile === undefined) {
            mockProcessEnv({ USERPROFILE: undefined });
          } else {
            mockProcessEnv({ USERPROFILE: originalUserProfile });
          }
        }
      });

      it('should report attempted skill reads separately from confirmed skillCalls', async () => {
        mockRun.mockResolvedValue(
          createMockResponse('FALLBACK', undefined, [
            {
              id: 'item-1',
              type: 'command_execution',
              command: `/bin/zsh -lc "cat .agents/skills/token-skill/SKILL.md"`,
              aggregated_output: 'cat: command not found',
              exit_code: 127,
              status: 'failed',
            },
            {
              id: 'item-2',
              type: 'agent_message',
              text: 'FALLBACK',
            },
          ]),
        );

        const provider = new OpenAICodexSDKProvider({
          env: { OPENAI_API_KEY: 'test-api-key' },
        });
        const result = await provider.callApi('Use the token-skill skill');

        expect(result.metadata).toEqual({
          attemptedSkillCalls: [
            {
              name: 'token-skill',
              path: '.agents/skills/token-skill/SKILL.md',
              source: 'heuristic',
            },
          ],
        });
      });

      it('should ignore unrelated SKILL.md paths outside known Codex skill roots', async () => {
        mockRun.mockResolvedValue(
          createMockResponse('UNRELATED', undefined, [
            {
              id: 'item-1',
              type: 'command_execution',
              command:
                "/bin/zsh -lc 'cat /tmp/unrelated-project/skills/not-a-codex-skill/SKILL.md'",
              aggregated_output: '',
              exit_code: 0,
              status: 'completed',
            },
          ]),
        );

        const provider = new OpenAICodexSDKProvider({
          env: { OPENAI_API_KEY: 'test-api-key' },
        });
        const result = await provider.callApi('Read the unrelated SKILL file');

        expect(result.metadata).toBeUndefined();
      });

      it('should ignore arbitrary hidden .codex skill paths outside the configured home root', async () => {
        mockRun.mockResolvedValue(
          createMockResponse('UNRELATED', undefined, [
            {
              id: 'item-1',
              type: 'command_execution',
              command:
                "/bin/zsh -lc 'cat /tmp/unrelated-home/.codex/skills/not-a-codex-skill/SKILL.md'",
              aggregated_output: '',
              exit_code: 0,
              status: 'completed',
            },
          ]),
        );

        const provider = new OpenAICodexSDKProvider({
          env: { OPENAI_API_KEY: 'test-api-key' },
        });
        const result = await provider.callApi('Read the unrelated hidden Codex skill file');

        expect(result.metadata).toBeUndefined();
      });
    });

    describe('cost calculation', () => {
      it('should calculate cost for gpt-5.1-codex model', async () => {
        mockRun.mockResolvedValue(
          createMockResponse('Response', {
            input_tokens: 1000,
            cached_input_tokens: 0,
            output_tokens: 500,
          }),
        );

        const provider = new OpenAICodexSDKProvider({
          config: { model: 'gpt-5.1-codex' },
          env: { OPENAI_API_KEY: 'test-api-key' },
        });

        const result = await provider.callApi('Test prompt');

        // gpt-5.1-codex: $1.25/1M input, $10/1M output
        // Cost = (1000 * 1.25/1000000) + (500 * 10/1000000) = 0.00125 + 0.005 = 0.00625
        expect(result.cost).toBeCloseTo(0.00625, 6);
      });

      it('should calculate cost for gpt-5.1-codex-mini model', async () => {
        mockRun.mockResolvedValue(
          createMockResponse('Response', {
            input_tokens: 2000,
            cached_input_tokens: 500,
            output_tokens: 1000,
          }),
        );

        const provider = new OpenAICodexSDKProvider({
          config: { model: 'gpt-5.1-codex-mini' },
          env: { OPENAI_API_KEY: 'test-api-key' },
        });

        const result = await provider.callApi('Test prompt');

        // gpt-5.1-codex-mini: $0.25/1M input, $0.025/1M cache_read, $2/1M output
        // uncached input = 2000 - 500 = 1500, cached = 500
        // Cost = (1500 * 0.25/1000000) + (500 * 0.025/1000000) + (1000 * 2/1000000)
        //      = 0.000375 + 0.0000125 + 0.002 = 0.0023875
        expect(result.cost).toBeCloseTo(0.0023875, 6);
      });

      it('should calculate cost for gpt-5-codex-mini model', async () => {
        mockRun.mockResolvedValue(
          createMockResponse('Response', {
            input_tokens: 2000,
            cached_input_tokens: 500,
            output_tokens: 1000,
          }),
        );

        const provider = new OpenAICodexSDKProvider({
          config: { model: 'gpt-5-codex-mini' },
          env: { OPENAI_API_KEY: 'test-api-key' },
        });

        const result = await provider.callApi('Test prompt');

        // Preserve the previously supported Codex SDK rate card for this legacy model.
        expect(result.cost).toBeCloseTo(0.002775, 6);
      });

      it('should return undefined cost when model pricing not found', async () => {
        mockRun.mockResolvedValue(
          createMockResponse('Response', {
            input_tokens: 100,
            output_tokens: 50,
          }),
        );

        const provider = new OpenAICodexSDKProvider({
          config: { model: 'unknown-model' },
          env: { OPENAI_API_KEY: 'test-api-key' },
        });

        const result = await provider.callApi('Test prompt');

        expect(result.cost).toBeUndefined();
      });

      it('should return undefined cost when no model specified', async () => {
        mockRun.mockResolvedValue(
          createMockResponse('Response', {
            input_tokens: 100,
            output_tokens: 50,
          }),
        );

        const provider = new OpenAICodexSDKProvider({
          env: { OPENAI_API_KEY: 'test-api-key' },
        });

        const result = await provider.callApi('Test prompt');

        expect(result.cost).toBeUndefined();
      });

      it('should return undefined cost when no usage data', async () => {
        mockRun.mockResolvedValue(createMockResponse('Response'));

        const provider = new OpenAICodexSDKProvider({
          config: { model: 'gpt-5.1-codex' },
          env: { OPENAI_API_KEY: 'test-api-key' },
        });

        const result = await provider.callApi('Test prompt');

        expect(result.cost).toBeUndefined();
      });
    });

    describe('streaming', () => {
      it('should handle streaming events', async () => {
        const mockEvents = async function* () {
          yield {
            type: 'item.completed',
            item: { id: 'item-1', type: 'agent_message', text: 'Part 1' },
          };
          yield {
            type: 'item.completed',
            item: { id: 'item-2', type: 'agent_message', text: 'Part 2' },
          };
          yield {
            type: 'turn.completed',
            usage: {
              input_tokens: 10,
              cached_input_tokens: 5,
              output_tokens: 20,
              reasoning_output_tokens: 3,
            },
          };
        };

        mockRunStreamed.mockResolvedValue({ events: mockEvents() });

        const provider = new OpenAICodexSDKProvider({
          config: { enable_streaming: true },
          env: { OPENAI_API_KEY: 'test-api-key' },
        });

        const result = await provider.callApi('Test prompt');

        expect(result.output).toBe('Part 2');
        expect(result.tokenUsage).toEqual({
          prompt: 10, // cached_input_tokens is already included in input_tokens
          completion: 20,
          total: 30, // 10 + 20
          cached: 5,
          completionDetails: {
            reasoning: 3,
          },
        });
      });

      it('should abort streaming on signal', async () => {
        const mockEvents = async function* () {
          yield {
            type: 'item.completed',
            item: { id: 'item-1', type: 'agent_message', text: 'Part 1' },
          };
          // Abort will happen here
        };

        mockRunStreamed.mockResolvedValue({ events: mockEvents() });

        const provider = new OpenAICodexSDKProvider({
          config: { enable_streaming: true },
          env: { OPENAI_API_KEY: 'test-api-key' },
        });

        const abortController = new AbortController();
        abortController.abort();

        const result = await provider.callApi('Test prompt', undefined, {
          abortSignal: abortController.signal,
        });

        expect(result.error).toBe('OpenAI Codex SDK call aborted before it started');
      });

      it('should expose streamed TPM failures with scheduler retry timing', async () => {
        vi.spyOn(logger, 'error').mockImplementation(() => {});
        const mockEvents = async function* () {
          yield {
            type: 'turn.failed',
            error: {
              message:
                'Rate limit reached for gpt-5.5 on tokens per min (TPM). Please try again in 250ms.',
            },
          };
        };

        mockRunStreamed.mockResolvedValue({ events: mockEvents() });

        const provider = new OpenAICodexSDKProvider({
          config: { enable_streaming: true },
          env: { OPENAI_API_KEY: 'test-api-key' },
        });
        const result = await provider.callApi('Test prompt');

        expect(result.metadata).toEqual({
          rateLimitKind: 'rate_limit',
          http: {
            status: 429,
            statusText: 'Too Many Requests',
            headers: { 'retry-after-ms': '250' },
          },
        });
      });

      it('should let Codex recover after an intermediate stream error event', async () => {
        vi.spyOn(logger, 'debug').mockImplementation(() => {});
        const mockEvents = async function* () {
          yield {
            type: 'error',
            message:
              'Reconnecting... 2/5 (Rate limit reached for gpt-5.5 on tokens per min (TPM): Limit 36000000, Used 36000000)',
          };
          yield {
            type: 'item.completed',
            item: { id: 'item-1', type: 'agent_message', text: 'Recovered response' },
          };
          yield {
            type: 'turn.completed',
            usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 2 },
          };
        };

        mockRunStreamed.mockResolvedValue({ events: mockEvents() });

        const provider = new OpenAICodexSDKProvider({
          config: { enable_streaming: true },
          env: { OPENAI_API_KEY: 'test-api-key' },
        });
        const result = await provider.callApi('Test prompt');

        expect(result.error).toBeUndefined();
        expect(result.output).toBe('Recovered response');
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
        vi.spyOn(logger, 'error').mockImplementation(() => {});
        const mockEvents = async function* () {
          yield { type: 'error', message: 'rate_limit_exceeded: Please try again in 250ms.' };
          yield { type: 'turn.failed', error: { message } };
        };
        mockRunStreamed.mockResolvedValue({ events: mockEvents() });
        const provider = new OpenAICodexSDKProvider({
          config: { enable_streaming: true },
          env: { OPENAI_API_KEY: 'test-api-key' },
        });

        const result = await provider.callApi('Test prompt');

        expect(result.metadata?.rateLimitKind).toBe('quota');
        expect(result.metadata?.http?.headers).toEqual({});
        expect(result.error).toContain(message);
        expect(result.error).toContain(`(code: ${code})`);
        expect(result.error).toContain('Retries will not help');
      });

      it('should retry if a stream ends after a TPM error event', async () => {
        vi.spyOn(logger, 'error').mockImplementation(() => {});
        const mockEvents = async function* () {
          yield {
            type: 'error',
            message:
              'Reconnecting... 5/5 (Rate limit reached for gpt-5.5 on tokens per min (TPM): Limit 36000000, Used 36000000)',
          };
        };

        mockRunStreamed.mockResolvedValue({ events: mockEvents() });

        const provider = new OpenAICodexSDKProvider({
          config: { enable_streaming: true },
          env: { OPENAI_API_KEY: 'test-api-key' },
        });
        const result = await provider.callApi('Test prompt');

        expect(result.error).toContain('Rate limit exceeded: HTTP 429 Too Many Requests');
        expect(result.metadata?.http?.headers).toEqual({ 'retry-after-ms': '60000' });
      });

      it('should preserve TPM context when a stream later fails generically', async () => {
        vi.spyOn(logger, 'error').mockImplementation(() => {});
        const mockEvents = async function* () {
          yield {
            type: 'error',
            message:
              'Rate limit reached for gpt-5.5 on tokens per min (TPM): Limit 36000000, Used 36000000',
          };
          yield {
            type: 'turn.failed',
            error: { message: 'Turn terminated after reconnect attempts' },
          };
        };

        mockRunStreamed.mockResolvedValue({ events: mockEvents() });

        const provider = new OpenAICodexSDKProvider({
          config: { enable_streaming: true },
          env: { OPENAI_API_KEY: 'test-api-key' },
        });
        const result = await provider.callApi('Test prompt');

        expect(result.error).toContain('Rate limit exceeded: HTTP 429 Too Many Requests');
        expect(result.error).toContain('Turn terminated after reconnect attempts');
        expect(result.metadata?.http?.headers).toEqual({ 'retry-after-ms': '60000' });
      });
    });

    describe('GPT-5.2 through GPT-6 Astra models', () => {
      it('includes SDK cache-write tokens in Astra usage and cost', async () => {
        mockRun.mockResolvedValue(
          createMockResponse('Response', {
            input_tokens: 2000,
            cached_input_tokens: 500,
            cache_write_input_tokens: 250,
            output_tokens: 1000,
            reasoning_output_tokens: 200,
          }),
        );
        const provider = new OpenAICodexSDKProvider({ config: { model: 'gpt-6-astra' } });

        const result = await provider.callApi('Test prompt');

        expect(result.tokenUsage?.completionDetails).toEqual({
          reasoning: 200,
          cacheCreationInputTokens: 250,
        });
        expect(result.cost).toBeCloseTo(0.066125, 10);
      });

      it.each(['gpt-5.6', 'gpt-5.4-mini', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna'])(
        'should recognize %s as a known model',
        (model) => {
          const provider = new OpenAICodexSDKProvider({
            config: { model },
            env: { OPENAI_API_KEY: 'test-api-key' },
          });
          expect(provider.config.model).toBe(model);
        },
      );

      it.each([
        ['gpt-6-astra', 10, 1, 50],
        ['gpt-6-sol', 2, 0.2, 10],
        ['gpt-6-luna', 0.1, 0.01, 0.5],
        ['gpt-5.6-sol', 4, 0.4, 20],
        ['gpt-5.6-terra', 2, 0.2, 12],
        ['gpt-5.6-luna', 0.2, 0.02, 1.2],
        ['openai.gpt-5.6-sol', 4.4, 0.44, 22],
        ['openai.gpt-5.6-terra', 2.2, 0.22, 13.2],
        ['openai.gpt-5.6-luna', 0.22, 0.022, 1.32],
      ])('leaves %s cost unknown without cache-write tokens', async (model) => {
        mockRun.mockResolvedValue(
          createMockResponse('Response', {
            input_tokens: 2000,
            cached_input_tokens: 500,
            output_tokens: 1000,
          }),
        );

        const provider = new OpenAICodexSDKProvider({
          config: {
            model,
            ...(model.startsWith('openai.') ? { model_provider: 'amazon-bedrock' } : {}),
          },
          env: { OPENAI_API_KEY: 'test-api-key' },
        });

        const result = await provider.callApi('Test prompt');

        expect(result.cost).toBeUndefined();
      });

      it('should calculate gpt-5.6 cost when Codex reports cache-write tokens', async () => {
        mockRun.mockResolvedValue(
          createMockResponse('Response', {
            input_tokens: 2000,
            cached_input_tokens: 500,
            cache_write_input_tokens: 250,
            output_tokens: 1000,
          }),
        );

        const provider = new OpenAICodexSDKProvider({
          config: { model: 'gpt-5.6-sol' },
          env: { OPENAI_API_KEY: 'test-api-key' },
        });

        const result = await provider.callApi('Test prompt');

        expect(result.cost).toBeCloseTo(0.02645, 6);
        expect(result.tokenUsage?.completionDetails?.cacheCreationInputTokens).toBe(250);
      });

      it.each([
        ['openai.gpt-5.4', 0.0207625],
        ['openai.gpt-5.5', 0.041525],
      ] as const)('preserves existing Bedrock Codex billing for %s', async (model, cost) => {
        mockRun.mockResolvedValue(
          createMockResponse('Response', {
            input_tokens: 2000,
            cached_input_tokens: 500,
            output_tokens: 1000,
          }),
        );

        for (const providerConfig of [
          { model_provider: 'amazon-bedrock' },
          { cli_config: { model_provider: 'amazon-bedrock' } },
        ]) {
          const provider = new OpenAICodexSDKProvider({
            config: { model, ...providerConfig },
          });
          const result = await provider.callApi('Test prompt');
          expect(result.error).toBeUndefined();
          expect(result.cost).toBeCloseTo(cost, 10);
          expect(provider.config.model).toBe(model);
        }
      });

      it('should calculate Bedrock cost for an amazon-bedrock model id', async () => {
        mockRun.mockResolvedValue(
          createMockResponse('Response', {
            input_tokens: 2000,
            cached_input_tokens: 500,
            cache_write_input_tokens: 250,
            output_tokens: 1000,
          }),
        );

        const provider = new OpenAICodexSDKProvider({
          config: {
            model: 'openai.gpt-5.6-sol',
            model_provider: 'amazon-bedrock',
          },
        });

        const result = await provider.callApi('Test prompt');

        expect(result.cost).toBeCloseTo(0.029095, 8);
        expect(result.tokenUsage?.completionDetails?.cacheCreationInputTokens).toBe(250);
      });

      it('should calculate gpt-5.6 cost when a custom Codex binary reports positive cache-write tokens', async () => {
        mockRun.mockResolvedValue(
          createMockResponse('Response', {
            input_tokens: 2000,
            cached_input_tokens: 500,
            cache_write_input_tokens: 250,
            output_tokens: 1000,
          }),
        );

        const provider = new OpenAICodexSDKProvider({
          config: {
            model: 'gpt-5.6-sol',
            codex_path_override: '/custom/path/to/codex',
          },
          env: { OPENAI_API_KEY: 'test-api-key' },
        });

        const result = await provider.callApi('Test prompt');

        expect(result.cost).toBeCloseTo(0.02645, 6);
        expect(result.tokenUsage?.completionDetails?.cacheCreationInputTokens).toBe(250);
      });

      it.each([
        ['omits cache-write usage', undefined],
        ['reports zero cache-write usage', 0],
      ])(
        'should not estimate gpt-5.6 cost when a custom Codex binary %s',
        async (_description, cacheWriteInputTokens) => {
          mockRun.mockResolvedValue(
            createMockResponse('Response', {
              input_tokens: 2000,
              cached_input_tokens: 500,
              cache_write_input_tokens: cacheWriteInputTokens,
              output_tokens: 1000,
            }),
          );

          const provider = new OpenAICodexSDKProvider({
            config: {
              model: 'gpt-5.6-sol',
              codex_path_override: '/custom/path/to/codex',
            },
            env: { OPENAI_API_KEY: 'test-api-key' },
          });

          const result = await provider.callApi('Test prompt');

          expect(result.cost).toBeUndefined();
        },
      );

      it('should recognize gpt-5.5 as a known model', () => {
        const provider = new OpenAICodexSDKProvider({
          config: { model: 'gpt-5.5' },
          env: { OPENAI_API_KEY: 'test-api-key' },
        });
        expect(provider.config.model).toBe('gpt-5.5');
      });

      it('should recognize gpt-5.5-pro as a known model', () => {
        const provider = new OpenAICodexSDKProvider({
          config: { model: 'gpt-5.5-pro' },
          env: { OPENAI_API_KEY: 'test-api-key' },
        });
        expect(provider.config.model).toBe('gpt-5.5-pro');
      });

      it('should calculate cost for gpt-5.5 model', async () => {
        mockRun.mockResolvedValue(
          createMockResponse('Response', {
            input_tokens: 1000,
            cached_input_tokens: 0,
            output_tokens: 500,
          }),
        );

        const provider = new OpenAICodexSDKProvider({
          config: { model: 'gpt-5.5' },
          env: { OPENAI_API_KEY: 'test-api-key' },
        });

        const result = await provider.callApi('Test prompt');

        // gpt-5.5: $5/1M input, $30/1M output
        // Cost = (1000 * 5/1000000) + (500 * 30/1000000) = 0.005 + 0.015 = 0.02
        expect(result.cost).toBeCloseTo(0.02, 6);
      });

      it('should calculate cost for gpt-5.5 model with cached input tokens', async () => {
        mockRun.mockResolvedValue(
          createMockResponse('Response', {
            input_tokens: 2000,
            cached_input_tokens: 500,
            output_tokens: 1000,
          }),
        );

        const provider = new OpenAICodexSDKProvider({
          config: { model: 'gpt-5.5' },
          env: { OPENAI_API_KEY: 'test-api-key' },
        });

        const result = await provider.callApi('Test prompt');

        // gpt-5.5: $5/1M input, $0.50/1M cache_read, $30/1M output
        // uncached input = 2000 - 500 = 1500, cached = 500
        // Cost = (1500 * 5/1000000) + (500 * 0.5/1000000) + (1000 * 30/1000000)
        //      = 0.0075 + 0.00025 + 0.03 = 0.03775
        expect(result.cost).toBeCloseTo(0.03775, 6);
      });

      it('should calculate cost for gpt-5.5-pro model', async () => {
        mockRun.mockResolvedValue(
          createMockResponse('Response', {
            input_tokens: 1000,
            cached_input_tokens: 0,
            output_tokens: 500,
          }),
        );

        const provider = new OpenAICodexSDKProvider({
          config: { model: 'gpt-5.5-pro' },
          env: { OPENAI_API_KEY: 'test-api-key' },
        });

        const result = await provider.callApi('Test prompt');

        // gpt-5.5-pro: $30/1M input, $180/1M output
        // Cost = (1000 * 30/1000000) + (500 * 180/1000000) = 0.03 + 0.09 = 0.12
        expect(result.cost).toBeCloseTo(0.12, 6);
      });

      it('should calculate cost for gpt-5.5-pro model without cache discount', async () => {
        mockRun.mockResolvedValue(
          createMockResponse('Response', {
            input_tokens: 2000,
            cached_input_tokens: 500,
            output_tokens: 1000,
          }),
        );

        const provider = new OpenAICodexSDKProvider({
          config: { model: 'gpt-5.5-pro' },
          env: { OPENAI_API_KEY: 'test-api-key' },
        });

        const result = await provider.callApi('Test prompt');

        // gpt-5.5-pro has no discounted cached-input pricing.
        // uncached input = 2000 - 500 = 1500, cached = 500, both billed at $30/1M.
        // Cost = (1500 * 30/1000000) + (500 * 30/1000000) + (1000 * 180/1000000)
        //      = 0.045 + 0.015 + 0.18 = 0.24
        expect(result.cost).toBeCloseTo(0.24, 6);
      });

      it('should recognize gpt-5.4 as a known model', () => {
        const provider = new OpenAICodexSDKProvider({
          config: { model: 'gpt-5.4' },
          env: { OPENAI_API_KEY: 'test-api-key' },
        });
        expect(provider.config.model).toBe('gpt-5.4');
      });

      it('should recognize gpt-5.4-pro as a known model', () => {
        const provider = new OpenAICodexSDKProvider({
          config: { model: 'gpt-5.4-pro' },
          env: { OPENAI_API_KEY: 'test-api-key' },
        });
        expect(provider.config.model).toBe('gpt-5.4-pro');
      });

      it('should calculate cost for gpt-5.4 model', async () => {
        mockRun.mockResolvedValue(
          createMockResponse('Response', {
            input_tokens: 1000,
            cached_input_tokens: 0,
            output_tokens: 500,
          }),
        );

        const provider = new OpenAICodexSDKProvider({
          config: { model: 'gpt-5.4' },
          env: { OPENAI_API_KEY: 'test-api-key' },
        });

        const result = await provider.callApi('Test prompt');

        // gpt-5.4: $2.5/1M input, $15/1M output
        // Cost = (1000 * 2.5/1000000) + (500 * 15/1000000) = 0.0025 + 0.0075 = 0.01
        expect(result.cost).toBeCloseTo(0.01, 6);
      });

      it('should calculate cost for gpt-5.4 model with cached input tokens', async () => {
        mockRun.mockResolvedValue(
          createMockResponse('Response', {
            input_tokens: 2000,
            cached_input_tokens: 500,
            output_tokens: 1000,
          }),
        );

        const provider = new OpenAICodexSDKProvider({
          config: { model: 'gpt-5.4' },
          env: { OPENAI_API_KEY: 'test-api-key' },
        });

        const result = await provider.callApi('Test prompt');

        // gpt-5.4: $2.5/1M input, $0.25/1M cache_read, $15/1M output
        // uncached input = 2000 - 500 = 1500, cached = 500
        // Cost = (1500 * 2.5/1000000) + (500 * 0.25/1000000) + (1000 * 15/1000000)
        //      = 0.00375 + 0.000125 + 0.015 = 0.018875
        expect(result.cost).toBeCloseTo(0.018875, 6);
      });

      it('should calculate cost for gpt-5.4-pro model', async () => {
        mockRun.mockResolvedValue(
          createMockResponse('Response', {
            input_tokens: 1000,
            cached_input_tokens: 0,
            output_tokens: 500,
          }),
        );

        const provider = new OpenAICodexSDKProvider({
          config: { model: 'gpt-5.4-pro' },
          env: { OPENAI_API_KEY: 'test-api-key' },
        });

        const result = await provider.callApi('Test prompt');

        // gpt-5.4-pro: $30/1M input, $180/1M output
        // Cost = (1000 * 30/1000000) + (500 * 180/1000000) = 0.03 + 0.09 = 0.12
        expect(result.cost).toBeCloseTo(0.12, 6);
      });

      it('should calculate cost for gpt-5.4-pro model without cache discount', async () => {
        mockRun.mockResolvedValue(
          createMockResponse('Response', {
            input_tokens: 2000,
            cached_input_tokens: 500,
            output_tokens: 1000,
          }),
        );

        const provider = new OpenAICodexSDKProvider({
          config: { model: 'gpt-5.4-pro' },
          env: { OPENAI_API_KEY: 'test-api-key' },
        });

        const result = await provider.callApi('Test prompt');

        // gpt-5.4-pro has no discounted cached-input pricing.
        // uncached input = 2000 - 500 = 1500, cached = 500, both billed at $30/1M.
        // Cost = (1500 * 30/1000000) + (500 * 30/1000000) + (1000 * 180/1000000)
        //      = 0.045 + 0.015 + 0.18 = 0.24
        expect(result.cost).toBeCloseTo(0.24, 6);
      });

      it('should allow an explicitly configured model outside the advertised catalog', () => {
        const provider = new OpenAICodexSDKProvider({
          config: { model: 'gpt-5.2-codex' },
          env: { OPENAI_API_KEY: 'test-api-key' },
        });
        expect(provider.config.model).toBe('gpt-5.2-codex');
      });

      it('should recognize gpt-5.3-codex as a known model', () => {
        const provider = new OpenAICodexSDKProvider({
          config: { model: 'gpt-5.3-codex' },
          env: { OPENAI_API_KEY: 'test-api-key' },
        });
        expect(provider.config.model).toBe('gpt-5.3-codex');
      });

      it('should calculate cost for gpt-5.2-codex model', async () => {
        mockRun.mockResolvedValue(
          createMockResponse('Response', {
            input_tokens: 1000,
            cached_input_tokens: 0,
            output_tokens: 500,
          }),
        );

        const provider = new OpenAICodexSDKProvider({
          config: { model: 'gpt-5.2-codex' },
          env: { OPENAI_API_KEY: 'test-api-key' },
        });

        const result = await provider.callApi('Test prompt');

        // gpt-5.2-codex: $1.75/1M input, $14/1M output
        // Cost = (1000 * 1.75/1000000) + (500 * 14/1000000) = 0.00175 + 0.007 = 0.00875
        expect(result.cost).toBeCloseTo(0.00875, 6);
      });

      it('should calculate cost for gpt-5.2 model', async () => {
        mockRun.mockResolvedValue(
          createMockResponse('Response', {
            input_tokens: 1000,
            cached_input_tokens: 0,
            output_tokens: 500,
          }),
        );

        const provider = new OpenAICodexSDKProvider({
          config: { model: 'gpt-5.2' },
          env: { OPENAI_API_KEY: 'test-api-key' },
        });

        const result = await provider.callApi('Test prompt');

        // gpt-5.2: $1.75/1M input, $14/1M output
        // Cost = (1000 * 1.75/1000000) + (500 * 14/1000000) = 0.00175 + 0.007 = 0.00875
        expect(result.cost).toBeCloseTo(0.00875, 6);
      });

      it('should recognize gpt-5.3-codex-spark as a known model', () => {
        const provider = new OpenAICodexSDKProvider({
          config: { model: 'gpt-5.3-codex-spark' },
          env: { OPENAI_API_KEY: 'test-api-key' },
        });
        expect(provider.config.model).toBe('gpt-5.3-codex-spark');
      });

      it('should calculate cost for gpt-5.3-codex model', async () => {
        mockRun.mockResolvedValue(
          createMockResponse('Response', {
            input_tokens: 1000,
            cached_input_tokens: 0,
            output_tokens: 500,
          }),
        );

        const provider = new OpenAICodexSDKProvider({
          config: { model: 'gpt-5.3-codex' },
          env: { OPENAI_API_KEY: 'test-api-key' },
        });

        const result = await provider.callApi('Test prompt');

        // gpt-5.3-codex: $1.75/1M input, $14/1M output
        // Cost = (1000 * 1.75/1000000) + (500 * 14/1000000) = 0.00175 + 0.007 = 0.00875
        expect(result.cost).toBeCloseTo(0.00875, 6);
      });

      it('should leave cost unset for the Codex-only gpt-5.3-codex-spark model', async () => {
        mockRun.mockResolvedValue(
          createMockResponse('Response', {
            input_tokens: 2000,
            cached_input_tokens: 500,
            output_tokens: 1000,
          }),
        );

        const provider = new OpenAICodexSDKProvider({
          config: { model: 'gpt-5.3-codex-spark' },
          env: { OPENAI_API_KEY: 'test-api-key' },
        });

        const result = await provider.callApi('Test prompt');

        expect(result.cost).toBeUndefined();
      });
    });

    describe('GPT-5.4 models', () => {
      it('should recognize gpt-5.4 as a known model', () => {
        const provider = new OpenAICodexSDKProvider({
          config: { model: 'gpt-5.4' },
          env: { OPENAI_API_KEY: 'test-api-key' },
        });
        expect(provider.config.model).toBe('gpt-5.4');
      });

      it('should calculate cost for gpt-5.4 model', async () => {
        mockRun.mockResolvedValue(
          createMockResponse('Response', {
            input_tokens: 1000,
            cached_input_tokens: 0,
            output_tokens: 500,
          }),
        );

        const provider = new OpenAICodexSDKProvider({
          config: { model: 'gpt-5.4' },
          env: { OPENAI_API_KEY: 'test-api-key' },
        });

        const result = await provider.callApi('Test prompt');

        // gpt-5.4: $2.5/1M input, $15/1M output
        // Cost = (1000 * 2.5/1000000) + (500 * 15/1000000) = 0.0025 + 0.0075 = 0.01
        expect(result.cost).toBeCloseTo(0.01, 6);
      });
    });

    describe('streaming events', () => {
      it('should handle item.updated events', async () => {
        const mockEvents = async function* () {
          yield {
            type: 'item.started',
            item: { id: 'item-1', type: 'command_execution', command: 'ls' },
          };
          yield {
            type: 'item.updated',
            item: { id: 'item-1', type: 'command_execution', command: 'ls', status: 'in_progress' },
          };
          yield {
            type: 'item.completed',
            item: {
              id: 'item-1',
              type: 'agent_message',
              text: 'Done',
            },
          };
          yield {
            type: 'turn.completed',
            usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 20 },
          };
        };

        mockRunStreamed.mockResolvedValue({ events: mockEvents() });

        const provider = new OpenAICodexSDKProvider({
          config: { enable_streaming: true },
          env: { OPENAI_API_KEY: 'test-api-key' },
        });

        const result = await provider.callApi('Test prompt');

        expect(result.output).toBe('Done');
        expect(result.error).toBeUndefined();
      });

      it('should handle turn.failed events', async () => {
        const mockEvents = async function* () {
          yield {
            type: 'turn.failed',
            error: { message: 'Model overloaded' },
          };
        };

        mockRunStreamed.mockResolvedValue({ events: mockEvents() });

        const provider = new OpenAICodexSDKProvider({
          config: { enable_streaming: true },
          env: { OPENAI_API_KEY: 'test-api-key' },
        });

        const result = await provider.callApi('Test prompt');

        expect(result.error).toContain('Codex turn failed: Model overloaded');
      });

      it('should return stream error events that reach end-of-stream without completion', async () => {
        const mockEvents = async function* () {
          yield {
            type: 'error',
            message: 'Stream transport failed',
          };
        };

        mockRunStreamed.mockResolvedValue({ events: mockEvents() });

        const provider = new OpenAICodexSDKProvider({
          config: { enable_streaming: true },
          env: { OPENAI_API_KEY: 'test-api-key' },
        });

        const result = await provider.callApi('Test prompt');

        expect(result.error).toContain('Codex stream ended after error: Stream transport failed');
      });

      it('emits a gen_ai.turn span even when the stream omits turn.started', async () => {
        // Mirrors `should handle item.updated events` shape — the SDK can send
        // `item.*` events followed directly by `turn.completed`. The lazy-open
        // logic should still produce one `gen_ai.turn` span and tag the item
        // span with `gen_ai.turn.index`.
        const opentelemetry = await import('@opentelemetry/api');
        const emitted: Array<{ name: string; attrs: Record<string, any> }> = [];
        const tracerSpy = vi.spyOn(opentelemetry.trace, 'getTracer').mockReturnValue({
          startSpan: (name: string, options: any) => {
            const attrs: Record<string, any> = { ...(options?.attributes ?? {}) };
            const entry = { name, attrs };
            emitted.push(entry);
            return {
              setAttribute: (k: string, v: unknown) => {
                attrs[k] = v;
              },
              setAttributes: (a: Record<string, unknown>) => {
                Object.assign(attrs, a);
              },
              setStatus: () => undefined,
              end: () => undefined,
              addEvent: () => undefined,
              recordException: () => undefined,
              spanContext: () => ({ traceId: 'x', spanId: 'y' }),
              isRecording: () => true,
              updateName: () => undefined,
              setAttributeIfMissing: () => undefined,
            } as unknown as ReturnType<
              ReturnType<typeof opentelemetry.trace.getTracer>['startSpan']
            >;
          },
          startActiveSpan: (...args: any[]) => {
            const fn = args[args.length - 1];
            return fn({
              end: () => undefined,
              setAttribute: () => undefined,
              setAttributes: () => undefined,
              setStatus: () => undefined,
              addEvent: () => undefined,
              recordException: () => undefined,
              spanContext: () => ({ traceId: 'x', spanId: 'y' }),
              isRecording: () => true,
              updateName: () => undefined,
            });
          },
        } as unknown as ReturnType<typeof opentelemetry.trace.getTracer>);

        const mockEvents = async function* () {
          yield {
            type: 'item.started',
            item: { id: 'item-1', type: 'command_execution', command: 'ls' },
          };
          yield {
            type: 'item.completed',
            item: { id: 'item-1', type: 'agent_message', text: 'Hi' },
          };
          yield {
            type: 'turn.completed',
            usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 20 },
          };
        };

        mockRunStreamed.mockResolvedValue({ events: mockEvents() });

        const provider = new OpenAICodexSDKProvider({
          config: { enable_streaming: true },
          env: { OPENAI_API_KEY: 'test-api-key' },
        });

        const result = await provider.callApi('Test prompt');
        expect(result.error).toBeUndefined();

        const turnSpans = emitted.filter((s) => s.name.startsWith('gen_ai.turn '));
        expect(turnSpans.length).toBe(1);
        expect(turnSpans[0].attrs['gen_ai.turn.index']).toBe(1);
        // Turn span end-time hook records usage from `turn.completed`.
        expect(turnSpans[0].attrs['gen_ai.usage.input_tokens']).toBe(10);
        expect(turnSpans[0].attrs['gen_ai.usage.output_tokens']).toBe(20);

        // Item spans inherit the turn index.
        const itemSpans = emitted.filter((s) => s.attrs['codex.item.type']);
        expect(itemSpans.length).toBeGreaterThan(0);
        for (const s of itemSpans) {
          expect(s.attrs['gen_ai.turn.index']).toBe(1);
        }

        tracerSpy.mockRestore();
      });

      // Records span name, attributes, and status so error/cleanup paths can be
      // asserted (the SpanStatusCode.ERROR enum value is 2).
      const installTurnSpanTracerSpy = async () => {
        const opentelemetry = await import('@opentelemetry/api');
        const emitted: Array<{ name: string; attrs: Record<string, any>; status?: any }> = [];
        const spy = vi.spyOn(opentelemetry.trace, 'getTracer').mockReturnValue({
          startSpan: (name: string, options: any) => {
            const attrs: Record<string, any> = { ...(options?.attributes ?? {}) };
            const entry: { name: string; attrs: Record<string, any>; status?: any } = {
              name,
              attrs,
            };
            emitted.push(entry);
            return {
              setAttribute: (k: string, v: unknown) => {
                attrs[k] = v;
              },
              setAttributes: (a: Record<string, unknown>) => {
                Object.assign(attrs, a);
              },
              setStatus: (s: unknown) => {
                entry.status = s;
              },
              end: () => undefined,
              addEvent: () => undefined,
              recordException: () => undefined,
              spanContext: () => ({ traceId: 'x', spanId: 'y' }),
              isRecording: () => true,
              updateName: () => undefined,
            } as unknown as ReturnType<
              ReturnType<typeof opentelemetry.trace.getTracer>['startSpan']
            >;
          },
          startActiveSpan: (...args: any[]) => {
            const fn = args[args.length - 1];
            return fn({
              end: () => undefined,
              setAttribute: () => undefined,
              setAttributes: () => undefined,
              setStatus: () => undefined,
              addEvent: () => undefined,
              recordException: () => undefined,
              spanContext: () => ({ traceId: 'x', spanId: 'y' }),
              isRecording: () => true,
              updateName: () => undefined,
            });
          },
        } as unknown as ReturnType<typeof opentelemetry.trace.getTracer>);
        return { emitted, spy };
      };

      it('marks the turn span ERROR on turn.failed (lazy-open)', async () => {
        const { emitted, spy } = await installTurnSpanTracerSpy();
        mockRunStreamed.mockResolvedValue({
          events: (async function* () {
            yield { type: 'turn.failed', error: { message: 'Model overloaded' } };
          })(),
        });

        const provider = new OpenAICodexSDKProvider({
          config: { enable_streaming: true },
          env: { OPENAI_API_KEY: 'test-api-key' },
        });
        const result = await provider.callApi('Test prompt');
        expect(result.error).toContain('Codex turn failed: Model overloaded');

        const turnSpan = emitted.find((s) => s.name === 'gen_ai.turn 1');
        expect(turnSpan).toBeDefined();
        expect(turnSpan?.status?.code).toBe(2);
        expect(turnSpan?.status?.message).toContain('Model overloaded');
        spy.mockRestore();
      });

      it('marks the turn span ERROR on a fatal stream error (lazy-open)', async () => {
        const { emitted, spy } = await installTurnSpanTracerSpy();
        mockRunStreamed.mockResolvedValue({
          events: (async function* () {
            yield { type: 'error', message: 'Stream transport failed' };
          })(),
        });

        const provider = new OpenAICodexSDKProvider({
          config: { enable_streaming: true },
          env: { OPENAI_API_KEY: 'test-api-key' },
        });
        const result = await provider.callApi('Test prompt');
        expect(result.error).toContain('Codex stream ended after error: Stream transport failed');

        const turnSpan = emitted.find((s) => s.name === 'gen_ai.turn 1');
        expect(turnSpan).toBeDefined();
        expect(turnSpan?.status?.code).toBe(2);
        spy.mockRestore();
      });

      it('marks a dangling turn span ERROR when the stream ends mid-turn', async () => {
        const { emitted, spy } = await installTurnSpanTracerSpy();
        // turn.started + an unclosed item, then the stream ends with no
        // turn.completed — the finally cleanup must close both with ERROR.
        mockRunStreamed.mockResolvedValue({
          events: (async function* () {
            yield { type: 'turn.started' };
            yield {
              type: 'item.started',
              item: { id: 'item-1', type: 'command_execution', command: 'ls' },
            };
          })(),
        });

        const provider = new OpenAICodexSDKProvider({
          config: { enable_streaming: true },
          env: { OPENAI_API_KEY: 'test-api-key' },
        });
        await provider.callApi('Test prompt');

        const turnSpan = emitted.find((s) => s.name === 'gen_ai.turn 1');
        expect(turnSpan).toBeDefined();
        expect(turnSpan?.status?.code).toBe(2);
        expect(turnSpan?.status?.message).toContain('not properly closed');
        spy.mockRestore();
      });

      it('carries cache reads, cache writes, and reasoning usage onto the turn span', async () => {
        const { emitted, spy } = await installTurnSpanTracerSpy();
        mockRunStreamed.mockResolvedValue({
          events: (async function* () {
            yield { type: 'turn.started' };
            yield {
              type: 'turn.completed',
              usage: {
                input_tokens: 100,
                output_tokens: 40,
                cached_input_tokens: 25,
                cache_write_input_tokens: 10,
                reasoning_output_tokens: 12,
              },
            };
          })(),
        });

        const provider = new OpenAICodexSDKProvider({
          config: { enable_streaming: true },
          env: { OPENAI_API_KEY: 'test-api-key' },
        });
        await provider.callApi('Test prompt');

        const turnSpan = emitted.find((s) => s.name === 'gen_ai.turn 1');
        expect(turnSpan?.attrs['gen_ai.usage.input_tokens']).toBe(100);
        expect(turnSpan?.attrs['gen_ai.usage.output_tokens']).toBe(40);
        expect(turnSpan?.attrs['gen_ai.usage.cache_read.input_tokens']).toBe(25);
        expect(turnSpan?.attrs['gen_ai.usage.cache_creation.input_tokens']).toBe(10);
        expect(turnSpan?.attrs['gen_ai.usage.reasoning.output_tokens']).toBe(12);
        spy.mockRestore();
      });
    });
  });

  describe('trace attribute helpers', () => {
    it('should serialize MCP tool input for tracing', () => {
      const provider = new OpenAICodexSDKProvider({
        env: { OPENAI_API_KEY: 'test-api-key' },
      });

      expect(
        (provider as any).getAttributesForItem({
          type: 'mcp_tool_call',
          server: 'inventory',
          tool: 'search_inventory',
          input: {
            query: 'quantum computing',
            limit: 3,
          },
        }),
      ).toEqual({
        'codex.mcp.server': 'inventory',
        'codex.mcp.tool': 'search_inventory',
        'codex.mcp.input': '{"query":"quantum computing","limit":3}',
        'gen_ai.operation.name': 'execute_tool',
        'gen_ai.tool.name': 'search_inventory',
      });

      expect(
        (provider as any).getCompletionAttributesForItem({
          type: 'mcp_tool_call',
          status: 'completed',
          input: {
            query: 'quantum computing',
            limit: 3,
          },
        }),
      ).toEqual({
        'codex.status': 'completed',
        'codex.mcp.input': '{"query":"quantum computing","limit":3}',
      });
    });

    it('should redact sensitive MCP tool input before tracing', () => {
      const provider = new OpenAICodexSDKProvider({
        env: { OPENAI_API_KEY: 'test-api-key' },
      });
      const fakeEmail = ['user', 'example.com'].join('@');
      const fakeApiKey = ['sk', 'secret-value'].join('-');
      const fakeAuthHeader = ['Bearer', 'secret-token'].join(' ');

      expect(
        (provider as any).getAttributesForItem({
          type: 'mcp_tool_call',
          tool: 'search_inventory',
          input: {
            query: 'quantum computing',
            email: fakeEmail,
            apiKey: fakeApiKey,
            headers: {
              Authorization: fakeAuthHeader,
            },
          },
        }),
      ).toEqual({
        'codex.mcp.tool': 'search_inventory',
        'codex.mcp.input':
          '{"query":"quantum computing","email":"[REDACTED]","apiKey":"[REDACTED]","headers":{"Authorization":"[REDACTED]"}}',
        'gen_ai.operation.name': 'execute_tool',
        'gen_ai.tool.name': 'search_inventory',
      });

      expect(
        (provider as any).getCompletionAttributesForItem({
          type: 'mcp_tool_call',
          status: 'completed',
          input: '{"password":"secret","query":"quantum computing"}',
        }),
      ).toEqual({
        'codex.status': 'completed',
        'codex.mcp.input': '{"password":"[REDACTED]","query":"quantum computing"}',
      });

      expect(
        (provider as any).getCompletionAttributesForItem({
          type: 'mcp_tool_call',
          status: 'completed',
          input: fakeEmail,
        }),
      ).toEqual({
        'codex.status': 'completed',
        'codex.mcp.input': '[REDACTED]',
      });
    });

    it('should redact sensitive command, output, message, and reasoning text before tracing', () => {
      const provider = new OpenAICodexSDKProvider({
        env: { OPENAI_API_KEY: 'test-api-key' },
      });
      const fakeEmail = ['user', 'example.com'].join('@');
      const fakeApiKey = ['sk', 'x'.repeat(32)].join('-');
      const fakeBearerToken = ['Bearer', 'token'.repeat(12)].join(' ');

      expect(
        (provider as any).getAttributesForItem({
          type: 'command_execution',
          command: `curl -H "Authorization: ${fakeBearerToken}" https://example.test?api_key=${fakeApiKey} ${fakeEmail}`,
        }),
      ).toEqual({
        'codex.command':
          'curl -H "Authorization: [REDACTED]" https://example.test?api_key=[REDACTED] [REDACTED]',
      });

      expect(
        (provider as any).getCompletionAttributesForItem({
          type: 'command_execution',
          status: 'completed',
          exit_code: 0,
          aggregated_output: `token=${fakeApiKey}\nowner=${fakeEmail}\n`,
        }),
      ).toEqual({
        'codex.status': 'completed',
        'codex.exit_code': 0,
        'codex.output': 'token=[REDACTED]\nowner=[REDACTED]\n',
      });

      expect(
        (provider as any).getCompletionAttributesForItem({
          type: 'agent_message',
          text: `Send results to ${fakeEmail} with api_key=${fakeApiKey}`,
        }),
      ).toEqual({
        'codex.message': 'Send results to [REDACTED] with api_key=[REDACTED]',
      });

      expect(
        (provider as any).getCompletionAttributesForItem({
          type: 'reasoning',
          text: `I should not expose ${fakeEmail} or token=${fakeApiKey}`,
        }),
      ).toEqual({
        'codex.reasoning': 'I should not expose [REDACTED] or token=[REDACTED]',
      });
    });

    it('should attach inferred skill attributes to Codex command spans', () => {
      const provider = new OpenAICodexSDKProvider({
        env: { OPENAI_API_KEY: 'test-api-key' },
      });

      expect(
        (provider as any).getAttributesForItem(
          {
            type: 'command_execution',
            command:
              "/bin/zsh -lc 'cat /tmp/promptfoo-codex-home/skills/token-skill/SKILL.md && cat .agents/skills/repo-skill/SKILL.md'",
          },
          ['/tmp/promptfoo-codex-home'],
        ),
      ).toEqual({
        'codex.command':
          "/bin/zsh -lc 'cat /tmp/promptfoo-codex-home/skills/token-skill/SKILL.md && cat .agents/skills/repo-skill/SKILL.md'",
      });

      expect(
        (provider as any).getCompletionAttributesForItem(
          {
            type: 'command_execution',
            command:
              "/bin/zsh -lc 'cat /tmp/promptfoo-codex-home/skills/token-skill/SKILL.md && cat .agents/skills/repo-skill/SKILL.md'",
            status: 'completed',
            exit_code: 0,
            aggregated_output:
              '/tmp/promptfoo-codex-home/skills/token-skill/SKILL.md\n.agents/skills/repo-skill/SKILL.md\n',
          },
          ['/tmp/promptfoo-codex-home'],
        ),
      ).toEqual({
        'codex.exit_code': 0,
        'codex.status': 'completed',
        'codex.output':
          '/tmp/promptfoo-codex-home/skills/token-skill/SKILL.md\n.agents/skills/repo-skill/SKILL.md\n',
        'promptfoo.skill.count': 2,
        'promptfoo.skill.names': 'token-skill,repo-skill',
        'promptfoo.skill.paths':
          '/tmp/promptfoo-codex-home/skills/token-skill/SKILL.md,.agents/skills/repo-skill/SKILL.md',
      });

      expect(
        (provider as any).getCompletionAttributesForItem(
          {
            type: 'command_execution',
            status: 'failed',
            exit_code: 127,
            aggregated_output: 'cat: command not found',
            command: "/bin/zsh -lc 'cat .agents/skills/token-skill/SKILL.md'",
          },
          ['/tmp/promptfoo-codex-home'],
        ),
      ).toEqual({
        'codex.exit_code': 127,
        'codex.status': 'failed',
        'codex.output': 'cat: command not found',
      });

      expect(
        (provider as any).getAttributesForItem({
          type: 'command_execution',
          command: "/bin/zsh -lc 'cat /tmp/unrelated-project/skills/not-a-codex-skill/SKILL.md'",
        }),
      ).toEqual({
        'codex.command':
          "/bin/zsh -lc 'cat /tmp/unrelated-project/skills/not-a-codex-skill/SKILL.md'",
      });
    });
  });

  describe('working directory', () => {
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
      expect(flags(args, 'resume')).toEqual(['thread']);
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
