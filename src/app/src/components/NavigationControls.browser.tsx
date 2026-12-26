/// <reference types="@vitest/browser/matchers" />

import '@app/index.css';

import { renderWithProviders } from '@app/utils/testutils';
import { cleanup, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import ApiSettingsModal from './ApiSettingsModal';
import Navigation from './Navigation';
import UpdateBanner from './UpdateBanner';

function renderNavigation(path = '/') {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ status: 'OK' }));
  renderWithProviders(
    <MemoryRouter initialEntries={[path]}>
      <Navigation />
    </MemoryRouter>,
  );
}

afterEach(() => {
  cleanup();
  localStorage.removeItem('darkMode');
  localStorage.removeItem('promptfoo:update:dismissedVersion');
  vi.restoreAllMocks();
});

it('keeps the settings title clear of the close control at a narrow viewport', async () => {
  await page.viewport(375, 667);
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ status: 'OK' }));
  renderWithProviders(<ApiSettingsModal open onClose={vi.fn()} />);

  const dialog = screen.getByRole('dialog');
  const heading = screen.getByRole('heading', { name: 'API and Sharing Settings' });
  const title = document.createRange();
  title.selectNodeContents(heading);
  // At the width where the text just fits on one line, it needs room for the close icon.
  const width =
    dialog.offsetWidth - heading.offsetWidth + Math.ceil(title.getBoundingClientRect().width);
  await page.viewport(width, 667);
  const lines = Array.from(title.getClientRects());
  expect(lines.length).toBeGreaterThan(0);
  for (const button of screen.getAllByRole('button', { name: 'Close' })) {
    const close = button.getBoundingClientRect();
    for (const line of lines) {
      const overlapsX = line.left < close.right && line.right > close.left;
      const overlapsY = line.top < close.bottom && line.bottom > close.top;
      expect(overlapsX && overlapsY).toBe(false);
    }
  }
});

it('enlarges the compact theme control to a 44px touch target on mobile', async () => {
  await page.viewport(375, 667);
  renderNavigation();
  const button = screen.getByRole('button', { name: /theme preference/i });
  const mobile = button.getBoundingClientRect();
  expect(mobile.width).toBeGreaterThanOrEqual(44);
  expect(mobile.height).toBeGreaterThanOrEqual(44);
  await page.viewport(1024, 720);
  await expect.poll(() => button.getBoundingClientRect().width).toBeLessThan(mobile.width);
  await userEvent.click(button);
  expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
});

it('shortens the results label and hides the logo on a small phone', async () => {
  await page.viewport(320, 720);
  renderNavigation();
  const results = screen.getByRole('button', { name: 'View Results' });
  expect(results.innerText.trim()).toBe('Results');
  expect(screen.queryByRole('link', { name: /Promptfoo Logo/ })).toBeNull();

  await page.viewport(360, 720);
  expect(screen.getByRole('link', { name: /Promptfoo Logo/ })).toBeVisible();
  expect(results.innerText.trim()).toBe('Results');
  await page.viewport(390, 720);
  expect(results.innerText.trim()).toBe('View Results');
});

it('moves the Browse destinations out of the menu at desktop widths', async () => {
  const destinations = [
    [/^Model Audit/, '/model-audit'],
    [/^Prompts/, '/prompts'],
    [/^Datasets/, '/datasets'],
    [/^History/, '/history'],
  ] as const;
  await page.viewport(768, 720);
  renderNavigation();
  expect(screen.queryByRole('link', { name: 'History' })).toBeNull();
  const browse = screen.getByRole('button', { name: 'Browse' });
  await userEvent.hover(browse);
  const history = await screen.findByRole('link', { name: /^History/ });
  const trigger = browse.getBoundingClientRect();
  await expect
    .poll(() => Math.abs(history.getBoundingClientRect().left - trigger.left))
    .toBeLessThan(trigger.width / 2);
  expect(history.getBoundingClientRect().top).toBeGreaterThan(trigger.bottom);
  for (const [name, href] of destinations) {
    expect(screen.getByRole('link', { name })).toHaveAttribute('href', href);
  }

  await page.viewport(1024, 720);
  expect(screen.queryByRole('button', { name: 'Browse' })).toBeNull();
  for (const [name, href] of destinations) {
    expect(screen.getByRole('link', { name })).toHaveAttribute('href', href);
  }
});

it('keeps setup links clickable over an available update banner', async () => {
  await page.viewport(768, 720);
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    Response.json({
      currentVersion: '1.0',
      latestVersion: '2.0',
      updateAvailable: true,
    }),
  );
  renderWithProviders(
    <MemoryRouter>
      <Navigation />
      <UpdateBanner />
    </MemoryRouter>,
  );
  const layoutHeight = () =>
    getComputedStyle(document.documentElement).getPropertyValue('--update-banner-height');
  expect(layoutHeight()).toBe('');
  const banner = await screen.findByRole('group', { name: 'Update available' });
  expect(banner).toBeVisible();
  await expect.poll(layoutHeight).toBe(banner.offsetHeight + 'px');

  const trigger = screen.getByRole('button', { name: 'New' });
  trigger.focus();
  await userEvent.keyboard('{Enter}');
  const evalLink = screen.getByRole('link', { name: /^Eval\b/ });
  const { x, y, width, height } = evalLink.getBoundingClientRect();
  expect(evalLink.contains(document.elementFromPoint(x + width / 2, y + height / 2))).toBe(true);
  await userEvent.click(evalLink);
  expect(trigger).toHaveAttribute('aria-expanded', 'false');
  const dismiss = screen.getByRole('button', { name: "Don't remind me of this version" });
  expect(getComputedStyle(dismiss).cursor).toBe('pointer');
  await userEvent.click(dismiss);
  expect(banner.isConnected).toBe(false);
  expect(layoutHeight()).toBe('');
});

it('highlights audit results on the detail page and New on the setup page', async () => {
  await page.viewport(1024, 720);
  renderNavigation('/model-audit/123');
  const audit = screen.getByRole('link', { name: 'Model Audit' });
  const create = screen.getByRole('button', { name: 'New' });
  const background = (element: HTMLElement) => getComputedStyle(element).backgroundColor;
  const inactive = background(screen.getByRole('link', { name: 'Prompts' }));
  expect(background(audit)).not.toBe(inactive);
  await userEvent.hover(create);
  await page.getByRole('link', { name: /^Model Audit / }).click();
  await expect.poll(() => background(audit)).toBe(inactive);
  expect(background(create)).not.toBe(inactive);
});
