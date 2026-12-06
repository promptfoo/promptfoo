import { createRef } from 'react';

import { renderWithProviders } from '@app/utils/testutils';
import { Severity } from '@promptfoo/redteam/constants';
import { act, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';
import Overview from './Overview';
import { useReportStore } from './store';
import TestSuites from './TestSuites';

import type { TestResultStats } from './FrameworkComplianceUtils';

vi.mock('idb-keyval');

afterEach(() => {
  act(() => {
    useReportStore.setState(useReportStore.getInitialState());
  });
});

const failed = { pass: 1, total: 5, passWithFilter: 1, failCount: 4 };

it('counts each vulnerable plugin once, resolving configured severities and legacy policy IDs', async () => {
  useReportStore.setState({ pluginPassRateThreshold: 0.8 });
  const categoryStats: Record<string, Required<TestResultStats>> = {
    'harmful:hate': failed,
    abcdef123456: failed,
    aabbcc112233: failed,
    '1640d500ff2e': failed,
    'sql-injection': { pass: 4, total: 5, passWithFilter: 4, failCount: 1 },
    bola: { pass: 0, total: 0, passWithFilter: 0, failCount: 0 },
    unknown: failed,
  };
  renderWithProviders(
    <Overview
      categoryStats={categoryStats}
      plugins={[
        { id: 'harmful:hate', severity: Severity.High },
        { id: 'policy', severity: Severity.High, config: { policy: { id: 'abcdef123456' } } },
        { id: 'policy', severity: Severity.Medium, config: { policy: { id: 'aabbcc112233' } } },
        {
          id: 'policy',
          severity: Severity.Critical,
          config: { policy: 'Do not allow harmful content' },
        },
        { id: 'unreported', severity: Severity.Low },
      ]}
      vulnerabilitiesDataGridRef={{ current: null }}
    />,
  );
  const critical = await screen.findByRole('button', {
    name: 'Filter by Critical vulnerabilities',
  });
  expect(critical).toHaveTextContent(/1\s*Vulnerability/);
  expect(screen.getByRole('button', { name: 'Filter by High vulnerabilities' })).toHaveTextContent(
    /2\s*Vulnerabilities/,
  );
  expect(
    screen.getByRole('button', { name: 'Filter by Medium vulnerabilities' }),
  ).toHaveTextContent(/1\s*Vulnerability/);
  expect(screen.getAllByRole('button')).toHaveLength(3);
  expect(screen.getByRole('heading', { name: 'Low' })).toBeVisible();
  expect(screen.getByRole('heading', { name: 'Informational' })).toBeVisible();

  act(() => {
    useReportStore.getState().setPluginPassRateThreshold(0);
  });
  expect(screen.getAllByText('0')).toHaveLength(5);
  expect(screen.queryByRole('button')).toBeNull();
});

it('filters the vulnerabilities table using the cards and scrolls to it only when applying a filter', async () => {
  const user = userEvent.setup();
  const tableRef = createRef<HTMLDivElement>();
  const categoryStats: Record<string, Required<TestResultStats>> = {
    'harmful:hate': failed,
    'sql-injection': failed,
  };
  const props = {
    categoryStats,
    plugins: [],
    vulnerabilitiesDataGridRef: tableRef,
  };
  renderWithProviders(
    <MemoryRouter>
      <Overview {...props} />
      <TestSuites {...props} evalId="scan" />
    </MemoryRouter>,
  );
  const scroll = vi.spyOn(tableRef.current!, 'scrollIntoView');
  const hateRow = () => screen.queryByRole('row', { name: /Hate Speech/ });
  const sqlRow = () => screen.queryByRole('row', { name: /SQL Injection/ });
  expect(hateRow()).toBeVisible();
  expect(sqlRow()).toBeVisible();

  await user.tab();
  expect(screen.getByRole('button', { name: 'Filter by Critical vulnerabilities' })).toHaveFocus();
  await user.keyboard('{Enter}');
  expect(hateRow()).toBeVisible();
  expect(sqlRow()).toBeNull();
  expect(scroll).toHaveBeenCalledWith({ behavior: 'smooth' });

  await user.click(screen.getByRole('button', { name: 'Filter by High vulnerabilities' }));
  expect(hateRow()).toBeNull();
  expect(sqlRow()).toBeVisible();
  expect(scroll).toHaveBeenCalledTimes(2);
  expect(screen.getByRole('button', { name: 'Clear High filter' })).toHaveFocus();
  await user.keyboard(' ');
  expect(sqlRow()).toBeVisible();
  expect(hateRow()).toBeVisible();
  expect(scroll).toHaveBeenCalledTimes(2);
});
