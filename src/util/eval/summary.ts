import chalk from 'chalk';
import { getRedteamRetryCommand, RERUN_REDTEAM } from '../../presentation/redteamMetrics';
import { formatDuration } from '../../util/formatDuration';
import { getRedteamInterruption } from '../providerResponse';

import type {
  EvaluateStats,
  EvaluateSummaryV3,
  RepeatStabilitySummary,
  TokenUsage,
} from '../../types/index';
import type { TokenUsageTracker } from '../../util/tokenUsage';

interface CoverageParams extends Pick<EvaluateStats, 'successes' | 'failures' | 'errors'> {
  /** Unique identifier for the evaluation */
  evalId: string;
  redteamRetryMode?: unknown;
  prompts?: EvaluateSummaryV3['prompts'];
  results?: EvaluateSummaryV3['results'];
  targetErrorStatus?: number;
  /** Requests omitted during red team generation. */
  generation?: { failedPlugins?: unknown[]; emptyContexts?: string[] };
  /** Whether results should be written to database */
  writeToDatabase: boolean;
}

/**
 * Parameters for generating an evaluation summary report.
 *
 * Contains all the data needed to generate a formatted CLI summary including
 * completion status, token usage, test results, and guidance messages.
 */
export interface EvalSummaryParams extends CoverageParams {
  /** Whether this is a red team evaluation */
  isRedteam: boolean;
  /** URL for sharing the evaluation results (if created) */
  shareableUrl: string | null;
  /** Whether the user requested sharing */
  wantsToShare: boolean;
  /** Whether sharing was explicitly disabled via --no-share flag */
  hasExplicitDisable: boolean;
  /** Whether cloud features are enabled */
  cloudEnabled: boolean;
  /** Whether sharing is actively in progress (for async background sharing) */
  activelySharing?: boolean;
  /** Token usage statistics for the evaluation */
  tokenUsage: TokenUsage;
  /** Number of test cases served from the response cache (shown only when > 0) */
  cacheHits?: number;
  /** Duration of the evaluation in seconds */
  duration: number;
  /** Maximum concurrent API calls during evaluation */
  maxConcurrency: number;
  /** Token usage tracker for provider-level breakdown */
  tracker: TokenUsageTracker;
  /** Aggregate pass/fail consistency for repeated test executions. */
  repeatStability?: RepeatStabilitySummary;
}

type TokenUsageBreakdown = Pick<
  TokenUsage,
  'prompt' | 'completion' | 'total' | 'cached' | 'numRequests' | 'completionDetails'
>;

function getTokenUsageTotal(usage: TokenUsageBreakdown | undefined): number {
  return usage?.total ?? (usage?.prompt ?? 0) + (usage?.completion ?? 0);
}

export function getRedteamCoverage(params: CoverageParams) {
  const { errors, generation, writeToDatabase, evalId, redteamRetryMode } = params;
  const gradedTests = params.successes + params.failures;
  const interruption = getRedteamInterruption(
    params.prompts ?? [],
    params.results ?? gradedTests + errors,
    params.targetErrorStatus,
  );
  const gradingIncomplete = errors > 0 || gradedTests === 0;
  const plugins = generation?.failedPlugins?.length ?? 0;
  const contexts = generation?.emptyContexts?.length ?? 0;
  const retryCommand =
    !interruption && errors > 0 && writeToDatabase
      ? getRedteamRetryCommand(evalId, redteamRetryMode)
      : undefined;
  return {
    gradedTests,
    interruption,
    retryCommand,
    recovery: interruption ?? (errors && !retryCommand ? RERUN_REDTEAM : undefined),
    gradingIncomplete,
    partial: Boolean(interruption) || gradingIncomplete || plugins > 0 || contexts > 0,
    generationGaps: [
      plugins && `${plugins} plugin request${plugins === 1 ? '' : 's'}`,
      contexts && `${contexts} context${contexts === 1 ? '' : 's'}`,
    ]
      .filter(Boolean)
      .join(' and '),
  };
}

function getCompletionMessage(params: EvalSummaryParams, partial = false): string {
  const { evalId, shareableUrl, writeToDatabase, activelySharing, isRedteam } = params;
  const completionType = isRedteam ? 'Red team' : 'Eval';
  const idSuffix = writeToDatabase ? ` (ID: ${chalk.cyan(evalId)})` : '';
  if (params.targetErrorStatus != null) {
    return `${chalk.red('✗')} ${completionType} aborted${idSuffix}`;
  }

  const status = partial
    ? `${chalk.yellow('⚠')} ${completionType} incomplete`
    : `${chalk.green('✓')} ${completionType} complete`;
  if (writeToDatabase && shareableUrl) {
    return `${status}: ${shareableUrl}`;
  }
  return activelySharing ? status : status + idSuffix;
}

