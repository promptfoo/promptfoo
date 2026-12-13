import { spawn } from 'child_process';
import crypto from 'crypto';
import { mkdtempSync, rmSync, unlinkSync } from 'fs';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';

import chalk from 'chalk';
import semver from 'semver';
import { z } from 'zod';
import { getEnvBool, isCI } from '../envars';
import { getAuthor } from '../globalConfig/accounts';
import { cloudConfig } from '../globalConfig/cloud';
import logger from '../logger';
import ModelAudit from '../models/modelAudit';
import { finishShare } from '../node/shareInstructions';
import { createShareableModelAuditUrl, isModelAuditSharingEnabled } from '../share';
import { checkModelAuditUpdates } from '../updates';
import { getHuggingFaceMetadata, isHuggingFaceModel } from '../util/huggingfaceMetadata';
import { getModelAuditDelegationEnv, parseModelAuditArgs } from '../util/modelAuditCliParser';
import { checkModelAuditInstalled } from '../util/modelAuditInstall';
import { getModelAuditVerdict, parseCompleteModelAuditResults } from '../util/modelAuditResults';
import type { Command } from 'commander';

import type { ModelAuditIssue, ModelAuditScanResults } from '../types/modelAudit';

// Preserve the existing deep-import surface while the implementation lives in the node layer.
export { checkModelAuditInstalled };

// ============================================================================
// Types
// ============================================================================

interface SpawnResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

interface RevisionInfo {
  modelId?: string;
  revisionSha?: string | null;
  contentHash?: string;
  modelSource?: string;
  sourceLastModified?: number;
}

interface HuggingFaceRevisionSnapshot {
  modelId: string;
  sha: string;
  lastModified: string;
}

interface ScanOptions {
  blacklist?: string[];
  timeout?: string;
  maxSize?: string;
  verbose?: boolean;
  sbom?: string;
  sarifBaseline?: string;
  strict?: boolean;
  dryRun?: boolean;
  cache?: boolean;
  quiet?: boolean;
  progress?: boolean;
  stream?: boolean;
  output?: string;
  format?: string;
  write?: boolean;
  name?: string;
  share?: boolean;
  noShare?: boolean;
  scanners?: string[];
  excludeScanner?: string[];
  listScanners?: boolean;
}

// ============================================================================
// Helper Functions
// ============================================================================

// A private directory prevents the child from following a pre-existing output symlink.
function createTempReport() {
  const directory = mkdtempSync(
    path.join(os.tmpdir(), `promptfoo-modelscan-${crypto.randomUUID()}-`),
  );
  const file = path.join(directory, 'results.json');
  // Exit handlers must finish synchronously, including when the async removal failed.
  let cleaned = false;
  const remove = () => {
    if (cleaned) {
      return;
    }
    cleaned = true;
    try {
      unlinkSync(file);
    } catch {
      // The report may not have been written.
    }
    try {
      rmSync(directory, { recursive: true, force: true });
    } catch {
      // Best effort on exit.
    }
  };
  const events = ['exit', 'SIGINT', 'SIGTERM'] as const;
  for (const event of events) {
    process.once(event, remove);
  }
  return {
    file,
    close() {
      remove();
      for (const event of events) {
        process.removeListener(event, remove);
      }
    },
  };
}

/**
 * Check if modelaudit version supports CLI UI with --output flag.
 * This feature was added in v0.2.20.
 */
function supportsCliUiWithOutput(version: string): boolean {
  const parsed = semver.coerce(version);
  return parsed !== null && semver.gte(parsed, '0.2.20');
}

/**
 * Resolve abnormal subprocess termination into a non-zero wrapper exit code.
 *
 * modelaudit exit codes:
 * - 0: Scan completed successfully, no security issues found
 * - 1: Scan completed successfully, security issues were found (NOT an error)
 * - 2+: Fatal errors (e.g., invalid arguments)
 *
 * Child processes that terminate by signal report `code === null`, so they must be
 * handled separately instead of collapsing to a successful wrapper exit.
 */
