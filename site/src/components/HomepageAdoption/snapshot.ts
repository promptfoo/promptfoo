// Refresh CLI totals and cumulative Fortune 100 reach through the same UTC month-end.
// Round runs and tests to percentages of each series’ 12-month high. CI is the share of runs.
// See https://github.com/promptfoo/promptfoo/pull/13444/commits/afbe9802c34281326d846cdfe00df593991a80b6
export const snapshot = {
  firstMonth: 'December 2025',
  reportingMonth: 'November 2026',
  fortune100Year: 2026,
  fortune100Count: 48,
  ci: {
    total: 1_059_768,
    values: [19, 15, 25, 22, 35, 54, 52, 60, 63, 60, 45, 54],
    description: 'The share of runs in CI rose from 19% to 54%, peaking at 63% in August.',
  },
  runs: {
    total: 1_973_415,
    values: [12, 15, 15, 25, 38, 52, 49, 78, 100, 96, 81, 95],
    description: 'Monthly evaluation runs peaked in August and ended at 95% of that peak.',
  },
  tests: {
    total: 45_557_072,
    values: [21, 28, 28, 34, 38, 45, 47, 60, 65, 73, 90, 100],
    description: 'Tests run per month rose to a 12-month high in November.',
  },
};
