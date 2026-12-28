import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { DataTable } from './data-table';
import { useServerVirtualizedRows } from './use-server-virtualized-rows';
import type { ColumnDef, Row } from '@tanstack/react-table';

import type { DataTableServerVirtualization } from './types';

const data = [
  { name: 'Red fox', status: 'waiting' },
  { name: 'Blue jay', status: 'waiting' },
  { name: 'Red kite', status: 'live' },
  { name: 'Blackbird', status: 'closed' },
];

type RecordRow = (typeof data)[number];

const columns: ColumnDef<RecordRow>[] = [
  { accessorKey: 'name', header: 'Name' },
  {
    accessorKey: 'status',
    header: 'Status',
    meta: {
      filterVariant: 'select',
      filterOptions: [
        { label: 'Waiting', value: 'waiting' },
        { label: 'Live', value: 'live' },
        { label: 'Closed', value: 'closed' },
      ],
    },
  },
];

const table = { columns, data };
const originalOrder = ['Red fox', 'Blue jay', 'Red kite', 'Blackbird'];
const button = (name: string | RegExp) => screen.getByRole('button', { name });
const nameFilter = () => screen.getByRole('textbox', { name: 'Value for Name filter' });
const row = (name: RegExp) => screen.getByRole('row', { name });

function displayedNames() {
  const [, ...rows] = within(screen.getByRole('table')).getAllByRole('row');
  return rows.map((record) => within(record).getAllByRole('cell')[0].textContent);
}

async function choose(user: ReturnType<typeof userEvent.setup>, name: string, value: string) {
  await user.click(screen.getByRole('combobox', { name }));
  await user.click(await screen.findByRole('option', { name: value }));
}

it('shows loading and caller errors while waiting for the first data', () => {
  const { rerender } = render(<DataTable columns={columns} data={[]} isLoading />);
  expect(screen.getByText('Loading data...')).toBeVisible();
  rerender(<DataTable columns={columns} data={[]} error="Load failed" />);
  expect(screen.getByText('Error loading data')).toBeVisible();
  expect(screen.getByText('Load failed')).toBeVisible();
  expect(screen.queryByText('Loading data...')).not.toBeInTheDocument();
});

it('offers custom actions even on an empty table and honors the toolbar visibility setting', () => {
  const actions = <button>Add item</button>;
  const { rerender } = render(
    <DataTable columns={columns} data={[]} emptyMessage="Add your first item" />,
  );
  expect(screen.getByText('No data found')).toBeVisible();
  expect(screen.getByText('Add your first item')).toBeVisible();
  expect(screen.queryByRole('searchbox')).not.toBeInTheDocument();
  rerender(<DataTable columns={columns} data={[]} toolbarActions={actions} />);
  expect(screen.getByText('No data found')).toBeVisible();
  expect(button('Add item')).toBeVisible();
  rerender(<DataTable {...table} toolbarActions={actions} showToolbar={false} />);
  expect(displayedNames()).toEqual(originalOrder);
  expect(screen.queryByRole('searchbox')).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Add item' })).not.toBeInTheDocument();
});

it('keeps the toolbar available to clear a search with no matches', async () => {
  const user = userEvent.setup();
  render(
    <DataTable
      {...table}
      globalFilterLabel="Search records"
      toolbarActions={<button>Add item</button>}
    />,
  );
  const search = () => screen.getByRole('searchbox', { name: 'Search records' });
  await user.type(search(), 'red');
  expect(displayedNames()).toEqual(['Red fox', 'Red kite']);
  await user.type(search(), 'x');
  expect(screen.getByText('No results match your search')).toBeVisible();
  expect(screen.queryByText('Red fox')).not.toBeInTheDocument();
  expect(button('Add item')).toBeVisible();
  await user.clear(search());
  expect(displayedNames()).toEqual(originalOrder);
});

