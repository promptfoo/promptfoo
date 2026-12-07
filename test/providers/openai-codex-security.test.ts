import fs from 'fs/promises';
import path from 'path';

import { ScanResult, VERSION } from '@openai/codex-security';
import { satisfies, validRange } from 'semver';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import cliState from '../../src/cliState';
import { getDirectory, importModule, resolvePackageEntryPoint } from '../../src/esm';
import logger from '../../src/logger';
import {
  CODEX_SECURITY_OPERATIONS,
  OpenAICodexSecurityProvider,
} from '../../src/providers/openai/codex-security';
import { providerRegistry } from '../../src/providers/providerRegistry';
import {
  accumulateResponseTokenUsage,
  createEmptyTokenUsage,
} from '../../src/util/tokenUsageUtils';
import { createDeferred } from '../util/utils';

import type { CallApiContextParams } from '../../src/types/index';

const createDeepScanConfig = () => ({
  config: { operation: 'deep-security-scan' as const },
});

vi.mock('../../src/esm', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/esm')>()),
  importModule: vi.fn(),
  resolvePackageEntryPoint: vi.fn(),
}));

const mockRun = vi.fn();
const mockValidate = vi.fn();
const mockClose = vi.fn();
const mockRefs = vi.fn();
const mockWorkingTree = vi.fn();
const MockCodexSecurity = vi.fn();

const mockModule = {
  CodexSecurity: MockCodexSecurity,
  bundledPluginRoot: async () => '/installed-sdk/_bundled_plugin',
  DiffTarget: {
    refs: mockRefs,
    workingTree: mockWorkingTree,
  },
  VERSION: '0.2.0',
  BUNDLED_PLUGIN_VERSION: '0.1.22',
};
const incompatibleSdkVersions = ['0.1.18', '0.1.30', '0.1.31'] as const;

function createScanResult(overrides: Record<string, unknown> = {}) {
  const findings = {
    findings: [{ findingId: 'finding-1', title: 'SQL injection', severity: { level: 'high' } }],
  };
  const result = {
    manifest: { scanId: 'scan-123' },
    findings,
    coverage: { filesTotal: 8, filesReviewed: 8 },
    scanDir: '/tmp/security-scan',
    threadId: 'thread-123',
    turnResult: {
      model: 'gpt-5.6-sol',
      durationMs: 1500,
      usage: {
        input_tokens: 100,
        cached_input_tokens: 25,
        cache_write_input_tokens: 10,
        output_tokens: 40,
        reasoning_output_tokens: 12,
      },
    },
    cost: {
      model: 'gpt-5.6-terra',
      inputTokens: 100,
      cachedInputTokens: 25,
      cacheWriteInputTokens: 10,
      outputTokens: 40,
      estimatedUsd: 0.012,
    },
    sarifPath: '/tmp/security-scan/findings.sarif',
    reportPath: '/tmp/security-scan/report.md',
    manifestPath: '/tmp/security-scan/manifest.json',
    findingsPath: '/tmp/security-scan/findings.json',
    coveragePath: '/tmp/security-scan/coverage.json',
    artifactsDir: '/tmp/security-scan/artifacts',
    pluginVersion: '0.1.22',
    ...overrides,
  };

  return {
    ...result,
    toJSON: () => ({ manifest: result.manifest, findings: result.findings }),
  };
}

