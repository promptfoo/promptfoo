import { captureDownloads } from '@app/tests/downloads';
import { renderWithProviders } from '@app/utils/testutils';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { parse } from 'csv-parse/browser/esm/sync';
import { expect, it, vi } from 'vitest';
import ResultsTab from './ResultsTab';

import type { ScanResult } from '../ModelAudit.types';

function show(results: Partial<ScanResult>) {
  const scanResults = { path: '/model', success: true, issues: [], ...results };
  const user = userEvent.setup();
  renderWithProviders(<ResultsTab scanResults={scanResults} onShowFilesDialog={vi.fn()} />);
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

it('distinguishes an empty severity filter from a clean scan', async () => {
  const { filter } = show({});
  expect(screen.getByText('Your model passed all security checks.')).toBeVisible();
  expect(screen.queryByText('Security Checks')).not.toBeInTheDocument();
  await filter('Critical only');
  expect(screen.getByText('No critical issues')).toBeVisible();
  expect(screen.queryByText('Your model passed all security checks.')).not.toBeInTheDocument();
});

it.each([
  { total_checks: 10, passed_checks: 8, failed_checks: 2 },
  { totalChecks: 10, passedChecks: 8, failedChecks: 2 },
])(
  'shows a finding and expandable assets when only summary counts are available (%j)',
  async (counts) => {
    const { user } = show({
      ...counts,
      assets: [{ type: 'pickle', path: '/cache/weights.bin' }],
      files_scanned: 4,
    });
    expect(screen.getByText('No issue rows returned')).toBeVisible();
    expect(screen.queryByText('Your model passed all security checks.')).not.toBeInTheDocument();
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
