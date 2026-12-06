/// <reference types="@vitest/browser/matchers" />

import '@app/index.css';

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import { DataTable } from './data-table';
import type { ColumnDef } from '@tanstack/react-table';

afterEach(cleanup);

function tableScroller(axis: 'overflowX' | 'overflowY') {
  let element = screen.getByRole('table').parentElement;
  while (element) {
    if (['auto', 'scroll'].includes(getComputedStyle(element)[axis])) {
      return element;
    }
    element = element.parentElement;
  }
  throw new Error('Table has no scroll container');
}

function visibleRect(element: Element) {
  return new Promise<DOMRectReadOnly>((resolve) => {
    const observer = new IntersectionObserver(([entry]) => {
      observer.disconnect();
      resolve(entry.intersectionRect);
    });
    observer.observe(element);
  });
}

it('reaches the last record in a large table with a bounded number of mounted rows and resets on sort', async () => {
  await page.viewport(900, 720);
  const data = Array.from({ length: 1000 }, (_, index) => ({ name: 'Record ' + index }));
  render(
    <DataTable
      columns={[{ accessorKey: 'name', header: 'Name' }]}
      data={data}
      maxHeight="320px"
      virtualOverscan={2}
    />,
  );
  const first = page.getByText('Record 0', { exact: true });
  const last = page.getByText('Record 999', { exact: true });
  await expect.element(first).toBeInViewport();
  expect(screen.getAllByRole('row').length).toBeLessThan(100);
  const scroller = tableScroller('overflowY');
  scroller.scrollTop = scroller.scrollHeight;
  await expect.element(last).toBeInViewport();
  expect(screen.queryByText('Record 0')).toBeNull();
  expect(screen.getAllByRole('row').length).toBeLessThan(100);

  await page.getByRole('columnheader', { name: /^Name/ }).click();
  await expect.element(first).toBeInViewport();
  expect(screen.queryByText('Record 999')).toBeNull();
});

it('keeps pinned headers and cells at the edges while the middle columns scroll', async () => {
  await page.viewport(480, 720);
  const open = vi.fn();
  render(
    <DataTable
      data={[{ id: 'A', type: 'Audit', title: 'Unpinned result' }]}
      columns={[
        { accessorKey: 'id', header: 'ID', size: 110, meta: { sticky: 'left' } },
        { accessorKey: 'type', header: 'Type', size: 120, meta: { sticky: 'left' } },
        { accessorKey: 'title', header: 'Title', size: 500 },
        {
          id: 'open',
          header: 'Actions',
          size: 100,
          meta: { sticky: 'right' },
          cell: () => <button onClick={open}>Open</button>,
        },
      ]}
      showToolbar={false}
    />,
  );
  const scroller = tableScroller('overflowX');
  const bounds = scroller.getBoundingClientRect();
  const ordinary = screen.getByRole('cell', { name: 'Unpinned result' });
  const start = ordinary.getBoundingClientRect().left;
  scroller.scrollLeft = 175;
  expect(ordinary.getBoundingClientRect().left).toBeLessThan(start - 100);
  for (const role of ['columnheader', 'cell']) {
    const [id, type, , actions] = screen.getAllByRole(role);
    expect(id.getBoundingClientRect().left).toBeCloseTo(bounds.left, 0);
    expect(type.getBoundingClientRect().left).toBeCloseTo(id.getBoundingClientRect().right, 0);
    expect(actions.getBoundingClientRect().right).toBeCloseTo(bounds.right, 0);
  }
  await page.getByRole('button', { name: 'Open' }).click();
  expect(open).toHaveBeenCalledOnce();
});

it('clips long values within their columns while leaving selection and expansion controls fully visible', async () => {
  await page.viewport(320, 720);
  const title = 'Target'.repeat(30);
  render(
    <DataTable
      columns={[
        {
          accessorKey: 'name',
          header: 'Name',
          size: 120,
          cell: ({ row }) => <span>{row.original.name}</span>,
        },
        { accessorKey: 'status', header: 'Status', size: 120 },
      ]}
      data={[{ name: title, status: 'Pending' }]}
      showToolbar={false}
      enableRowSelection
      renderSubComponent={() => 'Details'}
    />,
  );
  const value = screen.getByText(title);
  const column = screen.getByRole('cell', { name: title }).getBoundingClientRect();
  expect(column.width).toBeCloseTo(120, 0);
  expect(value.getBoundingClientRect().width).toBeGreaterThan(120);
  const visible = await visibleRect(value);
  expect(visible.width).toBeGreaterThan(0);
  expect(visible.right).toBeLessThanOrEqual(column.right);
  const header = screen.getByRole('checkbox', { name: 'Select all' });
  const body = screen.getByRole('checkbox', { name: 'Select row' });
  expect(header.getBoundingClientRect().left).toBeCloseTo(body.getBoundingClientRect().left, 0);
  for (const control of [header, body, screen.getByRole('button', { name: 'Expand row' })]) {
    const rect = control.getBoundingClientRect();
    expect(rect.width).toBeGreaterThanOrEqual(16);
    expect((await visibleRect(control)).width).toBeCloseTo(rect.width, 0);
    expect(rect.right).toBeLessThanOrEqual(control.closest('th,td')!.getBoundingClientRect().right);
  }
});