it('lists hideable grouped leaves by their toggle labels and updates the parent span', async () => {
  const user = userEvent.setup();
  const grouped: ColumnDef<RecordRow>[] = [
    {
      id: 'group',
      header: () => <span>Record</span>,
      columns: [
        { accessorKey: 'name', header: 'Name', meta: { columnToggleLabel: 'Record name' } },
        { accessorKey: 'status', header: 'Status', meta: { columnToggleLabel: 'Record status' } },
      ],
    },
  ];
  render(<DataTable columns={grouped} data={data} />);
  const parent = () => screen.getByRole('columnheader', { name: 'Record' });
  expect(parent()).toHaveAttribute('colspan', '2');
  await user.click(button('Columns'));
  expect(screen.getAllByRole('menuitemcheckbox')).toHaveLength(2);
  expect(screen.getByRole('menuitemcheckbox', { name: 'Record name' })).toBeChecked();
  const toggle = () => screen.getByRole('menuitemcheckbox', { name: 'Record status' });
  await user.click(toggle());
  expect(parent()).toHaveAttribute('colspan', '1');
  expect(screen.queryByRole('columnheader', { name: /^Status/ })).not.toBeInTheDocument();
  expect(screen.queryByRole('cell', { name: 'live' })).not.toBeInTheDocument();
  await user.click(button('Columns'));
  expect(toggle()).not.toBeChecked();
});

it('sorts via the header and its named button and restores input order on clear', async () => {
  const user = userEvent.setup();
  render(<DataTable {...table} />);
  const header = screen.getByRole('columnheader', { name: /^Name/ });
  expect(header).toHaveAttribute('aria-sort', 'none');
  await user.click(header);
  expect(header).toHaveAttribute('aria-sort', 'ascending');
  expect(displayedNames()).toEqual(['Blackbird', 'Blue jay', 'Red fox', 'Red kite']);
  await user.click(button('Sort Name descending'));
  expect(header).toHaveAttribute('aria-sort', 'descending');
  expect(displayedNames()).toEqual(['Red kite', 'Red fox', 'Blue jay', 'Blackbird']);
  await user.click(button('Clear sorting for Name'));
  expect(header).toHaveAttribute('aria-sort', 'none');
  expect(displayedNames()).toEqual(originalOrder);
});

it('uses each column at most once and preserves the other filters when editing or removing a row', async () => {
  const user = userEvent.setup();
  const descriptions = data.map((row, index) => ({ ...row, description: 'Record ' + index }));
  render(
    <DataTable
      {...table}
      columns={[columns[0], { accessorKey: 'description', header: 'Description' }, columns[1]]}
      data={descriptions}
    />,
  );
  await user.click(button('Filters'));
  await user.type(nameFilter(), 'red');
  expect(displayedNames()).toEqual(['Red fox', 'Red kite']);
  await user.click(button('Add filter'));
  await user.click(screen.getByRole('combobox', { name: 'Column for filter 2' }));
  expect(await screen.findByRole('option', { name: 'Name' })).toHaveAttribute(
    'aria-disabled',
    'true',
  );
  await user.keyboard('{Escape}');
  await user.click(button('Remove filter for Description'));
  expect(nameFilter()).toHaveValue('red');
  expect(displayedNames()).toEqual(['Red fox', 'Red kite']);

  await user.click(button('Add filter'));
  expect(nameFilter()).toHaveValue('red');
  expect(displayedNames()).toEqual(['Red fox', 'Red kite']);
  await user.type(
    screen.getByRole('textbox', { name: 'Value for Description filter' }),
    'Record 2',
  );
  expect(displayedNames()).toEqual(['Red kite']);
  await user.click(button('Add filter'));
  expect(button('Add filter')).toBeDisabled();
  await choose(user, 'Value for Status filter', 'Waiting');
  expect(screen.getByText('No results match your search')).toBeVisible();
  await user.click(button('Remove filter for Description'));
  expect(displayedNames()).toEqual(['Red fox']);
  await choose(user, 'Value for Status filter', 'Closed');
  expect(screen.getByText('No results match your search')).toBeVisible();
  await choose(user, 'Value for Status filter', 'Waiting');
  expect(displayedNames()).toEqual(['Red fox']);
  await user.click(button('Remove filter for Name'));
  expect(displayedNames()).toEqual(['Red fox', 'Blue jay']);
  await user.click(button('Clear all'));
  expect(displayedNames()).toEqual(originalOrder);
});

