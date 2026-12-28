/// <reference types="@vitest/browser/matchers" />

import { DataTable } from '@app/components/data-table/data-table';
import { TooltipProvider } from '@app/components/ui/tooltip';
import ResultsCharts, { getScoreExtent } from '@app/pages/eval/components/ResultsCharts';
import { useTableStore } from '@app/pages/eval/components/store';
import { MediaFilters } from '@app/pages/media/components/MediaFilters';
import ReportIndex from '@app/pages/redteam/report/components/ReportIndex';
import { mockCallApiRoutes } from '@app/tests/apiMocks';
import { cleanup, render } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import '../../index.css';

vi.mock('@app/utils/api');

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

it('selects an evaluation with the keyboard and returns focus to the trigger', async () => {
  const onSelect = vi.fn();
  render(
    <MediaFilters
      typeFilter="all"
      onTypeFilterChange={vi.fn()}
      evalFilter=""
      onEvalFilterChange={onSelect}
      sort={{ field: 'createdAt', order: 'desc' }}
      onSortChange={vi.fn()}
      evals={[{ evalId: 'eval-one', description: 'First evaluation' }]}
      evalSearchQuery=""
      onEvalSearchQueryChange={vi.fn()}
      total={1}
    />,
  );
  const trigger = page.getByRole('button', { name: 'All Evaluations' });
  await trigger.click();
  await expect.element(page.getByRole('combobox', { name: 'Search evaluations' })).toHaveFocus();
  await userEvent.keyboard('{ArrowDown}');
  const search = page.getByRole('combobox', { name: 'Search evaluations' }).element();
  const active = search.getAttribute('aria-activedescendant');
  for (const key of ['ArrowDown', 'ArrowUp', 'Enter', 'Escape']) {
    search.dispatchEvent(
      new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, isComposing: true }),
    );
  }
  expect(search.getAttribute('aria-activedescendant')).toBe(active);
  expect(onSelect).not.toHaveBeenCalled();
  await userEvent.keyboard('{ArrowDown}{Enter}');
  expect(onSelect).toHaveBeenCalledWith('eval-one');
  await expect.element(trigger).toHaveFocus();
  await trigger.click();
  await userEvent.keyboard('{Shift>}{Tab}{/Shift}');
  await expect.element(page.getByRole('combobox', { name: 'Sort media' })).toHaveFocus();
});

it('tabs through the evaluation search and resumes the page tab order', async () => {
  render(
    <>
      <MediaFilters
        typeFilter="all"
        onTypeFilterChange={vi.fn()}
        evalFilter=""
        onEvalFilterChange={vi.fn()}
        sort={{ field: 'createdAt', order: 'desc' }}
        onSortChange={vi.fn()}
        evals={[{ evalId: 'eval-one', description: 'First evaluation' }]}
        evalSearchQuery="first"
        onEvalSearchQueryChange={vi.fn()}
        total={1}
      />
      <button type="button">After filters</button>
    </>,
  );

  const trigger = page.getByRole('button', { name: 'All Evaluations' });
  await trigger.click();
  await userEvent.keyboard('{Tab}');
  await expect.element(page.getByRole('button', { name: 'Clear evaluation search' })).toHaveFocus();
  await userEvent.keyboard('{Tab}');
  await expect.element(page.getByRole('button', { name: 'After filters' })).toHaveFocus();
  await expect.element(trigger).toHaveAttribute('aria-expanded', 'false');
});