it('makes header actions available on hover and on phones without overlapping either aligned label', async () => {
  await page.viewport(900, 720);
  render(
    <div style={{ width: 300 }}>
      <DataTable
        columns={[
          { accessorKey: 'name', header: 'Target identifier', size: 130 },
          { accessorKey: 'status', header: 'Latest status', size: 170, meta: { align: 'right' } },
        ]}
        data={[{ name: 'Test target', status: 'Pending' }]}
        showToolbar={false}
      />
    </div>,
  );
  const sort = screen.getByRole('button', { name: 'Sort Target identifier ascending' });
  const visible = () => sort.checkVisibility({ opacityProperty: true });
  await page.getByText('Test target').hover();
  await expect.poll(visible).toBe(false);
  await page.getByText('Target identifier').hover();
  await expect.poll(visible).toBe(true);
  await page.getByText('Test target').hover();
  await expect.poll(visible).toBe(false);
  await page.viewport(320, 720);

  const label = (name: string) => screen.getByText(name).getBoundingClientRect();
  const action = (name: string) => screen.getByRole('button', { name });
  const rightFilter = action('Filter Latest status');
  await expect.poll(visible).toBe(true);
  expect(label('Target identifier').width).toBeGreaterThan(0);
  expect(sort.getBoundingClientRect().left).toBeGreaterThanOrEqual(
    label('Target identifier').right,
  );
  expect(label('Latest status').width).toBeGreaterThan(0);
  expect(rightFilter.getBoundingClientRect().right).toBeLessThanOrEqual(
    label('Latest status').left,
  );
  await page.getByRole('button', { name: 'Sort Target identifier ascending' }).click();
  await page.getByRole('button', { name: 'Filter Latest status' }).click();
  await expect
    .element(page.getByRole('textbox', { name: 'Value for Latest status filter' }))
    .toBeVisible();
});

it('fits toolbar actions, editable filters and externally supplied filters on a narrow phone', async () => {
  await page.viewport(320, 720);
  const data = [{ name: 'Item', status: 'a' }];
  const columns: ColumnDef<(typeof data)[number]>[] = [
    { accessorKey: 'name', header: 'Name' },
    {
      accessorKey: 'status',
      header: 'Status',
      meta: {
        filterVariant: 'select',
        filterOptions: [
          { label: 'Available', value: 'a' },
          { label: 'Busy', value: 'busy' },
          { label: 'Cancelled', value: 'c' },
        ],
      },
    },
  ];
  const onColumnFiltersChange = vi.fn();
  const table = { columns, data, manualFiltering: true as const, onColumnFiltersChange };
  const { rerender } = render(<DataTable {...table} columnFilters={[]} />);
  for (const name of ['Filters', 'Columns']) {
    expect((await visibleRect(screen.getByRole('button', { name }))).height).toBeGreaterThanOrEqual(
      44,
    );
  }
  await page.getByRole('button', { name: 'Filters' }).click();
  const dialog = screen.getByRole('dialog');
  expect(dialog.getBoundingClientRect().width).toBeLessThanOrEqual(320);
  const column = screen.getByRole('combobox', { name: 'Column for filter 1' });
  const operator = screen.getByRole('combobox', { name: 'Operator for Name filter' });
  const input = screen.getByRole('textbox', { name: 'Value for Name filter' });
  const remove = screen.getByRole('button', { name: 'Remove filter for Name' });
  for (const control of [column, operator, input, remove]) {
    const rect = await visibleRect(control);
    expect(rect.width).toBeGreaterThan(0);
    expect(rect.width).toBeCloseTo(control.getBoundingClientRect().width, 0);
  }
  expect(input.getBoundingClientRect().width).toBeGreaterThanOrEqual(150);

  const busy = { id: 'status', value: { operator: 'equals', value: 'busy' } };
  rerender(<DataTable {...table} columnFilters={[busy]} />);
  await expect.element(page.getByText(/equals busy/i)).toBeVisible();
  const textFilter = { id: 'name', value: { operator: 'contains', value: 'Active item' } };
  rerender(
    <DataTable
      {...table}
      columnFilters={[
        textFilter,
        { id: 'status', value: { operator: 'isAny', value: ['a', 'busy', 'c'] } },
      ]}
    />,
  );
  expect(dialog.scrollWidth).toBeLessThanOrEqual(dialog.clientWidth);
  for (const text of ['contains Active item', '3 selected']) {
    const label = screen.getByText(new RegExp(text));
    const rect = await visibleRect(label);
    expect(label.scrollWidth).toBeLessThanOrEqual(label.clientWidth);
    expect(rect.width).toBeGreaterThan(0);
    expect(rect.width).toBeCloseTo(label.getBoundingClientRect().width, 0);
  }
  const removeStatus = page.getByRole('button', { name: 'Remove filter for Status' });
  await expect.element(removeStatus).toBeInViewport();
  await removeStatus.click();
  expect(onColumnFiltersChange).toHaveBeenCalledWith([textFilter]);
});
