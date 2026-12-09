import { renderWithProviders } from '@app/utils/testutils';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it } from 'vitest';
import ChecksSection from './ChecksSection';

import type { ScanCheck } from '../ModelAudit.types';

it('orders checks by severity then status and can hide just the passed rows', async () => {
  const checks: ScanCheck[] = [
    { name: 'Rule A', status: 'passed', message: 'Pass', severity: 'warning' },
    { name: 'Rule B', status: 'skipped', message: 'Skip', severity: 'warning' },
    {
      name: 'Rule C',
      status: 'failed',
      severity: 'warning',
      message: '<unsafe> & "shell"',
      location: '/var/models/folder/weights (2).pkl:44',
      why: 'Loads code',
    },
    { name: 'Rule D', status: 'passed', message: 'Pass', severity: 'critical' },
    { name: 'Rule E', status: 'failed', message: 'Error', severity: 'error' },
    { name: 'Rule F', status: 'failed', message: 'Failure', severity: 'info' },
  ];
  const user = userEvent.setup();
  renderWithProviders(<ChecksSection checks={checks} />);
  const names = () => screen.getAllByText(/^Rule [A-F]$/).map((el) => el.textContent);
  const all = ['Rule D', 'Rule E', 'Rule C', 'Rule B', 'Rule A', 'Rule F'];
  expect(names()).toEqual(all);
  const cells = within(screen.getByRole('row', { name: /Rule C/ }));
  for (const text of [
    'Failed',
    'warning',
    '<unsafe> & "shell"',
    'folder/weights (2).pkl:44',
    'Loads code',
  ]) {
    expect(cells.getByText(text)).toBeVisible();
  }
  expect(screen.getByRole('row', { name: /Rule B/ })).toHaveTextContent('Skipped');
  await user.click(screen.getByRole('button', { name: 'Show Failed/Skipped Only' }));
  expect(names()).toEqual(['Rule E', 'Rule C', 'Rule B', 'Rule F']);
  await user.click(screen.getByRole('button', { name: 'Show All Checks' }));
  expect(names()).toEqual(all);
});

it('keeps checks with no severity and explains a passed-only filter result', async () => {
  const user = userEvent.setup();
  renderWithProviders(
    <ChecksSection
      totalChecks={0}
      checks={[
        { name: 'Hash', status: 'passed', message: 'Match', location: 'C:\\models\\weights.pkl' },
      ]}
    />,
  );
  const row = screen.getByRole('row', { name: /Hash/ });
  expect(row).toHaveTextContent('C:\\models\\weights.pkl');
  expect(row).toHaveTextContent('Passed');
  await user.click(screen.getByRole('button', { name: 'Show Failed/Skipped Only' }));
  expect(screen.getByText('No failed or skipped checks to display')).toBeVisible();
});
