/// <reference types="@vitest/browser/matchers" />

import '@app/index.css';
import { ToastProvider } from '@app/contexts/ToastContext';
import { renderWithProviders } from '@app/utils/testutils';
import { cleanup } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import TargetTypeSelection from './TargetTypeSelection';

vi.mock('@app/hooks/useTelemetry', () => ({ useTelemetry: () => ({ recordEvent: vi.fn() }) }));
afterEach(cleanup);

it('keeps the example and search alongside their groups on wide screens and below them on phones', async () => {
  renderWithProviders(
    <MemoryRouter>
      <ToastProvider>
        <TargetTypeSelection onNext={vi.fn()} />
      </ToastProvider>
    </MemoryRouter>,
  );
  const button = (name: string | RegExp) => page.getByRole('button', { name });
  const search = page.getByRole('searchbox', { name: 'Search providers' });
  const groups = [
    [page.getByText(/New to red teaming/), button('Load Example')],
    [button(/^Local Models/), search],
  ];
  for (const width of [900, 375]) {
    await page.viewport(width, 720);
    for (const [first, second] of groups) {
      const a = first.element().getBoundingClientRect();
      const b = second.element().getBoundingClientRect();
      expect(b.right).toBeLessThanOrEqual(width);
      if (width === 375) {
        expect(b.top).toBeGreaterThanOrEqual(a.bottom);
      } else {
        expect(b.left).toBeGreaterThanOrEqual(a.right);
      }
    }
  }

  await button(/^Local Models/).click();
  await search.fill('vLLM');
  const option = button(/^vLLM/);
  const border = () => getComputedStyle(option.element()).borderTopColor;
  const initial = border();
  await option.click();
  await search.click();
  await expect.poll(border).not.toBe(initial);
  await page.getByRole('textbox', { name: /Target Name/ }).fill('Local model');
  await expect.element(button('Next')).toBeEnabled();

  await button('Load Example').click();
  await page.getByRole('dialog').getByRole('button', { name: 'Load Example' }).click();
  await expect.poll(border).toBe(initial);
});