describe('OpenAICodexSecurityProvider', () => {
  let originalBasePath: string | undefined;

  beforeEach(() => {
    vi.resetAllMocks();
    originalBasePath = cliState.basePath;
    cliState.basePath = undefined;
    vi.mocked(resolvePackageEntryPoint).mockReset();
    vi.mocked(resolvePackageEntryPoint).mockReturnValue(
      '/packages/@openai/codex-security/dist/index.js',
    );
    vi.mocked(importModule).mockReset();
    vi.mocked(importModule).mockResolvedValue(mockModule);
    mockRun.mockReset();
    mockRun.mockResolvedValue(createScanResult());
    mockValidate.mockReset();
    mockValidate.mockResolvedValue({
      disposition: 'reportable',
      report: 'The finding is reachable and exploitable.',
      outputDir: '/tmp/security-validation',
      threadId: 'validation-thread',
    });
    mockClose.mockReset();
    mockClose.mockResolvedValue(undefined);
    mockRefs.mockReset();
    mockRefs.mockImplementation((options) => ({ kind: 'refs', ...options }));
    mockWorkingTree.mockReset();
    mockWorkingTree.mockImplementation((options = {}) => ({ kind: 'working_tree', ...options }));
    MockCodexSecurity.mockImplementation(function () {
      return {
        run: mockRun,
        validate: mockValidate,
        close: mockClose,
      };
    });
  });

  afterEach(async () => {
    await providerRegistry.shutdownAll();
    cliState.basePath = originalBasePath;
    vi.restoreAllMocks();
  });

  describe('configuration', () => {
    it('defaults to the Codex Security provider ID and repository scan operation', async () => {
      const provider = new OpenAICodexSecurityProvider();

      expect(provider.id()).toBe('openai:codex-security');
      expect(provider.requiresApiKey()).toBe(false);
      expect(provider.toString()).toBe('[OpenAI Codex Security Provider]');
      expect((await provider.callApi('Audit this repository')).metadata?.operation).toBe(
        'security-scan',
      );
    });

    it('exposes only operations implemented natively by the Codex Security SDK', () => {
      expect(CODEX_SECURITY_OPERATIONS).toEqual([
        'security-scan',
        'deep-security-scan',
        'security-diff-scan',
        'validation',
      ]);
    });

    it('accepts a custom provider ID and SDK settings', () => {
      const provider = new OpenAICodexSecurityProvider({
        id: 'standard-gpt-5.6-sol',
        config: { model: 'gpt-5.6-sol', operation: 'security-scan', max_cost_usd: 2 },
      });

      expect(provider.id()).toBe('standard-gpt-5.6-sol');
      expect(provider.config.model).toBe('gpt-5.6-sol');
    });

    it('accepts retry settings injected by provider connectivity tests and the scheduler', () => {
      const provider = new OpenAICodexSecurityProvider({
        config: { operation: 'security-scan', maxRetries: 1 },
      });

      expect(provider.config.maxRetries).toBe(1);
    });

    it('rejects unsupported operations and unknown configuration fields', () => {
      expect(
        () => new OpenAICodexSecurityProvider({ config: { operation: 'scan' } as never }),
      ).toThrow('Invalid OpenAI Codex Security provider configuration');
      expect(
        () => new OpenAICodexSecurityProvider({ config: { apiKey: 'secret' } as never }),
      ).toThrow('Unrecognized key');
      expect(
        () => new OpenAICodexSecurityProvider({ config: { operation: 'fix-finding' } as never }),
      ).toThrow('Invalid OpenAI Codex Security provider configuration');
      expect(
        () => new OpenAICodexSecurityProvider({ config: { operation: 'threat-model' } as never }),
      ).toThrow('Invalid OpenAI Codex Security provider configuration');
    });

    it('rejects conflicting reasoning settings and incompatible diff targets', () => {
      expect(
        () =>
          new OpenAICodexSecurityProvider({
            config: { model_reasoning_effort: 'high', reasoning_effort: 'low' },
          }),
      ).toThrow('reasoning_effort and model_reasoning_effort must match');
      expect(
        () =>
          new OpenAICodexSecurityProvider({
            config: { working_tree: true, head_ref: 'feature' },
          }),
      ).toThrow('head_ref cannot be combined with working_tree');
      expect(
        () =>
          new OpenAICodexSecurityProvider({
            config: { paths: ['src'], base_ref: 'main' },
          }),
      ).toThrow('paths cannot be combined with a diff target');
    });

    it('returns actionable errors when the optional SDK is unavailable', async () => {
      vi.mocked(resolvePackageEntryPoint).mockReturnValue(null);
      const provider = new OpenAICodexSecurityProvider();

      const response = await provider.callApi('Scan');

      expect(response).toEqual({
        error: expect.stringContaining('npm install promptfoo "@openai/codex-security'),
      });
      expect(response.error).toContain(
        'If Promptfoo is installed globally with npm, add -g to that command. With pnpm, Yarn or Bun, use its global install instead.',
      );
    });

    it('explains SDK import and runtime failures', async () => {
      vi.mocked(importModule).mockRejectedValue(new Error('unsupported Node version'));
      const provider = new OpenAICodexSecurityProvider();

      const response = await provider.callApi('Scan');

      expect(response.error).toContain('Failed to load @openai/codex-security');
      expect(response.error).toContain('even-numbered Node.js');
      expect(response.error).toContain('npm install promptfoo "@openai/codex-security');
    });

    it('ignores an outdated trusted SDK and loads a compatible Promptfoo installation', async () => {
      const firstTrustedRoot = path.resolve(getDirectory(), '..');
      vi.mocked(resolvePackageEntryPoint).mockImplementation((_packageName, basePath) =>
        basePath === firstTrustedRoot
          ? '/legacy/@openai/codex-security/dist/index.js'
          : '/promptfoo/@openai/codex-security/dist/index.js',
      );
      vi.mocked(importModule).mockImplementation(async (entryPoint) =>
        String(entryPoint).startsWith('/legacy/')
          ? { ...mockModule, VERSION: incompatibleSdkVersions[0] }
          : mockModule,
      );
      const provider = new OpenAICodexSecurityProvider();

      const response = await provider.callApi('Scan');

      expect(response.metadata?.sdkVersion).toBe(mockModule.VERSION);
      expect(importModule).toHaveBeenCalledWith('/legacy/@openai/codex-security/dist/index.js');
      expect(importModule).toHaveBeenCalledWith('/promptfoo/@openai/codex-security/dist/index.js');
    });

    it('continues searching trusted install paths when the first SDK cannot be imported', async () => {
      const firstTrustedRoot = path.resolve(getDirectory(), '..');
      vi.mocked(resolvePackageEntryPoint).mockImplementation((_packageName, basePath) =>
        basePath === firstTrustedRoot
          ? '/broken/@openai/codex-security/dist/index.js'
          : '/promptfoo/@openai/codex-security/dist/index.js',
      );
      vi.mocked(importModule).mockImplementation(async (entryPoint) => {
        if (String(entryPoint).startsWith('/broken/')) {
          throw new Error('broken local SDK installation');
        }
        return mockModule;
      });
      const provider = new OpenAICodexSecurityProvider();

      const response = await provider.callApi('Scan');

      expect(response.metadata?.sdkVersion).toBe(mockModule.VERSION);
      expect(importModule).toHaveBeenCalledWith('/broken/@openai/codex-security/dist/index.js');
      expect(importModule).toHaveBeenCalledWith('/promptfoo/@openai/codex-security/dist/index.js');
    });

    it('never imports SDK packages from an adversarial repository or config directory', async () => {
      cliState.basePath = '/adversarial/repository';
      vi.mocked(importModule).mockResolvedValueOnce({ ...mockModule, VERSION: '0.3.0' });
      vi.mocked(resolvePackageEntryPoint).mockImplementation((_packageName, basePath) =>
        basePath === '/adversarial/repository'
          ? '/adversarial/repository/node_modules/@openai/codex-security/dist/index.js'
          : '/promptfoo/node_modules/@openai/codex-security/dist/index.js',
      );
      const provider = new OpenAICodexSecurityProvider({
        config: { basePath: '/adversarial/repository', repository: '.', plugin_path: './plugin' },
      });

      const response = await provider.callApi('Scan the adversarial checkout');

      expect(response.metadata?.sdkVersion).toBe('0.3.0');
      expect(resolvePackageEntryPoint).not.toHaveBeenCalledWith(
        '@openai/codex-security',
        '/adversarial/repository',
      );
      expect(vi.mocked(importModule).mock.calls).toEqual([
        ['/promptfoo/node_modules/@openai/codex-security/dist/index.js'],
        [path.join('/installed-sdk/_bundled_plugin', 'mcp/helpers.mjs')],
      ]);
    });

    it('rejects provider-scoped credentials that the native SDK cannot consume', async () => {
      const provider = new OpenAICodexSecurityProvider({
        env: { OPENAI_API_KEY: 'provider-scoped-test-key' },
      });

      const response = await provider.callApi('Scan');

      expect(response.error).toContain('does not support provider-scoped OPENAI_API_KEY');
      expect(response.error).toContain('Promptfoo process environment');
      expect(mockRun).not.toHaveBeenCalled();
    });

    it.each([...incompatibleSdkVersions, '0.12.0', '1.0.0'])(
      'rejects incompatible security SDK %s',
      async (version) => {
        vi.mocked(importModule).mockResolvedValue({
          ...mockModule,
          VERSION: version,
        });
        const provider = new OpenAICodexSecurityProvider();

        const response = await provider.callApi('Scan');

        expect(response.error).toContain(`package is incompatible (${version})`);
        const suggestedRange = response.error?.match(
          /npm install promptfoo "@openai\/codex-security@([^"]+)"/,
        )?.[1];
        expect(suggestedRange).toBeDefined();
        expect(validRange(suggestedRange)).not.toBeNull();
        expect(satisfies(version, suggestedRange!)).toBe(false);
        expect(satisfies(mockModule.VERSION, suggestedRange!)).toBe(true);
        for (const incompatibleVersion of incompatibleSdkVersions) {
          expect(satisfies(incompatibleVersion, suggestedRange!)).toBe(false);
        }
        expect(mockRun).not.toHaveBeenCalled();
      },
    );

    it('preserves legacy SDK coverage and its saved artifact path', async () => {
      const result = createScanResult();
      mockRun.mockResolvedValue(result);

      const response = await new OpenAICodexSecurityProvider().callApi('Scan');

      expect(response.metadata).toMatchObject({
        coverage: result.coverage,
        coveragePath: result.coveragePath,
        manifestPath: result.manifestPath,
      });
      expect(response.metadata).not.toHaveProperty('review');
    });

    it('preserves review exclusions from SDKs that no longer report coverage', async () => {
      vi.mocked(importModule).mockResolvedValue({ ...mockModule, VERSION });
      const review = { excludedPaths: ['vendor'] };
      const result = new ScanResult({
        manifest: {
          documentType: 'codex-security.scan-manifest',
          schemaVersion: '1.0',
          scan: {
            id: 'scan-fixture',
            producer: { name: 'codex-security', version: 'fixture' },
            status: 'interrupted',
            startedAt: '2026-01-01T00:00:00Z',
            completedAt: '2026-01-01T00:00:01Z',
            sealedAt: '2026-01-01T00:00:01Z',
            target: { kind: 'directory_snapshot', targetId: 'fixture', displayName: 'fixture' },
            scope: {
              includePaths: ['src'],
              excludePaths: ['vendor'],
              limitations: ['Interrupted'],
            },
            mode: 'repository',
            review,
            findingsRef: 'findings.json',
            artifacts: [
              { path: 'findings.json', sha256: '0'.repeat(64), mediaType: 'application/json' },
            ],
          },
        },
        findings: {
          documentType: 'codex-security.findings',
          schemaVersion: '1.0',
          scanId: 'scan-fixture',
          findings: [],
        },
        scanDir: path.join('fixtures', 'security-scan'),
        threadId: 'fixture-thread',
        turnResult: {},
        sarifPath: null,
      });
      mockRun.mockResolvedValue(result);

      const response = await new OpenAICodexSecurityProvider().callApi('Scan');
      expect(response.error).toBeUndefined();
      expect(response.raw).toEqual(result.toJSON());
      expect(JSON.parse(response.output as string).manifest.scan).toMatchObject({
        status: 'interrupted',
        scope: { limitations: ['Interrupted'] },
      });
      expect(response.metadata?.review).toEqual(review);
      expect(response.metadata?.manifestPath).toBe(result.manifestPath);
      expect(response.metadata).not.toHaveProperty('coverage');
      expect(response.metadata).not.toHaveProperty('coveragePath');
    });

    it('reports multiple incompatible trusted SDK versions together', async () => {
      const firstTrustedRoot = path.resolve(getDirectory(), '..');
      vi.mocked(resolvePackageEntryPoint).mockImplementation((_packageName, basePath) =>
        basePath === firstTrustedRoot
          ? '/legacy/@openai/codex-security/dist/index.js'
          : '/promptfoo/@openai/codex-security/dist/index.js',
      );
      vi.mocked(importModule).mockImplementation(async (entryPoint) =>
        String(entryPoint).startsWith('/legacy/')
          ? { ...mockModule, VERSION: incompatibleSdkVersions[0] }
          : { ...mockModule, VERSION: incompatibleSdkVersions[1] },
      );
      const provider = new OpenAICodexSecurityProvider();

      const response = await provider.callApi('Scan');

      expect(response.error).toContain(
        `package is incompatible (${incompatibleSdkVersions.slice(0, 2).join(', ')})`,
      );
      expect(response.error).toContain('npm install promptfoo "@openai/codex-security@');
      expect(mockRun).not.toHaveBeenCalled();
    });

    it('reports malformed SDK versions as incompatible instead of import failures', async () => {
      vi.mocked(importModule).mockResolvedValue({ ...mockModule, VERSION: 'unknown' });
      const provider = new OpenAICodexSecurityProvider();

      const response = await provider.callApi('Scan');

      expect(response.error).toContain('package is incompatible (unknown)');
      expect(response.error).not.toContain('Failed to load @openai/codex-security');
      expect(mockRun).not.toHaveBeenCalled();
    });
  });

  describe('repository scanning', () => {
    it('normalizes findings, usage, reasoning tokens, estimated cost, and artifacts', async () => {
      const result = createScanResult();
      const toJSON = vi.fn(result.toJSON);
      mockRun.mockResolvedValue({ ...result, toJSON });
      const provider = new OpenAICodexSecurityProvider({
        config: {
          operation: 'security-scan',
          repository: '/repos/service',
          model: 'gpt-5.6-sol',
          model_reasoning_effort: 'high',
          max_cost_usd: 4,
        },
      });

      const response = await provider.callApi('Find remotely exploitable vulnerabilities');

      expect(MockCodexSecurity).toHaveBeenCalledWith({
        codexOverrides: { model: 'gpt-5.6-sol', model_reasoning_effort: 'high' },
      });
      expect(mockRun).toHaveBeenCalledWith(
        '/repos/service',
        expect.objectContaining({
          mode: 'standard',
          target: 'repository',
          scanPrompt: 'Find remotely exploitable vulnerabilities',
          maxCostUsd: 4,
        }),
      );
      expect(response).toMatchObject({
        cached: false,
        format: 'json',
        cost: 0.012,
        sessionId: 'thread-123',
        tokenUsage: {
          prompt: 100,
          completion: 40,
          cached: 25,
          total: 140,
          completionDetails: {
            reasoning: 12,
            cacheReadInputTokens: 25,
            cacheCreationInputTokens: 10,
          },
        },
        metadata: {
          operation: 'security-scan',
          mode: 'standard',
          model: 'gpt-5.6-sol',
          reasoningEffort: 'high',
          findingsCount: 1,
          pluginVersion: result.pluginVersion,
          sdkVersion: mockModule.VERSION,
          skillCalls: [{ name: 'security-scan' }],
        },
      });
      expect(JSON.parse(response.output)).toHaveProperty('findings.findings');
      expect(toJSON).toHaveBeenCalledOnce();
      expect(response.latencyMs).toBeUndefined();
      expect(mockClose).toHaveBeenCalledTimes(1);
    });

    it('prefers the final turn model over scan cost and configured models', async () => {
      const provider = new OpenAICodexSecurityProvider({
        config: { model: 'gpt-5.6-luna' },
      });

      const response = await provider.callApi('Scan');

      expect(response.metadata?.model).toBe('gpt-5.6-sol');
    });

    it('falls back to the scan cost model when the final turn omits its model', async () => {
      mockRun.mockResolvedValue(createScanResult({ turnResult: {} }));
      const provider = new OpenAICodexSecurityProvider({
        config: { model: 'gpt-5.6-luna' },
      });

      const response = await provider.callApi('Scan');

      expect(response.metadata?.model).toBe('gpt-5.6-terra');
    });

    it('falls back to the configured model when the scan omits model details', async () => {
      mockRun.mockResolvedValue(createScanResult({ turnResult: {}, cost: null }));
      const provider = new OpenAICodexSecurityProvider({
        config: { model: 'gpt-5.6-luna' },
      });

      const response = await provider.callApi('Scan');

      expect(response.metadata?.model).toBe('gpt-5.6-luna');
    });

    it('forwards deep-scan worker and stopping controls only for deep scans', async () => {
      const provider = new OpenAICodexSecurityProvider({
        config: {
          operation: 'deep-security-scan',
          paths: ['src/api', 'src/auth'],
          workers: 3,
          subagents: 2,
          stop_after_no_new: 1,
          max_discovery_runs: 6,
          max_time_hours: 0.5,
        },
      });

      const response = await provider.callApi('Prioritize authorization bypasses');

      expect(mockRun).toHaveBeenCalledWith(
        process.cwd(),
        expect.objectContaining({
          mode: 'deep',
          target: ['src/api', 'src/auth'],
          workers: 3,
          subagents: 2,
          stopAfterNoNew: 1,
          maxDiscoveryRuns: 6,
          maxTimeHours: 0.5,
        }),
      );
      expect(response.metadata).toMatchObject({ operation: 'deep-security-scan', mode: 'deep' });
    });

    it('allows explicitly disabling deep-scan subagents', async () => {
      const provider = new OpenAICodexSecurityProvider({
        config: { operation: 'deep-security-scan', subagents: 0 },
      });

      await provider.callApi('Run independent discovery without subagents');

      expect(mockRun).toHaveBeenCalledWith(
        process.cwd(),
        expect.objectContaining({ mode: 'deep', subagents: 0 }),
      );
    });

    it('uses aggregate scan usage rather than only the final model turn', async () => {
      mockRun.mockResolvedValue(
        createScanResult({
          turnResult: {
            usage: {
              input_tokens: 10,
              output_tokens: 4,
              cached_input_tokens: 2,
              cache_write_input_tokens: 1,
              reasoning_output_tokens: 3,
            },
          },
          cost: {
            inputTokens: 500,
            outputTokens: 200,
            cachedInputTokens: 50,
            cacheWriteInputTokens: 20,
            estimatedUsd: 0.08,
          },
        }),
      );
      const provider = new OpenAICodexSecurityProvider(createDeepScanConfig());

      const response = await provider.callApi('Run a complete deep scan');

      expect(response.tokenUsage).toEqual({
        prompt: 500,
        completion: 200,
        cached: 50,
        total: 700,
        completionDetails: {
          reasoning: 3,
          cacheReadInputTokens: 50,
          cacheCreationInputTokens: 20,
        },
      });
    });

    it('distinguishes SDK prompt-cache tokens from cached Promptfoo scan responses', async () => {
      const provider = new OpenAICodexSecurityProvider(createDeepScanConfig());

      const freshResponse = await provider.callApi('Run a complete deep scan');
      const tokenUsage = createEmptyTokenUsage();

      accumulateResponseTokenUsage(tokenUsage, { ...freshResponse, cached: true });
      accumulateResponseTokenUsage(tokenUsage, freshResponse);

      expect(freshResponse).toMatchObject({
        cached: false,
        cost: 0.012,
        tokenUsage: { total: 140, cached: 25 },
      });
      expect(tokenUsage).toMatchObject({
        total: 280,
        prompt: 200,
        completion: 80,
        cached: 165,
        numRequests: 2,
        incurredTokenUsage: {
          total: 140,
          prompt: 100,
          completion: 40,
          cached: 25,
          numRequests: 1,
          completionDetails: { reasoning: 12, cacheReadInputTokens: 25 },
        },
      });
    });

    it('resolves repository, output, plugin, and knowledge-base paths from the config directory', async () => {
      const configDirectory = path.resolve('/workspace/evals');
      const expectedPluginVersion = '9.8.7';
      cliState.basePath = configDirectory;
      const provider = new OpenAICodexSecurityProvider({
        config: {
          repository: '../fixtures/service',
          plugin_path: './plugins/security',
          python_path: './python',
          output_dir: './outputs/scan',
          knowledge_base_paths: ['./knowledge.md'],
          archive_existing: true,
          scan_prompt: 'Security policy: protect payment data.',
          validation_prompt: 'Reject speculative issues.',
          post_scan_prompt: 'Summarize remaining risk.',
          expected_plugin_version: expectedPluginVersion,
          failure_severity: 'high',
          auth: 'api-key',
        },
      });

      await provider.callApi('Check checkout handlers');

      expect(MockCodexSecurity).toHaveBeenCalledWith({
        pluginPath: path.resolve(configDirectory, 'plugins/security'),
        pythonPath: path.resolve(configDirectory, 'python'),
      });
      expect(mockRun).toHaveBeenCalledWith(
        path.resolve(configDirectory, '../fixtures/service'),
        expect.objectContaining({
          auth: 'api-key',
          outputDir: path.resolve(configDirectory, 'outputs/scan'),
          knowledgeBasePaths: [path.resolve(configDirectory, 'knowledge.md')],
          archiveExisting: true,
          scanPrompt: 'Security policy: protect payment data.\n\nCheck checkout handlers',
          validationPrompt: 'Reject speculative issues.',
          postScanPrompt: 'Summarize remaining risk.',
          expectedPluginVersion,
          failureSeverity: 'high',
        }),
      );
    });

    it('prefers an explicit provider base path over global CLI state', async () => {
      const configDirectory = path.resolve('/programmatic/evals');
      cliState.basePath = path.resolve('/unrelated/global-config');
      const provider = new OpenAICodexSecurityProvider({
        config: {
          basePath: configDirectory,
          repository: '../service',
          plugin_path: './plugins/security',
          python_path: './python',
          output_dir: './artifacts/scan',
          knowledge_base_paths: ['./knowledge.md'],
        },
      });

      await provider.callApi('Scan the programmatically configured repository');

      expect(MockCodexSecurity).toHaveBeenCalledWith({
        pluginPath: path.resolve(configDirectory, 'plugins/security'),
        pythonPath: path.resolve(configDirectory, 'python'),
      });
      expect(mockRun).toHaveBeenCalledWith(
        path.resolve(configDirectory, '../service'),
        expect.objectContaining({
          outputDir: path.resolve(configDirectory, 'artifacts/scan'),
          knowledgeBasePaths: [path.resolve(configDirectory, 'knowledge.md')],
        }),
      );
    });

    it('captures observed cost, progress, and warnings when the result has no cost', async () => {
      const observedCost = {
        model: 'gpt-5.6-terra',
        inputTokens: 90,
        cachedInputTokens: 20,
        cacheWriteInputTokens: 5,
        outputTokens: 30,
        estimatedUsd: 0.004,
      };
      mockRun.mockImplementation(async (_repository, options) => {
        options.onCost(observedCost);
        options.onProgress({ phase: 'validation', completed: 4 });
        options.onWarning('One generated proof of concept was skipped.');
        return createScanResult({ cost: null, turnResult: {} });
      });
      const provider = new OpenAICodexSecurityProvider();

      const response = await provider.callApi('Scan');

      expect(response.cost).toBe(0.004);
      expect(response.tokenUsage).toMatchObject({ prompt: 90, completion: 30, total: 120 });
      expect(response.metadata).toMatchObject({
        model: 'gpt-5.6-terra',
        progress: { phase: 'validation', completed: 4 },
        warnings: ['One generated proof of concept was skipped.'],
      });
    });

    it('does not fabricate usage or cost when the SDK omits both', async () => {
      mockRun.mockResolvedValue(createScanResult({ cost: null, turnResult: {} }));
      const provider = new OpenAICodexSecurityProvider();

      const response = await provider.callApi('Scan');

      expect(response.error).toBeUndefined();
      expect(response.tokenUsage).toBeUndefined();
      expect(response.cost).toBeUndefined();
    });

    it.each([
      { description: 'input', usage: { input_tokens: 42 }, expectedUsage: { prompt: 42 } },
      { description: 'output', usage: { output_tokens: 17 }, expectedUsage: { completion: 17 } },
    ])(
      'preserves $description-only token usage without inventing a total',
      async ({ usage, expectedUsage }) => {
        mockRun.mockResolvedValue(createScanResult({ cost: null, turnResult: { usage } }));
        const provider = new OpenAICodexSecurityProvider();

        const response = await provider.callApi('Scan');

        expect(response.tokenUsage).toStrictEqual(expectedUsage);
        expect(response.cost).toBeUndefined();
      },
    );
    // A future SDK could drop `turnResult` entirely. Missing usage metadata must degrade
    // to "no usage reported" -- it must not discard the findings the scan already produced.
    it('still reports findings when the SDK omits turnResult entirely', async () => {
      mockRun.mockResolvedValue(createScanResult({ cost: null, turnResult: undefined }));
      const provider = new OpenAICodexSecurityProvider();

      const response = await provider.callApi('Scan');

      expect(response.error).toBeUndefined();
      expect(response.tokenUsage).toBeUndefined();
      expect(response.cost).toBeUndefined();
      expect(response.metadata).toMatchObject({ findingsCount: 1, repository: expect.any(String) });
      expect(response.metadata?.model).toBeUndefined();
    });

    it('renders provider configuration variables for each eval row', async () => {
      const provider = new OpenAICodexSecurityProvider({
        config: { repository: '/repos/{{service}}', model: '{{model}}' },
      });
      const context = {
        prompt: { raw: 'scan' },
        vars: { service: 'payments', model: 'gpt-5.6-terra' },
      } as unknown as CallApiContextParams;

      await provider.callApi('Scan payment endpoints', context);

      expect(mockRun).toHaveBeenCalledWith('/repos/payments', expect.any(Object));
      expect(MockCodexSecurity).toHaveBeenCalledWith({
        codexOverrides: { model: 'gpt-5.6-terra' },
      });
    });

    it('ignores generic per-test options while applying supported provider overrides', async () => {
      const provider = new OpenAICodexSecurityProvider({
        config: {
          repository: '/repos/service',
          model: 'gpt-5.6-terra',
          model_reasoning_effort: 'medium',
        },
      });
      const context = {
        prompt: {
          raw: 'scan',
          config: {
            model_reasoning_effort: 'high',
            transform: 'output => output',
            storeOutputAs: 'securityScan',
            timeout: 30_000,
          },
        },
        vars: {},
      } as unknown as CallApiContextParams;

      const response = await provider.callApi('Scan the service', context);

      expect(response.error).toBeUndefined();
      expect(mockRun).toHaveBeenCalledWith('/repos/service', expect.any(Object));
      expect(MockCodexSecurity).toHaveBeenCalledWith({
        codexOverrides: { model: 'gpt-5.6-terra', model_reasoning_effort: 'high' },
      });
    });

    it('still validates conflicting provider settings after stripping generic test options', async () => {
      const provider = new OpenAICodexSecurityProvider({
        config: { model_reasoning_effort: 'medium' },
      });
      const context = {
        prompt: {
          raw: 'scan',
          config: { reasoning_effort: 'high', timeout: 30_000 },
        },
        vars: {},
      } as unknown as CallApiContextParams;

      const response = await provider.callApi('Scan the service', context);

      expect(response.error).toContain(
        'reasoning_effort and model_reasoning_effort must match when both are set',
      );
      expect(mockRun).not.toHaveBeenCalled();
    });

    it('passes cancellation signals to the SDK and skips already-aborted calls', async () => {
      const provider = new OpenAICodexSecurityProvider();
      const controller = new AbortController();

      await provider.callApi('Scan', undefined, { abortSignal: controller.signal });

      expect(mockRun).toHaveBeenCalledWith(
        process.cwd(),
        expect.objectContaining({ signal: controller.signal }),
      );

      controller.abort();
      const response = await provider.callApi('Scan', undefined, {
        abortSignal: controller.signal,
      });
      expect(response.error).toContain('aborted before it started');
      expect(mockRun).toHaveBeenCalledTimes(1);
    });

    it.each([
      'Request rejected with Bearer synthetic-credential',
      'Could not save scan session: api_key=synthetic-credential',
      'Transport returned sk-proj-synthetic-credential',
      'Request to https://synthetic:credential@example.test failed',
      'Diagnostic: -----BEGIN PRIVATE KEY----- synthetic',
    ])('omits credential-bearing SDK diagnostics: %s', async (diagnostic) => {
      mockRun.mockImplementationOnce(async (_repository, options) => {
        options.onWarning(diagnostic);
        options.onWarning('Could not save scan session: disk is full');
        return createScanResult();
      });
      const provider = new OpenAICodexSecurityProvider();
      const successful = await provider.callApi('Scan');
      expect(successful.metadata?.warnings).toEqual([
        '[redacted]',
        'Could not save scan session: disk is full',
      ]);
      mockRun.mockRejectedValueOnce(new Error(diagnostic));
      expect(await provider.callApi('Scan')).toEqual({
        error: 'Codex Security operation failed: [redacted]',
      });
    });

    it('does not log SDK error stacks or causes during import and cleanup failures', async () => {
      const error = new Error('SDK failed', { cause: new Error('token=synthetic-cause') });
      error.stack = 'Error: SDK failed\n    token=synthetic-stack';
      const debug = vi.spyOn(logger, 'debug').mockImplementation(() => logger);
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => logger);
      vi.mocked(importModule).mockRejectedValueOnce(error);
      const provider = new OpenAICodexSecurityProvider();
      await provider.callApi('Scan');
      expect(debug).toHaveBeenCalledWith('[CodexSecurity] Failed to load SDK', {
        error: 'SDK failed',
      });
      vi.mocked(importModule).mockResolvedValue(mockModule);
      mockClose.mockRejectedValueOnce(error);
      await provider.callApi('Scan');
      expect(warn).toHaveBeenCalledWith('[CodexSecurity] Error while closing SDK client', {
        error: 'SDK failed',
      });
      expect(JSON.stringify([...debug.mock.calls, ...warn.mock.calls])).not.toContain('synthetic');
    });

    it('preserves finding content independently of diagnostic masking', async () => {
      const findings = { findings: [{ description: 'Found token=synthetic-source in a fixture' }] };
      mockRun.mockResolvedValueOnce(createScanResult({ findings }));
      const response = await new OpenAICodexSecurityProvider().callApi('Scan');
      expect(response.output).toContain('token=synthetic-source');
    });

    it('closes SDK clients when scans fail', async () => {
      mockRun.mockRejectedValue(new Error('Trusted Access is required'));
      const provider = new OpenAICodexSecurityProvider();

      expect(await provider.callApi('Scan')).toEqual({
        error: 'Codex Security operation failed: Trusted Access is required',
      });
      expect(mockClose).toHaveBeenCalledTimes(1);
    });

    it('retains observed scan cost and token usage when a paid scan fails', async () => {
      mockRun.mockImplementation(async (_repository, options) => {
        options.onCost({
          model: 'gpt-5.6-sol',
          inputTokens: 500,
          cachedInputTokens: 100,
          cacheWriteInputTokens: 25,
          outputTokens: 200,
          estimatedUsd: 0.08,
        });
        throw new Error('Scan completed without required artifacts');
      });
      const provider = new OpenAICodexSecurityProvider();

      expect(await provider.callApi('Scan')).toEqual({
        error: 'Codex Security operation failed: Scan completed without required artifacts',
        cost: 0.08,
        tokenUsage: {
          prompt: 500,
          completion: 200,
          cached: 100,
          total: 700,
          completionDetails: {
            cacheReadInputTokens: 100,
            cacheCreationInputTokens: 25,
          },
        },
      });
      expect(mockClose).toHaveBeenCalledTimes(1);
    });

    it('retains the latest cumulative worker cost when a deep scan fails', async () => {
      mockRun.mockImplementation(async (_repository, options) => {
        options.onCost({
          model: 'gpt-5.6-terra',
          inputTokens: 100,
          cachedInputTokens: 20,
          cacheWriteInputTokens: 5,
          outputTokens: 40,
          estimatedUsd: 0.01,
        });
        options.onCost({
          model: 'gpt-5.6-terra',
          inputTokens: 900,
          cachedInputTokens: 200,
          cacheWriteInputTokens: 40,
          outputTokens: 300,
          estimatedUsd: 0.12,
        });
        throw new Error('Deep scan worker was interrupted');
      });
      const provider = new OpenAICodexSecurityProvider(createDeepScanConfig());

      expect(await provider.callApi('Scan')).toMatchObject({
        error: 'Codex Security operation failed: Deep scan worker was interrupted',
        cost: 0.12,
        tokenUsage: {
          prompt: 900,
          completion: 300,
          cached: 200,
          total: 1200,
        },
      });
    });

    it('retains work already incurred when an active scan is canceled', async () => {
      const controller = new AbortController();
      mockRun.mockImplementation(async (_repository, options) => {
        options.onCost({
          model: 'gpt-5.6-sol',
          inputTokens: 120,
          cachedInputTokens: 0,
          cacheWriteInputTokens: 0,
          outputTokens: 30,
          estimatedUsd: 0.02,
        });
        controller.abort();
        throw new Error('The scan was interrupted');
      });
      const provider = new OpenAICodexSecurityProvider();

      expect(
        await provider.callApi('Scan', undefined, { abortSignal: controller.signal }),
      ).toMatchObject({
        error: 'Codex Security operation failed: The scan was interrupted',
        cost: 0.02,
        tokenUsage: { prompt: 120, completion: 30, total: 150 },
      });
    });

    it('preserves successful scan results when closing the SDK client fails', async () => {
      mockClose.mockRejectedValue(new Error('cleanup failed'));
      const provider = new OpenAICodexSecurityProvider();

      const response = await provider.callApi('Scan');

      expect(response.error).toBeUndefined();
      expect(response.metadata?.operation).toBe('security-scan');
      expect(mockClose).toHaveBeenCalledTimes(1);
    });
  });

  describe('diff scanning', () => {
    it('constructs a committed Git ref target', async () => {
      const provider = new OpenAICodexSecurityProvider({
        config: {
          operation: 'security-diff-scan',
          base_ref: 'origin/main',
          head_ref: 'feature/auth',
        },
      });

      await provider.callApi('Review only introduced vulnerabilities');

      expect(mockRefs).toHaveBeenCalledWith({ base: 'origin/main', head: 'feature/auth' });
      expect(mockRun).toHaveBeenCalledWith(
        process.cwd(),
        expect.objectContaining({
          mode: 'standard',
          target: { kind: 'refs', base: 'origin/main', head: 'feature/auth' },
        }),
      );
    });

    it('constructs a working-tree target with an optional base ref', async () => {
      const provider = new OpenAICodexSecurityProvider({
        config: { operation: 'security-diff-scan', working_tree: true, base_ref: 'HEAD~1' },
      });

      await provider.callApi('Review uncommitted changes');

      expect(mockWorkingTree).toHaveBeenCalledWith({ base: 'HEAD~1' });
    });

    it('rejects missing diff targets and diff options on repository scans', async () => {
      const diffProvider = new OpenAICodexSecurityProvider({
        config: { operation: 'security-diff-scan' },
      });
      const repositoryProvider = new OpenAICodexSecurityProvider({
        config: { operation: 'security-scan', base_ref: 'main' },
      });

      expect((await diffProvider.callApi('Scan')).error).toContain('requires base_ref');
      expect((await repositoryProvider.callApi('Scan')).error).toContain(
        'require operation: security-diff-scan',
      );
      expect(mockRun).not.toHaveBeenCalled();
    });
  });

  describe('finding validation', () => {
    it('validates structured finding input and returns the SDK disposition', async () => {
      const finding = { title: 'SQL injection', file: 'src/query.ts' };
      const provider = new OpenAICodexSecurityProvider({
        config: {
          operation: 'validation',
          repository: '/repos/service',
          finding,
          output_dir: '/tmp/validation',
          auth: 'chatgpt',
        },
      });

      const response = await provider.callApi('Ignored because finding is configured');

      expect(mockValidate).toHaveBeenCalledWith({
        repositoryPath: '/repos/service',
        finding,
        outputDir: '/tmp/validation',
        auth: 'chatgpt',
      });
      expect(response).toMatchObject({
        format: 'json',
        sessionId: 'validation-thread',
        metadata: { operation: 'validation', disposition: 'reportable' },
      });
      expect(JSON.parse(response.output)).toMatchObject({ disposition: 'reportable' });
      expect(response.cost).toBeUndefined();
    });

    it('loads and parses explicit finding files before invoking the SDK', async () => {
      const configDirectory = path.resolve('/workspace/evals');
      cliState.basePath = configDirectory;
      const readFile = vi
        .spyOn(fs, 'readFile')
        .mockResolvedValue('{"title":"Authorization bypass"}');
      const provider = new OpenAICodexSecurityProvider({
        config: { operation: 'validation', finding_file: './finding.json' },
      });

      await provider.callApi('Validate');

      expect(readFile).toHaveBeenCalledWith(path.resolve(configDirectory, 'finding.json'), 'utf8');
      expect(mockValidate).toHaveBeenCalledWith(
        expect.objectContaining({ finding: { title: 'Authorization bypass' } }),
      );
    });

    it('resolves validation paths from an explicit provider base path', async () => {
      const configDirectory = path.resolve('/programmatic/evals');
      cliState.basePath = path.resolve('/unrelated/global-config');
      const readFile = vi.spyOn(fs, 'readFile').mockResolvedValue('{"title":"Auth bypass"}');
      const provider = new OpenAICodexSecurityProvider({
        config: {
          operation: 'validation',
          basePath: configDirectory,
          repository: '../service',
          finding_file: './finding.json',
          output_dir: './artifacts/validation',
        },
      });

      await provider.callApi('Validate the programmatically supplied finding');

      expect(readFile).toHaveBeenCalledWith(path.resolve(configDirectory, 'finding.json'), 'utf8');
      expect(mockValidate).toHaveBeenCalledWith(
        expect.objectContaining({
          repositoryPath: path.resolve(configDirectory, '../service'),
          finding: { title: 'Auth bypass' },
          outputDir: path.resolve(configDirectory, 'artifacts/validation'),
        }),
      );
    });

    it('uses structured finding objects supplied as eval-row variables', async () => {
      const provider = new OpenAICodexSecurityProvider({
        config: { operation: 'validation' },
      });
      const context = {
        prompt: { raw: 'Validate the finding' },
        vars: { finding: { title: 'Path traversal', file: 'src/download.ts' } },
      } as unknown as CallApiContextParams;

      await provider.callApi('Validate this row', context);

      expect(mockValidate).toHaveBeenCalledWith(
        expect.objectContaining({
          finding: { title: 'Path traversal', file: 'src/download.ts' },
        }),
      );
    });

    it('passes non-JSON finding files through as literal text', async () => {
      vi.spyOn(fs, 'readFile').mockResolvedValue('Unchecked redirect in /login');
      const provider = new OpenAICodexSecurityProvider({
        config: { operation: 'validation', finding_file: '/tmp/finding.md' },
      });

      await provider.callApi('Validate');

      expect(mockValidate).toHaveBeenCalledWith(
        expect.objectContaining({ finding: 'Unchecked redirect in /login' }),
      );
    });

    it('preserves validated findings when closing the SDK client fails', async () => {
      mockClose.mockRejectedValue(new Error('cleanup failed'));
      const provider = new OpenAICodexSecurityProvider({
        config: { operation: 'validation' },
      });

      const response = await provider.callApi('Validate this finding');

      expect(response.error).toBeUndefined();
      expect(response.metadata?.disposition).toBe('reportable');
    });
  });

  describe('lifecycle', () => {
    it.each(
      (['security-scan', 'validation'] as const).flatMap((operation) =>
        [false, true].flatMap((operationFails) =>
          [false, true].map((closeFails) => ({ operation, operationFails, closeFails })),
        ),
      ),
    )(
      'closes a $operation client once when cleanup overlaps (operationFails=$operationFails, closeFails=$closeFails)',
      async ({ operation, operationFails, closeFails }) => {
        const operationResult = createDeferred<unknown>();
        const closing = createDeferred<void>();
        const operationMock = operation === 'validation' ? mockValidate : mockRun;
        operationMock.mockReturnValueOnce(operationResult.promise);
        mockClose.mockReturnValueOnce(closing.promise);
        const warn = vi.spyOn(logger, 'warn');
        const provider = new OpenAICodexSecurityProvider({ config: { operation } });
        const call = provider.callApi('Check this repository');
        await vi.waitFor(() => expect(operationMock).toHaveBeenCalledTimes(1));

        const cleanup = provider.cleanup();
        expect(mockClose).toHaveBeenCalledTimes(1);
        try {
          if (operationFails) {
            operationResult.reject(new Error('Operation interrupted'));
          } else {
            operationResult.resolve(
              operation === 'validation'
                ? { disposition: 'reportable', report: 'Validated finding' }
                : createScanResult(),
            );
          }
          const response = await call;
          expect(response.error).toBe(
            operationFails ? 'Codex Security operation failed: Operation interrupted' : undefined,
          );
          expect(mockClose).toHaveBeenCalledTimes(1);

          if (closeFails) {
            closing.reject(new Error('Client close failed'));
          } else {
            closing.resolve();
          }
          await cleanup;
          await provider.cleanup();
          expect(mockClose).toHaveBeenCalledTimes(1);
          expect(warn).toHaveBeenCalledTimes(closeFails ? 1 : 0);
          if (closeFails) {
            expect(warn).toHaveBeenCalledWith('[CodexSecurity] Error while closing SDK client', {
              error: 'Client close failed',
            });
          }
        } finally {
          operationResult.resolve(createScanResult());
          closing.resolve();
          await Promise.all([call, cleanup]);
        }
      },
    );

    it.each(['cleanup', 'shutdown', 'shutdownAll'] as const)(
      'registers reused resources after %s',
      async (method) => {
        const provider = new OpenAICodexSecurityProvider();
        expect(providerRegistry.has(provider)).toBe(true);
        await provider.cleanup();
        await provider.cleanup();
        expect(providerRegistry.has(provider)).toBe(false);

        mockRun.mockImplementation(async () => {
          expect(providerRegistry.has(provider)).toBe(true);
          return createScanResult();
        });
        for (const prompt of ['First reuse', 'Second reuse']) {
          expect((await provider.callApi(prompt)).error).toBeUndefined();
          if (method === 'shutdownAll') {
            await providerRegistry.shutdownAll();
          } else {
            await provider[method]();
          }
          expect(providerRegistry.has(provider)).toBe(false);
        }
        expect(mockRun).toHaveBeenCalledTimes(2);
        expect(mockClose).toHaveBeenCalledTimes(2);
      },
    );

    it.each(['SDK', 'helper'])('interrupts pending %s loads during cleanup', async (load) => {
      const activeRun = createDeferred<ReturnType<typeof createScanResult>>();
      const activeClose = createDeferred<void>();
      const pendingLoad = createDeferred<typeof mockModule>();
      mockRun.mockReturnValueOnce(activeRun.promise);
      mockClose.mockReturnValueOnce(activeClose.promise);

      const provider = new OpenAICodexSecurityProvider();
      const activeCall = provider.callApi('Active scan');
      await vi.waitFor(() => expect(mockRun).toHaveBeenCalledTimes(1));

      if (load === 'helper') {
        vi.mocked(importModule).mockResolvedValueOnce({ ...mockModule, VERSION: '0.3.0' });
      }
      vi.mocked(importModule).mockReturnValueOnce(pendingLoad.promise);
      const pendingCall = provider.callApi('Pending SDK load');
      await vi.waitFor(() => expect(importModule).toHaveBeenCalledTimes(load === 'helper' ? 3 : 2));
      const cleanup = provider.cleanup();
      expect(mockClose).toHaveBeenCalledTimes(1);

      try {
        pendingLoad.resolve(mockModule);
        expect(await pendingCall).toEqual({
          error: 'Codex Security operation was interrupted by cleanup.',
        });
        expect(MockCodexSecurity).toHaveBeenCalledTimes(1);
        expect(mockRun).toHaveBeenCalledTimes(1);

        activeClose.resolve();
        await cleanup;
        expect(providerRegistry.has(provider)).toBe(false);
        activeRun.resolve(createScanResult());
        expect((await activeCall).error).toBeUndefined();

        mockRun.mockImplementationOnce(async () => {
          expect(providerRegistry.has(provider)).toBe(true);
          return createScanResult();
        });
        expect((await provider.callApi('Fresh scan')).error).toBeUndefined();
        expect(MockCodexSecurity).toHaveBeenCalledTimes(2);
        expect(mockRun).toHaveBeenCalledTimes(2);
      } finally {
        pendingLoad.resolve(mockModule);
        activeClose.resolve();
        activeRun.resolve(createScanResult());
        await Promise.all([activeCall, pendingCall, cleanup]);
        await provider.cleanup();
      }
      expect(providerRegistry.has(provider)).toBe(false);
    });

    it.each(
      (['cleanup', 'shutdown', 'shutdownAll'] as const).flatMap((method) =>
        [false, true].map((closeFails) => ({ method, closeFails })),
      ),
    )(
      'keeps fresh clients registered while older $method completes (closeFails=$closeFails)',
      async ({ method, closeFails }) => {
        const activeRun = createDeferred<ReturnType<typeof createScanResult>>();
        const activeClose = createDeferred<void>();
        const freshRun = createDeferred<ReturnType<typeof createScanResult>>();
        const activeClient = {
          run: vi.fn().mockReturnValue(activeRun.promise),
          close: vi.fn().mockReturnValue(activeClose.promise),
        };
        const freshClient = {
          run: vi.fn().mockReturnValue(freshRun.promise),
          close: vi.fn().mockResolvedValue(undefined),
        };
        MockCodexSecurity.mockImplementationOnce(function () {
          return activeClient;
        }).mockImplementationOnce(function () {
          return freshClient;
        });

        const provider = new OpenAICodexSecurityProvider();
        const activeCall = provider.callApi('Active scan');
        await vi.waitFor(() => expect(activeClient.run).toHaveBeenCalledTimes(1));
        const cleanup =
          method === 'shutdownAll' ? providerRegistry.shutdownAll() : provider[method]();
        expect(activeClient.close).toHaveBeenCalledTimes(1);
        const freshCall = provider.callApi('Fresh scan during cleanup');

        try {
          await vi.waitFor(() => expect(freshClient.run).toHaveBeenCalledTimes(1));
          if (closeFails) {
            activeClose.reject(new Error('Old client close failed'));
          } else {
            activeClose.resolve();
          }
          await cleanup;

          await providerRegistry.shutdownAll();
          expect(freshClient.close).toHaveBeenCalledTimes(1);
          expect(providerRegistry.has(provider)).toBe(false);
        } finally {
          activeClose.resolve();
          activeRun.resolve(createScanResult());
          freshRun.resolve(createScanResult());
          await Promise.all([activeCall, freshCall, cleanup]);
          await provider.shutdown();
        }
      },
    );

    it('does not close completed SDK clients again during provider shutdown', async () => {
      const provider = new OpenAICodexSecurityProvider();
      await provider.callApi('Scan');

      await provider.shutdown();

      expect(mockClose).toHaveBeenCalledTimes(1);
    });
  });
});