function getAbortSummaryLines(targetErrorStatus: number | undefined): string[] {
  if (targetErrorStatus == null) {
    return [];
  }

  return [
    '',
    chalk.red.bold('Scan stopped: Target is unavailable and will not recover on retry.'),
    chalk.red(`  Target returned HTTP ${targetErrorStatus}`),
    '',
    chalk.yellow('Possible causes:'),
    chalk.yellow('  • Invalid API key or authentication (401/403)'),
    chalk.yellow('  • Target endpoint does not exist (404)'),
    chalk.yellow('  • Server does not support the request (501)'),
    '',
    chalk.cyan('Check your target configuration and credentials, then rerun the full scan.'),
  ];
}

function getGuidanceLines({
  writeToDatabase,
  shareableUrl,
  wantsToShare,
  activelySharing,
  hasExplicitDisable,
  cloudEnabled,
}: EvalSummaryParams): string[] {
  if (!writeToDatabase || shareableUrl || wantsToShare || activelySharing) {
    return [];
  }

  const lines = ['', `» View results: ${chalk.green.bold('promptfoo view')}`];

  if (!hasExplicitDisable) {
    lines.push(
      cloudEnabled
        ? `» Create shareable URL: ${chalk.green.bold('promptfoo share')}`
        : `» Share with your team: ${chalk.green.bold('https://promptfoo.app')}`,
    );
  }

  lines.push(`» Feedback: ${chalk.green.bold('https://promptfoo.dev/feedback')}`);
  return lines;
}

function buildUsageDetails(usage: TokenUsageBreakdown, total: number): string[] {
  const parts: string[] = [];

  if (usage.prompt && usage.prompt > 0) {
    parts.push(`${usage.prompt.toLocaleString()} prompt`);
  }

  if (usage.completion && usage.completion > 0) {
    parts.push(`${usage.completion.toLocaleString()} completion`);
  }

  if (usage.cached && usage.cached > 0) {
    parts.push(
      usage.cached === total && parts.length === 0
        ? 'cached'
        : `${usage.cached.toLocaleString()} cached`,
    );
  }

  if (usage.completionDetails?.reasoning && usage.completionDetails.reasoning > 0) {
    parts.push(`${usage.completionDetails.reasoning.toLocaleString()} reasoning`);
  }

  return parts;
}

function getGradingUsageLine(assertions: TokenUsage['assertions']): string | undefined {
  const total = getTokenUsageTotal(assertions);
  if (!assertions || (total === 0 && (assertions.cached || 0) === 0)) {
    return undefined;
  }

  const details = buildUsageDetails(assertions, total);
  return `  ${chalk.gray('Grading:')} ${chalk.white(total.toLocaleString())} (${details.join(', ')})`;
}

