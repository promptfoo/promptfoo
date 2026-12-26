/** Percentage of tests that failed grading; zero when there are no tests. */
export function calculateAttackSuccessRate(testCount: number, failCount: number): number {
  return testCount > 0 ? (failCount / testCount) * 100 : 0;
}

export const RERUN_REDTEAM =
  'Fix the errors, then rerun the scan with the original settings and filters.';

/** Unknown modes include older evaluations and scans whose filters may change test indices. */
export function getRedteamRetryCommand(evalId: unknown, mode: unknown): string | undefined {
  if (mode !== 'remote' && mode !== 'default') {
    return undefined;
  }
  return typeof evalId === 'string' && /^[A-Za-z0-9][A-Za-z0-9:._-]*$/.test(evalId)
    ? `promptfoo retry ${evalId}${mode === 'remote' ? ' --remote' : ''} --no-share`
    : undefined;
}