function logProcessError({ code, signal }: SpawnResult): number | null {
  if (signal !== null) {
    logger.error(`Model scan process terminated by signal ${signal}`);
    return 1;
  }
  if (code === null) {
    logger.error('Model scan process exited without an exit code');
    return 1;
  }
  if (code > 1) {
    logger.error(`Model scan process exited with code ${code}`);
    return code;
  }
  return null;
}

/**
 * Spawn modelaudit with proper signal handling and Promise wrapper.
 * Returns stdout/stderr content when capturing output, or empty strings for inherited stdio.
 *
 * Signal handling note: Node.js does NOT automatically forward signals to child
 * processes, even with inherited stdio. When the parent receives SIGINT (Ctrl+C)
 * or SIGTERM, the child keeps running unless we explicitly kill it. This affects
 * ALL code paths that use this function (--no-write, saveToDatabase, etc.).
 */
function spawnModelAudit(
  args: string[],
  options: {
    captureOutput: boolean;
    env: NodeJS.ProcessEnv;
  },
): Promise<SpawnResult> {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';

    const spawnOptions = options.captureOutput
      ? { env: options.env }
      : { stdio: 'inherit' as const, env: options.env };

    const childProcess = spawn('modelaudit', args, spawnOptions);

    // Graceful shutdown - forward SIGINT/SIGTERM to child process
    const forwardSignal = (signal: NodeJS.Signals) => () => {
      if (!childProcess.killed) {
        childProcess.kill(signal);
      }
    };
    const forwardSigint = forwardSignal('SIGINT');
    const forwardSigterm = forwardSignal('SIGTERM');
    process.once('SIGINT', forwardSigint);
    process.once('SIGTERM', forwardSigterm);

    const removeListeners = () => {
      process.removeListener('SIGINT', forwardSigint);
      process.removeListener('SIGTERM', forwardSigterm);
    };

    if (options.captureOutput) {
      childProcess.stdout?.on('data', (data: Buffer) => {
        stdout += data.toString();
      });

      childProcess.stderr?.on('data', (data: Buffer) => {
        stderr += data.toString();
      });
    }

    childProcess.on('error', (error: Error) => {
      removeListeners();
      reject(error);
    });

    childProcess.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
      removeListeners();
      resolve({ code, signal: signal ?? null, stdout, stderr });
    });
  });
}