it('resets the text operator when clearing a header filter', async () => {
  const user = userEvent.setup();
  render(<DataTable {...table} />);
  await user.click(button('Filter Name'));
  await choose(user, 'Operator for Name filter', 'ends with');
  await user.type(nameFilter(), 'fox');
  expect(displayedNames()).toEqual(['Red fox']);
  await user.click(button('Clear'));
  await user.type(nameFilter(), 'Red');
  expect(displayedNames().sort()).toEqual(['Red fox', 'Red kite']);
});

it('rehydrates text and select filters set from headers when the toolbar reopens', async () => {
  const user = userEvent.setup();
  render(<DataTable {...table} />);
  await user.click(button('Filters'));
  await user.keyboard('{Escape}');
  await user.click(button('Filter Name'));
  await choose(user, 'Operator for Name filter', 'starts with');
  await user.type(nameFilter(), 'Red');
  expect(displayedNames().sort()).toEqual(['Red fox', 'Red kite']);
  await user.keyboard('{Escape}');
  await user.click(button('Filter Status'));
  await choose(user, 'Value for Status filter', 'Live');
  expect(displayedNames()).toEqual(['Red kite']);
  await user.keyboard('{Escape}');
  await user.click(button(/^Filters/));
  expect(nameFilter()).toHaveValue('Red');
  expect(screen.getByRole('combobox', { name: 'Operator for Name filter' })).toHaveTextContent(
    'starts with',
  );
  expect(screen.getByRole('combobox', { name: 'Value for Status filter' })).toHaveTextContent(
    'Live',
  );
  await user.click(button('Remove filter for Status'));
  expect(displayedNames().sort()).toEqual(['Red fox', 'Red kite']);
});

it('keeps the toolbar selection when changing the header operator', async () => {
  const user = userEvent.setup();
  render(<DataTable {...table} />);
  await user.click(button('Filters'));
  await choose(user, 'Column for filter 1', 'Status');
  expect(screen.getByRole('combobox', { name: 'Operator for Status filter' })).toHaveTextContent(
    'equals',
  );
  await choose(user, 'Value for Status filter', 'Live');
  await choose(user, 'Operator for Status filter', 'is any of');
  expect(displayedNames()).toEqual(['Red kite']);
  await choose(user, 'Operator for Status filter', 'equals');
  await user.keyboard('{Escape}');
  await user.click(button('Filter Status'));
  expect(screen.getByRole('combobox', { name: 'Value for Status filter' })).toHaveTextContent(
    'Live',
  );
  await choose(user, 'Operator for Status filter', 'not equals');
  expect(displayedNames().sort()).toEqual(['Blackbird', 'Blue jay', 'Red fox']);
});

it('applies a toolbar multi-select filter using its labeled checkboxes', async () => {
  const user = userEvent.setup();
  render(<DataTable {...table} />);
  await user.click(button('Filters'));
  await choose(user, 'Column for filter 1', 'Status');
  await choose(user, 'Operator for Status filter', 'is any of');
  await user.click(button('Value for Status filter: No values selected'));
  const option = screen.getByRole('checkbox', { name: 'Live' });
  await user.tab();
  expect(option).toHaveFocus();
  await user.keyboard('[Space]');
  expect(option).toBeChecked();
  expect(button('Value for Status filter: 1 selected: Live')).toBeVisible();
  expect(displayedNames()).toEqual(['Red kite']);
});

