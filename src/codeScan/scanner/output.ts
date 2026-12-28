/**
 * Output Formatting and Display
 *
 * Handles formatting and displaying scan results in various formats (JSON, pretty-print).
 */

import chalk from 'chalk';
import ora from 'ora';
import { TERMINAL_MAX_WIDTH } from '../../constants';
import logger from '../../logger';
import {
  CodeScanOutputFormat,
  CodeScanSeverity,
  filterBySeverity,
  formatSeverity,
  getSeverityRank,
  type ScanResponse,
} from '../../types/codeScan';
import { formatDuration } from '../../util/formatDuration';
import { printBorder } from '../../util/runtime';
import { scanResponseToSarif } from '../util/sarif';

/**
 * Options for output display
 */
export interface OutputOptions {
  format: CodeScanOutputFormat;
  githubPr?: string;
}

/**
 * Options for spinner creation
 */
export interface SpinnerOptions {
  format: CodeScanOutputFormat;
  isWebUI: boolean;
  logLevel: string;
}

/**
 * Create spinner if appropriate for the current environment
 *
 * @param options - Options for spinner creation
 * @returns Spinner instance or undefined if spinner should not be shown
 */
export function createSpinner(options: SpinnerOptions): ReturnType<typeof ora> | undefined {
  const showSpinner =
    !options.isWebUI &&
    options.format === CodeScanOutputFormat.TEXT &&
    options.logLevel !== 'debug';

  if (showSpinner) {
    return ora({ text: '', color: 'green' }).start();
  }

  return undefined;
}

/**
 * Display scan results in the appropriate format
 *
 * @param response - Scan response from server
 * @param duration - Duration of scan in milliseconds
 * @param options - Output options
 */
export function displayScanResults(
  response: ScanResponse,
  duration: number,
  options: OutputOptions,
): void {
  if (options.format === CodeScanOutputFormat.JSON) {
    // Output full scan response to stdout for programmatic consumption
    console.log(JSON.stringify(response, null, 2));
    return;
  }
  if (options.format === CodeScanOutputFormat.SARIF) {
    if (response.success !== true) {
      throw new Error('Refusing to emit SARIF for an unsuccessful scan');
    }
    if (response.skipReason || (response.skippedFiles ?? 0) !== 0) {
      throw new Error('Refusing to emit SARIF for a partial scan with skipped files');
    }
    console.log(JSON.stringify(scanResponseToSarif(response), null, 2));
    return;
  }

  const comments = response.comments || [];
  const findings = filterBySeverity(comments);

  printBorder();
  logger.info(`${chalk.green('✓')} Scan complete (${formatDuration(duration / 1000)})`);
  if (findings.length > 0) {
    logger.info(
      chalk.yellow(`⚠ Found ${findings.length} issue${findings.length === 1 ? '' : 's'}`),
    );
  }
  printBorder();

  // Older scanners return the review as a severity="none" comment.
  const review =
    response.review || comments.find((c) => c.severity === CodeScanSeverity.NONE)?.finding;
  if (review) {
    logger.info('');
    logger.info(review);
    logger.info('');
    printBorder();
  }

  if (findings.length === 0) {
    return;
  }

  findings.sort((a, b) => getSeverityRank(b.severity!) - getSeverityRank(a.severity!));
  logger.info('');
  for (const [i, comment] of findings.entries()) {
    const severity = formatSeverity(comment.severity);
    const location = comment.line ? `${comment.file}:${comment.line}` : comment.file || '';

    logger.info(`${severity} ${chalk.gray(location)}`);
    logger.info('');
    logger.info(comment.finding);

    if (comment.fix) {
      logger.info('');
      logger.info(chalk.bold('Suggested Fix:'));
      logger.info(comment.fix);
    }

    if (comment.aiAgentPrompt) {
      logger.info('');
      logger.info(chalk.bold('AI Agent Prompt:'));
      logger.info(comment.aiAgentPrompt);
    }

    // Add separator between comments (but not after the last one)
    if (i < findings.length - 1) {
      logger.info('');
      logger.info(chalk.gray('─'.repeat(TERMINAL_MAX_WIDTH)));
      logger.info('');
    }
  }
  printBorder();

  if (options.githubPr && response.commentsPosted === true) {
    logger.info(`» Comments posted to PR: ${chalk.cyan(options.githubPr)}`);
    printBorder();
  }
}
