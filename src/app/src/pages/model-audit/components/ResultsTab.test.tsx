import { captureDownloads } from '@app/tests/downloads';
import { renderWithProviders } from '@app/utils/testutils';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { parse } from 'csv-parse/browser/esm/sync';
import { expect, it, vi } from 'vitest';
import ResultsTab from './ResultsTab';

import type { HistoricalScan, ScanResult } from '../ModelAudit.types';

function show(
  results: Partial<ScanResult>,
  counts: Pick<HistoricalScan, 'totalChecks' | 'passedChecks' | 'failedChecks'> = {},
) {
  const scanResults = { path: '/model', success: true, issues: [], ...results };
  const user = userEvent.setup();
  renderWithProviders(
    <ResultsTab scanResults={scanResults} onShowFilesDialog={vi.fn()} {...counts} />,
  );
  const filter = async (name: string) => {
    await user.click(screen.getByRole('combobox'));
    await user.click(screen.getByRole('option', { name }));
  };
  return { user, filter, scanResults };
}

it('keeps every critical and legacy error row when filtering, with debug hidden', async () => {
  const { filter } = show({
    issues: [
      { severity: 'info', message: 'Finding E' },
      { severity: 'critical', message: 'Finding A' },
      { severity: 'debug', message: 'Finding F' },
      { severity: 'warning', message: 'Finding D' },
      { severity: 'critical', message: 'Finding B' },
      {
        severity: 'error',
        message: 'Finding C',
        why: 'Executed on load',
        location: '/dir/model.pkl (pos 10)',
      },
    ],
  });
  const visible = () => screen.getAllByText(/^Finding [A-F]$/).map((el) => el.textContent);
  const all = ['Finding A', 'Finding B', 'Finding C', 'Finding D', 'Finding E'];
  expect(visible()).toEqual(all);
  expect(screen.getByRole('heading', { name: /Findings.*\(5\)/ })).toBeVisible();
  for (const name of ['Critical Issues', 'Warnings', 'Informational']) {
    expect(screen.getByText(name)).toBeVisible();
  }
  await filter('Critical only');
  expect(visible()).toEqual(['Finding A', 'Finding B', 'Finding C']);
  expect(screen.getByRole('heading', { name: /Findings.*\(3\)/ })).toBeVisible();
  expect(screen.getByText('Executed on load')).toBeVisible();
  expect(screen.getByText('model.pkl')).toBeVisible();
  await filter('Warnings only');
  expect(visible()).toEqual(['Finding D']);
  await filter('Info only');
  expect(visible()).toEqual(['Finding E']);
  await filter('All severities');
  expect(visible()).toEqual(all);
});

const incomplete = 'Check coverage incomplete';
const clean = 'No issues found';
const passed = { name: 'Integrity', status: 'passed', message: '' } as const;
const skipped = { name: 'Format', status: 'skipped', message: '' } as const;

it('distinguishes an empty severity filter from missing check results', async () => {
  const { filter } = show({ checks: [] });
  expect(screen.getByRole('heading', { name: incomplete })).toBeVisible();
  expect(screen.getByText('No security checks were reported.')).toBeVisible();
  expect(screen.queryByText('Security Checks')).not.toBeInTheDocument();
  await filter('Critical only');
  expect(screen.getByText('No critical issues')).toBeVisible();
  expect(screen.queryByText(incomplete)).not.toBeInTheDocument();
});

it.each([
  [{ checks: [skipped] }, incomplete, '0 passed, 1 skipped.'],
  [{ checks: [passed, skipped] }, incomplete, '1 passed, 1 skipped.'],
  [{ checks: [passed, { ...passed, name: 'Format' }] }, clean, '2 of 2 checks passed.'],
  [{ total_checks: 2 }, incomplete, 'Pass counts unavailable.'],
  [{ total_checks: 2, passed_checks: 1 }, incomplete, '1 of 2 checks passed.'],
  [{ total_checks: 2, passed_checks: 2 }, clean, '2 of 2 checks passed.'],
  [
    { success: false, total_checks: 2, passed_checks: 2 },
    'Scan incomplete',
    '2 of 2 checks passed.',
  ],
] satisfies [Partial<ScanResult>, string, string][])(
  'summarizes %j as %s',
  (results, title, detail) => {
    show(results);
    expect(screen.getByRole('heading', { name: title })).toBeVisible();
    expect(screen.getByText(detail)).toBeVisible();
  },
);

