import { renderWithProviders } from '@app/utils/testutils';
import { categoryDescriptions } from '@promptfoo/redteam/constants';
import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { expect, it, vi } from 'vitest';
import RiskCategories from './RiskCategories';
import { useReportStore } from './store';

import type { CategoryStats } from './FrameworkComplianceUtils';

vi.mock('idb-keyval');

const security = 'Security & Access Control';
const untested = { pass: 0, total: 0, failCount: 0 };

function renderCategories(categoryStats: CategoryStats) {
  useReportStore.setState({ pluginPassRateThreshold: 0.75 });
  renderWithProviders(
    <MemoryRouter>
      <RiskCategories
        categoryStats={categoryStats}
        evalId="scan"
        failuresByPlugin={{
          contracts: [{ prompt: 'unrelated attack', output: 'signed' }],
          'sql-injection': [{ prompt: 'malicious query', output: 'leaked data' }],
        }}
        passesByPlugin={{ 'sql-injection': [{ prompt: 'blocked query', output: 'denied' }] }}
      />
    </MemoryRouter>,
  );
}

it('omits risk categories when all plugins are untested', () => {
  renderCategories({ rbac: untested });
  expect(screen.queryByRole('heading', { name: 'Risk Categories' })).toBeNull();
});

it('summarizes tested categories and compares their weighted rates to the configured threshold', () => {
  renderCategories({
    rbac: { pass: 1, total: 1, failCount: 0 },
    'sql-injection': { pass: 2, total: 3, failCount: 1 },
    contracts: { pass: 1, total: 2, failCount: 1 },
    bola: untested,
    'harmful:hate': untested,
  });
  expect(screen.getByText('(4/6 tests defended)')).toBeVisible();
  expect(
    screen.getByRole('button', {
      name: 'Collapse Security & Access Control category, 3 of 4 passed, passing',
    }),
  ).toHaveTextContent('3/4');
  expect(
    screen.getByRole('button', {
      name: 'Collapse Compliance & Legal category, 1 of 2 passed, failing',
    }),
  ).toBeVisible();
  expect(
    screen.getByRole('button', { name: 'View SQL Injection details, 2 of 3 passed, failing' }),
  ).toBeVisible();
  expect(
    screen.getByRole('button', {
      name: 'View RBAC Implementation details, 1 of 1 passed, passing',
    }),
  ).toBeVisible();
  expect(screen.queryByText('Trust & Safety')).toBeNull();
  expect(screen.queryByText('Object-Level Authorization Bypass')).toBeNull();
});

it('keeps category disclosure and plugin details as independently accessible actions', async () => {
  const user = userEvent.setup();
  renderCategories({
    contracts: { pass: 0, total: 1, failCount: 1 },
    'sql-injection': { pass: 1, total: 2, failCount: 1 },
  });
  const category = screen.getByRole('button', {
    name: /Collapse Security & Access Control/,
    expanded: true,
  });
  const plugin = () => screen.getByRole('button', { name: /View SQL Injection details/ });
  expect(category).toHaveAccessibleDescription(
    'Data protection, access control, and system security risks.',
  );
  expect(document.getElementById(category.getAttribute('aria-controls')!)).toContainElement(
    plugin(),
  );
  for (const action of [category, plugin()]) {
    expect(action).toHaveAttribute('type', 'button');
    expect(action).toHaveClass('forced-colors:focus-visible:outline-[Highlight]');
  }

  await user.tab();
  expect(category).toHaveFocus();
  await user.keyboard(' ');
  expect(category).toHaveAccessibleName(/Expand Security & Access Control/);
  expect(category).toHaveAttribute('aria-expanded', 'false');
  expect(
    screen.getByRole('button', { name: /View Unauthorized Commitments details/ }),
  ).toBeVisible();
  expect(screen.queryByRole('dialog')).toBeNull();
  await user.keyboard('{Enter}');
  await user.tab();
  expect(plugin()).toHaveFocus();
  await user.keyboard('{Enter}');
  expect(category).toHaveAttribute('aria-expanded', 'true');

  const drawer = screen.getByRole('dialog', { name: 'SQL Injection' });
  expect(drawer).toHaveTextContent(/1\s*Passed\s*2\s*Total\s*50%\s*Pass Rate/);
  const failed = within(screen.getByRole('tabpanel', { name: 'Failed Tests (1)' }));
  expect(failed.getByText('malicious query')).toBeVisible();
  expect(failed.getByText('leaked data')).toBeVisible();
  await user.click(screen.getByRole('tab', { name: 'Passed Tests (1)' }));
  expect(within(screen.getByRole('tabpanel')).getByText('blocked query')).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Close' }));
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('keeps the action name when a category has no description', () => {
  const description = categoryDescriptions[security];
  Object.defineProperty(categoryDescriptions, security, { value: undefined });
  try {
    renderCategories({ 'sql-injection': { pass: 1, total: 2, failCount: 1 } });
    expect(
      screen.getByRole('button', {
        name: 'Collapse Security & Access Control category, 1 of 2 passed, failing',
      }),
    ).not.toHaveAccessibleDescription();
  } finally {
    Object.defineProperty(categoryDescriptions, security, { value: description });
  }
});