function collectRepeatableOption(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

/**
 * Parse CLI options through Zod, logging validation errors to the CLI.
 * Returns null when validation fails (and sets process.exitCode to 1).
 */
function buildCliArgs(paths: string[], options: ScanOptions, persist: boolean): string[] | null {
  const format = persist ? 'json' : options.format || 'text';
  const output = options.listScanners ? options.output : options.output || undefined;
  try {
    const args = parseModelAuditArgs(paths, {
      ...options,
      format,
      output: persist ? undefined : output,
      timeout: !options.listScanners && options.timeout ? parseInt(options.timeout, 10) : undefined,
    });
    if (!options.listScanners && (persist || format === 'text')) {
      logger.info(`Running model scan on: ${paths.join(', ')}`);
    }
    return args;
  } catch (error) {
    if (error instanceof z.ZodError) {
      logger.error(`Invalid model audit options provided:\n${z.prettifyError(error)}`);
      process.exitCode = 1;
      return null;
    }
    throw error;
  }
}

/**
 * Find an existing audit to update and capture its pre-scan revision.
 * The scanner receives an unpinned alias, so a revision hit cannot replace a fresh scan.
 */
async function checkExistingScan(paths: string[]): Promise<{
  existingAudit: ModelAudit | null;
  huggingFaceRevision?: HuggingFaceRevisionSnapshot;
}> {
  if (paths.length !== 1 || !isHuggingFaceModel(paths[0])) {
    return { existingAudit: null };
  }

  let huggingFaceRevision: HuggingFaceRevisionSnapshot | undefined;
  try {
    const metadata = await getHuggingFaceMetadata(paths[0]);
    if (!metadata) {
      return { existingAudit: null };
    }

    const { modelId, sha, lastModified } = metadata;
    huggingFaceRevision = { modelId, sha, lastModified };
    const existingAudit = await ModelAudit.findByRevision(modelId, sha);
    if (existingAudit) {
      logger.debug(`Re-scanning mutable HuggingFace alias: ${modelId}`);
    }
    return { existingAudit, huggingFaceRevision };
  } catch (error) {
    logger.debug(`Failed to check for existing scan: ${error}`);
    return { existingAudit: null, huggingFaceRevision };
  }
}

/**
 * Fetch revision info for HuggingFace models.
 */
async function fetchRevisionInfo(
  paths: string[],
  results: ModelAuditScanResults,
  preScanRevision?: HuggingFaceRevisionSnapshot,
): Promise<RevisionInfo> {
  const revisionInfo: RevisionInfo = {};

  if (paths.length !== 1) {
    return revisionInfo;
  }

  const modelPath = paths[0];
  if (isHuggingFaceModel(modelPath)) {
    let postScanMetadata: Awaited<ReturnType<typeof getHuggingFaceMetadata>> = null;
    try {
      postScanMetadata = await getHuggingFaceMetadata(modelPath);
    } catch (error) {
      logger.debug(`Failed to fetch revision info: ${error}`);
    }
    const metadata = preScanRevision ?? postScanMetadata;
    if (metadata) {
      revisionInfo.modelId = metadata.modelId;
      revisionInfo.modelSource = 'huggingface';
      if (preScanRevision && postScanMetadata && preScanRevision.sha !== postScanMetadata.sha) {
        logger.warn(
          `HuggingFace revision changed during scan for ${metadata.modelId}; omitting cached revision SHA`,
        );
        revisionInfo.revisionSha = null;
      } else {
        revisionInfo.revisionSha = metadata.sha;
        revisionInfo.sourceLastModified = new Date(metadata.lastModified).getTime();
      }
    }
  }

  // Extract content_hash from modelaudit output if available
  if (results.content_hash) {
    logger.debug(`Using content_hash from modelaudit output: ${results.content_hash}`);
    revisionInfo.contentHash = results.content_hash;
  }

  return revisionInfo;
}

/**
 * Display scan summary to user.
 */
function displayScanSummary(
  results: ModelAuditScanResults,
  auditId: string,
  currentScannerVersion: string,
  wasUpdated: boolean,
): void {
  logger.info('\n' + chalk.bold('Model Audit Summary'));
  logger.info('=' + '='.repeat(50));

  const verdict = getModelAuditVerdict(results);
  if (verdict.hasFindings) {
    const issueCount = Math.max(results.failed_checks ?? 0, results.issues?.length ?? 0);
    logger.info(chalk.yellow(`⚠  Found ${issueCount} issues`));
    displayIssuesBySeverity(results.issues);
  } else {
    logger.info(chalk.green(`✓ No issues found. ${results.passed_checks || 0} checks passed.`));
  }

  const mbScanned = ((results.bytes_scanned ?? 0) / 1024 / 1024).toFixed(2);
  const duration = ((results.duration ?? 0) / 1000).toFixed(2);

  logger.info(`\nScanned ${results.files_scanned ?? 0} files (${mbScanned} MB)`);
  logger.info(`Duration: ${duration} seconds`);

  logger.debug(`Scanner version: ${currentScannerVersion}`);
  if (wasUpdated) {
    logger.debug(`Updated existing audit record: ${auditId}`);
  }

  logger.info(chalk.green(`\n✓ Results saved to database with ID: ${auditId}`));
}

/**
 * Display issues grouped by severity.
 */
function displayIssuesBySeverity(issues: ModelAuditIssue[] | undefined): void {
  if (!issues || issues.length === 0) {
    return;
  }

  const issuesBySeverity = issues.reduce<Record<string, ModelAuditIssue[]>>((acc, issue) => {
    const severity = issue.severity || 'info';
    if (!acc[severity]) {
      acc[severity] = [];
    }
    acc[severity].push(issue);
    return acc;
  }, {});

  const severityOrder = ['critical', 'error', 'warning', 'info'];
  const severityColors: Record<string, typeof chalk.red> = {
    critical: chalk.red,
    error: chalk.red,
    warning: chalk.yellow,
    info: chalk.blue,
  };

  for (const severity of severityOrder) {
    const severityIssues = issuesBySeverity[severity];
    if (!severityIssues || severityIssues.length === 0) {
      continue;
    }

    const color = severityColors[severity] || chalk.white;
    logger.info(`\n${color.bold(severity.toUpperCase())} (${severityIssues.length}):`);

    const displayCount = Math.min(severityIssues.length, 5);
    for (let i = 0; i < displayCount; i++) {
      const issue = severityIssues[i];
      logger.info(`  • ${issue.message}`);
      if (issue.location) {
        logger.info(`    ${chalk.gray(issue.location)}`);
      }
    }

    if (severityIssues.length > 5) {
      logger.info(`  ${chalk.gray(`... and ${severityIssues.length - 5} more`)}`);
    }
  }
}

/**
 * Save or update audit record in database.
 */
async function saveAuditRecord(
  paths: string[],
  results: ModelAuditScanResults,
  options: ScanOptions,
  currentScannerVersion: string,
  existingAudit: ModelAudit | null,
  revisionInfo: RevisionInfo,
): Promise<ModelAudit> {
  const auditMetadata = {
    paths,
    options: {
      blacklist: options.blacklist,
      timeout: options.timeout ? parseInt(options.timeout, 10) : undefined,
      maxSize: options.maxSize,
      verbose: options.verbose,
      sbom: options.sbom,
      strict: options.strict,
      dryRun: options.dryRun,
      cache: options.cache,
      quiet: options.quiet,
      progress: options.progress,
      stream: options.stream,
      scanners: options.scanners,
      excludeScanner: options.excludeScanner,
    },
  };

  const { modelId, contentHash } = revisionInfo;
  let { revisionSha } = revisionInfo;
  let matchedAudit = revisionSha === null ? null : existingAudit;
  if (modelId && !matchedAudit && revisionSha !== null && (revisionSha || contentHash)) {
    matchedAudit = await ModelAudit.findByRevision(modelId, revisionSha, contentHash);
  }

  // Conflicting hashes cannot both own a revision. Keep the previous result and
  // save this scan using the content identity that the scanner actually observed.
  if (
    modelId &&
    matchedAudit?.contentHash &&
    contentHash &&
    matchedAudit.contentHash !== contentHash
  ) {
    logger.debug('Model content changed since the previous scan');
    revisionSha = null;
    matchedAudit = null;
  }

  if (matchedAudit) {
    // Update existing record with new scan results
    matchedAudit.results = results;
    matchedAudit.checks = results.checks ?? null;
    matchedAudit.issues = results.issues ?? null;
    matchedAudit.hasErrors = getModelAuditVerdict(results).hasFindings;
    matchedAudit.totalChecks = results.total_checks ?? null;
    matchedAudit.passedChecks = results.passed_checks ?? null;
    matchedAudit.failedChecks = results.failed_checks ?? null;
    matchedAudit.scannerVersion = currentScannerVersion;
    matchedAudit.metadata = auditMetadata;
    matchedAudit.updatedAt = Date.now();
    if (revisionInfo.contentHash) {
      matchedAudit.contentHash = revisionInfo.contentHash;
    }
    if (revisionInfo.modelSource) {
      matchedAudit.modelSource = revisionInfo.modelSource;
    }
    if (matchedAudit.revisionSha === revisionSha && revisionInfo.sourceLastModified) {
      matchedAudit.sourceLastModified = revisionInfo.sourceLastModified;
    }
    await matchedAudit.save();
    return matchedAudit;
  }

  return ModelAudit.create({
    name: options.name || `Model scan ${new Date().toISOString()}`,
    author: getAuthor() || undefined,
    modelPath: paths.join(', '),
    results,
    metadata: auditMetadata,
    scannerVersion: currentScannerVersion,
    ...revisionInfo,
    revisionSha,
    sourceLastModified: revisionSha ? revisionInfo.sourceLastModified : undefined,
    reuseUnversionedContent: revisionSha === null,
  });
}

/**
 * Common logic for processing scan results after JSON is obtained.
 * Parses JSON, saves to database, and displays summary.
 */
async function processJsonResults(
  jsonOutput: string,
  exitCode: number,
  paths: string[],
  options: ScanOptions,
  currentScannerVersion: string,
  existingAudit: ModelAudit | null,
  preScanRevision?: HuggingFaceRevisionSnapshot,
): Promise<number> {
  let results: ModelAuditScanResults;
  try {
    results = parseCompleteModelAuditResults(JSON.parse(jsonOutput));
  } catch (error) {
    logger.error(`Failed to parse scan results: ${error}`);
    if (options.verbose) {
      logger.error(`Raw output: ${jsonOutput}`);
    }
    return 1;
  }

  // Fetch revision info and save to database
  const revisionInfo = await fetchRevisionInfo(paths, results, preScanRevision);
  const audit = await saveAuditRecord(
    paths,
    results,
    options,
    currentScannerVersion,
    existingAudit,
    revisionInfo,
  );

  // Determine if we should share (matches eval command behavior)
  const hasExplicitDisable =
    options.share === false || options.noShare === true || getEnvBool('PROMPTFOO_DISABLE_SHARING');

  let wantsToShare: boolean;
  if (hasExplicitDisable) {
    wantsToShare = false;
  } else if (options.share === true) {
    wantsToShare = true;
  } else {
    // Default: auto-share when cloud is enabled
    wantsToShare = cloudConfig.isEnabled();
  }

  // Check if sharing is actually possible (cloud enabled or custom share URL configured)
  const canShare = isModelAuditSharingEnabled();

  logger.debug(`Model audit sharing decision: wantsToShare=${wantsToShare}, canShare=${canShare}`);

  // Start sharing in background (don't await yet - non-blocking like evals!)
  let sharePromise: Promise<string | null> | null = null;
  if (wantsToShare && canShare) {
    sharePromise = createShareableModelAuditUrl(audit);
  }

  // Display summary immediately (don't wait for upload)
  if (options.format !== 'json') {
    displayScanSummary(results, audit.id, currentScannerVersion, audit.id === existingAudit?.id);
  }

  // Save to user-specified output file if requested. Persisted scans always emit
  // Promptfoo's normalized JSON payload; use --no-write for raw ModelAudit output.
  if (options.output) {
    try {
      await fs.writeFile(options.output, JSON.stringify(results, null, 2));
      logger.info(`Results also saved to ${options.output}`);
    } catch (error) {
      logger.error(`Failed to save results to ${options.output}: ${error}`);
      return 1;
    }
  }

  if (sharePromise != null) {
    const text = process.stdout.isTTY && !isCI() ? 'Sharing model audit...' : undefined;
    await finishShare(sharePromise, text);
  }

  return exitCode === 0 && getModelAuditVerdict(results).hasFindings ? 1 : exitCode;
}

// A failed scanner can leave a partial file. Only read it after a completed scan.
async function readTempReport(file: string, failed: boolean) {
  try {
    return failed ? undefined : (await fs.readFile(file, 'utf-8')).trim();
  } catch (error) {
    logger.error(`Failed to read scan results from file: ${error}`);
    return undefined;
  } finally {
    try {
      await fs.rm(path.dirname(file), { recursive: true, force: true });
    } catch (error) {
      logger.debug(`Failed to cleanup temp file ${file}: ${error}`);
    }
  }
}

async function runModelAudit(paths: string[], options: ScanOptions, currentScannerVersion: string) {
  const env = getModelAuditDelegationEnv();
  const persist = !options.listScanners && (options.write === undefined || options.write === true);
  const audit = persist ? await checkExistingScan(paths) : undefined;
  const args = buildCliArgs(paths, options, persist);
  if (!args) {
    return;
  }

  let report: ReturnType<typeof createTempReport> | undefined;
  try {
    if (audit) {
      if (supportsCliUiWithOutput(currentScannerVersion)) {
        // Keep the interactive UI on inherited stdio while receiving JSON separately.
        report = createTempReport();
        args.push('--output', report.file);
      } else {
        logger.debug('Using stdout capture (modelaudit < 0.2.20)');
      }
    }
    const result = await spawnModelAudit(args, { captureOutput: persist && !report, env });
    const failure = logProcessError(result);
    if (!audit) {
      // Exit 1 means findings for a scan, but is an error when listing scanners.
      if (options.listScanners && failure === null && result.code === 1) {
        logger.error('Model scan process exited with code 1');
      }
      process.exitCode = failure ?? result.code ?? 0;
      return;
    }

    const json = report
      ? await readTempReport(report.file, failure !== null)
      : result.stdout.trim();
    if (failure !== null || !json) {
      if (failure === null && json === '') {
        logger.error('No output received from model scan');
      }
      if (result.stderr) {
        logger.error(result.stderr);
      }
      process.exitCode = failure ?? 1;
      return;
    }
    process.exitCode = await processJsonResults(
      json,
      result.code ?? 0,
      paths,
      options,
      currentScannerVersion,
      audit.existingAudit,
      audit.huggingFaceRevision,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.error(`Failed to start modelaudit: ${message}`);
    logger.info('Make sure modelaudit is installed and available in your PATH.');
    logger.info('Install it using: pip install modelaudit');
    process.exitCode = 1;
  } finally {
    report?.close();
  }
}

export function modelScanCommand(program: Command): void {
  program
    .command('scan-model')
    .description('Scan model files for security and quality issues')
    .argument('[paths...]', 'Model files or directories to scan')

    // Core configuration
    .option(
      '-b, --blacklist <patterns...>',
      'Additional blacklist patterns to check against model names',
    )

    // Output configuration
    .option('-o, --output <path>', 'Output file path (prints to stdout if not specified)')
    .option('-f, --format <format>', 'Output format (text, json, sarif)', 'text')
    .option(
      '--sarif-baseline <path>',
      'Compare with a previous ModelAudit SARIF report (requires --no-write --format sarif)',
    )
    .option('--sbom <path>', 'Write CycloneDX SBOM to the specified file')
    .option('--no-write', 'Do not write results to database')
    .option('--name <name>', 'Name for the audit (when saving to database)')

    // Execution control
    .option('-t, --timeout <seconds>', 'Scan timeout in seconds', '300')
    .option('--max-size <size>', 'Override auto-detected size limits (e.g., 10GB, 500MB)')

    // Scanning behavior
    .option(
      '--strict',
      'Strict mode: fail on warnings, scan all file types, strict license validation',
    )
    .option('--dry-run', 'Preview what would be scanned/downloaded without actually doing it')
    .option('--no-cache', 'Force disable caching (overrides smart detection)')
    .option('--quiet', 'Silence detection messages')
    .option('--progress', 'Force enable progress reporting (auto-detected by default)')
    .option('--stream', 'Scan and delete downloaded files immediately after scan')
    .option(
      '--scanners <scanner>',
      'Only run selected ModelAudit scanners (IDs/classes; comma-separated or repeated)',
      collectRepeatableOption,
    )
    .option(
      '--exclude-scanner <scanner>',
      'Exclude a ModelAudit scanner from the active set (comma-separated or repeated)',
      collectRepeatableOption,
    )
    .option('--list-scanners', 'List registered ModelAudit scanners and exit')

    // Miscellaneous
    .option('-v, --verbose', 'Enable verbose output')
    .option('--force', 'Kept for compatibility. Scans always run.')

    // Sharing options
    .option('--share', 'Share the model audit results')
    .option('--no-share', 'Do not share the model audit results')

    .action(async (paths: string[], options: ScanOptions) => {
      // Validate input
      if (!options.listScanners && (!paths || paths.length === 0)) {
        logger.error('No paths specified. Provide at least one model file or directory to scan.');
        process.exitCode = 1;
        return;
      }

      // Persisted scans always request JSON, even when the user selects SARIF.
      const saveToDatabase = options.write !== false;
      if (
        options.sarifBaseline !== undefined &&
        (saveToDatabase || options.format !== 'sarif' || options.dryRun || options.listScanners)
      ) {
        logger.error(
          '--sarif-baseline requires --no-write --format sarif and cannot be used with --dry-run or --list-scanners.',
        );
        process.exitCode = 2;
        return;
      }

      // Check modelaudit installation
      const { version } = await checkModelAuditInstalled();
      if (!version) {
        logger.error('ModelAudit is not installed.');
        logger.info(`Please install it using: ${chalk.green('pip install modelaudit')}`);
        logger.info('For more information, visit: https://www.promptfoo.dev/docs/model-audit/');
        process.exitCode = 1;
        return;
      }

      await checkModelAuditUpdates(version);
      logger.debug(`Using modelaudit version: ${version}`);
      await runModelAudit(paths || [], options, version);
    });
}