const historicalCounts = { totalChecks: 10, passedChecks: 8, failedChecks: 2 };
it.each([
  [{ total_checks: 10, passed_checks: 8, failed_checks: 2 }, {}],
  [historicalCounts, {}],
  [{ total_checks: 1, passed_checks: 1, failed_checks: 0 }, historicalCounts],
])(
  'shows a finding and expandable assets with result counts %j and history counts %j',
  async (counts, history) => {
    const { user } = show(
      {
        ...counts,
        assets: [{ type: 'pickle', path: '/cache/weights.bin' }],
        files_scanned: 4,
      },
      history,
    );
    expect(screen.getByText('No issue rows returned')).toBeVisible();
    expect(screen.queryByRole('heading', { name: clean })).not.toBeInTheDocument();
    for (const text of [
      'Total: 10',
      'Passed: 8',
      'Failed: 2',
      '10 checks were performed on 4 files.',
    ]) {
      expect(screen.getByText(text)).toBeVisible();
    }
    expect(screen.queryByText('/cache/weights.bin')).not.toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Show Details' }));
    expect(screen.getByText('/cache/weights.bin')).toBeVisible();
    expect(screen.getByText('pickle')).toBeVisible();
  },
);

it('exports all findings with normalized paths and quoted multiline fields, including hidden rows', async () => {
  const message = 'Calls "eval",\nthen exits';
  const why = 'Reads "secrets"';
  const location = '/dir/λ"x (pos 3).pkl';
  const files = ['', '  ', '/first.npz(pos 0)', '/second.npz'];
  const details = { path: ' details.pkl (POS  5)  ', files };
  const malformed = JSON.parse(
    '{"location":42,"details":{"path":true,"files":[null,99,"found.pkl"]}}',
  );
  const scalarFiles = JSON.parse('{"location":null,"details":{"files":"wrong.pkl"}}');
  const { user, filter } = show({
    issues: [
      { message, why, severity: 'error', location: location + ' (pos 222)', details },
      { message: 'Warning', severity: 'warning', location: ' ', details },
      { message: 'Metadata', severity: 'info', details: { path: ' ', files } },
      { message: 'Recovered', severity: 'debug', ...malformed },
      { message: 'Missing files', severity: 'info', ...scalarFiles },
      { message: 'Trace', severity: 'debug' },
    ],
  });
  const downloads = captureDownloads();
  await filter('Info only');
  await user.click(screen.getByRole('button', { name: 'CSV' }));
  expect(downloads).toHaveLength(1);
  const { url, name, blob } = downloads[0];
  expect(name).toMatch(/\.csv$/);
  const text = url.startsWith('blob:')
    ? await blob!.text()
    : decodeURIComponent(url.slice(url.indexOf(',') + 1));
  expect(parse(text, { columns: true })).toEqual([
    { Severity: 'critical', Message: message, Why: why, Location: location },
    { Severity: 'warning', Message: 'Warning', Why: '', Location: 'details.pkl' },
    { Severity: 'info', Message: 'Metadata', Why: '', Location: '/first.npz' },
    { Severity: 'debug', Message: 'Recovered', Why: '', Location: 'found.pkl' },
    { Severity: 'info', Message: 'Missing files', Why: '', Location: 'Unknown' },
    { Severity: 'debug', Message: 'Trace', Why: '', Location: 'Unknown' },
  ]);
});

it('prefers the raw scanner output over reconstructed JSON', async () => {
  const { user } = show({ rawOutput: 'scanner stderr' });
  await user.click(screen.getByRole('button', { name: 'Raw' }));
  expect(
    within(screen.getByRole('dialog', { name: 'Raw Scanner Output' })).getByText('scanner stderr'),
  ).toBeVisible();
});

it('expands truncated JSON to the full scan when raw output is absent', async () => {
  const { user, scanResults } = show({ path: 'x'.repeat(12000) + 'tail' });
  await user.click(screen.getByRole('button', { name: 'Raw' }));
  const dialog = within(screen.getByRole('dialog', { name: 'Raw Scanner Output' }));
  expect(dialog.getByText(/truncated/)).not.toHaveTextContent('tail');
  await user.click(dialog.getByRole('button', { name: 'Show More' }));
  expect(JSON.parse(dialog.getByText(/tail/).textContent!)).toEqual(scanResults);
  await user.click(dialog.getByRole('button', { name: 'Show Less' }));
  expect(dialog.getByText(/truncated/)).not.toHaveTextContent('tail');
});

it.each([
  [0, 2, 0],
  [2, 0, 0],
  [0, 0, 2],
])('shows failures without a total (%i, %i, %i)', (failed_checks, failedChecks, savedCount) => {
  show({ failed_checks, failedChecks }, { failedChecks: savedCount });
  expect(screen.getByText('No issue rows returned')).toBeVisible();
  expect(screen.getByText('Failed: 2')).toBeVisible();
  expect(screen.queryByText('Total: 0')).not.toBeInTheDocument();
});
