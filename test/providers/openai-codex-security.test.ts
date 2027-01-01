import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { inspect } from 'node:util';

import {
  bundledPluginRoot,
  CodexSecurity,
  DiffTarget,
  estimateScanCost,
  ScanResult,
  type ScanResultOptions,
  type TurnResultMetadata,
  VERSION,
} from '@openai/codex-security';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  type MockInstance,
  onTestFinished,
  vi,
} from 'vitest';
import cliState from '../../src/cliState';
import * as esm from '../../src/esm';
import logger from '../../src/logger';
import {
  type OpenAICodexSecurityConfig,
  OpenAICodexSecurityProvider,
} from '../../src/providers/openai/codex-security';
import { providerRegistry } from '../../src/providers/providerRegistry';
import {
  accumulateResponseTokenUsage,
  createEmptyTokenUsage,
} from '../../src/util/tokenUsageUtils';
import { createDeferred, createTempDir, removeTempDir } from '../util/utils';

let mockRun: MockInstance<CodexSecurity['run']>;
let mockValidate: MockInstance<CodexSecurity['validate']>;
let mockClose: MockInstance<CodexSecurity['close']>;
const packageName = '@openai/codex-security';
const installHint = 'npm install promptfoo "@openai/codex-security@>=0.2.0 <0.16.0"';
const validation = {
  disposition: 'reportable',
  report: 'Finding verified',
  outputDir: '/tmp/security-validation',
  threadId: 'validation-thread',
} as const;

function scan(config: OpenAICodexSecurityConfig = {}) {
  return new OpenAICodexSecurityProvider({ config });
}

function directory() {
  const dir = createTempDir();
  onTestFinished(() => removeTempDir(dir));
  return dir;
}

function pending<T>() {
  const started = createDeferred<void>();
  const result = createDeferred<T>();
  const call = () => {
    started.resolve();
    return result.promise;
  };
  return { ...result, started: started.promise, call };
}

const exampleTurn = {
  model: 'gpt-5.6-sol',
  usage: {
    input_tokens: 100,
    cached_input_tokens: 25,
    cache_write_input_tokens: 10,
    output_tokens: 40,
  },
};

function createScanResult(turnResult: TurnResultMetadata = { ...exampleTurn }) {
  const scanDir = path.resolve('reports/scan-123');
  return new ScanResult({
    manifest: {
      scan: {
        id: 'scan-123',
        producer: { version: '0.1.22' },
        status: 'interrupted',
        scope: { limitations: ['Interrupted'] },
      },
    },
    findings: {
      findings: [
        { findingId: 'finding-1', title: 'SQL injection', summary: 'Found token=synthetic-source' },
      ],
    },
    mode: 'repository',
    review: { excludedPaths: ['vendor'] },
    scanDir,
    sarifPath: path.join(scanDir, 'exports/results.sarif'),
    threadId: 'thread-123',
    turnResult,
  } as ScanResultOptions);
}

function clientConfig() {
  return (mockRun.mock.contexts.at(-1) as CodexSecurity).config;
}

beforeEach(() => {
  mockRun = vi.spyOn(CodexSecurity.prototype, 'run').mockResolvedValue(createScanResult());
  mockValidate = vi.spyOn(CodexSecurity.prototype, 'validate').mockResolvedValue(validation);
  mockClose = vi.spyOn(CodexSecurity.prototype, 'close');
});
afterEach(async () => {
  await providerRegistry.shutdownAll();
  vi.restoreAllMocks();
});

