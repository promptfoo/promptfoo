/**
 * Core Scan Execution Logic
 *
 * Main entry point for scanner module - orchestrates the complete scan process.
 */

import path from 'path';
import type { ChildProcess } from 'child_process';

import cliState from '../../cliState';
import logger, { getLogLevel, setLogLevel } from '../../logger';
import {
  CodeScanOutputFormat,
  CodeScanOutputFormatSchema,
  type FileRecord,
  FilesystemMcpError,
  type PullRequestContext,
  type ScanResponse,
  ScanResponseSchema,
} from '../../types/codeScan';
import { loadConfigOrDefault, mergeConfigWithOptions, resolveGuidance } from '../config/loader';
import { countUncommittedFiles, getDefaultBaseBranch, validateOnBranch } from '../git/diff';
import { processDiff } from '../git/diffProcessor';
import { extractMetadata } from '../git/metadata';
import {
  startFilesystemMcpServer,
  stopFilesystemMcpServer,
  waitForFilesystemMcpServerReady,
} from '../mcp/filesystem';
import { createFilesystemSnapshot } from '../mcp/snapshot';
import { SocketIoMcpBridge } from '../mcp/transport';
import { resolveAuthCredentials } from '../util/auth';
import { parseGitHubPr } from '../util/github';
import { registerCleanupHandlers } from './cleanup';
import { createSpinner, displayScanResults } from './output';
import { buildScanRequest, connectScanClient, executeScanRequestWithRetry } from './request';

async function describeEmptyScan(
  repoPath: string,
  files: FileRecord[],
  baseBranch: string,
  compareRef: string,
): Promise<string> {
  const details = [`No files to scan in ${baseBranch}...${compareRef}.`];
  const skipped = files.filter((file) => file.skipReason);
  const reasons = [...new Set(skipped.map((file) => file.skipReason))].join(', ');
  details.push(
    files.length === 0
      ? 'There are no net file changes in this range.'
      : `${files.length} changed file(s) contain no scannable patches.`,
  );
  if (skipped.length) {
    details.push(`${skipped.length} file(s) skipped: ${reasons}.`);
  }
  try {
    const dirtyCount = await countUncommittedFiles(repoPath);
    if (dirtyCount) {
      details.push(`${dirtyCount} uncommitted file(s) are not part of the scan.`);
    }
  } catch {
    // Status is best-effort context; the compared range is still useful.
  }
  details.push('Commit relevant changes, or use --base/--compare to select another range.');
  return details.join(' ');
}

/**
 * Options for executing a scan
 * These are the CLI options that get passed in
 */
export interface ScanOptions {
  config?: string;
  apiHost?: string;
  apiKey?: string;
  diffsOnly?: boolean;
  base?: string;
  compare?: string;
  json?: boolean;
  format?: string;
  githubPr?: string;
  minimumSeverity?: string;
  minSeverity?: string;
  guidance?: string;
  guidanceFile?: string;
}

export function resolveOutputFormat(options: ScanOptions): CodeScanOutputFormat {
  const parsed = CodeScanOutputFormatSchema.safeParse(options.format ?? CodeScanOutputFormat.TEXT);
  if (!parsed.success) {
    throw new Error(
      `Invalid output format "${options.format}". Expected one of: text, json, sarif`,
    );
  }
  if (options.json && parsed.data === CodeScanOutputFormat.SARIF) {
    throw new Error('Cannot combine --json with --format sarif');
  }
  return options.json ? CodeScanOutputFormat.JSON : parsed.data;
}

const createFlushCallback = (exitCode: number) => async () => {
  await new Promise((resolve) => setTimeout(resolve, 100)); // Wait for output to be flushed
  process.exitCode = exitCode;
};

/**
 * Execute a complete security scan
 *
 * This is the main entry point for the scanner - it orchestrates:
 * - Configuration loading
 * - Agent client connection (shared Socket.IO layer)
 * - MCP bridge setup (if not diffs-only)
 * - Git diff processing
 * - Scan request execution
 * - Result display
 * - Cleanup
 *
 * @param repoPath - Path to repository to scan
 * @param options - Scan options from CLI
 */
