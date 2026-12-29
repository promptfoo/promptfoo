import { expect, it } from 'vitest';
import { hasModelAuditFindings } from './utils';

it('recognizes independent finding signals in persisted scans', () => {
  expect(hasModelAuditFindings({ has_errors: true })).toBe(true);
  expect(hasModelAuditFindings({ failed_checks: 1 })).toBe(true);
  expect(hasModelAuditFindings({ failedChecks: 1 })).toBe(true);
  expect(hasModelAuditFindings({ checks: [{ status: 'passed' }, { status: 'failed' }] })).toBe(
    true,
  );
  for (const severity of ['warning', 'error', 'critical']) {
    expect(hasModelAuditFindings({ issues: [{ severity: 'info' }, { severity }] })).toBe(true);
  }
  expect(
    hasModelAuditFindings({
      has_errors: false,
      failed_checks: 0,
      checks: [{ status: 'passed' }, { status: 'skipped' }],
      issues: [{ severity: 'info' }, { severity: 'debug' }],
    }),
  ).toBe(false);
});