it('opens the header value dialog for multi-select and dismisses just that dialog with Escape', async () => {
  const user = userEvent.setup();
  render(<DataTable {...table} />);
  await user.click(button('Filter Status'));
  await choose(user, 'Operator for Status filter', 'is any of');
  const trigger = () => button(/^Value for Status filter:/);
  const dialog = () => screen.queryByRole('dialog', { name: 'Select values for Status filter' });
  expect(trigger()).toHaveAttribute('aria-haspopup', 'dialog');
  expect(trigger()).toHaveAttribute('aria-expanded', 'true');
  expect(dialog()).toBeVisible();
  await user.click(trigger());
  expect(dialog()).not.toBeInTheDocument();
  await user.click(trigger());
  const option = screen.getByRole('checkbox', { name: 'Waiting' });
  await user.tab();
  expect(option).toHaveFocus();
  await user.keyboard('[Space]');
  expect(option).toBeChecked();
  expect(button('Value for Status filter: 1 selected: Waiting')).toBeVisible();
  await user.click(screen.getByRole('checkbox', { name: 'Closed' }));
  expect(displayedNames().sort()).toEqual(['Blackbird', 'Blue jay', 'Red fox']);
  await user.keyboard('{Escape}');
  expect(dialog()).not.toBeInTheDocument();
  expect(trigger()).toHaveFocus();
  expect(trigger()).toHaveAttribute('aria-expanded', 'false');
  await user.click(button('Clear'));
  expect(displayedNames().sort()).toEqual([...originalOrder].sort());
});

it('emits controlled filter edits and reflects the caller’s filters without narrowing its results', async () => {
  const user = userEvent.setup();
  const onColumnFiltersChange = vi.fn();
  const props = { ...table, manualFiltering: true as const, onColumnFiltersChange };
  const { rerender } = render(<DataTable {...props} columnFilters={[]} />);
  await user.click(button('Filter Name'));
  await user.click(nameFilter());
  await user.paste('fox');
  expect(onColumnFiltersChange).toHaveBeenLastCalledWith([
    { id: 'name', value: { operator: 'contains', value: 'fox' } },
  ]);
  await choose(user, 'Operator for Name filter', 'ends with');
  expect(onColumnFiltersChange).toHaveBeenLastCalledWith([
    { id: 'name', value: { operator: 'endsWith', value: 'fox' } },
  ]);
  const applyName = (value: string) =>
    rerender(
      <DataTable
        {...props}
        columnFilters={[{ id: 'name', value: { operator: 'contains', value } }]}
      />,
    );
  applyName('blue');
  expect(nameFilter()).toHaveValue('blue');
  await user.type(nameFilter(), 'bird');
  applyName('blue');
  expect(nameFilter()).toHaveValue('bluebird');
  await user.keyboard('{Escape}');
  const selected = [{ id: 'status', value: { operator: 'equals', value: 'live' } }];
  rerender(<DataTable {...props} columnFilters={selected} />);
  expect(displayedNames().sort()).toEqual([...originalOrder].sort());
  await user.click(button(/^Filters/));
  expect(screen.getByRole('combobox', { name: 'Value for Status filter' })).toHaveTextContent(
    'Live',
  );
  await user.keyboard('{Escape}');
  rerender(<DataTable {...props} columnFilters={selected} data={[]} />);
  expect(screen.getByText('No results match your search')).toBeVisible();
  expect(screen.getByRole('searchbox', { name: 'Search table' })).toBeVisible();
});

it('selects a sparse server row by absolute index and cancels range loads on sort and unmount', async () => {
  const user = userEvent.setup();
  const loadRows = vi.fn<DataTableServerVirtualization<RecordRow>['loadRows']>();
  const onRowSelectionChange = vi.fn();
  const { unmount } = render(
    <DataTable
      columns={columns}
      data={[]}
      rowDisplayMode="server-virtualized"
      enableRowSelection
      rowSelection={{ '6': true }}
      onRowSelectionChange={onRowSelectionChange}
      serverVirtualization={{
        rowCount: 1000,
        pageSize: 25,
        loadRows,
        getRow: (index) => data[index - 5],
        isRowLoading: (index) => index === 1,
      }}
    />,
  );
  expect(within(row(/Blue jay/)).getByRole('checkbox')).toBeChecked();
  await user.click(within(row(/Red fox/)).getByRole('checkbox', { name: 'Select row' }));
  expect(onRowSelectionChange).toHaveBeenCalledExactlyOnceWith({ '5': true, '6': true });
  const rows = screen.getAllByRole('row');
  expect(rows.length).toBeLessThan(100);
  expect(rows[2]).toHaveAttribute('aria-busy', 'true');
  expect(rows[3]).toHaveAttribute('aria-busy', 'false');
  const [initial] = loadRows.mock.lastCall!;
  expect(initial.startIndex).toBe(0);
  expect(initial.endIndex).toBeGreaterThanOrEqual(rows.length - 2);
  expect(initial.endIndex).toBeLessThan(999);
  expect(initial.signal.aborted).toBe(false);
  await user.click(button('Sort Name ascending'));
  const [next] = loadRows.mock.lastCall!;
  expect(initial.signal.aborted).toBe(true);
  expect(next.signal.aborted).toBe(false);
  unmount();
  expect(next.signal.aborted).toBe(true);
});

