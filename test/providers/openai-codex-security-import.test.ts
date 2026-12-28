import { createHash } from 'crypto';
import { constants } from 'fs';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import cliState from '../../src/cliState';
import {
  CodexSecurityReplaySchema,
  CodexSecurityResultSchema,
} from '../../src/contracts/codexSecurity';
import { importModule, resolvePackageEntryPoint } from '../../src/esm';
import { OpenAICodexSecurityProvider } from '../../src/providers/openai/codex-security';
import { readCodexSecurityReport } from '../../src/providers/openai/codex-security-report';
import { providerRegistry } from '../../src/providers/providerRegistry';
import { wrapProviderWithRateLimiting } from '../../src/scheduler/providerWrapper';
import { RateLimitRegistry } from '../../src/scheduler/rateLimitRegistry';
import {
  accumulateResponseTokenUsage,
  createEmptyTokenUsage,
} from '../../src/util/tokenUsageUtils';
import { mockProcessEnv } from '../util/utils';

import type { CallApiContextParams } from '../../src/types/index';

vi.mock('../../src/esm', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/esm')>()),
  importModule: vi.fn(),
  resolvePackageEntryPoint: vi.fn(),
}));

const mockRun = vi.fn();
const mockPreflight = vi.fn();
const mockValidate = vi.fn();
const mockClose = vi.fn();
const mockRefs = vi.fn();
const mockWorkingTree = vi.fn();
const MockCodexSecurity = vi.fn();

const mockModule = {
  CodexSecurity: MockCodexSecurity,
  DiffTarget: {
    refs: mockRefs,
    workingTree: mockWorkingTree,
  },
  VERSION: '0.2.0',
  BUNDLED_PLUGIN_VERSION: '0.1.22',
};