it('keeps logical row positions while a large table scrolls', async () => {
  const data = Array.from({ length: 1000 }, (_, index) => ({
    id: String(index),
    name: `Row ${index}`,
  }));
  const { container } = render(
    <TooltipProvider>
      <div style={{ height: 450, width: 800, display: 'flex' }}>
        <DataTable
          data={data}
          columns={[{ accessorKey: 'name', header: 'Name' }]}
          getRowId={(row) => row.id}
          rowDisplayMode="client-virtualized"
          maxHeight="400px"
        />
      </div>
    </TooltipProvider>,
  );
  const table = container.querySelector('table')!;
  await expect
    .poll(() => table.querySelectorAll('tbody tr[aria-rowindex]').length)
    .toBeGreaterThan(0);
  expect(table.getAttribute('aria-rowcount')).toBe('1001');
  expect(table.querySelectorAll('tbody tr[aria-rowindex]').length).toBeLessThan(1000);
  const scroller = table.parentElement!;
  scroller.scrollTop = 12000;
  await expect
    .poll(() =>
      Number(table.querySelector('tbody tr[aria-rowindex]')?.getAttribute('aria-rowindex')),
    )
    .toBeGreaterThan(100);
  expect(table.getAttribute('aria-rowcount')).toBe('1001');
});

it('restores focus after closing the chart comparison dialog', async () => {
  useTableStore.setState({
    evalId: 'chart-fixture',
    config: {},
    table: {
      head: { prompts: [{ provider: 'fixture-one' }, { provider: 'fixture-two' }], vars: [] },
      body: [
        {
          outputs: [
            { score: 1, pass: true, text: 'one' },
            { score: 0.5, pass: true, text: 'two' },
          ],
          vars: [],
        },
      ],
    } as unknown as NonNullable<ReturnType<typeof useTableStore.getState>['table']>,
  });
  render(<ResultsCharts extent={getScoreExtent(useTableStore.getState().table)} />);
  const opener = page.getByRole('button', { name: 'Compare prompt outputs' });
  await opener.click();
  await expect.element(page.getByRole('dialog')).toBeVisible();
  await userEvent.keyboard('{Escape}');
  await expect.element(opener).toHaveFocus();
});

it('counts an exact bin boundary once and ignores invalid or undeclared scores', () => {
  const table = {
    head: { prompts: [{ provider: 'target' }], vars: [] },
    body: [0, 1, 0.3, 0.3, Infinity].map((score) => ({
      outputs: [{ score }, { score: 500 }],
      vars: [],
    })),
  } as unknown as NonNullable<ReturnType<typeof useTableStore.getState>['table']>;
  useTableStore.setState({ evalId: 'histogram', config: {}, table });
  const extent = getScoreExtent(table);
  expect(extent).toEqual({ min: 0, max: 1, distinct: 3 });
  const { container } = render(<ResultsCharts extent={extent} />);
  const counts = Array.from(container.querySelectorAll('tbody tr')).map((row) =>
    Number(row.lastElementChild?.textContent),
  );
  expect(counts.reduce((sum, n) => sum + n, 0)).toBe(4);
  expect(counts[3]).toBe(2);
});

it('keeps virtualized reports reachable in a short viewport', async ({ onTestFinished }) => {
  const { innerWidth, innerHeight } = window;
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
  await page.viewport(568, 320);
  const reports = Array.from({ length: 240 }, (_, index) => ({
    evalId: String(index),
    description: 'Report ' + index,
    createdAt: Date.UTC(2024, 0, 1) - index,
    providers: [],
  }));
  mockCallApiRoutes([
    { path: '/results?type=redteam&includeProviders=true', response: { data: reports } },
  ]);
  render(
    <MemoryRouter>
      <TooltipProvider>
        <ReportIndex />
      </TooltipProvider>
    </MemoryRouter>,
  );
  const link = page.getByRole('link', { name: 'Report 0', exact: true });
  await expect.element(link).toBeVisible();
  link.element().scrollIntoView();
  await expect.element(link).toBeInViewport();
  const table = page.getByRole('table').element();
  expect(table.parentElement!.clientHeight).toBeGreaterThan(0);
  expect(table.getAttribute('aria-rowcount')).toBe('241');
  expect(table.querySelector('thead tr')?.getAttribute('aria-rowindex')).toBe('1');
  const rows = Array.from(table.querySelectorAll('tbody tr[data-rowindex]'));
  expect(rows.length).toBeGreaterThan(0);
  expect(rows.length).toBeLessThan(100);
  for (const row of rows) {
    expect(Number(row.getAttribute('aria-rowindex'))).toBe(
      Number(row.getAttribute('data-rowindex')) + 2,
    );
  }
});
