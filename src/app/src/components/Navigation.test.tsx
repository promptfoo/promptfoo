import { renderWithProviders } from '@app/utils/testutils';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { expect, it } from 'vitest';
import Navigation from './Navigation';

function renderNavigation(path = '/') {
  renderWithProviders(
    <MemoryRouter initialEntries={[path]}>
      <Navigation />
    </MemoryRouter>,
  );
}

it('opens New from the keyboard and navigates from audit results to setup', async () => {
  const user = userEvent.setup();
  renderNavigation('/model-audit');
  const results = screen.getByRole('link', { name: 'Model Audit', current: 'page' });
  expect(results).toHaveAttribute('href', '/model-audit');

  const trigger = screen.getByRole('button', { name: 'New' });
  for (let i = 0; document.activeElement !== trigger && i < 12; i++) {
    await user.tab();
  }
  expect(trigger).toHaveFocus();
  for (const key of ['{Enter}', ' ']) {
    await user.keyboard(key);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    await user.keyboard('{ArrowDown}');
    expect(screen.getByRole('link', { name: /Eval.*Create and configure/ })).toHaveFocus();
    await user.keyboard('{Escape}');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).toHaveFocus();
  }
  await user.keyboard('{Enter}');
  expect(screen.getByRole('link', { name: /^Eval\b/ })).toHaveAttribute('href', '/setup');
  expect(screen.getByRole('link', { name: /^Red Team\b/ })).toHaveAttribute(
    'href',
    '/redteam/setup',
  );
  const audit = screen.getByRole('link', { name: /^Model Audit / });
  expect(audit).toHaveAttribute('href', '/model-audit/setup');

  await user.click(audit);
  expect(trigger).toHaveAttribute('aria-expanded', 'false');
  expect(results).not.toHaveAttribute('aria-current', 'page');
  expect(trigger).toHaveClass('bg-primary/10');
  expect(screen.getByRole('button', { name: 'Browse' })).not.toHaveClass('bg-primary/10');
});

it('marks the Model Audit results link as current on an audit detail page', () => {
  renderNavigation('/model-audit/123');
  expect(screen.getByRole('button', { name: 'Browse' })).toHaveClass('bg-primary/10');
  expect(screen.getByRole('link', { name: 'Model Audit', current: 'page' })).toBeInTheDocument();
});

it.each([
  '/model-audits',
  '/model-audit/history',
  '/model-audit/history/123',
  '/model-audit/history/details/123',
])('keeps Model Audit results inactive on the history route %s', (path) => {
  renderNavigation(path);
  expect(screen.getByRole('link', { name: 'Model Audit' })).not.toHaveAttribute(
    'aria-current',
    'page',
  );
});

it('links to the vulnerability reports from View Results', async () => {
  renderNavigation();
  const user = userEvent.setup();
  await user.click(screen.getByRole('button', { name: 'View Results' }));
  expect(screen.getByRole('link', { name: /Red Team Vulnerability Reports/ })).toHaveAttribute(
    'href',
    '/reports',
  );
});
