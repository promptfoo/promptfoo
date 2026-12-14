/** Percentage of tests that failed grading; zero when there are no tests. */
export function calculateAttackSuccessRate(testCount: number, failCount: number): number {
  return testCount > 0 ? (failCount / testCount) * 100 : 0;
}

/** Only suggest a command for IDs that are safe as a single shell argument. */
export function getRedteamRetryCommand(evalId: unknown, remote = false): string | undefined {
  return typeof evalId === 'string' && /^[A-Za-z0-9][A-Za-z0-9:._-]*$/.test(evalId)
    ? `promptfoo retry ${evalId}${remote ? ' --remote' : ''} --no-share`
    : undefined;
}