it('only enables filters backed by a manual filter handler in server mode', async () => {
  const user = userEvent.setup();
  const props = {
    columns,
    data: [],
    rowDisplayMode: 'server-virtualized' as const,
    serverVirtualization: {
      rowCount: 4,
      pageSize: 4,
      loadRows: vi.fn(),
      getRow: (index: number) => data[index],
    },
  };
  const { rerender } = render(<DataTable {...props} />);
  expect(screen.queryByRole('searchbox')).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /^Filter/ })).not.toBeInTheDocument();
  const onColumnFiltersChange = vi.fn();
  rerender(
    <DataTable
      {...props}
      manualFiltering
      columnFilters={[{ id: 'status', value: { operator: 'notEquals', value: 'waiting' } }]}
      onColumnFiltersChange={onColumnFiltersChange}
    />,
  );
  expect(button(/^Filters/)).toBeVisible();
  expect(screen.queryByRole('searchbox')).not.toBeInTheDocument();
  await user.click(button('Filter Status'));
  expect(screen.getByRole('combobox', { name: 'Value for Status filter' })).toHaveTextContent(
    'Waiting',
  );
  await choose(user, 'Value for Status filter', 'Live');
  expect(onColumnFiltersChange).toHaveBeenLastCalledWith([
    { id: 'status', value: { operator: 'notEquals', value: 'live' } },
  ]);
});

it('renders a fully seeded server table without fetching again', () => {
  const fetchRows = vi.fn().mockResolvedValue({ rows: [] });
  function SeededTable() {
    const { serverVirtualization } = useServerVirtualizedRows({
      initialRows: data,
      rowCount: 4,
      pageSize: 4,
      fetchRows,
    });
    return (
      <DataTable
        columns={columns}
        data={[]}
        rowDisplayMode="server-virtualized"
        serverVirtualization={serverVirtualization}
      />
    );
  }
  render(<SeededTable />);
  expect(displayedNames()).toEqual(originalOrder);
  expect(fetchRows).not.toHaveBeenCalled();
});

it('falls back to the client data and warns if server configuration is missing', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  render(<DataTable {...table} rowDisplayMode="server-virtualized" />);
  expect(displayedNames()).toEqual(originalOrder);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('serverVirtualization'));
});

it('selects duplicate rows independently without opening them and exposes partial selection on the header', async () => {
  const user = userEvent.setup();
  const onRowClick = vi.fn();
  render(
    <DataTable
      columns={columns}
      data={[data[0], data[0]]}
      enableRowSelection
      onRowClick={onRowClick}
    />,
  );
  const [first, second] = screen.getAllByRole('checkbox', { name: 'Select row' });
  const all = screen.getByRole('checkbox', { name: 'Select all' });
  await user.click(first);
  expect(first).toBeChecked();
  expect(second).not.toBeChecked();
  expect(all).toBePartiallyChecked();
  await user.click(all);
  expect(first).toBeChecked();
  expect(second).toBeChecked();
  expect(all).toBeChecked();
  await user.click(all);
  expect(first).not.toBeChecked();
  expect(second).not.toBeChecked();
  await user.click(screen.getAllByRole('cell', { name: 'Select row' })[1]);
  expect(first).not.toBeChecked();
  expect(second).toBeChecked();
  expect(onRowClick).not.toHaveBeenCalled();
  await user.click(screen.getAllByRole('cell', { name: 'Red fox' })[1]);
  expect(onRowClick).toHaveBeenCalledExactlyOnceWith(data[0]);
});

