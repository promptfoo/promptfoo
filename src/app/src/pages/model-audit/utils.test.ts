import { expect, it } from 'vitest';
import { getCheckSummary } from './utils';

import type { ScanResult } from './ModelAudit.types';

const hasModelAuditFindings = (results: Partial<ScanResult>) =>
  getCheckSummary({ path: '/scan', success: true, issues: [], ...results }).hasFindings;

it('recognizes independent finding signals in persisted scans', () => {
  expect(hasModelAuditFindings({ has_errors: true })).toBe(true);
  expect(hasModelAuditFindings({ failed_checks: 1 })).toBe(true);
  expect(hasModelAuditFindings({ failedChecks: 1 })).toBe(true);
  expect(
    hasModelAuditFindings({
      checks: [
        { name: 'check', message: '', status: 'passed' },
        { name: 'check', message: '', status: 'failed' },
      ],
    }),
  ).toBe(true);
  for (const severity of ['warning', 'error', 'critical'] as const) {
    expect(
      hasModelAuditFindings({
        issues: [
          { message: '', severity: 'info' },
          { message: '', severity },
        ],
      }),
    ).toBe(true);
  }
  expect(
    hasModelAuditFindings({
      has_errors: false,
      failed_checks: 0,
      checks: [
        { name: 'check', message: '', status: 'passed' },
        { name: 'check', message: '', status: 'skipped' },
      ],
      issues: [
        { message: '', severity: 'info' },
        { message: '', severity: 'debug' },
      ],
    }),
  ).toBe(false);
});

it.each([
  [0, 1, true],
  [1, 0, true],
  [1, 2, true],
  [Number.NaN, 1, true],
  [undefined, undefined, false],
  [0, undefined, false],
  [undefined, 0, false],
  [0, 0, false],
] as const)('reconciles scanner aliases %s and %s', (failed_checks, failedChecks, expected) => {
  expect(hasModelAuditFindings({ failed_checks, failedChecks })).toBe(expected);
});