function getTokenUsageLines(
  tokenUsage: TokenUsage,
  isRedteam: boolean,
  tracker: TokenUsageTracker,
): string[] {
  const primaryTokens = getTokenUsageTotal(tokenUsage);
  const gradingUsageLine = getGradingUsageLine(tokenUsage.assertions);
  const hasGradingTokens = gradingUsageLine !== undefined;
  const attackerTokens = getTokenUsageTotal(tokenUsage.attacker);
  const generationTokens = getTokenUsageTotal(tokenUsage.generation);
  const generationRequests = tokenUsage.generation?.numRequests ?? 0;

  if (
    primaryTokens === 0 &&
    !hasGradingTokens &&
    attackerTokens === 0 &&
    generationTokens === 0 &&
    generationRequests === 0
  ) {
    return [];
  }

  const lines = [
    `${chalk.bold('Total Tokens:')} ${chalk.white.bold(
      (
        primaryTokens +
        attackerTokens +
        getTokenUsageTotal(tokenUsage.assertions) +
        generationTokens
      ).toLocaleString(),
    )}`,
  ];

  if (isRedteam && tokenUsage.numRequests) {
    lines.push(
      `  ${chalk.gray('Probes:')} ${chalk.white(tokenUsage.numRequests.toLocaleString())}`,
    );
  }

  if (primaryTokens > 0) {
    const evalParts = buildUsageDetails(tokenUsage, primaryTokens);
    const primaryUsageLabel = isRedteam ? 'Target' : 'Provider';
    lines.push(
      `  ${chalk.gray(`${primaryUsageLabel}:`)} ${chalk.white(
        primaryTokens.toLocaleString(),
      )} (${evalParts.join(', ')})`,
    );
  }

  if (tokenUsage.generation && generationTokens > 0) {
    const generationParts = buildUsageDetails(tokenUsage.generation, generationTokens);
    lines.push(
      `  ${chalk.gray('Generation:')} ${chalk.white(generationTokens.toLocaleString())} (${generationParts.join(', ')})`,
    );
  } else if (generationRequests > 0) {
    const requestLabel = generationRequests === 1 ? 'request' : 'requests';
    lines.push(
      `  ${chalk.gray('Generation:')} token usage unavailable (${generationRequests.toLocaleString()} ${requestLabel})`,
    );
  }

  if (tokenUsage.attacker && attackerTokens > 0) {
    const attackerParts = buildUsageDetails(tokenUsage.attacker, attackerTokens);
    lines.push(
      `  ${chalk.gray('Attacker:')} ${chalk.white(attackerTokens.toLocaleString())} (${attackerParts.join(', ')})`,
    );
  }

  if (gradingUsageLine) {
    lines.push(gradingUsageLine);
  }

  const incurredUsage = tokenUsage.incurredTokenUsage;
  if (incurredUsage) {
    const incurredTokens =
      getTokenUsageTotal(incurredUsage) +
      getTokenUsageTotal(incurredUsage.attacker) +
      getTokenUsageTotal(incurredUsage.assertions) +
      getTokenUsageTotal(incurredUsage.generation);
    const evaluationTokens =
      primaryTokens + attackerTokens + getTokenUsageTotal(tokenUsage.assertions) + generationTokens;
    const cachedSavings = Math.max(evaluationTokens - incurredTokens, 0);

    if (cachedSavings > 0) {
      lines.push(
        `${chalk.bold('Incurred Tokens:')} ${chalk.white.bold(incurredTokens.toLocaleString())}`,
        `  ${chalk.gray('Cached Savings:')} ${chalk.white(cachedSavings.toLocaleString())}`,
        `  ${chalk.gray('Actual Target Requests:')} ${chalk.white((incurredUsage.numRequests ?? 0).toLocaleString())}`,
      );
    }
  }

  lines.push(...getProviderUsageLines(tracker));
  return lines;
}

function getProviderUsageLines(tracker: TokenUsageTracker): string[] {
  const providerIds = tracker.getProviderIds();
  if (providerIds.length <= 1) {
    return [];
  }

  const sortedProviders = providerIds
    .map((id) => ({ id, usage: tracker.getProviderUsage(id) }))
    .filter((p): p is { id: string; usage: NonNullable<typeof p.usage> } => p.usage != null)
    .sort((a, b) => (b.usage.total || 0) - (a.usage.total || 0));

  const lines = ['', chalk.bold('Providers:')];

  for (const { id, usage } of sortedProviders) {
    if ((usage.total || 0) === 0 && (usage.prompt || 0) + (usage.completion || 0) === 0) {
      continue;
    }

    const displayTotal = usage.total || (usage.prompt || 0) + (usage.completion || 0);
    const displayId = id.includes(' (') ? id.substring(0, id.indexOf(' (')) : id;
    const details = buildUsageDetails(usage, displayTotal);
    const requestInfo = `${usage.numRequests || 0} requests`;
    const separator = details.length > 0 ? '; ' : '';

    lines.push(
      `  ${chalk.gray(`${displayId}:`)} ${chalk.white(
        displayTotal.toLocaleString(),
      )} (${requestInfo}${separator}${details.join(', ')})`,
    );
  }

  return lines;
}

function formatResultPercentage(count: number, totalTests: number): string {
  const percentage = totalTests === 0 ? 0 : (count / totalTests) * 100;
  return percentage === 0 || percentage === 100
    ? `${percentage.toFixed(0)}%`
    : `${percentage.toFixed(2)}%`;
}

function formatResultLine(
  count: number,
  label: string,
  totalTests: number | undefined,
  icon?: string,
): string {
  const iconPart = count > 0 && icon ? `${icon} ` : '';
  const rate =
    totalTests === undefined ? '' : chalk.gray(` (${formatResultPercentage(count, totalTests)})`);
  return `  ${iconPart}${chalk.white.bold(count.toLocaleString())} ${chalk.white(label)}${rate}`;
}

