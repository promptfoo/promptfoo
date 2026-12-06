import { renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { useDataTableServerSorting } from './use-server-sorting';

function mountSorting(allowedFields?: ReadonlySet<string> | string[]) {
  const setSortModel = vi.fn();
  const { result } = renderHook(() =>
    useDataTableServerSorting({
      sortModel: [
        { field: 'createdAt', sort: 'desc' },
        { field: 'name', sort: 'asc' },
      ],
      defaultSortField: 'createdAt',
      allowedFields,
      setSortModel,
    }),
  );
  return { ...result.current, setSortModel };
}

it('displays the server sort order and writes the primary column back to the server', () => {
  const { sorting, onSortingChange, setSortModel } = mountSorting();
  expect(sorting).toEqual([
    { id: 'createdAt', desc: true },
    { id: 'name', desc: false },
  ]);
  onSortingChange([
    { id: 'custom', desc: true },
    { id: 'name', desc: false },
  ]);
  expect(setSortModel).toHaveBeenCalledExactlyOnceWith([{ field: 'custom', sort: 'desc' }]);
  onSortingChange([]);
  expect(setSortModel).toHaveBeenLastCalledWith([{ field: 'createdAt', sort: 'desc' }]);
});

it.each([{ fields: ['name'] }, { fields: new Set(['name']) }])(
  'only writes allowed fields from $fields',
  ({ fields }) => {
    const { onSortingChange, setSortModel } = mountSorting(fields);
    onSortingChange([{ id: 'createdAt', desc: false }]);
    onSortingChange([{ id: 'name', desc: false }]);
    expect(setSortModel).toHaveBeenCalledExactlyOnceWith([{ field: 'name', sort: 'asc' }]);
  },
);

it('blocks every server sort when the allowlist is explicitly empty', () => {
  const { onSortingChange, setSortModel } = mountSorting([]);
  onSortingChange([{ id: 'name', desc: false }]);
  onSortingChange([]);
  expect(setSortModel).not.toHaveBeenCalled();
});
