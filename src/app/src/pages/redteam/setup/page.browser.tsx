/// <reference types="@vitest/browser/matchers" />

import '@app/index.css';

import { ToastProvider } from '@app/contexts/ToastContext';
import { renderWithProviders } from '@app/utils/testutils';
import { cleanup, screen, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { resetWizard, settings } from './components/Targets/wizardTestutils';
import RedTeamSetupPage from './page';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function openStep(step: number) {
  const router = createMemoryRouter([{ path: '/redteam/setup', element: <RedTeamSetupPage /> }], {
    initialEntries: ['/redteam/setup#' + step],
  });
  renderWithProviders(
    <ToastProvider>
      <RouterProvider router={router} />
    </ToastProvider>,
  );
  return router;
}

it('keeps configuration and navigation reachable with application details on a phone', async () => {
  await page.viewport(375, 720);
  resetWizard();
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
    Response.json({ status: 'OK', configs: [] }),
  );
  const router = openStep(2);
  const sidebar = screen.getByTestId('redteam-setup-sidebar');
  const footer = screen.getByTestId('page-navigation');
  const box = (el: HTMLElement) => el.getBoundingClientRect();
  const core = screen.getByRole('button', { name: /Core Application Details/ });
  const completion = within(core).getByText(/\d+%/);
  const heading = within(core).getByRole('heading');
  expect(sidebar).not.toBeVisible();
  expect(box(footer).left).toBe(0);
  expect(box(footer).right).toBe(375);
  expect(box(completion).top).toBeGreaterThanOrEqual(box(heading).bottom);
  await page.getByRole('button', { name: 'Config', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Load Config' }).click();
  expect(screen.getByRole('dialog', { name: 'Load or Import Configuration' })).toBeVisible();
  await userEvent.keyboard('{Escape}');
  await page.viewport(1024, 720);
  await expect.poll(() => box(sidebar).width).toBeGreaterThan(0);
  expect(box(footer).left).toBe(box(sidebar).right);
  expect(box(completion).left).toBeGreaterThanOrEqual(box(heading).right);
  await page.getByRole('tab', { name: /^Plugins/ }).click();
  expect(router.state.location.hash).toBe('#3');
  await page.viewport(375, 720);
  const intro = page.getByText(
    'Select the red-team plugins that align with your security testing objectives.',
  );
  await expect.element(intro).toBeInViewport({ ratio: 1 });
});

it('switches the plugin and replaces its cached prompts in a phone strategy preview', async () => {
  await page.viewport(320, 640);
  resetWizard();
  const plugin = { id: 'harmful:hate', config: { language: 'French' } } as const;
  const strategy = { id: 'jailbreak:meta', config: { numIterations: 3 } } as const;
  settings().setFullConfig({
    ...settings().config,
    target: { id: '', config: {} },
    plugins: [{ id: 'harmful:privacy', numTests: 5 }, 'shell-injection', plugin],
    strategies: [strategy],
  });
  vi.spyOn(Math, 'random').mockReturnValue(0);
  const requests: unknown[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (path, options) => {
    if (String(path).endsWith('/redteam/generate-test')) {
      requests.push(JSON.parse(String(options?.body)));
      const prompts =
        requests.length === 1 ? ['Old prompt', 'Old cached'] : ['New prompt', 'New cached'];
      return Response.json({ testCases: prompts.map((prompt) => ({ prompt })) });
    }
    return Response.json({ status: 'OK', configs: [] });
  });
  openStep(4);
  const title = 'Generate an example test case using the Meta Agent Strategy.';
  await page.getByRole('button', { name: title }).click();
  const dialog = page.getByRole('dialog', { name: 'Meta-Agent Strategic Jailbreak' });
  await expect.element(dialog.getByText('Strategy Preview')).toBeVisible();
  await expect.element(dialog.getByText('Old prompt')).toBeVisible();
  expect(requests[0]).toHaveProperty('plugin', {
    id: 'harmful:privacy',
    config: {},
    isStatic: true,
  });
  const docs = dialog.getByRole('link', { name: /Learn more about/ });
  expect(docs.query()).toBeNull();
  const selector = dialog.getByRole('combobox');
  await expect.element(selector).toBeInViewport({ ratio: 1 });
  await selector.click();
  await page.getByRole('option', { name: 'Hate Speech' }).click();
  await expect.element(dialog.getByText('New prompt')).toBeVisible();
  await expect
    .element(docs)
    .toHaveAttribute('href', 'https://www.promptfoo.dev/docs/red-team/plugins/harmful/');
  expect(requests).toHaveLength(2);
  expect(requests[1]).toMatchObject({
    plugin: { ...plugin, isStatic: false },
    strategy: { ...strategy, isStatic: false },
  });
  await dialog.getByRole('button', { name: 'Regenerate' }).click();
  await expect.element(dialog.getByText('New cached')).toBeVisible();
});

it('lets a user retry an empty strategy preview on a phone', async () => {
  await page.viewport(320, 640);
  resetWizard();
  settings().setFullConfig({
    ...settings().config,
    target: { id: '', config: {} },
    plugins: ['contracts'],
    strategies: ['jailbreak:meta'],
  });
  let previews = 0;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (path) => {
    if (String(path).endsWith('/redteam/generate-test')) {
      previews++;
      return Response.json(
        previews === 1 ? { testCases: [], count: 0 } : { prompt: 'A valid preview' },
      );
    }
    return Response.json({ status: 'OK', configs: [] });
  });
  openStep(4);
  const preview = page.getByRole('button', {
    name: /Generate an example test case using the Meta Agent/,
  });
  await preview.click();
  await expect.element(page.getByRole('alert').getByText(/contracts.*no tests/)).toBeVisible();
  await expect.element(page.getByRole('dialog')).not.toBeInTheDocument();
  await preview.click();
  await expect.element(page.getByRole('dialog').getByText('A valid preview')).toBeVisible();
  expect(previews).toBe(2);
});
