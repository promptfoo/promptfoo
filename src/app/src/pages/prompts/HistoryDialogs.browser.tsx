/// <reference types="@vitest/browser/matchers" />

import '@app/index.css';
import { cleanup, render } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import DatasetsPage from '../datasets/page';
import PromptsPage from './page';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const raw = 'Find answers in the provided context. '.repeat(40).trim();
const title = 'Detailed instructions for an internal customer support agent';
const evals = Array.from({ length: 10 }, (_, i) => ({ id: 'run-' + i, datasetId: 'dataset' }));
const prompts = evals.map(({ id }) => ({ id, evalId: 'eval-' + id, prompt: { raw } }));

it.each([
  { kind: 'prompt', Page: PromptsPage, item: { prompt: { raw, label: title }, evals } },
  { kind: 'dataset', Page: DatasetsPage, item: { testCases: [{ vars: { raw } }], prompts } },
])(
  'keeps the $kind title and actions visible while scrolling the rows and columns on mobile',
  async ({ kind, Page, item }) => {
    await page.viewport(375, 667);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json({ data: [{ id: 'abc123def', ...item }] }),
    );
    render(
      <MemoryRouter initialEntries={['/?id=abc123']}>
        <Page />
      </MemoryRouter>,
    );

    const dialog = page.getByRole('dialog');
    const close = dialog.getByText('Close', { exact: true }).first();
    const badge = dialog.getByText('abc123', { exact: true });
    const lastRow = dialog.getByRole('row').last();
    const firstCell = lastRow.getByRole('cell').first();
    const lastCell = lastRow.getByRole('cell').last();
    await expect.element(close).toBeInViewport({ ratio: 1 });
    await expect.element(firstCell).not.toBeInViewport();
    if (kind === 'prompt') {
      expect(dialog.getByText(title).element().getBoundingClientRect().bottom).toBeLessThanOrEqual(
        badge.element().getBoundingClientRect().top,
      );
    }
    await dialog
      .getByRole('columnheader')
      .first()
      .wheel({ delta: { y: 2000 } });
    await expect.element(firstCell).toBeInViewport({ ratio: 1 });
    await expect.element(lastCell).not.toBeInViewport();
    await firstCell.wheel({ delta: { x: 2000 } });
    await expect.element(lastCell).toBeInViewport({ ratio: 1 });
    await expect.element(badge).toBeInViewport({ ratio: 1 });
    await expect.element(close).toBeInViewport({ ratio: 1 });
  },
);

it('keeps a long fallback prompt label within two lines in the list', async () => {
  await page.viewport(375, 667);
  vi.spyOn(globalThis, 'fetch').mockResolvedValue(
    Response.json({ data: [{ id: 'abc123def', prompt: { raw } }] }),
  );
  render(
    <MemoryRouter>
      <PromptsPage />
    </MemoryRouter>,
  );
  const label = page.getByText(raw, { exact: true }).first();
  await expect.element(label).toBeVisible();
  const el = label.element();
  expect(el.getBoundingClientRect().height).toBeLessThanOrEqual(
    2 * Number.parseFloat(getComputedStyle(el).lineHeight),
  );
});