export async function executeScan(repoPath: string, options: ScanOptions): Promise<void> {
  let client: Awaited<ReturnType<typeof connectScanClient>> | null = null;
  let snapshot: Awaited<ReturnType<typeof createFilesystemSnapshot>> | undefined;
  let mcpProcess: ChildProcess | null = null;
  let mcpBridge: SocketIoMcpBridge | null = null;
  let sessionId: string | undefined = undefined;
  const abortController = new AbortController();
  const onMcpFailure = () => {
    abortController.abort(new FilesystemMcpError('Filesystem MCP server disconnected during scan'));
  };
  const originalLogLevel = getLogLevel();
  const structuredOutputRequested =
    options.json === true ||
    options.format === CodeScanOutputFormat.JSON ||
    options.format === CodeScanOutputFormat.SARIF;
  const absoluteRepoPath = path.resolve(repoPath);
  let outputFormat: CodeScanOutputFormat | null = null;
  let spinner: ReturnType<typeof createSpinner> | undefined;

  const startTime = Date.now();

  const displayResults = (response: ScanResponse, format: CodeScanOutputFormat) =>
    displayScanResults(response, Date.now() - startTime, {
      format,
      githubPr: options.githubPr,
    });

  const unregisterSignals = registerCleanupHandlers(abortController);
  try {
    outputFormat = resolveOutputFormat(options);
    // Structured modes reserve stdout for the payload. src/entrypoint.ts already pre-sets
    // LOG_LEVEL=error before the logger module is imported (so any module-init logs are
    // already suppressed); we re-apply here for callers that bypass the CLI entrypoint
    // (e.g., library consumers calling executeScan directly).
    if (outputFormat !== CodeScanOutputFormat.TEXT) {
      setLogLevel('error');
    }

    // Load and merge configuration
    const config = mergeConfigWithOptions(loadConfigOrDefault(options.config), options);

    if (!config.diffsOnly && Number.parseInt(process.versions.node, 10) < 24) {
      throw new FilesystemMcpError(
        'Full-repository code scans require Node.js 24 or later. Reinstall and run promptfoo with Node.js 24 or later, or use --diffs-only.',
      );
    }

    // Resolve guidance (CLI options take precedence)
    const guidance = resolveGuidance(options, config);

    // Display startup messages (skipped for non-text formats to keep stdout clean for parsing)
    if (outputFormat === CodeScanOutputFormat.TEXT) {
      logger.info('Beginning scan for LLM-related vulnerabilities in your code.');
      logger.info(`  Minimum severity: ${config.minimumSeverity}`);
      if (config.diffsOnly) {
        logger.info(`  Mode: diffs only`);
      } else {
        logger.info(`  Mode: diffs + tracing into repo`);
      }
      logger.info('');
    }

    logger.debug(`Repository: ${absoluteRepoPath}`);

    // Initialize spinner (hidden for non-text formats so machine-readable output stays clean)
    spinner = createSpinner({
      format: outputFormat,
      isWebUI: Boolean(cliState.webUI),
      logLevel: getLogLevel(),
    });

    // Parse PR context early for auth (if --github-pr provided)
    // This is needed for fork PR authentication where OIDC is unavailable
    let parsedPR: { owner: string; repo: string; number: number } | undefined;
    if (options.githubPr) {
      const parsed = parseGitHubPr(options.githubPr);
      if (!parsed) {
        throw new Error(
          `Invalid --github-pr format: "${options.githubPr}". Expected format: owner/repo#number (e.g., promptfoo/promptfoo#123)`,
        );
      }
      parsedPR = parsed;
    }

    // Create agent client connection (uses shared Socket.IO layer)
    // Host and base auth are resolved automatically; code scanning overrides
    // with custom auth (OIDC + fork PR) and config-driven host.
    if (!spinner) {
      logger.debug('Connecting to server...');
    }

    client = await connectScanClient(
      config.apiHost,
      resolveAuthCredentials(options.apiKey, parsedPR),
    );
    sessionId = client.sessionId;

    const compareRef = options.compare || 'HEAD';

    // Optionally start MCP filesystem server + bridge
    if (!config.diffsOnly) {
      logger.debug('Setting up repo MCP access...');
      logger.debug(`Using session ID: ${sessionId}`);

      snapshot = await createFilesystemSnapshot(
        absoluteRepoPath,
        compareRef,
        abortController.signal,
      );
      mcpProcess = startFilesystemMcpServer(snapshot.rootDir, snapshot.checkout);
      mcpProcess.once('exit', onMcpFailure);
      mcpProcess.stdin?.once('error', onMcpFailure);
      await waitForFilesystemMcpServerReady(mcpProcess);
      logger.debug('Filesystem MCP server ready');
      mcpBridge = new SocketIoMcpBridge(mcpProcess, client.socket, sessionId);
      await mcpBridge.connect();

      if (abortController.signal.aborted) {
        throw new Error('cancelled by user');
      }
      client.socket.emit('runner:hello', {
        session_id: sessionId,
        repo_root: snapshot.rootDir,
      });
    }

    // Validate branch and determine base branch
    logger.debug('Processing git diff...');

    // Validate we're on a branch (only if compare ref not specified)
    if (!options.compare) {
      await validateOnBranch(absoluteRepoPath);
    }

    // Determine base branch (use provided or auto-detect)
    const baseBranch = options.base || (await getDefaultBaseBranch(absoluteRepoPath));

    logger.debug(`Comparing: ${baseBranch}...${compareRef}`);

    const fullScanMetadata = snapshot
      ? await extractMetadata(absoluteRepoPath, baseBranch, snapshot.commit, true)
      : undefined;
    // Use the same immutable revisions for the snapshot, patches and hosted metadata.
    const { files, totalFiles } = await processDiff(
      absoluteRepoPath,
      fullScanMetadata?.baseSha ?? baseBranch,
      snapshot?.commit ?? compareRef,
      !config.diffsOnly,
    );

    const includedFiles = files.filter((f) => !f.skipReason && f.patch);
    const skippedFileCount = totalFiles - includedFiles.length;

    logger.debug(
      `Files changed: ${totalFiles} (${includedFiles.length} included, ${skippedFileCount} skipped)`,
    );

    // Check if there are no files to scan
    if (includedFiles.length === 0) {
      // For non-text formats (JSON, SARIF), keep the stable machine-readable
      // review string for programmatic consumption
      if (outputFormat === CodeScanOutputFormat.TEXT) {
        const msg = snapshot
          ? 'No eligible committed changes to scan in the selected directory.'
          : await describeEmptyScan(absoluteRepoPath, files, baseBranch, compareRef);
        if (spinner) {
          spinner.succeed(msg);
        } else {
          logger.info(msg);
        }
      } else {
        displayResults(
          {
            success: true,
            comments: [],
            review: 'No files to scan',
            skippedFiles: skippedFileCount,
          },
          outputFormat,
        );
      }

      // Exit with code 0 (success) when no files to scan
      cliState.postActionCallback = createFlushCallback(0);

      return;
    }

    // Extract git metadata
    const metadata =
      fullScanMetadata ?? (await extractMetadata(absoluteRepoPath, baseBranch, compareRef));
    logger.debug(`Compare ref: ${metadata.branch}`);
    logger.debug(`Commits: ${metadata.commitMessages.length}`);

    // Build pull request context if --github-pr flag provided
    // Reuse parsedPR from earlier (already validated for auth)
    let pullRequest: PullRequestContext | undefined = undefined;
    if (parsedPR) {
      pullRequest = {
        owner: parsedPR.owner,
        repo: parsedPR.repo,
        number: parsedPR.number,
        sha: metadata.compareSha,
      };

      logger.debug(
        `GitHub PR context: ${parsedPR.owner}/${parsedPR.repo}#${parsedPR.number} (${pullRequest.sha.substring(0, 7)})`,
      );
    }

    // Send scan request via agent client
    if (!spinner) {
      logger.debug('Scanning code...');
    }

    const scanRequest = buildScanRequest(files, metadata, config, sessionId, pullRequest, guidance);

    const scanResponse = await executeScanRequestWithRetry(client, scanRequest, {
      spinner,
      abortController,
    });
    // Validate before merging. Math.max would coerce fabricated values into a clean count.
    const skipped = ScanResponseSchema.shape.skippedFiles.parse(scanResponse.skippedFiles);
    scanResponse.skippedFiles = Math.max(skipped ?? 0, skippedFileCount);

    // Stop spinner silently
    if (spinner) {
      spinner.stop();
    }

    // Display results
    displayResults(scanResponse, outputFormat);
  } catch (cause) {
    // The request and its retry backoff share the user's cancellation path.
    const reason = abortController.signal.reason;
    const error =
      reason instanceof FilesystemMcpError && !(cause instanceof FilesystemMcpError)
        ? reason
        : cause;
    const errorMessage = error instanceof Error ? error.message : String(error);

    // Handle fork PR auth rejection as success for interactive and JSON consumers — the
    // server has already posted a helpful PR comment. SARIF is different: an empty SARIF
    // report would look like a completed clean scan if a workflow uploads it.
    if (errorMessage.includes('Fork PR scanning not authorized')) {
      const msg = 'Fork PR scanning requires maintainer approval. See PR comment for options.';
      if (outputFormat === CodeScanOutputFormat.JSON) {
        // commentsPosted is intentionally omitted — the scanner has no signal that the
        // server actually posted the PR comment, only that authorization was rejected.
        // Consumers should branch on skipReason instead.
        const response: ScanResponse = {
          success: true,
          comments: [],
          skipReason: msg,
        };
        displayResults(response, outputFormat);
      } else if (outputFormat === CodeScanOutputFormat.SARIF) {
        console.error(
          `Scan skipped: ${msg} SARIF output was not generated because the scan did not complete.`,
        );
        cliState.postActionCallback = createFlushCallback(1);
        return;
      } else if (spinner) {
        spinner.succeed(msg);
      } else {
        logger.info(msg);
      }

      cliState.postActionCallback = createFlushCallback(0); // Success - not an error condition
      return;
    }

    const msg = `Scan failed: ${errorMessage}`;
    if (spinner) {
      spinner.fail(msg);
    } else if (structuredOutputRequested) {
      // Structured modes reserve stdout for the payload, so errors go to stderr. This
      // covers both resolved formats (JSON/SARIF) and requests that failed before the
      // format resolved (e.g. an invalid --json + --format sarif combination).
      console.error(msg);
    } else {
      logger.error(msg);
    }

    const cancelled = error instanceof Error && error.message === 'cancelled by user';
    cliState.postActionCallback = createFlushCallback(cancelled ? 130 : 1);
  } finally {
    // Cleanup: Stop MCP bridge and server, disconnect client
    mcpProcess?.off('exit', onMcpFailure);
    mcpProcess?.stdin?.off('error', onMcpFailure);
    if (mcpBridge) {
      await mcpBridge.disconnect().catch(() => {
        logger.debug('MCP bridge cleanup completed');
      });
    }

    if (mcpProcess) {
      await stopFilesystemMcpServer(mcpProcess).catch(() => {
        logger.debug('MCP server cleanup completed');
      });
    }

    if (snapshot) {
      await snapshot
        .dispose()
        .catch(() => logger.warn('Could not remove the private full-scan snapshot.'));
    }

    unregisterSignals();
    if (client) {
      client.disconnect();
      logger.debug('Agent client disconnected');
    }

    if (
      outputFormat !== null &&
      outputFormat !== CodeScanOutputFormat.TEXT &&
      getLogLevel() !== originalLogLevel
    ) {
      setLogLevel(originalLogLevel);
    }
  }
}