it('uses the supplied row ID in controlled selection updates', async () => {
  const evalId = 'eval-2026-12-06T18:00:00';
  const onRowSelectionChange = vi.fn();
  render(
    <DataTable
      columns={columns}
      data={[data[0]]}
      enableRowSelection
      rowSelection={{}}
      getRowId={() => evalId}
      onRowSelectionChange={onRowSelectionChange}
    />,
  );
  await userEvent.click(screen.getByRole('checkbox', { name: 'Select row' }));
  expect(onRowSelectionChange).toHaveBeenCalledExactlyOnceWith({ [evalId]: true });
});

const details = (record: Row<RecordRow>) => 'Details for ' + record.original.name;

it('discloses multiple eligible rows from the row and its keyboard-accessible control', async () => {
  const user = userEvent.setup();
  render(
    <DataTable
      {...table}
      renderSubComponent={details}
      getRowCanExpand={(r) => r.original.status === 'waiting'}
    />,
  );
  expect(
    within(row(/Red kite/)).queryByRole('button', { name: 'Expand row' }),
  ).not.toBeInTheDocument();
  await user.click(row(/Red kite/));
  expect(screen.queryByText('Details for Red kite')).not.toBeInTheDocument();
  const first = row(/Red fox/);
  expect(first).not.toHaveAttribute('tabindex');
  expect(first).not.toHaveAttribute('aria-expanded');
  const disclosure = within(first).getByRole('button', { name: 'Expand row' });
  expect(disclosure).toHaveAttribute('aria-expanded', 'false');
  disclosure.focus();
  await user.keyboard('{Enter}');
  expect(disclosure).toHaveAccessibleName('Collapse row');
  expect(disclosure).toHaveAttribute('aria-expanded', 'true');
  await user.click(row(/Blue jay/));
  expect(screen.getByRole('cell', { name: 'Details for Red fox' })).toHaveAttribute('colspan', '3');
  expect(screen.getByText('Details for Blue jay')).toBeVisible();
  await user.click(disclosure);
  expect(screen.queryByText('Details for Red fox')).not.toBeInTheDocument();
  expect(screen.getByText('Details for Blue jay')).toBeVisible();
});

it('limits expansion to one row spanning the visible columns', async () => {
  const user = userEvent.setup();
  render(
    <DataTable
      {...table}
      renderSubComponent={details}
      singleExpand
      initialColumnVisibility={{ expand: false }}
      expandedRowClassName="details"
    />,
  );
  await user.click(row(/Red fox/));
  expect(screen.getByText('Details for Red fox')).toBeVisible();
  await user.click(row(/Blue jay/));
  expect(screen.queryByText('Details for Red fox')).not.toBeInTheDocument();
  expect(screen.getByRole('cell', { name: 'Details for Blue jay' })).toHaveAttribute(
    'colspan',
    '2',
  );
  expect(row(/Details for Blue jay/)).toHaveClass('details');
});

it('opens the requested record from pointer and keyboard and reserves expansion for the disclosure', async () => {
  const user = userEvent.setup();
  const onRowClick = vi.fn();
  const onExpandedChange = vi.fn();
  render(
    <DataTable
      {...table}
      renderSubComponent={details}
      onRowClick={onRowClick}
      expanded={{ '1': true }}
      onExpandedChange={onExpandedChange}
    />,
  );
  expect(screen.getByText('Details for Blue jay')).toBeVisible();
  const first = row(/Red fox/);
  expect(first).toHaveAttribute('tabindex', '0');
  first.focus();
  await user.keyboard('{Enter}');
  await user.click(screen.getByRole('cell', { name: 'Blue jay' }));
  expect(onRowClick.mock.calls).toEqual([[data[0]], [data[1]]]);
  expect(onExpandedChange).not.toHaveBeenCalled();
  within(first).getByRole('button', { name: 'Expand row' }).focus();
  await user.keyboard('{Enter}');
  expect(onRowClick).toHaveBeenCalledTimes(2);
  expect(onExpandedChange).toHaveBeenCalledExactlyOnceWith({ '0': true, '1': true });
  expect(screen.queryByText('Details for Red fox')).not.toBeInTheDocument();
});