describe('Codex security configuration and trusted installations', () => {
  it.each([
    [{ operation: 'fix-finding' }, 'Invalid OpenAI Codex Security provider configuration'],
    [{ operation: 'threat-model' }, 'Invalid OpenAI Codex Security provider configuration'],
    [{ apiKey: 'secret' }, 'Unrecognized key'],
    [
      { model_reasoning_effort: 'high', reasoning_effort: 'low' },
      'reasoning_effort and model_reasoning_effort must match',
    ],
    [{ working_tree: true, head_ref: 'feature' }, 'head_ref cannot be combined with working_tree'],
    [{ paths: ['src'], base_ref: 'main' }, 'paths cannot be combined with a diff target'],
  ] as const)('rejects invalid configuration %j', (config, error) => {
    expect(() => scan(config as never)).toThrow(error);
  });

  async function install(base: string, contents: string, main = 'index.mjs') {
    const root = path.join(base, 'node_modules', packageName);
    await fs.mkdir(root, { recursive: true });
    await fs.writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({ name: packageName, main }),
    );
    const entry = path.join(root, main);
    await fs.writeFile(entry, contents);
    return entry;
  }

  async function installations(first: string, second: string) {
    const root = directory();
    const dist = path.join(root, 'dist');
    await install(dist, first);
    await install(root, second);
    vi.spyOn(esm, 'getDirectory').mockReturnValue(path.join(dist, 'src'));
  }

  it('suggests local and global installation when the SDK is missing', async () => {
    vi.spyOn(esm, 'resolvePackageEntryPoint').mockReturnValue(null);
    const { error } = await scan().callApi('Scan');
    expect(error).toContain(installHint);
    expect(error).toMatch(
      /installed globally with npm, add -g.*pnpm, Yarn or Bun, use its global install/,
    );
  });

  it.each([
    ['outdated', "export const VERSION = '0.1.18'"],
    ['broken', "throw new Error('broken SDK')"],
  ])('uses a compatible trusted installation when the first is %s', async (_kind, first) => {
    const entry = esm.resolvePackageEntryPoint(packageName, esm.getDirectory())!;
    const url = JSON.stringify(pathToFileURL(entry).href);
    await installations(
      first,
      `export { CodexSecurity } from ${url}; export const VERSION = '0.2.1'`,
    );
    expect(await scan().callApi('Scan')).toMatchObject({ metadata: { sdkVersion: '0.2.1' } });
  });

  it('loads the installed SDK and its bundled helper despite packages planted in the scan root', async () => {
    const repository = await fs.realpath(directory());
    const marker = path.join(repository, 'executed');
    const entry = await install(
      repository,
      `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'loaded');`,
      'index.cjs',
    );
    expect(esm.resolvePackageEntryPoint(packageName, repository)).toBe(entry);
    const plugin = path.join(repository, 'plugin');
    const untrustedHelper = path.join(plugin, 'mcp/helpers.mjs');
    await fs.mkdir(path.dirname(untrustedHelper), { recursive: true });
    await fs.writeFile(
      untrustedHelper,
      'import fs from "node:fs"; fs.writeFileSync(' + JSON.stringify(marker) + ', "loaded");',
    );
    const imported = vi.spyOn(esm, 'importModule');
    const result = await cliState.withBasePath(repository, () =>
      scan({ repository, basePath: repository, plugin_path: plugin }).callApi('Scan'),
    );
    expect(result.metadata?.sdkVersion).toBe(VERSION);
    expect(imported).toHaveBeenCalledWith(path.join(await bundledPluginRoot(), 'mcp/helpers.mjs'));
    await expect(fs.access(marker)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each([
    ['0.1.18', '0.1.30'],
    ['0.1.31', '0.16.0'],
    ['1.0.0', 'unknown'],
  ])('reports incompatible installations %s and %s together', async (first, second) => {
    await installations(`export const VERSION = '${first}'`, `export const VERSION = '${second}'`);
    const { error } = await scan().callApi('Scan');
    expect(error).toContain('package is incompatible (' + first + ', ' + second + ')');
    expect(error).toContain(installHint);
    expect(mockRun).not.toHaveBeenCalled();
  });

  it.each(['OPENAI_API_KEY', 'CODEX_API_KEY'])(
    'rejects provider-scoped %s before scanning',
    async (key) => {
      const provider = new OpenAICodexSecurityProvider({ env: { [key]: 'scoped-test-key' } });
      const { error } = await provider.callApi('Scan');
      expect(error).toContain('does not support provider-scoped ' + key);
      expect(error).toContain('Promptfoo process environment');
      expect(mockRun).not.toHaveBeenCalled();
    },
  );
});

describe('Codex security scans', () => {
  it('returns findings, artifacts and aggregate usage even when cleanup fails', async () => {
    mockClose.mockRejectedValue(new Error('close failed'));
    // The aggregate cost covers more tokens than the final worker turn.
    const result = createScanResult();
    Object.assign(result.turnResult, {
      durationMs: 1500,
      usage: {
        input_tokens: 10,
        cached_input_tokens: 1,
        cache_write_input_tokens: 1,
        output_tokens: 5,
        reasoning_output_tokens: 3,
      },
    });
    mockRun.mockResolvedValue(result);
    const p = scan({
      max_cost_usd: 4,
      model: 'gpt-5.6-terra',
      model_reasoning_effort: 'high',
      maxRetries: 1,
      workers: 3,
    });
    const response = await p.callApi('Find vulnerabilities');
    expect(p.requiresApiKey()).toBe(false);
    expect(mockRun.mock.lastCall?.[1]?.workers).toBeUndefined();
    expect(mockRun).toHaveBeenCalledWith(
      process.cwd(),
      expect.objectContaining({
        mode: 'standard',
        target: 'repository',
        scanPrompt: 'Find vulnerabilities',
        maxCostUsd: 4,
      }),
    );
    expect(clientConfig()).toMatchObject({
      codexOverrides: { model: 'gpt-5.6-terra', model_reasoning_effort: 'high' },
    });
    expect(response).toMatchObject({
      cached: false,
      format: 'json',
      cost: result.cost!.estimatedUsd,
      sessionId: 'thread-123',
      tokenUsage: {
        prompt: 100,
        completion: 40,
        cached: 25,
        total: 140,
        completionDetails: { reasoning: 3, cacheReadInputTokens: 25, cacheCreationInputTokens: 10 },
      },
      metadata: {
        operation: 'security-scan',
        mode: 'standard',
        model: 'gpt-5.6-sol',
        reasoningEffort: 'high',
        findingsCount: 1,
        review: { excludedPaths: ['vendor'] },
        scanDir: result.scanDir,
        reportPath: result.reportPath,
        sarifPath: result.sarifPath,
        findingsPath: result.findingsPath,
        manifestPath: result.manifestPath,
        pluginVersion: result.pluginVersion,
        sdkVersion: VERSION,
        skillCalls: [{ name: 'security-scan' }],
      },
    });
    expect(response.metadata).not.toHaveProperty('coverage');
    expect(response.metadata).not.toHaveProperty('coveragePath');
    expect(response.raw).toEqual(result.toJSON());
    expect(JSON.parse(response.output)).toEqual(JSON.parse(JSON.stringify(result)));
    expect(response.latencyMs).toBeUndefined();
    const usage = createEmptyTokenUsage();
    accumulateResponseTokenUsage(usage, {
      cached: true,
      tokenUsage: { total: 5, prompt: 4, completion: 1 },
    });
    accumulateResponseTokenUsage(usage, response);
    expect(usage.incurredTokenUsage).toMatchObject({ ...response.tokenUsage, numRequests: 1 });
    await p.shutdown();
    expect(mockClose).toHaveBeenCalledOnce();
  });

  it('includes coverage and the artifact location for a legacy result', async () => {
    const result = createScanResult();
    const coverage = { scanId: 'scan-123', completeness: 'partial' };
    const coveragePath = path.join(result.scanDir, 'coverage.json');
    // The pre-review SDK exposed coverage on its instance and in its JSON.
    const { review: _review, ...raw } = result.toJSON();
    mockRun.mockResolvedValue(
      Object.assign(result, {
        coverage,
        coveragePath,
        toJSON: () => ({ ...raw, coverage }),
      }),
    );
    const response = await scan().callApi('Scan');
    expect(response.metadata).toMatchObject({
      coverage,
      coveragePath,
      manifestPath: result.manifestPath,
    });
    expect(response.metadata).not.toHaveProperty('review');
  });

  it('forwards deep-scan worker and stopping controls only for deep scans', async () => {
    const provider = scan({
      operation: 'deep-security-scan',
      paths: ['src/api', 'src/auth'],
      workers: 3,
      subagents: 0,
      stop_after_no_new: 1,
      max_discovery_runs: 6,
      max_time_hours: 0.5,
    });

    const response = await provider.callApi('Prioritize authorization bypasses');

    expect(mockRun).toHaveBeenCalledWith(
      process.cwd(),
      expect.objectContaining({
        mode: 'deep',
        target: ['src/api', 'src/auth'],
        workers: 3,
        subagents: 0,
        stopAfterNoNew: 1,
        maxDiscoveryRuns: 6,
        maxTimeHours: 0.5,
      }),
    );
    expect(response.metadata).toMatchObject({ operation: 'deep-security-scan', mode: 'deep' });
  });

  it.each([true, false])(
    'resolves all SDK paths from the effective directory (explicit %s)',
    async (explicit) => {
      const configDirectory = path.resolve('/evals');
      const basePath = explicit ? configDirectory : undefined;
      const inherited = explicit ? path.resolve('/unrelated') : configDirectory;

      const provider = scan({
        basePath,
        repository: '../fixtures/service',
        plugin_path: './plugins/security',
        python_path: './python',
        output_dir: './outputs/scan',
        knowledge_base_paths: ['./knowledge.md'],
        archive_existing: explicit,
        scan_prompt: 'Security policy: protect payment data.',
        validation_prompt: 'Reject speculative issues.',
        post_scan_prompt: 'Summarize remaining risk.',
        expected_plugin_version: '9.8.7',
        failure_severity: 'high',
        auth: 'api-key',
      });

      await cliState.withBasePath(inherited, () => provider.callApi('Check checkout handlers'));

      expect(clientConfig()).toMatchObject({
        pluginPath: path.resolve(configDirectory, 'plugins/security'),
        pythonPath: path.resolve(configDirectory, 'python'),
      });
      expect(mockRun).toHaveBeenCalledWith(
        path.resolve(configDirectory, '../fixtures/service'),
        expect.objectContaining({
          auth: 'api-key',
          outputDir: path.resolve(configDirectory, 'outputs/scan'),
          knowledgeBasePaths: [path.resolve(configDirectory, 'knowledge.md')],
          archiveExisting: explicit,
          scanPrompt: 'Security policy: protect payment data.\n\nCheck checkout handlers',
          validationPrompt: 'Reject speculative issues.',
          postScanPrompt: 'Summarize remaining risk.',
          expectedPluginVersion: '9.8.7',
          failureSeverity: 'high',
        }),
      );
    },
  );

  it('reports turn usage without estimating a price for an unpriced model', async () => {
    mockRun.mockResolvedValueOnce(
      createScanResult({ ...exampleTurn, model: 'custom-unpriced-model' }),
    );
    const response = await scan({ model: 'custom-unpriced-model' }).callApi('Scan');
    expect(response.cost).toBeUndefined();
    expect(response.tokenUsage).toEqual({
      prompt: 100,
      cached: 25,
      completion: 40,
      total: 140,
      completionDetails: { cacheReadInputTokens: 25, cacheCreationInputTokens: 10 },
    });
  });

  it('returns the observed cost, model and progress when the scan has no final cost', async () => {
    const cost = estimateScanCost('gpt-5.6-terra', { input_tokens: 90, output_tokens: 30 })!;
    const progress = { phase: 'validation', filesCompleted: 4, filesTotal: 12 } as const;
    mockRun.mockImplementation(async (_repository, options = {}) => {
      options.onCost?.(cost);
      options.onProgress?.(progress);
      return createScanResult({});
    });
    expect(await scan().callApi('Scan')).toMatchObject({
      cost: cost.estimatedUsd,
      tokenUsage: { prompt: 90, completion: 30, total: 120 },
      metadata: { model: 'gpt-5.6-terra', progress },
    });
  });

  it('renders each row and applies supported prompt overrides while ignoring generic settings', async () => {
    const p = new OpenAICodexSecurityProvider({
      id: 'audit',
      config: {
        repository: '/repos/{{service}}',
        model_provider: 'openai',
        codex_overrides: { model: 'stale', model_reasoning_effort: 'low' },
        model: '{{model}}',
        model_reasoning_effort: 'medium',
      },
    });
    expect(p.id()).toBe('audit');
    const prompt = {
      label: 'audit',
      raw: 'scan',
      config: {
        model_reasoning_effort: 'high',
        timeout: 30000,
        transform: 'output',
        storeOutputAs: 'securityScan',
      },
    };
    for (const [service, model] of [
      ['payments', 'gpt-5.6-sol'],
      ['billing', 'gpt-5.6-terra'],
    ]) {
      const result = await p.callApi('Audit', { prompt, vars: { service, model } });
      expect(result.metadata?.repository).toBe('/repos/' + service);
      expect(mockRun.mock.lastCall?.[0]).toBe('/repos/' + service);
      expect(clientConfig()).toMatchObject({
        codexOverrides: { model, model_provider: 'openai', model_reasoning_effort: 'high' },
      });
    }
  });

  it('rejects conflicting row overrides before scanning', async () => {
    const p = scan({ model_reasoning_effort: 'medium' });
    const result = await p.callApi('Scan', {
      prompt: { label: 'audit', raw: 'Scan', config: { reasoning_effort: 'high', timeout: 30000 } },
      vars: {},
    });
    expect(result.error).toContain('reasoning_effort and model_reasoning_effort must match');
    expect(mockRun).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'retains cumulative cost when the SDK fails (cancelled %s)',
    async (cancelled) => {
      const controller = new AbortController();
      const p = scan({ operation: cancelled ? 'deep-security-scan' : 'security-scan' });
      const cost = estimateScanCost('gpt-5.6-sol', {
        input_tokens: 500,
        cached_input_tokens: 100,
        cache_write_input_tokens: 25,
        output_tokens: 200,
      })!;
      mockRun.mockImplementation(async (_repository, options = {}) => {
        options.onCost?.(createScanResult().cost!);
        options.onCost?.(cost);
        if (cancelled) {
          controller.abort(new Error('Interrupted'));
          options.signal?.throwIfAborted();
        }
        throw new Error('token=synthetic-credential');
      });
      const call = () => p.callApi('Scan', undefined, { abortSignal: controller.signal });
      expect(await call()).toEqual({
        error: 'Codex Security operation failed: ' + (cancelled ? 'Interrupted' : '[redacted]'),
        cost: cost.estimatedUsd,
        tokenUsage: {
          prompt: 500,
          completion: 200,
          cached: 100,
          total: 700,
          completionDetails: { cacheReadInputTokens: 100, cacheCreationInputTokens: 25 },
        },
      });
      controller.abort();
      expect((await call()).error).toContain('aborted before it started');
      expect(mockRun).toHaveBeenCalledOnce();
      expect(mockClose).toHaveBeenCalledOnce();
    },
  );

  it.each([
    ['empty', {}],
    ['missing', undefined],
  ] as const)(
    'returns findings without inventing usage when turn metadata is %s',
    async (_kind, turnResult) => {
      mockRun.mockResolvedValueOnce(Object.assign(createScanResult({}), { turnResult }));
      const response = await scan().callApi('Scan');
      expect(response.metadata?.findingsCount).toBe(1);
      expect(response.tokenUsage).toBeUndefined();
      expect(response.cost).toBeUndefined();
      expect(response.metadata?.model).toBeUndefined();
    },
  );

  it('masks sensitive warnings and errors while preserving findings', async () => {
    const sensitive = [
      'Request rejected with Bearer synthetic-credential',
      'Could not save scan session: api_key=synthetic-credential',
      'Transport returned sk-proj-synthetic-credential',
      'Request to https://synthetic:credential@example.test failed',
      'Diagnostic: -----BEGIN PRIVATE KEY----- synthetic',
    ];
    const diskWarning = 'Could not save scan session: disk is full';
    mockRun.mockImplementationOnce(async (_repository, options = {}) => {
      for (const message of [...sensitive, diskWarning]) {
        options.onWarning?.(message);
      }
      return createScanResult();
    });
    const response = await scan().callApi('Scan');
    expect(response.metadata?.warnings).toEqual([
      ...sensitive.map(() => '[redacted]'),
      diskWarning,
    ]);
    expect(response.output).toContain('token=synthetic-source');
    for (const message of sensitive) {
      mockRun.mockRejectedValueOnce(new Error(message));
      expect(await scan().callApi('Scan')).toEqual({
        error: 'Codex Security operation failed: [redacted]',
      });
    }
  });

  it('explains SDK load failure and keeps stacks and causes out of provider diagnostics', async () => {
    const error = new Error('SDK failed', { cause: new Error('token=synthetic-cause') });
    error.stack = 'Error: SDK failed\n    token=synthetic-stack';
    const debug = vi.spyOn(logger, 'debug').mockImplementation(() => logger);
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => logger);
    vi.spyOn(esm, 'importModule').mockRejectedValueOnce(error);
    const provider = scan();
    const response = await provider.callApi('Scan');
    expect(response.error).toContain('Failed to load @openai/codex-security');
    expect(response.error).toContain('even-numbered Node.js');
    expect(response.error).toContain(installHint);
    mockClose.mockRejectedValueOnce(error);
    await provider.callApi('Scan');
    for (const calls of [debug.mock.calls, warn.mock.calls]) {
      const logged = inspect(calls, { depth: null });
      expect(logged).toContain('SDK failed');
      expect(logged).not.toContain('synthetic');
    }
  });

  it.each([
    [
      { base_ref: 'origin/main', head_ref: 'feature/auth' },
      { kind: 'refs', base: 'origin/main', head: 'feature/auth' },
    ],
    [
      { working_tree: true, base_ref: 'HEAD~1' },
      { kind: 'working_tree', base: 'HEAD~1' },
    ],
  ] as const)('submits the SDK diff target for %j', async (config, target) => {
    const result = await scan({ operation: 'security-diff-scan', ...config }).callApi(
      'Review the diff',
    );
    expect(result.metadata?.operation).toBe('security-diff-scan');
    const options = mockRun.mock.lastCall?.[1];
    expect(options?.target).toBeInstanceOf(DiffTarget);
    expect(options).toMatchObject({ mode: 'standard', target });
  });

  it('rejects missing diff targets and diff options on repository scans', async () => {
    const diffProvider = scan({ operation: 'security-diff-scan' });
    const repositoryProvider = scan({ operation: 'security-scan', base_ref: 'main' });

    expect((await diffProvider.callApi('Scan')).error).toContain('requires base_ref');
    expect((await repositoryProvider.callApi('Scan')).error).toContain(
      'require operation: security-diff-scan',
    );
    expect(mockRun).not.toHaveBeenCalled();
  });
});

describe('Codex finding validation', () => {
  it('validates the most specific finding and retains the disposition when close fails', async () => {
    mockClose.mockRejectedValue(new Error('cleanup'));
    const operation = 'validation';
    const row = { title: 'from row' };
    const configured = { title: 'from provider' };
    const context = { prompt: { label: 'row', raw: 'input' }, vars: { finding: row } };
    const provider = scan({ operation });
    await provider.callApi('Prompt');
    expect(mockValidate.mock.lastCall?.[0].finding).toBe('Prompt');
    await provider.callApi('Prompt', context);
    expect(mockValidate.mock.lastCall?.[0].finding).toEqual(row);
    const p = scan({
      operation,
      finding: configured,
      auth: 'chatgpt',
      repository: '/repos/service',
      output_dir: '/validation',
    });
    const abortSignal = new AbortController().signal;
    const response = await p.callApi('Prompt', context, { abortSignal });
    expect(mockValidate.mock.lastCall?.[0]).toMatchObject({
      repositoryPath: '/repos/service',
      outputDir: '/validation',
      finding: configured,
      auth: 'chatgpt',
      signal: abortSignal,
    });
    expect(JSON.parse(response.output)).toEqual(validation);
    expect(response).toMatchObject({
      format: 'json',
      sessionId: 'validation-thread',
      metadata: { operation, disposition: 'reportable', outputDir: validation.outputDir },
    });
    expect(response.cost).toBeUndefined();
  });

  it('loads literal or structured findings from the effective directory ahead of inline values', async () => {
    const inherited = directory();
    const explicit = directory();
    await fs.writeFile(path.join(inherited, 'finding'), 'Unchecked redirect');
    await fs.writeFile(path.join(explicit, 'finding'), '{"title":"Authorization bypass"}');
    const config = {
      operation: 'validation',
      repository: './service',
      finding: 'inline',
      finding_file: './finding',
      output_dir: './artifacts',
    } as const;
    await cliState.withBasePath(inherited, async () => {
      await scan(config).callApi('Validate');
      expect(mockValidate.mock.lastCall?.[0]).toMatchObject({
        finding: 'Unchecked redirect',
        repositoryPath: path.join(inherited, 'service'),
        outputDir: path.join(inherited, 'artifacts'),
      });
      await scan({ ...config, basePath: explicit }).callApi('Validate');
      expect(mockValidate.mock.lastCall?.[0]).toMatchObject({
        finding: { title: 'Authorization bypass' },
        repositoryPath: path.join(explicit, 'service'),
        outputDir: path.join(explicit, 'artifacts'),
      });
    });
  });
});

describe('Codex security lifecycle', () => {
  it('interrupts an in-progress helper import before running a scan and permits reuse', async () => {
    const provider = scan();
    const helper = path.join(await bundledPluginRoot(), 'mcp/helpers.mjs');
    const waiting = pending<void>();
    const load = esm.importModule;
    vi.spyOn(esm, 'importModule').mockImplementation(async (...args) => {
      if (args[0] === helper) {
        await waiting.call();
      }
      return load(...args);
    });
    const call = provider.callApi('Pending');
    await waiting.started;
    await provider.cleanup();
    waiting.resolve();
    expect(await call).toEqual({ error: 'Codex Security operation was interrupted by cleanup.' });
    expect(mockRun).not.toHaveBeenCalled();
    expect((await provider.callApi('Fresh')).metadata?.findingsCount).toBe(1);
  });

  it.each(['security-scan', 'validation'] as const)(
    'closes %s once if the operation settles while cleanup is pending',
    async (operation) => {
      const task = pending<void>();
      const closing = pending<void>();
      mockRun.mockImplementationOnce(async () => {
        await task.call();
        throw new Error('Interrupted');
      });
      mockValidate.mockImplementationOnce(async () => {
        await task.call();
        return { ...validation, threadId: null };
      });
      mockClose.mockImplementationOnce(closing.call);
      const provider = scan({ operation });
      const call = provider.callApi('Audit');
      await task.started;
      // The second call is still importing the SDK when cleanup starts.
      const pendingLoad = provider.callApi('Pending');
      const cleanup = provider.cleanup();
      await closing.started;
      expect(await pendingLoad).toEqual({
        error: 'Codex Security operation was interrupted by cleanup.',
      });
      task.resolve();
      const result = await call;
      if (operation === 'security-scan') {
        closing.resolve();
        expect(result.error).toBe('Codex Security operation failed: Interrupted');
      } else {
        closing.reject(new Error('Close failed'));
        expect(result.metadata?.disposition).toBe('reportable');
        expect(result.sessionId).toBeUndefined();
      }
      await cleanup;
      await provider.cleanup();
      expect(mockClose).toHaveBeenCalledOnce();
    },
  );

  it.each(['cleanup', 'shutdown', 'shutdownAll'] as const)(
    'keeps a fresh client registered during %s of an older client',
    async (method) => {
      const first = pending<ScanResult>();
      const closing = pending<void>();
      const fresh = pending<ScanResult>();
      mockRun.mockImplementationOnce(first.call).mockImplementationOnce(fresh.call);
      mockClose.mockImplementationOnce(closing.call);
      const provider = scan();
      const initial = provider.callApi('First');
      await first.started;
      const cleanup =
        method === 'shutdownAll' ? providerRegistry.shutdownAll() : provider[method]();
      await closing.started;
      const second = provider.callApi('Second');
      await fresh.started;
      if (method === 'shutdown') {
        closing.resolve();
      } else {
        closing.reject(new Error('Old close failed'));
      }
      await cleanup;
      expect(mockClose).toHaveBeenCalledOnce();
      await providerRegistry.shutdownAll();
      expect(mockClose.mock.contexts[1]).toBe(mockRun.mock.contexts[1]);
      first.resolve(createScanResult());
      fresh.resolve(createScanResult());
      const results = await Promise.all([initial, second]);
      expect(results.map((result) => result.metadata?.findingsCount)).toEqual([1, 1]);
      expect(mockClose).toHaveBeenCalledTimes(2);
      expect(providerRegistry.has(provider)).toBe(false);
      expect((await provider.callApi('Fresh')).metadata?.operation).toBe('security-scan');
      expect(providerRegistry.has(provider)).toBe(true);
      await provider.shutdown();
      expect(providerRegistry.has(provider)).toBe(false);
      expect(mockClose).toHaveBeenCalledTimes(3);
    },
  );
});

it('falls back to the configured model when neither turn nor cost provides one', async () => {
  mockRun.mockResolvedValue(createScanResult({}));
  const response = await scan({ model: 'gpt-5.6-luna' }).callApi('Scan');
  expect(response.metadata?.model).toBe('gpt-5.6-luna');
});

it.each([
  [{ input_tokens: 42 }, { prompt: 42 }],
  [{ output_tokens: 17 }, { completion: 17 }],
])('preserves partial usage %j without inventing totals', async (usage, expected) => {
  mockRun.mockResolvedValue(createScanResult({ usage } as TurnResultMetadata));
  const response = await scan().callApi('Scan');
  expect(response.tokenUsage).toStrictEqual(expected);
  expect(response.cost).toBeUndefined();
});
