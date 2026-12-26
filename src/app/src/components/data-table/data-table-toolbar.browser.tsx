/// <reference types="@vitest/browser/matchers" />

import { useState } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';

import { Button } from '@app/components/ui/button';
import { Plus, Trash2, Upload } from 'lucide-react';
import { expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import { DataTable } from './data-table';
import type { ColumnDef, RowSelectionState } from '@tanstack/react-table';

import '@app/index.css';

const rows = [{ id: 'policy-1', name: 'Baseline policy' }];
const columns: ColumnDef<(typeof rows)[number]>[] = [{ accessorKey: 'name', header: 'Name' }];

function PolicyTable({ onUpload, onDelete }: { onUpload: () => void; onDelete: () => void }) {
  const [selection, setSelection] = useState<RowSelectionState>({});
  const selectedCount = Object.values(selection).filter(Boolean).length;

  return (
    <DataTable
      columns={columns}
      data={rows}
      enableRowSelection
      rowSelection={selection}
      onRowSelectionChange={setSelection}
      getRowId={(row) => row.id}
      toolbarActions={
        <>
          <Button size="sm">
            <Plus className="mr-2 size-4" />
            Add Policy
          </Button>
          <Button size="sm" variant="outline" onClick={onUpload}>
            <Upload className="mr-2 size-4" />
            Upload CSV
          </Button>
          {selectedCount > 0 && (
            <Button size="sm" variant="ghost" onClick={onDelete}>
              <Trash2 className="mr-2 size-4" />
              Delete ({selectedCount})
            </Button>
          )}
        </>
      }
    />
  );
}

function expectReachable(element: Element, container: HTMLElement) {
  const bounds = container.getBoundingClientRect();
  const rect = element.getBoundingClientRect();
  expect(rect.width).toBeGreaterThan(0);
  expect(rect.left).toBeGreaterThanOrEqual(bounds.left);
  expect(rect.right).toBeLessThanOrEqual(bounds.right);
  const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
  expect(element.contains(hit)).toBe(true);
}

it.for([
  { width: 200, viewport: 1280 },
  { width: 340, viewport: 1280 },
  { width: 596, viewport: 1280 },
  { width: 1100, viewport: 1280 },
  { width: 340, viewport: 390 },
])(
  'keeps toolbar actions reachable in a $width px table at $viewport px',
  async ({ width, viewport }, { onTestFinished }) => {
    const container = document.createElement('div');
    container.style.width = `${width}px`;
    document.body.append(container);
    const root = createRoot(container);
    onTestFinished(async () => {
      flushSync(() => root.unmount());
      container.remove();
      await page.viewport(1280, 720);
    });
    await page.viewport(viewport, 720);
    const onUpload = vi.fn();
    const onDelete = vi.fn();
    flushSync(() => root.render(<PolicyTable onUpload={onUpload} onDelete={onDelete} />));

    const search = page.getByRole('searchbox', { name: 'Search table' });
    const upload = page.getByRole('button', { name: 'Upload CSV', exact: true });
    const controls = [
      search,
      upload,
      ...['Columns', 'Filters', 'Add Policy'].map((name) =>
        page.getByRole('button', { name, exact: true }),
      ),
    ];
    for (const control of controls) {
      expectReachable(control.element(), container);
    }

    await upload.click();
    expect(onUpload).toHaveBeenCalledTimes(1);
    await page.getByRole('checkbox', { name: 'Select row', exact: true }).click();

    const remove = page.getByRole('button', { name: 'Delete (1)', exact: true });
    await expect.element(remove).toBeVisible();
    for (const control of [...controls, remove]) {
      expectReachable(control.element(), container);
    }
    await remove.click();
    expect(onDelete).toHaveBeenCalledTimes(1);

    await search.fill('missing policy');
    await expect.element(page.getByText('No results match your search')).toBeVisible();
    await search.clear();
    await expect.element(page.getByText('Baseline policy', { exact: true })).toBeVisible();
  },
);