function createScanResult(overrides: Record<string, unknown> = {}) {
  const findings = {
    documentType: 'codex-security.findings',
    schemaVersion: '1.0',
    scanId: 'scan-123',
    findings: [{ findingId: 'finding-1', title: 'Recorded finding', severity: { level: 'high' } }],
  };
  const result = {
    manifest: {
      documentType: 'codex-security.scan-manifest',
      schemaVersion: '1.0',
      scan: {
        id: 'scan-123',
        producer: { name: 'codex-security', version: '0.1.22' },
        status: 'completed',
        startedAt: '2026-01-01T12:00:00Z',
        completedAt: '2026-01-01T12:00:05Z',
        target: { kind: 'git_revision', targetId: 'target-123', revision: 'recorded-revision' },
        scope: { includePaths: [], excludePaths: [], limitations: [] },
      },
    },
    findings,
    coverage: {
      documentType: 'codex-security.coverage',
      schemaVersion: '1.0',
      scanId: 'scan-123',
      mode: 'repository',
      completeness: 'complete',
      includePaths: [],
      excludePaths: [],
      surfaces: [],
      explicitExclusions: [],
      deferred: [],
    },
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
      model: 'gpt-5.6-sol',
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
    toJSON: () => ({
      manifest: result.manifest,
      findings: result.findings,
      coverage: result.coverage,
      scanDir: result.scanDir,
      threadId: result.threadId,
      reportPath: result.reportPath,
      artifactsDir: result.artifactsDir,
      sarifPath: result.sarifPath,
      cost: result.cost,
      turn: result.turnResult,
    }),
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
    mockPreflight.mockResolvedValue({
      repository: '/repo',
      model: 'test-model',
      reasoningEffort: 'high',
      authentication: { mode: 'chatgpt' },
      outputDir: null,
    });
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
        preflight: mockPreflight,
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

  describe('local setup checks', () => {
    it('skips SDK loading when setup is already canceled', async () => {
      const controller = new AbortController();
      controller.abort();

      const result = await new OpenAICodexSecurityProvider().checkSetup(undefined, {
        abortSignal: controller.signal,
      });

      expect(result).toMatchObject({
        success: false,
        response: {
          metadata: {
            codexSecurity: { status: 'canceled', diagnostics: { phase: 'setup' } },
          },
        },
      });
      expect(importModule).not.toHaveBeenCalled();
      expect(MockCodexSecurity).not.toHaveBeenCalled();
    });

    it.each(['security-scan', 'validation'] as const)(
      'forwards setup cancellation and disposes the %s client once',
      async (operation) => {
        const controller = new AbortController();
        const removeListener = vi.spyOn(controller.signal, 'removeEventListener');
        let entered!: () => void;
        const started = new Promise<void>((resolve) => {
          entered = resolve;
        });
        mockPreflight.mockImplementation(
          (_repository: string, options: { signal: AbortSignal }) =>
            new Promise((_resolve, reject) => {
              options.signal.addEventListener('abort', () => reject(options.signal.reason), {
                once: true,
              });
              entered();
            }),
        );
        const provider = new OpenAICodexSecurityProvider({ config: { operation } });
        const pending = provider.checkSetup(undefined, { abortSignal: controller.signal });
        await started;

        controller.abort(new Error('Setup canceled by caller'));
        const result = await pending;

        expect(mockPreflight).toHaveBeenCalledWith(
          expect.any(String),
          expect.objectContaining({ signal: controller.signal }),
        );
        expect(result).toMatchObject({
          success: false,
          response: {
            error: expect.stringContaining('Setup canceled by caller'),
            metadata: {
              codexSecurity: { status: 'canceled', diagnostics: { phase: 'setup' } },
            },
          },
        });
        expect(removeListener).toHaveBeenCalledWith('abort', expect.any(Function));
        expect(mockClose).toHaveBeenCalledOnce();
        await provider.cleanup();
        expect(mockClose).toHaveBeenCalledOnce();
        expect(mockRun).not.toHaveBeenCalled();
        expect(mockValidate).not.toHaveBeenCalled();
      },
    );

    it('does not allocate a client if cancellation arrives during SDK loading', async () => {
      const controller = new AbortController();
      let finishLoading!: (value: typeof mockModule) => void;
      vi.mocked(importModule).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishLoading = resolve;
          }),
      );
      const pending = new OpenAICodexSecurityProvider().checkSetup(undefined, {
        abortSignal: controller.signal,
      });
      // The module import is entered synchronously before the first await in setup.
      expect(importModule).toHaveBeenCalledOnce();

      controller.abort();
      finishLoading(mockModule);
      const result = await pending;

      expect(result.response?.metadata?.codexSecurity).toMatchObject({ status: 'canceled' });
      expect(MockCodexSecurity).not.toHaveBeenCalled();
      expect(mockPreflight).not.toHaveBeenCalled();
      expect(mockRun).not.toHaveBeenCalled();
    });

    it('checks SDK paths and options without running workloads or inference', async () => {
      const provider = new OpenAICodexSecurityProvider({
        config: { repository: '/repo', model: 'test-model', max_cost_usd: 1 },
      });
      const result = await provider.checkSetup();
      expect(result).toMatchObject({
        success: true,
        details: {
          check: 'local-preflight',
          repository: '/repo',
          model: 'test-model',
          sdkVersion: mockModule.VERSION,
        },
      });
      expect(result.message).toContain('have not been verified');
      expect(mockPreflight).toHaveBeenCalledWith(
        '/repo',
        expect.objectContaining({ target: 'repository', mode: 'standard', maxCostUsd: 1 }),
      );
      expect(mockRun).not.toHaveBeenCalled();
      expect(mockValidate).not.toHaveBeenCalled();
      expect(mockClose).toHaveBeenCalledOnce();
    });

    it('reports local failures and closes the SDK without starting an operation', async () => {
      mockPreflight.mockRejectedValue(new Error('Repository does not exist'));
      const result = await new OpenAICodexSecurityProvider().checkSetup();
      expect(result).toMatchObject({
        success: false,
        message: expect.stringContaining('Repository does not exist'),
      });
      expect(mockRun).not.toHaveBeenCalled();
      expect(mockValidate).not.toHaveBeenCalled();
      expect(mockClose).toHaveBeenCalledOnce();
    });

    it('does not fall back to an operation when an older SDK lacks preflight', async () => {
      MockCodexSecurity.mockImplementationOnce(function () {
        return { run: mockRun, validate: mockValidate, close: mockClose };
      });
      const result = await new OpenAICodexSecurityProvider().checkSetup();
      expect(result).toMatchObject({
        success: false,
        message: expect.stringContaining('does not support local preflight'),
      });
      expect(mockRun).not.toHaveBeenCalled();
      expect(mockValidate).not.toHaveBeenCalled();
      expect(mockClose).toHaveBeenCalledOnce();
    });

    it('does not invent test-row variables during setup', async () => {
      const result = await new OpenAICodexSecurityProvider({
        config: { repository: '{{repository}}' },
      }).checkSetup();
      expect(result).toMatchObject({
        success: false,
        message: expect.stringContaining('concrete configuration'),
      });
      expect(MockCodexSecurity).not.toHaveBeenCalled();
    });

    it('rejects provider-scoped auth without loading the SDK', async () => {
      const result = await new OpenAICodexSecurityProvider({
        env: { OPENAI_API_KEY: 'dummy-scoped-setup-key' },
      }).checkSetup();
      expect(result).toMatchObject({
        success: false,
        message: expect.stringContaining('process environment'),
      });
      expect(MockCodexSecurity).not.toHaveBeenCalled();
    });

    it('rejects incomplete diff configuration before preflight', async () => {
      const result = await new OpenAICodexSecurityProvider({
        config: { operation: 'security-diff-scan' },
      }).checkSetup();
      expect(result).toMatchObject({
        success: false,
        message: expect.stringContaining('requires base_ref'),
      });
      expect(mockPreflight).not.toHaveBeenCalled();
      expect(mockRun).not.toHaveBeenCalled();
      expect(mockClose).toHaveBeenCalledOnce();
    });

    it('checks validation finding-file existence without reading or validating the finding', async () => {
      const stat = vi
        .spyOn(fs, 'stat')
        .mockResolvedValue({ isFile: () => true } as Awaited<ReturnType<typeof fs.stat>>);
      const read = vi.spyOn(fs, 'readFile');
      const result = await new OpenAICodexSecurityProvider({
        config: { operation: 'validation', finding_file: '/repo/finding.json', max_cost_usd: 1 },
      }).checkSetup();
      expect(result.success).toBe(true);
      expect(stat).toHaveBeenCalledWith('/repo/finding.json');
      expect(read).not.toHaveBeenCalled();
      expect(mockPreflight).toHaveBeenCalledWith(process.cwd(), {});
      expect(mockRun).not.toHaveBeenCalled();
      expect(mockValidate).not.toHaveBeenCalled();
    });

    it('rejects a directory used as a finding file', async () => {
      vi.spyOn(fs, 'stat').mockResolvedValue({ isFile: () => false } as Awaited<
        ReturnType<typeof fs.stat>
      >);
      const result = await new OpenAICodexSecurityProvider({
        config: { operation: 'validation', finding_file: '/repo' },
      }).checkSetup();
      expect(result).toMatchObject({
        success: false,
        message: expect.stringContaining('regular file'),
      });
      expect(mockPreflight).not.toHaveBeenCalled();
      expect(mockValidate).not.toHaveBeenCalled();
    });
  });

  describe('reliable setup and progress', () => {
    it('resolves the same row variables and merged config for setup and execution', async () => {
      const provider = new OpenAICodexSecurityProvider({
        config: { repository: '{{repository}}', model: '{{model}}', paths: ['{{scope}}'] },
      });
      const context: CallApiContextParams = {
        prompt: {
          raw: 'Scan',
          label: 'Scan',
          config: { paths: ['{{overriddenScope}}'], max_cost_usd: 2 },
        },
        vars: {
          repository: '/row/repo',
          model: 'row-model',
          scope: 'unused',
          overriddenScope: 'src',
        },
      };
      expect(provider.checkSetupOnEval).toBe(true);
      expect((await provider.checkSetup(context)).success).toBe(true);
      expect((await provider.callApi('Scan', context)).error).toBeUndefined();
      expect(mockPreflight).toHaveBeenCalledWith(
        '/row/repo',
        expect.objectContaining({ target: ['src'], maxCostUsd: 2 }),
      );
      expect(mockRun).toHaveBeenCalledWith(
        '/row/repo',
        expect.objectContaining({ target: ['src'], maxCostUsd: 2 }),
      );
      expect(MockCodexSecurity).toHaveBeenCalledTimes(2);
      expect(MockCodexSecurity).toHaveBeenNthCalledWith(1, {
        codexOverrides: { model: 'row-model' },
      });
      expect(MockCodexSecurity).toHaveBeenNthCalledWith(2, {
        codexOverrides: { model: 'row-model' },
      });
    });

    it('does not memoize setup failures and records a replayable setup outcome', async () => {
      mockPreflight.mockRejectedValueOnce(new Error('Local path unavailable'));
      const provider = new OpenAICodexSecurityProvider();
      const first = await provider.checkSetup({
        vars: { repository: '/row/repo' },
        prompt: { raw: '', label: '' },
      });
      expect(first.response).toMatchObject({
        error: expect.stringContaining('Local path unavailable'),
        metadata: {
          codexSecurity: {
            status: 'failed',
            findings: null,
            diagnostics: { phase: 'setup', warningAvailability: 'unknown' },
          },
        },
      });
      expect(first.response?.metadata?.codexSecurityReplay).toMatchObject({
        payloadSha256: null,
        result: first.response?.metadata?.codexSecurity,
      });
      expect((await provider.checkSetup()).success).toBe(true);
      expect(mockPreflight).toHaveBeenCalledTimes(2);
      expect(mockPreflight.mock.calls[0][0]).toBe('/row/repo');
      expect(mockRun).not.toHaveBeenCalled();
    });

    it('reports only coarse observed progress and isolates observer exceptions', async () => {
      const onProgress = vi.fn((_progress: { phase: string }) => {
        throw new Error('UI observer failed');
      });
      mockRun.mockImplementation(async (_repository, options) => {
        options.onProgress({
          phase: 'discovery',
          privateMessage: 'hidden evidence',
          path: '/private/path',
        });
        options.onCost({
          model: 'observed-model',
          inputTokens: 10,
          outputTokens: 5,
          estimatedUsd: 0.02,
        });
        options.onWarning('Private warning text remains only in final evidence');
        options.onProgress({ phase: '/private/unknown-stage' });
        return createScanResult();
      });
      const provider = new OpenAICodexSecurityProvider();
      expect(provider.supportsProgress).toBe(true);
      const response = await provider.callApi('Scan', undefined, { onProgress });
      expect(response.error).toBeUndefined();
      const updates = onProgress.mock.calls.map(([progress]) => progress);
      expect(updates).toEqual([
        { phase: 'configuration', elapsedMs: expect.any(Number) },
        { phase: 'setup', elapsedMs: expect.any(Number) },
        { phase: 'scan', elapsedMs: expect.any(Number) },
        { phase: 'discovery', elapsedMs: expect.any(Number) },
        { phase: 'discovery', elapsedMs: expect.any(Number), estimatedCostUsd: 0.02 },
        {
          phase: 'discovery',
          elapsedMs: expect.any(Number),
          estimatedCostUsd: 0.02,
          warningCount: 1,
        },
      ]);
      expect(JSON.stringify(updates)).not.toContain('private');
      expect(response.metadata?.codexSecurity?.diagnostics).toEqual({
        phase: 'scan',
        warningAvailability: 'observed',
      });
    });

    it('isolates rejected asynchronous progress observers', async () => {
      const onProgress = vi.fn(async () => {
        throw new Error('Async observer failure');
      });
      const result = await new OpenAICodexSecurityProvider().callApi('Scan', undefined, {
        onProgress,
      });
      expect(result.error).toBeUndefined();
      expect(onProgress).toHaveBeenCalled();
    });

    it('distinguishes local configuration failures from SDK setup failures', async () => {
      const provider = new OpenAICodexSecurityProvider();
      const invalid = await provider.callApi('Scan', {
        prompt: { raw: '', label: '', config: { max_cost_usd: -1 } },
        vars: {},
      });
      expect(invalid.metadata?.codexSecurity?.diagnostics?.phase).toBe('configuration');
      vi.mocked(resolvePackageEntryPoint).mockReturnValue(null);
      const unavailable = await provider.callApi('Scan');
      expect(unavailable.metadata?.codexSecurity?.diagnostics?.phase).toBe('setup');
      expect(unavailable.metadata?.codexSecurity?.status).toBe('failed');
      expect(mockRun).not.toHaveBeenCalled();
    });
  });

  describe('result accounting', () => {
    it('retains cost uncertainty without converting unreported cache writes into zero', async () => {
      const cost = {
        model: 'test-model',
        inputTokens: 10,
        outputTokens: 5,
        cachedInputTokens: 0,
        cacheWriteInputTokens: 0,
        cacheWriteInputTokensReported: false,
        estimatedUsd: 0.01,
        estimatedUsdRange: { min: 0.01, max: 0.02, context: 'unknown' },
      };
      mockRun.mockResolvedValue(createScanResult({ cost }));
      const response = await new OpenAICodexSecurityProvider().callApi('Synthetic result');
      expect(response.metadata?.codexSecurity).toMatchObject({
        cost: { baselineUsd: 0.01, range: { minUsd: 0.01, maxUsd: 0.02 } },
        usage: { cacheWriteInput: null },
      });
      expect(response.tokenUsage?.completionDetails).not.toHaveProperty('cacheCreationInputTokens');
    });

    it('omits unreported cache writes when falling back to raw usage without pricing', async () => {
      mockRun.mockResolvedValue(
        createScanResult({
          cost: undefined,
          turnResult: {
            usage: {
              input_tokens: 10,
              output_tokens: 5,
              cache_write_input_tokens: 0,
              cache_write_input_tokens_reported: false,
            },
          },
        }),
      );
      const response = await new OpenAICodexSecurityProvider().callApi('Synthetic result');
      expect(response.cost).toBeUndefined();
      expect(response.tokenUsage).toMatchObject({ prompt: 10, completion: 5 });
      expect(response.tokenUsage?.completionDetails).toBeUndefined();
    });

    it('retains warnings, output directory and cost after SDK failure', async () => {
      const cost = {
        model: 'test-model',
        inputTokens: 10,
        outputTokens: 5,
        estimatedUsd: 0.01,
        estimatedUsdRange: { min: 0.01, max: 0.02, context: 'unknown' },
      };
      mockRun.mockImplementation(async (_repository, options) => {
        options.onOutputDirReady('/tmp/incomplete-output');
        options.onWarning('Incomplete coverage');
        options.onProgress({ phase: 'discovery' });
        options.onCost(cost);
        throw new Error('Interrupted');
      });
      const response = await new OpenAICodexSecurityProvider().callApi('Synthetic result');
      expect(response.metadata).toMatchObject({
        codexSecurity: {
          source: { kind: 'sdk' },
          status: 'failed',
          versions: { sdk: mockModule.VERSION },
          cost: { baselineUsd: 0.01, range: { minUsd: 0.01, maxUsd: 0.02 } },
          artifacts: [{ kind: 'scanDir', path: '/tmp/incomplete-output' }],
          warnings: ['Incomplete coverage'],
        },
        progress: { phase: 'discovery' },
      });
      expect(response.error).toContain('Interrupted');
      expect(response.retryable).toBeUndefined();
    });

    it('identifies validation results with SDK provenance', async () => {
      const response = await new OpenAICodexSecurityProvider({
        config: { operation: 'validation' },
      }).callApi('Synthetic finding');
      expect(response.metadata).toMatchObject({
        codexSecurity: {
          source: { kind: 'sdk' },
          versions: { sdk: mockModule.VERSION },
          operation: 'validation',
        },
      });
      expect(response.cost).toBeUndefined();
      expect(response.tokenUsage).toBeUndefined();
    });
  });

  describe('saved report files', () => {
    it.each(['{{report}}', '', null, 42])(
      'classifies merged report_file %j as local before validation or rendering',
      (report_file) => {
        const provider = new OpenAICodexSecurityProvider({ config: { repository: '/native' } });
        expect(provider.isHistoricalReplay()).toBe(false);
        expect(
          provider.isHistoricalReplay({
            vars: {},
            prompt: { raw: '', label: '', config: { report_file } },
          }),
        ).toBe(true);
        expect(importModule).not.toHaveBeenCalled();
        expect(mockRun).not.toHaveBeenCalled();
      },
    );

    it('classifies base imports but resumes native scheduling for an explicit undefined row override', () => {
      const provider = new OpenAICodexSecurityProvider({ config: { report_file: '{{report}}' } });
      expect(provider.isHistoricalReplay()).toBe(true);
      expect(
        provider.isHistoricalReplay({
          vars: {},
          prompt: { raw: '', label: '', config: { report_file: undefined } },
        }),
      ).toBe(false);
      expect(importModule).not.toHaveBeenCalled();
    });
    let reportDirectory: string;

    beforeEach(async () => {
      reportDirectory = await fs.mkdtemp(path.join(os.tmpdir(), 'promptfoo-security-report-'));
      // A saved report must work even when neither the SDK nor scoped auth is available.
      vi.mocked(resolvePackageEntryPoint).mockReturnValue(null);
    });

    afterEach(async () => {
      await fs.rm(reportDirectory, { recursive: true, force: true });
    });

    async function saveReport(data: unknown, filename = 'report.json') {
      const file = path.join(reportDirectory, filename);
      const contents = JSON.stringify(data);
      await fs.writeFile(file, contents);
      return { file, contents };
    }

    function mockReportHandle() {
      const handle = {
        stat: vi.fn().mockResolvedValue({ size: 0, isFile: () => true }),
        read: vi.fn(),
        close: vi.fn().mockResolvedValue(undefined),
      };
      vi.spyOn(fs, 'open').mockResolvedValue(
        handle as unknown as Awaited<ReturnType<typeof fs.open>>,
      );
      return handle;
    }

    it.each(['completed', 'failed'])(
      'counts a %s report import as a logical invocation without incurring a model request',
      async (status) => {
        const raw = createScanResult().toJSON();
        const { file } = await saveReport({
          ...raw,
          manifest: { ...raw.manifest, scan: { ...raw.manifest.scan, status } },
        });
        const response = await new OpenAICodexSecurityProvider({
          config: { report_file: file },
        }).callApi('Import');
        const usage = createEmptyTokenUsage();

        accumulateResponseTokenUsage(usage, response);

        expect(usage).toMatchObject({
          total: 0,
          numRequests: 1,
          incurredTokenUsage: { total: 0, numRequests: 0 },
        });
        expect(response.tokenUsage).toEqual({ incurredTokenUsage: { numRequests: 0 } });
        expect(response.incurredCost).toBe(0);
        expect(response.metadata?.codexSecurity).toMatchObject({
          status,
          cost: { baselineUsd: 0.012 },
          usage: { total: 140 },
        });
        expect(importModule).not.toHaveBeenCalled();
      },
    );

    it('replays runtime-only evidence without duplicating the canonical payload in metadata', async () => {
      vi.mocked(resolvePackageEntryPoint).mockReturnValue(
        '/packages/@openai/codex-security/dist/index.js',
      );
      mockRun.mockImplementation(async (_repository, options) => {
        options.onWarning('Observed publication recovery');
        return createScanResult();
      });
      const native = await new OpenAICodexSecurityProvider({
        config: { operation: 'deep-security-scan' },
      }).callApi('Scan');
      expect(native.error).toBeUndefined();
      expect(native.metadata?.codexSecurityReplay).not.toHaveProperty('payload');
      const envelope = { ...native.metadata?.codexSecurityReplay, payload: native.raw ?? null };
      expect(CodexSecurityReplaySchema.safeParse(envelope).success).toBe(true);
      const { file, contents } = await saveReport(envelope);
      vi.mocked(importModule).mockClear();
      const imported = await new OpenAICodexSecurityProvider({
        config: { report_file: file },
      }).callApi('Replay');
      expect(imported.error).toBeUndefined();
      expect(imported.raw).toEqual(native.raw);
      expect(imported.output).toEqual(native.output);
      expect(imported.metadata?.codexSecurity).toEqual({
        ...native.metadata?.codexSecurity,
        source: {
          kind: 'saved-report',
          mocked: false,
          file,
          sha256: createHash('sha256').update(contents).digest('hex'),
        },
      });
      expect(imported.metadata?.codexSecurity).toMatchObject({
        operation: 'deep-security-scan',
        warnings: ['Observed publication recovery'],
        diagnostics: { warningAvailability: 'observed' },
      });
      expect(imported.incurredCost).toBe(0);
      expect(imported.retryable).toBe(false);
      expect(imported.cost).toBeUndefined();
      expect(imported.tokenUsage).toEqual({ incurredTokenUsage: { numRequests: 0 } });
      expect(importModule).not.toHaveBeenCalled();
    });

    it.each([false, true])(
      'replays failures without canonical reports and preserves cancellation: %s',
      async (cancel) => {
        vi.mocked(resolvePackageEntryPoint).mockReturnValue(
          '/packages/@openai/codex-security/dist/index.js',
        );
        const controller = new AbortController();
        mockRun.mockImplementation(async (_repository, options) => {
          options.onCost({
            model: 'recorded-model',
            inputTokens: 100,
            outputTokens: 50,
            estimatedUsd: 0.02,
          });
          options.onWarning('Canonical artifact unavailable');
          if (cancel) {
            controller.abort();
          }
          throw new Error('Publication did not complete');
        });
        const native = await new OpenAICodexSecurityProvider().callApi('Scan', undefined, {
          abortSignal: controller.signal,
        });
        const { file } = await saveReport({
          ...native.metadata?.codexSecurityReplay,
          payload: native.raw ?? null,
        });
        vi.mocked(importModule).mockClear();
        const imported = await new OpenAICodexSecurityProvider({
          config: { report_file: file },
        }).callApi('Replay');
        expect(imported.error).toBe(native.error);
        expect(imported.output).toBeUndefined();
        expect(imported.raw).toBeUndefined();
        expect(imported.incurredCost).toBe(0);
        expect(imported.cost).toBeUndefined();
        expect(imported.tokenUsage).toEqual({ incurredTokenUsage: { numRequests: 0 } });
        expect(imported.metadata?.codexSecurity).toMatchObject({
          status: cancel ? 'canceled' : 'failed',
          findings: null,
          cost: { baselineUsd: 0.02 },
          usage: { total: 150 },
          diagnostics: { phase: 'scan', warningAvailability: 'observed' },
        });
        expect(importModule).not.toHaveBeenCalled();
      },
    );

    it.each(['HTTP 429 from recorded service', 'Recorded rate limit exceeded'])(
      'preserves a failed replay through the scheduler despite its historical error: %s',
      async (message) => {
        vi.mocked(resolvePackageEntryPoint).mockReturnValue(
          '/packages/@openai/codex-security/dist/index.js',
        );
        mockRun.mockImplementation(async (_repository, options) => {
          options.onCost({ inputTokens: 10, outputTokens: 5, estimatedUsd: 0.01 });
          options.onWarning('Recorded warning');
          throw new Error(message);
        });
        const native = await new OpenAICodexSecurityProvider().callApi('Unit fixture');
        const { file } = await saveReport({
          ...native.metadata?.codexSecurityReplay,
          payload: null,
        });
        vi.mocked(importModule).mockClear();
        const provider = new OpenAICodexSecurityProvider({
          // Even maxRetries: 0 previously replaced the evidence with RateLimitExhaustedError.
          config: { report_file: file, maxRetries: 0 },
        });
        const call = vi.spyOn(provider, 'callApi');
        const restoreEnv = mockProcessEnv({ PROMPTFOO_DISABLE_ADAPTIVE_SCHEDULER: 'false' });
        const registry = new RateLimitRegistry({ maxConcurrency: 1 });
        try {
          const imported = await wrapProviderWithRateLimiting(provider, registry).callApi('Replay');
          expect(imported.error).toBe(native.error);
          expect(imported.incurredCost).toBe(0);
          expect(imported.retryable).toBe(false);
          expect(imported.metadata?.codexSecurity).toEqual({
            ...native.metadata?.codexSecurity,
            source: expect.objectContaining({ kind: 'saved-report', file }),
          });
          expect(imported.metadata?.codexSecurityReplay).toMatchObject({
            payloadSha256: null,
            result: imported.metadata?.codexSecurity,
          });
          expect(imported.cost).toBeUndefined();
          expect(imported.tokenUsage).toEqual({ incurredTokenUsage: { numRequests: 0 } });
          expect(call).toHaveBeenCalledOnce();
          expect(importModule).not.toHaveBeenCalled();
          expect(registry.getMetrics()).toEqual({});
        } finally {
          registry.dispose();
          restoreEnv();
        }
      },
    );

    it('keeps an import-read error terminal even when its filename resembles a rate limit', async () => {
      const provider = new OpenAICodexSecurityProvider({
        config: { report_file: path.join(reportDirectory, 'missing-429.json'), maxRetries: 0 },
      });
      const open = vi.spyOn(fs, 'open');
      const restoreEnv = mockProcessEnv({ PROMPTFOO_DISABLE_ADAPTIVE_SCHEDULER: 'false' });
      const registry = new RateLimitRegistry({ maxConcurrency: 1 });
      try {
        const response = await wrapProviderWithRateLimiting(provider, registry).callApi('Replay');

        expect(response).toMatchObject({
          error: expect.stringContaining('missing-429.json'),
          retryable: false,
          incurredCost: 0,
          tokenUsage: { incurredTokenUsage: { numRequests: 0 } },
          metadata: { codexSecurity: { source: { kind: 'saved-report' }, status: 'failed' } },
        });
        expect(open).toHaveBeenCalledOnce();
        expect(importModule).not.toHaveBeenCalled();
      } finally {
        registry.dispose();
        restoreEnv();
      }
    });

    it('checks merged report templates and preserves import provenance on setup failure', async () => {
      const { file } = await saveReport(createScanResult().toJSON());
      const provider = new OpenAICodexSecurityProvider({ config: { repository: '{{dormant}}' } });
      const context: CallApiContextParams = {
        prompt: { raw: '', label: '', config: { report_file: '{{file}}' } },
        vars: { file },
      };
      expect((await provider.checkSetup(context)).success).toBe(true);
      const failed = await provider.checkSetup({ ...context, vars: {} });
      expect(failed.response).toMatchObject({
        incurredCost: 0,
        tokenUsage: { incurredTokenUsage: { numRequests: 0 } },
        metadata: {
          codexSecurity: {
            source: { kind: 'saved-report' },
            status: 'failed',
            diagnostics: { phase: 'setup' },
          },
        },
      });
      expect(importModule).not.toHaveBeenCalled();
    });

    it('loads original evidence and provenance without new inference or scan accounting', async () => {
      const raw = createScanResult().toJSON();
      const { file, contents } = await saveReport(raw);
      const provider = new OpenAICodexSecurityProvider({
        config: { report_file: file },
        env: { OPENAI_API_KEY: 'unused-scoped-key' },
      });

      const response = await provider.callApi('Compare existing evidence');

      expect(response.error).toBeUndefined();
      expect(JSON.parse(response.output)).toEqual(raw);
      expect(response.raw).toEqual(raw);
      expect(response).toMatchObject({ format: 'json', incurredCost: 0 });
      expect(response.cost).toBeUndefined();
      expect(response.tokenUsage).toEqual({ incurredTokenUsage: { numRequests: 0 } });
      expect(response.latencyMs).toBeUndefined();
      expect(response.metadata?.codexSecurity).toMatchObject({
        source: {
          kind: 'saved-report',
          file,
          sha256: createHash('sha256').update(contents).digest('hex'),
          mocked: false,
        },
        scanId: 'scan-123',
        status: 'completed',
        versions: { sdk: null, plugin: '0.1.22' },
        findings: { total: 1, bySeverity: { high: 1 } },
        coverage: { completeness: 'complete' },
        cost: { baselineUsd: 0.012 },
        usage: { input: 100, output: 40, total: 140 },
        elapsedMs: 5000,
        target: { revision: 'recorded-revision' },
      });
      expect(CodexSecurityResultSchema.safeParse(response.metadata?.codexSecurity).success).toBe(
        true,
      );
      expect(resolvePackageEntryPoint).not.toHaveBeenCalled();
      expect(importModule).not.toHaveBeenCalled();
      expect(MockCodexSecurity).not.toHaveBeenCalled();
      expect(mockRun).not.toHaveBeenCalled();
      expect(mockValidate).not.toHaveBeenCalled();
      expect(mockPreflight).not.toHaveBeenCalled();
    });

    it('imports with dormant native templates after a successful local setup check', async () => {
      const { file } = await saveReport(createScanResult().toJSON());
      const provider = new OpenAICodexSecurityProvider({
        config: {
          report_file: file,
          repository: '{{repository}}',
          working_dir: '{{workingDirectory}}',
          paths: ['{{scope}}'],
          model: '{{model | unusedFilter}}',
          model_provider: '{{modelProvider}}',
          base_ref: '{{baseRef}}',
          head_ref: '{{headRef}}',
          output_dir: '{{outputDirectory}}',
          plugin_path: '{{pluginPath}}',
          python_path: '{{pythonPath}}',
          finding_file: '{{findingFile}}',
          knowledge_base_paths: ['{{knowledgeBase}}'],
          operation: '{{operation}}',
          model_reasoning_effort: '{{effort}}',
          max_cost_usd: '{{budget}}',
          auth: '{{auth}}',
        } as never,
      });

      expect((await provider.checkSetup()).success).toBe(true);
      const response = await provider.callApi('Compare', {
        prompt: { raw: 'Compare', label: 'Compare' },
        vars: {},
      });

      expect(response.error).toBeUndefined();
      expect(response.metadata?.codexSecurity?.source).toMatchObject({
        kind: 'saved-report',
        file,
      });
      expect(importModule).not.toHaveBeenCalled();
      expect(mockRun).not.toHaveBeenCalled();
      expect(mockValidate).not.toHaveBeenCalled();
    });

    it('renders only report inputs from mixed per-test configuration overrides', async () => {
      const { file } = await saveReport(createScanResult().toJSON());
      const provider = new OpenAICodexSecurityProvider({
        config: { repository: '{{repository}}', model: '{{model}}' },
      });
      const response = await provider.callApi('Compare', {
        prompt: {
          raw: 'Compare',
          label: 'Compare',
          config: {
            report_file: '{{reportName}}',
            basePath: '{{reportDirectory}}',
            paths: ['{{scope}}'],
            operation: '{{operation}}',
            model_reasoning_effort: '{{effort}}',
            max_cost_usd: '{{budget}}',
            timeout: 30_000,
          },
        },
        vars: { reportName: 'report.json', reportDirectory },
      });

      expect(response.error).toBeUndefined();
      expect(response.metadata?.codexSecurity?.source).toMatchObject({
        kind: 'saved-report',
        file,
      });
      expect(importModule).not.toHaveBeenCalled();
      expect(mockRun).not.toHaveBeenCalled();
    });

    it.each([
      ['repository', 42],
      ['paths', [null]],
      ['model', false],
      ['operation', '{{operation}}'],
      ['model_reasoning_effort', '{{effort}}'],
    ])('ignores dormant %s settings when importing a report', async (field, value) => {
      const { file } = await saveReport(createScanResult().toJSON());
      const provider = new OpenAICodexSecurityProvider();
      const context = {
        prompt: {
          raw: 'Compare',
          label: 'Compare',
          config: { report_file: file, [field as string]: value },
        },
        vars: {},
      };

      expect((await provider.checkSetup(context)).success).toBe(true);
      const response = await provider.callApi('Compare', context);

      expect(response.error).toBeUndefined();
      expect(response).toMatchObject({
        incurredCost: 0,
        tokenUsage: { incurredTokenUsage: { numRequests: 0 } },
        metadata: {
          codexSecurity: { source: { kind: 'saved-report', file }, status: 'completed' },
        },
      });
      expect(importModule).not.toHaveBeenCalled();
      expect(mockPreflight).not.toHaveBeenCalled();
      expect(mockRun).not.toHaveBeenCalled();
      expect(mockValidate).not.toHaveBeenCalled();
    });

    it('validates dormant settings when switching a report provider back to native mode', async () => {
      const { file } = await saveReport(createScanResult().toJSON());
      const provider = new OpenAICodexSecurityProvider({
        config: { report_file: file, operation: '{{operation}}', max_cost_usd: -1 } as never,
      });
      expect((await provider.checkSetup()).success).toBe(true);
      const context = {
        prompt: { raw: 'Scan', label: 'Scan', config: { report_file: undefined } },
        vars: { operation: 'security-scan' },
      };

      const setup = await provider.checkSetup(context);
      const response = await provider.callApi('Scan', context);

      expect(setup.success).toBe(false);
      expect(setup.response?.error).toContain('max_cost_usd');
      expect(response.error).toContain('max_cost_usd');
      expect(response.metadata?.codexSecurity?.source.kind).toBe('sdk');
      expect(importModule).not.toHaveBeenCalled();
      expect(mockRun).not.toHaveBeenCalled();
    });

    it.each(['missing', 'malformed'])(
      'fails closed for a %s report despite dormant native templates',
      async (kind) => {
        const file = path.join(reportDirectory, `${kind}.json`);
        if (kind === 'malformed') {
          await fs.writeFile(file, JSON.stringify({ manifest: {} }));
        }
        const provider = new OpenAICodexSecurityProvider({
          config: {
            report_file: file,
            operation: '{{operation}}',
            model_reasoning_effort: '{{effort}}',
          } as never,
        });

        const setup = await provider.checkSetup();
        const response = await provider.callApi('Compare');

        expect(setup.success).toBe(false);
        for (const failure of [setup.response, response]) {
          expect(failure?.error).toBeTruthy();
          expect(failure?.error).not.toContain(
            'Invalid OpenAI Codex Security provider configuration',
          );
          expect(failure?.output).toBeUndefined();
          expect(failure?.metadata?.codexSecurity).toMatchObject({
            source: { kind: 'saved-report', file },
            status: 'failed',
          });
        }
        expect(importModule).not.toHaveBeenCalled();
        expect(mockPreflight).not.toHaveBeenCalled();
        expect(mockRun).not.toHaveBeenCalled();
        expect(mockValidate).not.toHaveBeenCalled();
      },
    );

    it.each(['{{missingReport}}', '{{report | unusedFilter}}', '', null, 42])(
      'keeps import provenance when a report override cannot render or validate: %s',
      async (reportFile) => {
        const provider = new OpenAICodexSecurityProvider();
        const context = {
          prompt: { raw: 'Compare', label: 'Compare', config: { report_file: reportFile } },
          vars: {},
        };

        expect((await provider.checkSetup(context)).success).toBe(false);
        const response = await provider.callApi('Compare', context);

        expect(response.error).toBeDefined();
        expect(response).toMatchObject({
          incurredCost: 0,
          tokenUsage: { incurredTokenUsage: { numRequests: 0 } },
          metadata: { codexSecurity: { source: { kind: 'saved-report' }, status: 'failed' } },
        });
        expect(response.metadata?.codexSecurity?.operation).toBeNull();
        expect(importModule).not.toHaveBeenCalled();
        expect(mockRun).not.toHaveBeenCalled();
      },
    );

    it.each([
      { report_file: '' },
      { report_file: null },
      { report_file: 42 },
      { report_file: 'report.json', basePath: false },
    ])('validates active report inputs in the constructor: %j', (config) => {
      expect(
        () =>
          new OpenAICodexSecurityProvider({
            config: { operation: '{{operation}}', ...config } as never,
          }),
      ).toThrow('Invalid OpenAI Codex Security provider configuration');
      expect(importModule).not.toHaveBeenCalled();
    });

    it('renders native inputs when a per-test override removes saved-report mode', async () => {
      const { file } = await saveReport(createScanResult().toJSON());
      vi.mocked(resolvePackageEntryPoint).mockReturnValue(
        '/packages/@openai/codex-security/dist/index.js',
      );
      const provider = new OpenAICodexSecurityProvider({
        config: { report_file: file, operation: 'deep-security-scan', max_cost_usd: 2 },
      });
      const response = await provider.callApi('Scan', {
        prompt: {
          raw: 'Scan',
          label: 'Scan',
          config: { report_file: undefined, repository: '/repos/{{service}}' },
        },
        vars: { service: 'example' },
      });

      expect(response.error).toBeUndefined();
      expect(response.metadata?.codexSecurity?.source.kind).toBe('sdk');
      expect(response.metadata?.codexSecurity?.operation).toBe('deep-security-scan');
      expect(mockRun).toHaveBeenCalledWith('/repos/example', expect.any(Object));
    });

    it('resolves relative files against the explicit provider base path', async () => {
      const { file } = await saveReport(createScanResult().toJSON());
      cliState.basePath = path.join(reportDirectory, 'unrelated');
      const response = await new OpenAICodexSecurityProvider({
        config: { basePath: reportDirectory, report_file: './report.json' },
      }).callApi('Compare');

      expect(response.error).toBeUndefined();
      expect(response.metadata?.codexSecurity?.source.file).toBe(file);
    });

    it('resolves relative files against the configuration directory and renders row variables', async () => {
      const { file } = await saveReport(createScanResult().toJSON());
      cliState.basePath = reportDirectory;
      const response = await new OpenAICodexSecurityProvider({
        config: { report_file: '{{reportName}}' },
      }).callApi('Compare', {
        prompt: { raw: 'Compare', label: 'Compare' },
        vars: { reportName: 'report.json' },
      });

      expect(response.error).toBeUndefined();
      expect(response.metadata?.codexSecurity?.source.file).toBe(file);
      expect(mockRun).not.toHaveBeenCalled();
    });

    it('checks a saved report without loading the SDK or checking authentication', async () => {
      const { file } = await saveReport(createScanResult().toJSON());
      const response = await new OpenAICodexSecurityProvider({
        config: { report_file: file },
        env: { OPENAI_API_KEY: 'unused-scoped-key' },
      }).checkSetup();

      expect(response.success).toBe(true);
      expect(importModule).not.toHaveBeenCalled();
      expect(mockPreflight).not.toHaveBeenCalled();
      expect(mockRun).not.toHaveBeenCalled();
      expect(mockValidate).not.toHaveBeenCalled();
    });

    it('preserves unknown historical metrics instead of inferring them from provider configuration', async () => {
      const raw = createScanResult({ cost: null, turnResult: {} }).toJSON();
      const { startedAt: _start, completedAt: _end, ...scan } = raw.manifest.scan;
      const { file } = await saveReport({ ...raw, manifest: { ...raw.manifest, scan } });
      const response = await new OpenAICodexSecurityProvider({
        config: { report_file: file, model: 'configured-but-unobserved' },
      }).callApi('Compare');

      expect(response.error).toBeUndefined();
      expect(response.metadata?.codexSecurity).toMatchObject({
        model: null,
        versions: { sdk: null },
        cost: null,
        usage: null,
        elapsedMs: null,
      });
      expect(response.cost).toBeUndefined();
      expect(response.tokenUsage).toEqual({ incurredTokenUsage: { numRequests: 0 } });
      expect(response.latencyMs).toBeUndefined();
    });

    it('retains a recorded failed scan and partial coverage as historical evidence', async () => {
      const raw = createScanResult().toJSON();
      const { file } = await saveReport({
        ...raw,
        manifest: { ...raw.manifest, scan: { ...raw.manifest.scan, status: 'failed' } },
        coverage: { ...raw.coverage, completeness: 'partial' },
      });
      const response = await new OpenAICodexSecurityProvider({
        config: { report_file: file },
      }).callApi('Compare');

      // Importing does not turn a recorded operation failure into a successful provider call.
      expect(response.error).toBe('Recorded Codex Security operation failed.');
      expect(response.metadata?.codexSecurity).toMatchObject({
        status: 'failed',
        coverage: { completeness: 'partial' },
      });
    });

    it('keeps the operation unknown for scoped deep evidence while preserving its coverage mode', async () => {
      const raw = createScanResult().toJSON();
      const { file } = await saveReport({
        ...raw,
        coverage: { ...raw.coverage, mode: 'scoped_path' },
        findings: {
          ...raw.findings,
          findings: [
            {
              ...raw.findings.findings[0],
              extensions: { candidateId: 'recorded-deep-candidate' },
            },
          ],
        },
      });
      const response = await new OpenAICodexSecurityProvider({
        config: { report_file: file, operation: 'security-scan' },
      }).callApi('Compare');

      expect(response.error).toBeUndefined();
      expect(response.metadata?.codexSecurity).toMatchObject({
        operation: null,
        coverage: { mode: 'scoped_path' },
        findings: { total: 1 },
      });
    });

    it('loads a saved validation result without assigning unreported usage or SDK versions', async () => {
      const raw = {
        disposition: 'deferred',
        report: 'The recorded review needs more evidence.',
        outputDir: '/original-host/validation',
        threadId: 'recorded-thread',
      };
      const { file } = await saveReport(raw);
      const response = await new OpenAICodexSecurityProvider({
        config: { report_file: file },
      }).callApi('Compare');

      expect(response.error).toBeUndefined();
      expect(JSON.parse(response.output)).toEqual(raw);
      expect(response.metadata?.codexSecurity).toMatchObject({
        source: { kind: 'saved-report' },
        operation: 'validation',
        validation: { disposition: 'deferred' },
        cost: null,
        usage: null,
        elapsedMs: null,
        versions: { sdk: null, plugin: null },
      });
      expect(mockValidate).not.toHaveBeenCalled();
    });

    it.each([
      ['non-object JSON', () => []],
      ['unrecognized JSON', () => ({ unrelated: true })],
      [
        'wrong document type',
        () => {
          const raw = createScanResult().toJSON();
          return { ...raw, manifest: { ...raw.manifest, documentType: 'other' } };
        },
      ],
      [
        'unsupported schema version',
        () => {
          const raw = createScanResult().toJSON();
          return { ...raw, coverage: { ...raw.coverage, schemaVersion: '2.0' } };
        },
      ],
      [
        'mismatched scan identity',
        () => {
          const raw = createScanResult().toJSON();
          return { ...raw, findings: { ...raw.findings, scanId: 'different-scan' } };
        },
      ],
      [
        'missing findings array',
        () => {
          const raw = createScanResult().toJSON();
          return { ...raw, findings: { ...raw.findings, findings: null } };
        },
      ],
      ['validation without a report', () => ({ disposition: 'deferred' })],
      [
        'explicitly mocked evidence',
        () => {
          const raw = createScanResult().toJSON();
          return { ...raw, turn: { ...raw.turn, mock: true } };
        },
      ],
    ])('rejects %s without falling back to a native operation', async (_name, makeReport) => {
      const { file } = await saveReport(makeReport());
      const response = await new OpenAICodexSecurityProvider({
        config: { report_file: file },
      }).callApi('Compare');

      expect(response.error).toBeTruthy();
      expect(response.tokenUsage).toEqual({ incurredTokenUsage: { numRequests: 0 } });
      expect(response.output).toBeUndefined();
      expect(response.metadata?.codexSecurity).toMatchObject({
        source: { kind: 'saved-report', file },
        status: 'failed',
      });
      expect(importModule).not.toHaveBeenCalled();
      expect(mockRun).not.toHaveBeenCalled();
      expect(mockValidate).not.toHaveBeenCalled();
    });

    it('reports invalid JSON without falling back to an SDK call', async () => {
      const file = path.join(reportDirectory, 'broken.json');
      await fs.writeFile(file, '{broken');
      const response = await new OpenAICodexSecurityProvider({
        config: { report_file: file },
      }).callApi('Compare');

      expect(response.error).toBeTruthy();
      expect(response.tokenUsage).toEqual({ incurredTokenUsage: { numRequests: 0 } });
      expect(response.metadata?.codexSecurity?.source.kind).toBe('saved-report');
      expect(mockRun).not.toHaveBeenCalled();
      expect(importModule).not.toHaveBeenCalled();
    });

    it.each(['mock', 'synthetic', 'extensions', 'runtimeStatus'])(
      'rejects the explicit %s marker on otherwise valid saved evidence',
      async (marker) => {
        const raw = createScanResult().toJSON();
        const scan = raw.manifest.scan;
        const marked =
          marker === 'extensions'
            ? {
                ...raw,
                manifest: { ...raw.manifest, scan: { ...scan, extensions: { mock: true } } },
              }
            : marker === 'runtimeStatus'
              ? {
                  ...raw,
                  manifest: {
                    ...raw.manifest,
                    scan: { ...scan, scope: { ...scan.scope, runtimeStatus: 'mock' } },
                  },
                }
              : { ...raw, [marker]: true };
        const { file } = await saveReport(marked);
        const response = await new OpenAICodexSecurityProvider({
          config: { report_file: file },
        }).callApi('Compare');

        expect(response.error).toContain('mock');
        expect(response.output).toBeUndefined();
        expect(mockRun).not.toHaveBeenCalled();
        expect(importModule).not.toHaveBeenCalled();
      },
    );

    it('reports missing files and directory paths without any operation', async () => {
      for (const file of [path.join(reportDirectory, 'missing.json'), reportDirectory]) {
        const response = await new OpenAICodexSecurityProvider({
          config: { report_file: file },
        }).callApi('Compare');
        expect(response.error).toBeTruthy();
        expect(response.tokenUsage).toEqual({ incurredTokenUsage: { numRequests: 0 } });
        expect(response.metadata?.codexSecurity).toMatchObject({
          source: { kind: 'saved-report', file },
          status: 'failed',
        });
      }
      expect(mockRun).not.toHaveBeenCalled();
      expect(importModule).not.toHaveBeenCalled();
    });

    it('reads multiple bounded chunks from the same regular-file handle and closes it', async () => {
      const raw = { disposition: 'deferred', report: 'Recorded review. '.repeat(5000) };
      const { file, contents } = await saveReport(raw);
      const handle = await fs.open(file, 'r');
      const open = vi.spyOn(fs, 'open').mockResolvedValue(handle);
      const stat = vi.spyOn(handle, 'stat');
      const read = vi.spyOn(handle, 'read');
      const close = vi.spyOn(handle, 'close');
      const pathStat = vi.spyOn(fs, 'stat');
      const readFile = vi.spyOn(fs, 'readFile');

      const result = await readCodexSecurityReport(file);

      expect(result.raw).toEqual(raw);
      expect(result.summary.source.sha256).toBe(
        createHash('sha256').update(contents).digest('hex'),
      );
      expect(open).toHaveBeenCalledExactlyOnceWith(file, constants.O_RDONLY | constants.O_NONBLOCK);
      expect(stat).toHaveBeenCalledOnce();
      expect(read.mock.calls.length).toBeGreaterThan(2);
      expect(close).toHaveBeenCalledOnce();
      expect(pathStat).not.toHaveBeenCalled();
      expect(readFile).not.toHaveBeenCalled();
    });

    it('rejects an oversized sparse file before reading contents and closes its handle', async () => {
      const file = path.join(reportDirectory, 'oversized.json');
      const handle = await fs.open(file, 'w+');
      // Extending a sparse file exercises the size check without allocating report contents.
      await handle.truncate(64 * 1024 * 1024 + 1);
      vi.spyOn(fs, 'open').mockResolvedValue(handle);
      const read = vi.spyOn(handle, 'read');
      const close = vi.spyOn(handle, 'close');

      const response = await new OpenAICodexSecurityProvider({
        config: { report_file: file },
      }).callApi('Compare');

      expect(response.error).toContain('64 MiB maximum');
      expect(read).not.toHaveBeenCalled();
      expect(close).toHaveBeenCalledOnce();
      expect(importModule).not.toHaveBeenCalled();
    });

    it('enforces the byte cap if a file grows after the handle size check', async () => {
      const handle = mockReportHandle();
      handle.read.mockImplementation(async (buffer: Buffer, _offset: number, length: number) => ({
        buffer,
        bytesRead: length,
      }));

      await expect(readCodexSecurityReport('growing.json')).rejects.toThrow('64 MiB maximum');

      expect(handle.read).toHaveBeenCalledTimes(1025);
      expect(handle.read).toHaveBeenLastCalledWith(expect.any(Buffer), 0, 1, null);
      expect(handle.close).toHaveBeenCalledOnce();
    });

    it('rejects a non-regular opened file without reading and closes the handle', async () => {
      const handle = mockReportHandle();
      handle.stat.mockResolvedValue({ size: 0, isFile: () => false });

      await expect(readCodexSecurityReport('nonregular.json')).rejects.toThrow('regular JSON file');

      expect(handle.read).not.toHaveBeenCalled();
      expect(handle.close).toHaveBeenCalledOnce();
    });

    it.each(['stat', 'read'] as const)('closes the opened handle when %s fails', async (method) => {
      const handle = mockReportHandle();
      handle[method].mockRejectedValue(new Error('File operation failed'));

      await expect(readCodexSecurityReport('unreadable.json')).rejects.toThrow(
        'File operation failed',
      );

      expect(handle.close).toHaveBeenCalledOnce();
    });

    it.each(['execution', 'setup'] as const)(
      'forwards cancellation during saved report %s and closes the handle',
      async (stage) => {
        const controller = new AbortController();
        const handle = mockReportHandle();
        handle.read.mockImplementation(async (buffer: Buffer) => {
          controller.abort();
          return { buffer, bytesRead: 1 };
        });

        const provider = new OpenAICodexSecurityProvider({
          config: { report_file: path.join(reportDirectory, 'canceled.json') },
        });
        const response =
          stage === 'setup'
            ? (await provider.checkSetup(undefined, { abortSignal: controller.signal })).response!
            : await provider.callApi('Compare', undefined, { abortSignal: controller.signal });

        expect(response.error).toContain('aborted');
        expect(response.tokenUsage).toEqual({ incurredTokenUsage: { numRequests: 0 } });
        expect(response.metadata?.codexSecurity).toMatchObject({
          status: 'canceled',
          source: { kind: 'saved-report' },
        });
        expect(handle.read).toHaveBeenCalledOnce();
        expect(handle.close).toHaveBeenCalledOnce();
        expect(importModule).not.toHaveBeenCalled();
      },
    );

    it('honors cancellation before opening a saved report', async () => {
      const { file } = await saveReport(createScanResult().toJSON());
      const controller = new AbortController();
      controller.abort();
      const open = vi.spyOn(fs, 'open');
      await expect(readCodexSecurityReport(file, controller.signal)).rejects.toThrow('aborted');
      const response = await new OpenAICodexSecurityProvider({
        config: { report_file: file },
      }).callApi('Compare', undefined, { abortSignal: controller.signal });
      const setup = await new OpenAICodexSecurityProvider({
        config: { report_file: file },
      }).checkSetup(undefined, { abortSignal: controller.signal });

      expect(response.error).toContain('aborted');
      expect(response.tokenUsage).toEqual({ incurredTokenUsage: { numRequests: 0 } });
      expect(setup.response?.tokenUsage).toEqual({ incurredTokenUsage: { numRequests: 0 } });
      expect(setup.response?.metadata?.codexSecurity).toMatchObject({
        status: 'canceled',
        source: { kind: 'saved-report' },
      });
      expect(open).not.toHaveBeenCalled();
      expect(importModule).not.toHaveBeenCalled();
    });
  });
});
