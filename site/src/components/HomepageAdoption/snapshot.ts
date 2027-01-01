// Monthly refresh for the public aggregates in promptfoo/promptfoo#13444 (afbe9802c).
// 1. After UTC month-end, use verified CLI totals and cumulative Fortune 100 reach
//    through the same cutoff. Keep the previous snapshot until both are available.
// 2. Recompute all 12 points, oldest first, from unrounded monthly totals. For runs
//    and tests, round 100 × total / series maximum. For CI, round 100 × CI runs / runs.
// 3. Update the dates, list year, chart descriptions and expected figures together.
//    From site/, run npm test -- src/components/HomepageAdoption before publishing.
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
