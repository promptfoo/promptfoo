/// <reference types="@vitest/browser/matchers" />

import '@app/index.css';
import { ToastProvider } from '@app/contexts/ToastContext';
import { renderWithProviders } from '@app/utils/testutils';
import { cleanup } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import { useRedTeamConfig } from '../hooks/useRedTeamConfig';
import Plugins from './Plugins';

vi.mock('@app/hooks/useTelemetry', () => ({ useTelemetry: () => ({ recordEvent: vi.fn() }) }));
vi.mock('@app/hooks/useCloudConfig', () => ({ default: () => ({ data: null }) }));
vi.mock('@app/hooks/useApiHealth', () => ({
  useApiHealth: () => ({ data: { status: 'connected' } }),
}));

afterEach(cleanup);
it('keeps the plugin tabs and selection accessible on a phone and moves the summary beside the desktop list', async () => {
  await page.viewport(320, 650);
  useRedTeamConfig.getState().updateConfig('plugins', []);
  renderWithProviders(
    <MemoryRouter>
      <ToastProvider>
        <Plugins onNext={vi.fn()} onBack={vi.fn()} />
      </ToastProvider>
    </MemoryRouter>,
  );
  const strip = page.getByRole('tablist').element().getBoundingClientRect();
  for (const tab of page.getByRole('tab').elements()) {
    const bounds = tab.getBoundingClientRect();
    expect(bounds.bottom).toBeLessThanOrEqual(strip.bottom);
    expect(bounds.left).toBeGreaterThanOrEqual(0);
    expect(bounds.right).toBeLessThanOrEqual(window.innerWidth);
    expect(tab.scrollWidth).toBeLessThanOrEqual(tab.clientWidth);
    expect(getComputedStyle(tab).cursor).toBe('pointer');
  }
  for (const name of [
    'All',
    /Security & Access Control/,
    'Select all shown standard plugins',
    'Select none',
  ]) {
    const button = page.getByRole('button', { name, exact: true });
    expect(getComputedStyle(button.element()).cursor).toBe('pointer');
  }
  const row = page.getByTestId('plugin-list-item-sql-injection');
  const sidebar = page.getByTestId('selected-plugins-sidebar');
  const listBounds = () => row.element().getBoundingClientRect();
  const summary = () => sidebar.element().getBoundingClientRect();
  expect(summary().top).toBeGreaterThanOrEqual(listBounds().bottom);
  expect(summary().right).toBeLessThanOrEqual(window.innerWidth);
  await row.click();
  const remove = sidebar.getByRole('button', { name: /Remove SQL Injection/i });
  await expect.element(remove).toBeInTheDocument();

  await page.viewport(1280, 720);
  await expect.poll(() => summary().left).toBeGreaterThanOrEqual(listBounds().right);
  row.element().scrollIntoView({ block: 'center' });
  const action = remove.element().getBoundingClientRect();
  expect(action.top).toBeGreaterThanOrEqual(0);
  expect(action.bottom).toBeLessThanOrEqual(window.innerHeight);
  await remove.click();
  await expect.element(row.getByRole('checkbox')).not.toBeChecked();
});
