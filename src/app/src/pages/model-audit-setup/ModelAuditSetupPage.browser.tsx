/// <reference types="@vitest/browser/matchers" />

import '@app/index.css';

import { getCallApiMock } from '@app/tests/apiMocks';
import { renderWithProviders } from '@app/utils/testutils';
import { cleanup, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { useModelAuditConfigStore } from '../model-audit/stores';
import ModelAuditSetupPage from './page';

vi.mock('@app/utils/api');

function renderSetup(installed = true) {
  getCallApiMock().mockResolvedValueOnce(Response.json({ installed }));
  renderWithProviders(
    <MemoryRouter>
      <ModelAuditSetupPage />
    </MemoryRouter>,
  );
}

afterEach(() => {
  cleanup();
  useModelAuditConfigStore.setState(useModelAuditConfigStore.getInitialState());
  useModelAuditConfigStore.persist.clearStorage();
  vi.resetAllMocks();
});

it('stacks status and error actions on a phone and shows them alongside the text on desktop', async () => {
  await page.viewport(375, 667);
  useModelAuditConfigStore
    .getState()
    .setPaths([{ path: '/model', type: 'directory', name: 'model' }]);
  renderSetup();
  const title = screen.getByRole('heading', { name: 'Model Audit Setup' });
  const status = await screen.findByText('Ready');
  getCallApiMock().mockResolvedValueOnce(Response.json({ error: 'Scan failed' }, { status: 500 }));
  await page.getByRole('button', { name: 'Start Security Scan' }).click();
  const errors = await screen.findAllByText('Scan failed');
  const actions = screen.getAllByRole('button', { name: 'Dismiss' });
  const bounds = (element: HTMLElement) => element.getBoundingClientRect();
  expect(bounds(status).top).toBeGreaterThan(bounds(title).bottom);
  for (const [i, error] of errors.entries()) {
    expect(bounds(actions[i]).top).toBeGreaterThanOrEqual(bounds(error).bottom);
  }
  await page.viewport(1024, 720);
  expect(bounds(status).left).toBeGreaterThan(bounds(title).right);
  for (const [i, error] of errors.entries()) {
    expect(bounds(actions[i]).left).toBeGreaterThanOrEqual(bounds(error).right);
  }
  await userEvent.click(actions[0]);
  expect(screen.queryByText('Scan failed')).toBeNull();
});

it('keeps Save and Cancel available while scrolling through scan options on a phone', async () => {
  await page.viewport(375, 520);
  renderSetup();
  getCallApiMock().mockResolvedValueOnce(Response.json({ scanners: [] }));
  await userEvent.click(screen.getByRole('button', { name: 'Advanced Options' }));
  const save = page.getByRole('button', { name: 'Save Options' });
  const cancel = page.getByRole('button', { name: 'Cancel' });
  await expect.element(save).toBeInViewport({ ratio: 1 });
  await expect.element(cancel).toBeInViewport({ ratio: 1 });
  const filter = page.getByRole('textbox', { name: 'Filter scanners' });
  await expect.element(filter).not.toBeInViewport();
  await page.getByRole('textbox', { name: 'Add pattern' }).wheel({ delta: { y: 800 } });
  await expect.element(filter).toBeInViewport({ ratio: 1 });
  await expect.element(save).toBeInViewport({ ratio: 1 });
  await expect.element(cancel).toBeInViewport({ ratio: 1 });
});

it('arranges the named model sources in two rows on a phone and one on desktop', async () => {
  await page.viewport(375, 667);
  renderSetup();
  const tabs = ['Local Files', 'Cloud', 'GitHub', 'Registry'].map((name) => {
    const tab = screen.getByRole('tab', { name });
    expect(tab).not.toHaveAttribute('title');
    return tab;
  });
  const bounds = () => tabs.map((tab) => tab.getBoundingClientRect());
  const [local, cloud, github, registry] = bounds();
  expect(local.top).toBe(cloud.top);
  expect(github.top).toBe(registry.top);
  expect(github.top).toBeGreaterThanOrEqual(local.bottom);
  await page.viewport(1024, 720);
  const desktop = bounds();
  for (const tab of desktop) {
    expect(tab.top).toBe(desktop[0].top);
  }
});

it('puts the installation warning below its icon on a phone and beside it on desktop', async () => {
  await page.viewport(375, 667);
  renderSetup(false);
  const title = await screen.findByRole('heading', { name: 'ModelAudit CLI Not Found' });
  const icon = title.closest('[role="alert"]')!.querySelector('svg')!;
  const message = () => title.getBoundingClientRect();
  const marker = () => icon.getBoundingClientRect();
  expect(marker().height).toBeGreaterThan(0);
  expect(message().top).toBeGreaterThanOrEqual(marker().bottom);
  expect(message().left).toBeCloseTo(marker().left, 0);
  await page.viewport(1024, 720);
  expect(message().left).toBeGreaterThanOrEqual(marker().right);
});
