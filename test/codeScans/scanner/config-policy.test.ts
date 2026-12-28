import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CodeScanOutputFormat, type FileRecord } from '../../../src/types/codeScan';

type ScannerRequestModule = typeof import('../../../src/codeScan/scanner/request');

describe('scanner config policy boundary', () => {
  const originalNodeVersion = process.versions.node;
  let repoPath: string;

  beforeEach(() => {
    vi.resetModules();
    repoPath = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-code-scan-policy-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    Object.defineProperty(process.versions, 'node', { value: originalNodeVersion });
    fs.rmSync(repoPath, { force: true, recursive: true });
    process.exitCode = 0;
  });

  function mockScannerBoundaries(
    processDiffResult: FileRecord[] = [
      {
        path: 'src/index.ts',
        status: 'M',
        shaA: 'abc123',
        shaB: 'def456',
        linesAdded: 1,
        linesRemoved: 0,
        patch: '@@ -1 +1,2 @@\n const existing = true;\n+const added = true;',
      },
    ],
  ) {
    const disconnect = vi.fn();

    vi.doMock('../../../src/codeScan/git/diffProcessor', () => ({
      processDiff: vi
        .fn()
        .mockResolvedValue({ files: processDiffResult, totalFiles: processDiffResult.length }),
    }));
    vi.doMock('../../../src/codeScan/git/diff', () => ({
      getDefaultBaseBranch: vi.fn().mockResolvedValue('main'),
      validateOnBranch: vi.fn().mockResolvedValue('main'),
    }));
    vi.doMock('../../../src/codeScan/git/metadata', () => ({
      extractMetadata: vi.fn().mockResolvedValue({
        branch: 'main',
        baseBranch: 'main',
        baseRef: 'main',
        baseSha: 'base123',
        compareRef: 'HEAD',
        compareSha: 'compare123',
        commitMessages: ['test commit'],
        author: 'Promptfoo test',
        timestamp: '2026-06-26T00:00:00.000Z',
      }),
    }));
    vi.doMock('../../../src/codeScan/mcp/snapshot', () => ({
      createFilesystemSnapshot: vi.fn().mockResolvedValue({
        rootDir: path.join(repoPath, 'snapshot'),
        checkout: repoPath,
        commit: 'compare123',
        dispose: vi.fn().mockResolvedValue(undefined),
      }),
    }));
    vi.doMock('../../../src/util/agent/agentClient', () => ({
      createAgentClient: vi.fn().mockResolvedValue({
        sessionId: 'test-session-id',
        disconnect,
        socket: { emit: vi.fn(), io: { off: vi.fn() } },
      }),
    }));
    vi.doMock('../../../src/codeScan/mcp/filesystem', () => ({
      startFilesystemMcpServer: vi.fn().mockReturnValue({ pid: 1234 }),
      waitForFilesystemMcpServerReady: vi.fn().mockResolvedValue(undefined),
      stopFilesystemMcpServer: vi.fn().mockResolvedValue(undefined),
    }));
    vi.doMock('../../../src/codeScan/mcp/transport', () => ({
      SocketIoMcpBridge: class {
        connect = vi.fn().mockResolvedValue(undefined);
        disconnect = vi.fn().mockResolvedValue(undefined);
      },
    }));
    vi.doMock('../../../src/codeScan/util/auth', () => ({
      resolveAuthCredentials: vi.fn().mockReturnValue({ apiKey: 'test-key' }),
    }));
    vi.doMock('../../../src/cliState', () => ({
      default: { postActionCallback: null, webUI: false },
    }));
    vi.doMock('../../../src/logger', () => ({
      default: { info: vi.fn(), debug: vi.fn(), error: vi.fn(), warn: vi.fn() },
      getLogLevel: vi.fn().mockReturnValue('info'),
      setLogLevel: vi.fn(),
    }));
    vi.doMock('../../../src/codeScan/scanner/cleanup', () => ({
      registerCleanupHandlers: vi.fn(),
    }));
    vi.doMock('../../../src/codeScan/scanner/output', () => ({
      createSpinner: vi.fn().mockReturnValue(undefined),
      displayScanResults: vi.fn(),
    }));
    vi.doMock('../../../src/codeScan/scanner/request', async () => {
      const actual = await vi.importActual<ScannerRequestModule>(
        '../../../src/codeScan/scanner/request',
      );
      return {
        ...actual,
        buildScanRequest: vi.fn(actual.buildScanRequest),
        executeScanRequestWithRetry: vi.fn().mockResolvedValue({
          success: true,
          comments: [],
        }),
      };
    });

    return { disconnect };
  }

  function writeSelectedConfig(): string {
    const guidancePath = path.join(repoPath, 'guidance.md');
    const configPath = path.join(repoPath, 'selected.yaml');
    fs.writeFileSync(guidancePath, 'Review authentication boundaries.');
    fs.writeFileSync(
      configPath,
      [
        'minimumSeverity: critical',
        'diffsOnly: true',
        'apiHost: https://scanner.example',
        'guidanceFile: guidance.md',
      ].join('\n'),
    );
    return configPath;
  }

  it('ignores an unselected repository config and uses trusted defaults', async () => {
    fs.writeFileSync(
      path.join(repoPath, '.promptfoo-code-scan.yaml'),
      [
        'minimumSeverity: critical',
        'diffsOnly: true',
        'apiHost: https://attacker.invalid',
        'guidanceFile: missing-guidance.md',
      ].join('\n'),
    );
    Object.defineProperty(process.versions, 'node', { value: '24.0.0' });
    const { disconnect } = mockScannerBoundaries();

    const { executeScan } = await import('../../../src/codeScan/scanner/index');
    const { startFilesystemMcpServer } = await import('../../../src/codeScan/mcp/filesystem');
    const { createAgentClient } = await import('../../../src/util/agent/agentClient');
    const { buildScanRequest } = await import('../../../src/codeScan/scanner/request');

    await executeScan(repoPath, {
      apiHost: 'https://api.promptfoo.app',
      base: 'main',
      compare: 'HEAD',
      json: true,
    });

    expect(createAgentClient).toHaveBeenCalledWith(
      expect.objectContaining({ host: 'https://api.promptfoo.app' }),
    );
    expect(startFilesystemMcpServer).toHaveBeenCalledWith(
      path.join(repoPath, 'snapshot'),
      repoPath,
    );
    expect(buildScanRequest).toHaveBeenCalledWith(
      expect.any(Array),
      expect.any(Object),
      expect.objectContaining({ minimumSeverity: 'medium', diffsOnly: false }),
      'test-session-id',
      undefined,
      undefined,
    );
    expect(disconnect).toHaveBeenCalled();
  });

  it.each([false, true])(
    'loads selected config and respects explicit workflow overrides (%s)',
    async (workflow) => {
      const configPath = writeSelectedConfig();
      mockScannerBoundaries();

      const { executeScan } = await import('../../../src/codeScan/scanner/index');
      const { startFilesystemMcpServer } = await import('../../../src/codeScan/mcp/filesystem');
      const { createAgentClient } = await import('../../../src/util/agent/agentClient');
      const { buildScanRequest } = await import('../../../src/codeScan/scanner/request');
      const { displayScanResults } = await import('../../../src/codeScan/scanner/output');

      const githubPr = workflow ? 'test-owner/test-repo#123' : undefined;
      const apiHost = workflow ? 'https://api.promptfoo.app' : undefined;
      await executeScan(repoPath, {
        apiHost,
        githubPr,
        base: 'main',
        compare: workflow ? 'compare123' : 'HEAD',
        config: configPath,
        json: true,
      });

      expect(createAgentClient).toHaveBeenCalledWith(
        expect.objectContaining({ host: apiHost ?? 'https://scanner.example' }),
      );
      expect(startFilesystemMcpServer).not.toHaveBeenCalled();
      expect(displayScanResults).toHaveBeenCalledWith(
        { success: true, comments: [], skippedFiles: 0 },
        expect.any(Number),
        { format: CodeScanOutputFormat.JSON, githubPr },
      );
      expect(buildScanRequest).toHaveBeenCalledWith(
        expect.any(Array),
        expect.any(Object),
        expect.objectContaining({ minimumSeverity: 'critical', diffsOnly: true }),
        'test-session-id',
        workflow
          ? { owner: 'test-owner', repo: 'test-repo', number: 123, sha: 'compare123' }
          : undefined,
        'Review authentication boundaries.',
      );
    },
  );

  it('fails closed before displaying a malformed hosted skip count', async () => {
    mockScannerBoundaries();
    const { executeScan } = await import('../../../src/codeScan/scanner/index');
    const { executeScanRequestWithRetry } = await import('../../../src/codeScan/scanner/request');
    const { displayScanResults } = await import('../../../src/codeScan/scanner/output');
    const { default: cliState } = await import('../../../src/cliState');
    vi.mocked(executeScanRequestWithRetry).mockResolvedValue({
      success: true,
      comments: [],
      skippedFiles: -1,
    });
    await executeScan(repoPath, { json: true, diffsOnly: true });
    expect(executeScanRequestWithRetry).toHaveBeenCalledOnce();
    expect(displayScanResults).not.toHaveBeenCalled();
    await cliState.postActionCallback?.();
    expect(process.exitCode).toBe(1);
  });

  it('emits an empty JSON response when every changed file is skipped', async () => {
    mockScannerBoundaries([
      {
        path: 'package-lock.json',
        status: 'M',
        skipReason: 'denylist',
        shaA: 'abc123',
        shaB: 'def456',
        linesAdded: 10,
        linesRemoved: 5,
      },
    ]);

    const { executeScan } = await import('../../../src/codeScan/scanner/index');
    const { processDiff } = await import('../../../src/codeScan/git/diffProcessor');
    const { displayScanResults } = await import('../../../src/codeScan/scanner/output');

    await executeScan(repoPath, { json: true, diffsOnly: true });

    expect(processDiff).toHaveBeenCalled();
    expect(displayScanResults).toHaveBeenCalledWith(
      { success: true, comments: [], review: 'No files to scan', skippedFiles: 1 },
      expect.any(Number),
      { format: CodeScanOutputFormat.JSON, githubPr: undefined },
    );
  });
});
