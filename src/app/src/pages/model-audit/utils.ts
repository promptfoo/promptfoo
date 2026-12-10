import type { HistoricalScan, ScanResult } from './ModelAudit.types';

/**
 * Maps internal severity values to user-friendly display labels
 * @param severity - The internal severity value
 * @returns The display label for the severity
 */
export const getSeverityLabel = (severity: string): string => {
  return severity === 'error' ? 'critical' : severity;
};

/**
 * Strips position information from a file path
 * @param filePath - The file path that may contain position info
 * @returns The file path without position information
 */
const stripPositionInfo = (filePath: string): string => {
  // Remove position information like " (pos 123)" from the end of the path
  return filePath.replace(/\s*\(pos\s+\d+\)\s*$/i, '').trim();
};

/**
 * Extracts the file path from an issue, checking multiple possible locations
 * @param issue - The scan issue object
 * @returns The file path or 'Unknown' if not found
 */
export const getIssueFilePath = (issue: {
  location?: string | null;
  details?: Record<string, unknown> & { path?: string; files?: string[] };
}): string => {
  // Check location first (most common)
  if (issue.location && typeof issue.location === 'string' && issue.location.trim()) {
    return stripPositionInfo(issue.location);
  }

  // Check details.path
  if (issue.details?.path && typeof issue.details.path === 'string' && issue.details.path.trim()) {
    return stripPositionInfo(issue.details.path);
  }

  // Check details.files array - iterate to find first valid string
  if (issue.details?.files && Array.isArray(issue.details.files)) {
    for (const file of issue.details.files) {
      if (file && typeof file === 'string' && file.trim()) {
        return stripPositionInfo(file);
      }
    }
  }

  return 'Unknown';
};

/**
 * Checks if a severity level is considered critical/error
 * @param severity - The severity level to check
 * @returns True if the severity is critical or error
 */
export const isCriticalSeverity = (severity: string): boolean => {
  return severity === 'critical' || severity === 'error';
};

export const hasModelAuditFindings = (results: {
  has_errors?: boolean;
  failed_checks?: number;
  failedChecks?: number;
  checks?: Array<{ status?: string }>;
  issues?: Array<{ severity?: string }>;
}): boolean => {
  return Boolean(
    results.has_errors ||
      (results.failed_checks ?? results.failedChecks ?? 0) > 0 ||
      results.checks?.some((check) => check.status === 'failed') ||
      results.issues?.some(
        (issue) =>
          issue.severity === 'critical' ||
          issue.severity === 'error' ||
          issue.severity === 'warning',
      ),
  );
};

export function getCheckSummary(
  results: ScanResult,
  counts: Partial<
    Pick<HistoricalScan, 'totalChecks' | 'passedChecks' | 'failedChecks' | 'hasErrors'>
  > = {},
) {
  const checks = results.checks ?? [];
  const skipped = checks.filter((check) => check.status === 'skipped').length;
  const total = counts.totalChecks ?? results.total_checks ?? results.totalChecks ?? checks.length;
  const passed =
    counts.passedChecks ??
    results.passed_checks ??
    results.passedChecks ??
    (checks.length ? checks.filter((check) => check.status === 'passed').length : undefined);
  const failed =
    counts.failedChecks ??
    results.failed_checks ??
    results.failedChecks ??
    checks.filter((check) => check.status === 'failed').length;
  const hasFindings = counts.hasErrors || failed > 0 || hasModelAuditFindings(results);
  const allPassed =
    !hasFindings &&
    results.success !== false &&
    total > 0 &&
    passed === total &&
    skipped === 0 &&
    checks.length <= total;
  return { total, passed, failed, skipped, hasFindings, allPassed };
}