function getResultsLines(
  params: EvalSummaryParams,
  coverage?: ReturnType<typeof getRedteamCoverage>,
) {
  const { successes, failures, errors, cacheHits, duration, maxConcurrency } = params;
  const totalTests = successes + failures + errors;
  const errorLabel = errors === 1 ? 'error' : 'errors';
  const denominator = coverage ? coverage.gradedTests || undefined : totalTests;
  const errorTotal = coverage?.gradingIncomplete ? undefined : totalTests;
  const lines = ['', chalk.bold('Results:')];
  if (coverage?.generationGaps) {
    lines.push(
      chalk.yellow(
        `  No tests generated for ${coverage.generationGaps}. Regenerate the suite to include them.`,
      ),
    );
  }
  if (coverage?.gradingIncomplete) {
    lines.push(
      coverage.gradedTests
        ? `  ${coverage.gradedTests} of ${totalTests} tests graded`
        : '  No tests received a verdict.',
    );
  }
  lines.push(
    formatResultLine(successes, 'passed', denominator, chalk.green('✓')),
    formatResultLine(failures, 'failed', denominator, chalk.red('✗')),
    formatResultLine(errors, errorLabel, errorTotal, chalk.red('✗')),
    ...(cacheHits ? [formatResultLine(cacheHits, 'cache hits', totalTests)] : []),
    chalk.gray(`Duration: ${formatDuration(duration)} (concurrency: ${maxConcurrency})`),
  );
  if (coverage?.recovery && params.targetErrorStatus == null) {
    lines.push(chalk.yellow(coverage.recovery));
  } else if (coverage?.retryCommand) {
    lines.push(chalk.yellow(`After fixing the errors, run ${coverage.retryCommand}`));
  }
  return [...lines, ''];
}

function formatPassRate(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

function getRepeatStabilityLines(summary: RepeatStabilitySummary | undefined): string[] {
  if (!summary) {
    return [];
  }

  const lines = [
    '',
    chalk.bold('Repeat stability:'),
    `  ${summary.totalGroups.toLocaleString()} repeated group${summary.totalGroups === 1 ? '' : 's'}; ${summary.unstableGroups.toLocaleString()} unstable`,
  ];

  for (const group of summary.groups.filter((group) => group.unstable).slice(0, 5)) {
    const scored = group.passed + group.failed;
    const label =
      group.description || group.promptLabel || group.provider.label || group.provider.id;
    const interval = group.passRateConfidenceInterval;
    const intervalText = interval
      ? `; 95% CI ${formatPassRate(interval.lower)}–${formatPassRate(interval.upper)}`
      : '';
    lines.push(
      chalk.yellow(
        `  ⚠ ${label}: ${group.passed}/${scored} passed across ${group.repetitions} runs${intervalText}`,
      ),
    );
  }

  if (summary.unstableGroups > 5) {
    lines.push(chalk.gray(`  … and ${summary.unstableGroups - 5} more unstable groups`));
  }
  if (summary.groupsWithErrors > 0) {
    lines.push(
      chalk.red(
        `  ${summary.groupsWithErrors} repeated group${summary.groupsWithErrors === 1 ? '' : 's'} contained errors`,
      ),
    );
  }
  if (summary.cachedResults > 0) {
    lines.push(
      chalk.gray(
        `  ${summary.cachedResults} cached result${summary.cachedResults === 1 ? '' : 's'} detected; confidence intervals are omitted for affected groups`,
      ),
    );
  }

  return lines;
}

/**
 * Generate formatted evaluation summary output for CLI display.
 *
 * Creates a structured summary report with:
 * - Completion message with eval ID or shareable URL
 * - Guidance on viewing/sharing results (when applicable)
 * - Token usage breakdown (eval, grading, and per-provider)
 * - Test results and pass rate
 * - Performance metrics (duration, concurrency)
 *
 * The output is formatted with ANSI colors via chalk for terminal display.
 *
 * @param params - Configuration and data for generating the summary
 * @returns Array of formatted strings ready to be logged to console
 *
 * @example
 * ```typescript
 * const lines = generateEvalSummary({
 *   evalId: 'eval-123',
 *   isRedteam: false,
 *   writeToDatabase: true,
 *   shareableUrl: null,
 *   wantsToShare: false,
 *   hasExplicitDisable: false,
 *   cloudEnabled: false,
 *   tokenUsage: { total: 1000, prompt: 400, completion: 600 },
 *   successes: 10,
 *   failures: 0,
 *   errors: 0,
 *   duration: 5000,
 *   maxConcurrency: 4,
 *   tracker: TokenUsageTracker.getInstance(),
 * });
 *
 * lines.forEach(line => logger.info(line));
 * ```
 */
export function generateEvalSummary(params: EvalSummaryParams): string[] {
  const coverage = params.isRedteam ? getRedteamCoverage(params) : undefined;
  return [
    getCompletionMessage(params, coverage?.partial),
    ...getAbortSummaryLines(params.targetErrorStatus),
    ...getGuidanceLines(params),
    '',
    ...getTokenUsageLines(params.tokenUsage, params.isRedteam, params.tracker),
    ...getRepeatStabilityLines(params.repeatStability),
    ...getResultsLines(params, coverage),
  ];
}
